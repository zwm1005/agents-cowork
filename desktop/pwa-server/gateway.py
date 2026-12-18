"""CoWork 同源网关。OAuth 会话只驻留内存，Mac 接口只转发密文。"""
import asyncio
import base64
import hashlib
import hmac
import http.client
import json
import ipaddress
import os
import re
import secrets
import threading
import time
import urllib.parse
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import jwt
from tunnel import Hub

ORIGIN = os.environ.get('COWORK_ORIGIN', 'https://mobile.invalid')
if not re.fullmatch(r'https://[a-z0-9.-]+(?::[0-9]{1,5})?', ORIGIN):
    raise ValueError('COWORK_ORIGIN must be an HTTPS origin without a path')
BASE = '/cowork/'
CALLBACK = ORIGIN + BASE + 'callback'
CLIENT = 'agents-cowork-h5'
SCOPE = 'cowork.read'
EXECUTE = 'cowork.execute'
MAX_BODY = 40960
COOKIE = '__Secure-cowork'
LOGIN = COOKIE + '-login'
sessions = {}
attempts = {}
lock = threading.Lock()
jwks = jwt.PyJWKClient(ORIGIN + '/oauth2/jwks', timeout=8)


def token():
    return secrets.token_urlsafe(32)


def sweep():
    for items in (attempts, sessions):
        for key in list(items):
            if items[key]['deadline'] <= time.time():
                del items[key]


def oauth(endpoint, **payload):
    auth = base64.b64encode((CLIENT + ':' + config['clientSecret']).encode()).decode()
    conn = http.client.HTTPSConnection(urllib.parse.urlsplit(ORIGIN).netloc, timeout=10)
    try:
        conn.request('POST', '/oauth2/' + endpoint, urllib.parse.urlencode(payload), {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Authorization': 'Basic ' + auth
        })
        res = conn.getresponse()
        if res.status in (400, 401, 403):
            raise PermissionError()
        if res.status != 200:
            raise ConnectionError()
        return {} if endpoint == 'revoke' else json.loads(res.read(65536))
    finally:
        conn.close()


def verify(tokens):
    access = tokens['access_token']
    claims = jwt.decode(access, jwks.get_signing_key_from_jwt(access).key,
                        algorithms=['RS256'], audience='agents-cowork-api', issuer=ORIGIN,
                        options={'require': ['exp', 'sub', 'iat']})
    scopes = claims.get('scope', [])
    if isinstance(scopes, str):
        scopes = scopes.split()
    if (claims.get('client_id') != CLIENT or claims.get('application') != 'agents-cowork'
            or claims.get('grant_type') not in ('authorization_code', 'refresh_token')
            or SCOPE not in scopes or EXECUTE not in scopes
            or not re.fullmatch('[0-9]{1,24}', claims['sub'])):
        raise PermissionError()
    return dict(access=access, refresh=tokens.get('refresh_token'), account=claims['sub'],
                expires=claims['exp'], checked=0)


def current(sid):
    with lock:
        sweep()
        session = sessions.get(sid)
    if not session:
        raise PermissionError()
    with session['lock']:
        try:
            if session['expires'] < time.time() + 30:
                if not session['refresh']:
                    raise PermissionError()
                updated = verify(oauth('token', grant_type='refresh_token',
                                       refresh_token=session['refresh']))
                if session['account'] != updated['account']:
                    raise PermissionError()
                session.update(updated)
            if time.time() - session['checked'] > 15:
                status = oauth('introspect', token=session['access'])
                if status.get('active') is not True:
                    raise PermissionError()
                session['checked'] = time.time()
        except (PermissionError, jwt.InvalidTokenError):
            with lock:
                sessions.pop(sid, None)
            raise PermissionError()
        with lock:
            if sessions.get(sid) is not session:
                raise PermissionError()
        return session['account']


# 注册表只保存在线 Mac 的短期租约。公网连接仅能回传到通过验证的原套接字。
hosts = {}
invite_failures = {}
INVITE_LIMIT = 5
INVITE_WINDOW = 300
TAILNET = ipaddress.ip_network('100.64.0.0/10')
LEASE = 75
MAC_PORT = 27883


def digest(value):
    return hashlib.sha256(value.encode('ascii')).hexdigest()


def pubkey(value):
    if not isinstance(value, str) or not re.fullmatch(r'B[A-Za-z0-9+/]{86}=', value):
        raise ValueError()
    raw = base64.b64decode(value, validate=True)
    if raw[0] != 4 or base64.b64encode(raw).decode() != value:
        raise ValueError()
    return value


def purge_hosts():
    now = time.monotonic()
    for host_id in list(hosts):
        if hosts[host_id]['until'] <= now:
            del hosts[host_id]


def registration(data):
    if set(data) != {'key', 'gateway', 'devices', 'invite'}:
        raise ValueError()
    key = pubkey(data['key'])
    secret = base64.b64decode(data['gateway'], validate=True)
    devices = data['devices']
    invite = data['invite']
    if (len(secret) != 32 or not isinstance(devices, list) or len(devices) > 28
            or not all(re.fullmatch('[a-f0-9]{64}', d) for d in devices)
            or (invite is not None and not re.fullmatch('[a-f0-9]{64}', invite))):
        raise ValueError()
    return dict(key=key, gateway=data['gateway'], devices=frozenset(devices),
                invite=invite, until=time.monotonic() + LEASE)


def register_host(peer, data):
    ip = ipaddress.ip_address(peer)
    if ip not in TAILNET:
        raise ValueError()
    host = registration(data)
    key = host['key']
    route = digest(str(ip) + '|' + key)
    host['ip'] = str(ip)
    with lock:
        purge_hosts()
        if hosts.get(route, {}).get('channel') or (route not in hosts and
                (len(hosts) >= 1024 or any(h.get('ip') == str(ip) for h in hosts.values()))):
            raise ValueError()
        hosts[route] = host
    return {'route': route}


def register_channel(channel, data):
    host = registration(data)
    route = channel.route
    with lock:
        purge_hosts()
        old = hosts.get(route, {})
        previous = old.get('channel')
        if (channel.closed or (old and old['key'] != host['key']) or
                (not old and len(hosts) >= 1024)):
            raise ValueError()
        hosts[route] = dict(host, channel=channel)
    # 新连接替换睡眠或断网前的通道。旧通道不能撤掉新连接的登记。
    if previous and previous is not channel:
        previous.disconnect()
        asyncio.create_task(previous.ws.close(1001))


def remove_channel(channel):
    with lock:
        if hosts.get(channel.route, {}).get('channel') is channel:
            del hosts[channel.route]


def invitation(value):
    # 旧版 Mac 的扫码链接在滚动更新期间仍可使用。新服务只生成 8 位数字。
    if not isinstance(value, str) or not re.fullmatch('[0-9]{8}|[A-HJ-NP-Z2-9]{12}', value):
        raise ValueError()
    return digest(value)


class TooManyInvites(Exception):
    pass


def invited_host(account, value, route=None):
    # 调用方持有 lock。查找和直接转发共用账号限额，不影响已绑定设备。
    now = time.monotonic()
    for subject, failures in list(invite_failures.items()):
        if failures[-1] <= now - INVITE_WINDOW:
            del invite_failures[subject]
    recent = [t for t in invite_failures.get(account, ()) if t > now - INVITE_WINDOW]
    if len(recent) >= INVITE_LIMIT or (not recent and len(invite_failures) >= 4096):
        raise TooManyInvites()
    try:
        code = invitation(value)
        matches = [(r, h) for r, h in hosts.items() if h['invite'] == code]
        if len(matches) != 1 or (route is not None and matches[0][0] != route):
            raise LookupError()
        return matches[0]
    except (ValueError, LookupError):
        invite_failures[account] = recent + [now]
        raise


def device_id(account, phone, host):
    return digest('|'.join(('cowork/1', account, pubkey(phone), host['key'])))


def select_host(account, data):
    with lock:
        purge_hosts()
        if set(data) == {'invite'}:
            route, host = invited_host(account, data['invite'])
            return {'route': route, 'key': host['key']}
        elif set(data) == {'legacy', 'phone'} and data['legacy'] == config.get('key'):
            # 旧版仅以账号存储设备私钥。只迁移已绑定的原设备，不能用来创建新请求。
            route = digest(config['ip'] + '|' + config['key'])
            host = hosts.get(route)
            if not host:
                raise ConnectionError()
            if device_id(account, data['phone'], host) in host['devices']:
                return {'route': route, 'key': host['key']}
    raise LookupError()


def resolve_host(account, data):
    if not isinstance(data, dict) or set(data) not in (
            {'route', 'wire'}, {'route', 'wire', 'invite'}):
        raise ValueError()
    route, wire = data['route'], data['wire']
    if not isinstance(route, str) or not re.fullmatch('[a-f0-9]{64}', route):
        raise ValueError()
    with lock:
        purge_hosts()
        host = hosts.get(route)
        if not host:
            raise ConnectionError()
        if device_id(account, wire['key'], host) not in host['devices']:
            if 'invite' not in data:
                raise LookupError()
            invited_host(account, data['invite'], route)
    return host, wire


def forward(account, host, wire):
    body = json.dumps(dict(account=account, wire=wire, execute=True), separators=(',', ':')).encode()
    tag = hmac.digest(base64.b64decode(host['gateway']), body, 'sha256').hex()
    if 'channel' in host:
        return host['channel'].forward(body, tag)
    conn = http.client.HTTPConnection(host['ip'], MAC_PORT, timeout=40)
    try:
        conn.request('POST', '/v1', body, {'X-Cowork-Signature': tag, 'Content-Type':'application/json'})
        res = conn.getresponse()
        if res.status == 403:
            return 409, {'error':'invalid'}
        if res.status != 200:
            raise ConnectionError()
        packet = json.loads(res.read(8 * 1024 * 1024))
        return 200, {'iv':packet['iv'], 'box':packet['box']}
    finally:
        conn.close()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, status=200, data=None, redirect=None, cookies=()):
        payload = b'' if data is None else json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('Referrer-Policy', 'no-referrer')
        if redirect:
            self.send_header('Location', redirect)
        for name, value, ttl in cookies:
            self.send_header('Set-Cookie', f'{name}={value}; Secure; HttpOnly; SameSite=Lax; Path={BASE}; Max-Age={ttl}')
        self.end_headers()
        self.wfile.write(payload)

    def cookie(self, name):
        value = SimpleCookie(self.headers.get('Cookie', '')).get(name)
        return value.value if value else ''

    def start(self):
        state, verifier, binding = token(), token(), token()
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
        query = urllib.parse.urlencode(dict(client_id=CLIENT, redirect_uri=CALLBACK, response_type='code',
                                          scope=SCOPE+' '+EXECUTE, state=state, code_challenge=challenge,
                                          code_challenge_method='S256'))
        with lock:
            sweep()
            if len(attempts) >= 1500:
                return self.respond(429)
            attempts[state] = dict(binding=binding, verifier=verifier, deadline=time.time()+600)
        return self.respond(303, redirect=ORIGIN + '/oauth2/authorize?' + query, cookies=[(LOGIN, binding, 600)])

    def callback(self, query):
        args = urllib.parse.parse_qs(query, max_num_fields=12)
        state, = args['state']
        code, = args['code']
        with lock:
            sweep()
            flow = attempts.get(state)
            if not flow or not secrets.compare_digest(self.cookie(LOGIN), flow['binding']):
                raise PermissionError()
            del attempts[state]
        session = verify(oauth('token', grant_type='authorization_code', code=code,
                               redirect_uri=CALLBACK, code_verifier=flow['verifier']))
        sid = token()
        with lock:
            sessions.pop(self.cookie(COOKIE), None)
            if len(sessions) >= 1024:
                raise PermissionError()
            sessions[sid] = dict(**session, deadline=time.time()+86400, lock=threading.Lock())
        return self.respond(303, redirect=BASE, cookies=[(LOGIN, '', 0), (COOKIE, sid, 86400)])

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == BASE + 'callback':
            try:
                return self.callback(url.query)
            except Exception:
                return self.respond(303, redirect=BASE+'?login=failed', cookies=[(LOGIN, '', 0)])
        if url.path == BASE + 'login':
            return self.start()
        if url.path == BASE + 'session':
            try:
                return self.respond(data={'account':current(self.cookie(COOKIE)),
                                          'now':int(time.time()*1000)})
            except PermissionError:
                return self.respond(401)
            except Exception:
                return self.respond(503)
        return self.respond(404)

    def do_POST(self):
        if self.path == BASE + 'host':
            try:
                # Nginx 只允许私网连接，强制覆盖来源头。浏览器不能通过此接口登记。
                if (self.headers.get('Origin') or self.headers.get_content_type() != 'application/json'
                        or self.client_address[0] != '127.0.0.1'):
                    return self.respond(403)
                size = int(self.headers.get('Content-Length', '0'))
                if not 0 < size <= 4096:
                    return self.respond(413)
                payload = json.loads(self.rfile.read(size))
                result = register_host(self.headers['X-Cowork-Peer'], payload)
                return self.respond(data=result)
            except Exception:
                return self.respond(403)
        if self.headers.get('Origin') != ORIGIN or self.headers.get_content_type() != 'application/json':
            return self.respond(403)
        sid = self.cookie(COOKIE)
        if self.path == BASE + 'logout':
            with lock:
                session = sessions.pop(sid, None)
            if session:
                with session['lock']:
                    for value in (session['refresh'], session['access']):
                        if value:
                            try:
                                oauth('revoke', token=value)
                            except Exception:
                                pass
            return self.respond(200, {}, cookies=[(COOKIE, '', 0),(LOGIN,'',0)])
        if self.path not in (BASE + 'api', BASE + 'session'):
            return self.respond(404)
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= MAX_BODY:
                return self.respond(413)
            account = current(sid)
            data = json.loads(self.rfile.read(size))
            try:
                if self.path == BASE + 'session':
                    response = 200, select_host(account, data)
                else:
                    host, wire = resolve_host(account, data)
                    response = forward(account, host, wire)
            except TooManyInvites:
                return self.respond(429)
            except (ValueError, TypeError, LookupError):
                return self.respond(410)
            with lock:
                if sid not in sessions:
                    return self.respond(401)
            return self.respond(*response)
        except PermissionError:
            return self.respond(401)
        except Exception:
            return self.respond(503)


async def main():
    server = ThreadingHTTPServer(('127.0.0.1', 8119), Handler)
    hub = Hub(register_channel, remove_channel)
    async with hub.serve():
        threading.Thread(target=server.serve_forever, daemon=True).start()
        await asyncio.Future()


if __name__ == '__main__':
    config = json.loads((Path(os.environ['CREDENTIALS_DIRECTORY']) / 'gateway.json').read_text())
    if config['clientId'] != CLIENT:
        raise ValueError('Wrong client')
    asyncio.run(main())
