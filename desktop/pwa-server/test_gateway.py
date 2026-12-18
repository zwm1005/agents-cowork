"""不连接真实用户。签发隔离的短期令牌来验证授权码回调、PKCE、Cookie 和退出。"""
import base64
import hashlib
import http.client
import json
import threading
import time
import secrets
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlsplit, parse_qs

from cryptography.hazmat.primitives.asymmetric import rsa

import gateway as g


def key():
    return base64.b64encode(b'\x04' + secrets.token_bytes(64)).decode()


def host(code=None):
    return dict(key=key(), gateway=base64.b64encode(secrets.token_bytes(32)).decode(),
                devices=[], invite=g.digest(code) if code else None)


class AuthTest(unittest.TestCase):
    def setUp(self):
        g.sessions.clear()
        g.hosts.clear()
        g.invite_failures.clear()
        g.attempts.clear()
        self.httpd = g.ThreadingHTTPServer(('127.0.0.1', 0), g.Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.server = http.client.HTTPConnection(*self.httpd.server_address)
        self.addCleanup(self.server.close)
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.claims = dict(iss=g.ORIGIN, aud='agents-cowork-api', scope=[g.SCOPE,g.EXECUTE],
                           application='agents-cowork', sub='10000123', client_id=g.CLIENT,
                           grant_type='authorization_code', iat=int(time.time()),
                           exp=int(time.time())+900)
        self.enterContext(patch.object(g, 'config', {'key':'example'}, create=True))
        self.enterContext(patch.object(g.jwks, 'get_signing_key_from_jwt',
                                      return_value=SimpleNamespace(key=self.key.public_key())))
        self.oauth = self.enterContext(patch.object(g, 'oauth', side_effect=self.issuer))

    def issuer(self, endpoint, **data):
        if endpoint == 'introspect':
            return {'active':True}
        if endpoint == 'token':
            if 'code_verifier' in data:
                digest = hashlib.sha256(data['code_verifier'].encode()).digest()
                self.assertEqual(base64.urlsafe_b64encode(digest).decode().rstrip('='), self.challenge)
                self.assertEqual(data['redirect_uri'], g.CALLBACK)
            return {'access_token':g.jwt.encode(self.claims, self.key, algorithm='RS256'),
                    'refresh_token':'test-refresh'}
        return {}

    def request(self, path, cookie='', method='GET', origin=g.ORIGIN):
        self.server.request(method, g.BASE+path, body='{}' if method=='POST' else None,
                            headers={'Cookie':cookie, 'Content-Type':'application/json','Origin':origin})
        response = self.server.getresponse()
        body = response.read()
        return response, body

    def start(self):
        response, _ = self.request('login')
        auth = urlsplit(response.headers['Location'])
        self.assertEqual(auth.path, '/oauth2/authorize')
        args = parse_qs(auth.query)
        self.assertEqual(args['code_challenge_method'], ['S256'])
        self.assertEqual(set(args['scope'][0].split()), {g.SCOPE, g.EXECUTE})
        self.challenge = args['code_challenge'][0]
        return 'callback?code=test&state='+args['state'][0], response.headers['Set-Cookie'].split(';')[0]

    def test_binding_and_logout(self):
        callback, cookie = self.start()
        self.assertIn('failed', self.request(callback)[0].headers['Location'])
        self.oauth.assert_not_called()
        res, _ = self.request(callback, cookie)
        self.assertEqual(res.headers['Location'],g.BASE)
        self.assertIn('failed',self.request(callback,cookie)[0].headers['Location'])
        session = res.headers.get_all('Set-Cookie')[-1]
        self.assertIn('HttpOnly',session)
        self.assertIn('Secure',session)
        session = session.split(';')[0]
        info = json.loads(self.request('session',session)[1])
        self.assertEqual(set(info),{'account','now'})
        self.assertEqual(info['account'],self.claims['sub'])
        self.assertEqual(self.request('api',session,'POST','https://example.org')[0].status,403)
        self.assertEqual(self.request('api','','POST')[0].status,401)
        self.assertEqual(self.request('logout',session,'POST')[0].status,200)
        self.assertEqual(self.request('session',session)[0].status,401)

    def test_foreign_client_token_rejected(self):
        self.claims['client_id'] = 'another'
        self.assertIn('failed', self.request(*self.start())[0].headers['Location'])
        self.assertFalse(g.sessions)

    def test_read_token_cannot_enable_remote(self):
        self.claims['scope'] = [g.SCOPE]
        self.assertIn('failed', self.request(*self.start())[0].headers['Location'])
        self.assertFalse(g.sessions)

    def test_refresh_must_keep_remote_scope(self):
        self.request(*self.start())
        sid, session = next(iter(g.sessions.items()))
        session['expires'] = 0
        self.claims['scope'] = [g.SCOPE]
        with self.assertRaises(PermissionError):
            g.current(sid)
        self.assertNotIn(sid, g.sessions)

    def test_encrypted_task_size(self):
        self.request(*self.start())
        sid = next(iter(g.sessions))
        headers = {'Origin':g.ORIGIN, 'Cookie':g.COOKIE+'='+sid,'Content-Type':'application/json'}
        phone = key()
        data = host()
        data['devices'] = [g.device_id(self.claims['sub'],phone,data)]
        target = g.register_host('100.100.0.1',data)
        with patch.object(g, 'forward', return_value=(200,{})) as relay:
            for n, expected in [(32000, 200), (g.MAX_BODY, 413)]:
                body = json.dumps(dict(**target, wire={'key':phone, 'box':'a'*n}))
                self.server.request('POST', g.BASE+'api', body=body, headers=headers)
                res = self.server.getresponse()
                res.read()
                self.assertEqual(res.status, expected)
            relay.assert_called_once()

    def test_refresh_and_revoke(self):
        self.request(*self.start())
        sid, session = next(iter(g.sessions.items()))
        session['expires'] = 0
        self.claims['grant_type'] = 'refresh_token'
        self.assertEqual(g.current(sid), self.claims['sub'])
        self.assertGreater(session['expires'], time.time())
        session['checked'] = 0
        self.oauth.side_effect = lambda *a, **kw: {'active': False}
        with self.assertRaises(PermissionError):
            g.current(sid)
        self.assertFalse(g.sessions)

    def test_private_registration(self):
        data = host('ABCD23456789')
        for peer in ('127.0.0.1', '1.1.1.1', '100.128.0.1'):
            with self.assertRaises(ValueError):
                g.register_host(peer, data)
        with self.assertRaises(ValueError):
            g.register_host('100.100.0.1', dict(data, ip='127.0.0.1'))
        headers = {'X-Cowork-Peer':'100.100.0.1', 'Content-Type':'application/json'}
        for extras, expected in [({'Origin':g.ORIGIN}, 403), ({},200)]:
            self.server.request('POST', g.BASE+'host',body=json.dumps(data), headers={**headers,**extras})
            res = self.server.getresponse()
            self.assertEqual(res.status,expected)
            res.read()
        self.assertEqual(len(g.hosts),1)
        with self.assertRaises(ValueError):
            g.register_host('100.100.0.1',host())
        route = next(iter(g.hosts))
        g.hosts[route]['until']=0
        with self.assertRaises(LookupError):
            g.select_host('101',{'invite':'ABCD23456789'})

    def test_multi_mac(self):
        self.request(*self.start())
        sid = next(iter(g.sessions))
        headers = {'Origin':g.ORIGIN, 'Cookie':g.COOKIE+'='+sid,'Content-Type':'application/json'}

        def post(path,data):
            self.server.request('POST',g.BASE+path,body=json.dumps(data),headers=headers)
            res = self.server.getresponse()
            payload = res.read()
            return res.status, json.loads(payload) if payload else None

        a, b = host('ABCD23456789'),host('00123456')
        route_a = g.register_host('100.100.0.1',a)
        route_b = g.register_host('100.100.0.2',b)
        wire={'key':key(),'box':'test'}
        with patch.object(g,'forward',return_value=(200,{'box':'ok'})) as relay:
            self.assertEqual(post('session', {'invite':'ABCD23456789'}),
                             (200,dict(**route_a,key=a['key'])))
            self.assertEqual(post('session', {'invite':'00123456'}),
                             (200,dict(**route_b,key=b['key'])))
            self.assertEqual(post('session', {'invite':'00123457'})[0],410)
            for payload in [wire, dict(**route_a,wire=wire),
                            dict(**route_a,wire=wire,invite='00123456'),
                            dict(**route_b,wire=wire,ip='100.100.0.1')]:
                self.assertEqual(post('api',payload)[0],410)
            relay.assert_not_called()
            target=dict(**route_b,wire=wire,invite='00123456')
            self.assertEqual(post('api',target)[0],200)
            self.assertEqual(relay.call_args.args[1]['ip'],'100.100.0.2')
            self.assertEqual(relay.call_args.args[1]['gateway'],b['gateway'])
            b.update(devices=[g.device_id(self.claims['sub'],wire['key'],b)],invite=None)
            g.register_host('100.100.0.2',b)
            self.assertEqual(post('session',{'invite':'00123456'})[0],410)
            self.assertEqual(post('api',dict(**route_b,wire=wire))[0],200)
            g.sessions[sid]['account']='314'
            self.assertEqual(post('api',target)[0],410)
            g.sessions[sid]['account']=self.claims['sub']
            self.assertEqual(post('api',dict(**route_b,wire={'key':key()}))[0],410)
            b.update(devices=[])
            g.register_host('100.100.0.2',b)
            self.assertEqual(post('api',target)[0],410)
            g.hosts.pop(route_b['route'])
            self.assertEqual(post('api',target)[0],503)
            self.assertEqual(relay.call_count,2)

    def test_invite_format_and_ambiguity(self):
        for invalid in (12345678, '123456', '123456789', '1234A678', '１２３４５６７８', '12345678\n'):
            with self.assertRaises(ValueError):
                g.invitation(invalid)
        code = '00123456'
        a = g.register_host('100.100.0.1', host(code))
        g.register_host('100.100.0.2', host(code))
        with self.assertRaises(LookupError):
            g.select_host('101', {'invite': code})
        with self.assertRaises(LookupError):
            g.resolve_host('101', dict(**a, invite=code, wire={'key': key()}))

    def test_failed_invites_limited_per_account(self):
        self.request(*self.start())
        sid = next(iter(g.sessions))
        headers = {'Origin': g.ORIGIN, 'Cookie': g.COOKIE+'='+sid, 'Content-Type': 'application/json'}
        account = self.claims['sub']
        data, bound = host('00000001'), key()
        data['devices'] = [g.device_id(account, bound, data)]
        route = g.register_host('100.100.0.1', data)
        valid = {'invite': '00000001'}
        bad = {'invite': '00000002'}
        direct = dict(**route, wire={'key': key()})
        for n in range(g.INVITE_LIMIT):
            with self.assertRaises(LookupError):
                if n % 2:
                    g.resolve_host(account, {**direct, **bad})
                else:
                    g.select_host(account, bad)
        for path, payload in [('session', valid), ('api', {**direct, **valid})]:
            self.server.request('POST', g.BASE+path, body=json.dumps(payload), headers=headers)
            response = self.server.getresponse()
            response.read()
            self.assertEqual(response.status, 429)
        self.assertEqual(g.select_host('202', valid)['route'], route['route'])
        self.assertEqual(g.resolve_host(account, dict(**route, wire={'key': bound}))[1]['key'], bound)
        g.invite_failures[account] = [t - g.INVITE_WINDOW for t in g.invite_failures[account]]
        self.assertEqual(g.select_host(account, valid)['route'], route['route'])

    def test_legacy_migration(self):
        a, phone = host(),key()
        g.config.update(ip='100.100.0.1',key=a['key'])
        lookup = dict(legacy=a['key'],phone=phone)
        route = g.register_host(g.config['ip'],a)
        with self.assertRaises(LookupError):
            g.select_host('101',lookup)
        a['devices'] = [g.device_id('101',phone,a)]
        g.register_host(g.config['ip'],a)
        self.assertEqual(g.select_host('101',lookup),dict(**route,key=a['key']))
        with self.assertRaises(LookupError):
            g.select_host('102',lookup)
        with self.assertRaises(LookupError):
            g.select_host('101',dict(lookup,phone=key()))
