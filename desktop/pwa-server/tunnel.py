"""Mac 主动建立的 WSS 通道。公网不接受转发地址，也不接收 Mac 的长期私钥。"""
import asyncio
import base64
import collections
import hashlib
import hmac
import http
import ipaddress
import json
import logging
import secrets
import time

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

PATH = '/cowork/tunnel'
MAX_FRAME = 65536
MAX_REPLY = 8 * 1024 * 1024
MAX_HOSTS = 384
MAX_PER_IP = 64
MAX_CALLS = 8
MAX_INFLIGHT = 48
MAX_BUFFER = 16 * 1024 * 1024


def encode(data):
    return base64.b64encode(data).decode('ascii')


def decode_key(value):
    raw = base64.b64decode(value, validate=True)
    if len(raw) != 65 or raw[0] != 4 or encode(raw) != value:
        raise ValueError()
    return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), raw)


def authenticate(private, message):
    # 一次性 P-256 挑战，使用与手机密文完全不同的 HKDF 上下文。
    if set(message) != {'op', 'key', 'legacy', 'proof'} or message['op'] != 'hello':
        raise ValueError()
    key, legacy = message['key'], message['legacy']
    if not isinstance(legacy, str) or (legacy and ipaddress.ip_address(legacy) not in
                                       ipaddress.ip_network('100.64.0.0/10')):
        raise ValueError()
    context = ('cowork/tunnel/v1|' + key + '|' + legacy).encode('ascii')
    secret = private.exchange(ec.ECDH(), decode_key(key))
    session = HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=context).derive(secret)
    proof = hmac.digest(session, b'host', 'sha256').hex()
    if not hmac.compare_digest(proof, message['proof']):
        raise ValueError()
    # 旧地址仅参与还原浏览器保存的路由摘要，永不用于连接。新装与网络地址无关。
    route = hashlib.sha256(((legacy or 'wss-v1') + '|' + key).encode('ascii')).hexdigest()
    return key, route, session


class Tunnel:
    def __init__(self, hub, ws):
        self.hub, self.ws = hub, ws
        self.loop = asyncio.get_running_loop()
        self.pending = {}
        self.closed = False
        self.route = None
        self.sequence = 0
        self.renewed = time.monotonic()
        self.window = self.renewed
        self.frames = self.volume = 0

    def forward(self, body, tag):
        # HTTP 请求在线程池外的请求线程中等待，只有事件循环访问连接和待回包表。
        future = asyncio.run_coroutine_threadsafe(self.call(body.decode(), tag), self.loop)
        try:
            return future.result(43)
        except Exception as exc:
            future.cancel()
            raise ConnectionError() from exc

    async def call(self, body, tag):
        if self.closed or len(self.pending) >= MAX_CALLS or self.hub.inflight >= MAX_INFLIGHT:
            raise ConnectionError()
        ident = secrets.token_hex(16)
        reply = self.loop.create_future()
        parts = bytearray()
        self.pending[ident] = (reply, parts)
        self.hub.inflight += 1
        try:
            async with asyncio.timeout(40):
                await self.ws.send(json.dumps(dict(op='call', id=ident, body=body, tag=tag)))
                return await reply
        finally:
            self.hub.inflight -= 1
            self.hub.buffered -= len(parts)
            self.pending.pop(ident, None)

    def result(self, msg):
        job = self.pending.get(msg['id'])
        if not job or job[0].done():
            return  # 超时或迟到的响应不能进入下一次请求。
        reply, parts = job
        if msg['op'] == 'reject':
            reply.set_result((409, {'error': 'invalid'}))
            return
        part = msg['data'].encode('ascii')
        if (not part or len(parts) + len(part) > MAX_REPLY or
                self.hub.buffered + len(part) > MAX_BUFFER):
            raise ValueError()
        self.hub.buffered += len(part)
        parts.extend(part)
        if msg['op'] == 'result':
            packet = json.loads(parts)
            if (set(packet) != {'iv', 'box'} or not isinstance(packet['box'], str)
                    or not isinstance(packet['iv'], str) or len(packet['iv']) != 16):
                raise ValueError()
            reply.set_result((200, packet))

    async def run(self):
        private = ec.generate_private_key(ec.SECP256R1())
        public = private.public_key().public_bytes(serialization.Encoding.X962,
                                                  serialization.PublicFormat.UncompressedPoint)
        await self.ws.send(json.dumps(dict(op='challenge', key=encode(public))))
        async with asyncio.timeout(8):
            key, route, session = authenticate(private, await self.read())
            self.route = route
            await self.sync(await self.read(), key, session)
        del private
        while True:
            async with asyncio.timeout(65):
                msg = await self.read()
            if time.monotonic() - self.renewed > 65:
                raise ValueError()
            if msg['op'] == 'sync':
                await self.sync(msg, key, session)
            elif msg['op'] in ('result', 'part', 'reject'):
                self.result(msg)
            else:
                raise ValueError()

    async def read(self):
        raw = await self.ws.recv()
        now = time.monotonic()
        if now - self.window >= 10:
            self.window = now
            self.frames = self.volume = 0
        self.frames += 1
        self.volume += len(raw)
        if (not isinstance(raw, str) or self.frames > 512 or self.volume > MAX_BUFFER
                or (not self.pending and len(raw) > 4096)):
            raise ValueError()
        message = json.loads(raw)
        if not isinstance(message, dict):
            raise ValueError()
        return message

    async def sync(self, msg, key, session):
        if (set(msg) != {'op', 'seq', 'invite', 'devices'} or msg['op'] != 'sync'
                or type(msg['seq']) is not int or msg['seq'] != self.sequence + 1):
            raise ValueError()
        self.sequence = msg['seq']
        self.renewed = time.monotonic()
        self.hub.register(self, dict(key=key, gateway=encode(session), devices=msg['devices'],
                                     invite=msg['invite']))
        await self.ws.send(json.dumps(dict(op='ack', seq=self.sequence, route=self.route)))

    def disconnect(self):
        if self.closed:
            return
        self.closed = True
        self.hub.remove(self)
        for reply, _ in self.pending.values():
            if not reply.done():
                reply.set_exception(ConnectionError())


class Hub:
    def __init__(self, register, remove):
        self.register, self.remove = register, remove
        self.active = collections.Counter()
        self.starts = {}
        self.inflight = self.buffered = 0

    def peer(self, request):
        return str(ipaddress.ip_address(request.headers['X-Cowork-Peer']))

    def check(self, ws, request):
        if (request.path != PATH or 'Origin' in request.headers or 'Cookie' in request.headers
                or ws.remote_address[0] != '127.0.0.1'):
            return ws.respond(http.HTTPStatus.FORBIDDEN, 'Forbidden\n')
        try:
            peer = self.peer(request)
        except (ValueError, KeyError):
            return ws.respond(http.HTTPStatus.FORBIDDEN, 'Forbidden\n')
        now = time.monotonic()
        if len(self.starts) >= 4096:
            self.starts = {ip: entry for ip, entry in self.starts.items() if entry[0] > now}
        until, n = self.starts.get(peer, (0, 0))
        if now >= until:
            until, n = now + 60, 0
        if (n >= 120 or (peer not in self.starts and len(self.starts) >= 4096)
                or sum(self.active.values()) >= MAX_HOSTS
                or self.active[peer] >= MAX_PER_IP):
            return ws.respond(http.HTTPStatus.TOO_MANY_REQUESTS, 'Busy\n')
        self.starts[peer] = (until, n + 1)

    async def handle(self, ws):
        peer = self.peer(ws.request)
        if sum(self.active.values()) >= MAX_HOSTS or self.active[peer] >= MAX_PER_IP:
            await ws.close(1013)
            return
        self.active[peer] += 1
        channel = Tunnel(self, ws)
        try:
            await channel.run()
        except ConnectionClosed:
            pass
        except (ValueError, TypeError, KeyError, AttributeError, TimeoutError, RecursionError,
                OverflowError, ConnectionError):
            await ws.close(1008)
        finally:
            channel.disconnect()
            self.active[peer] -= 1
            if not self.active[peer]:
                del self.active[peer]

    def serve(self, port=8120):
        logger = logging.getLogger('cowork.ws')
        logger.setLevel(logging.CRITICAL)
        return serve(self.handle, '127.0.0.1', port, process_request=self.check, origins=[None],
                     compression=None, server_header=None, open_timeout=6, close_timeout=2,
                     ping_interval=20, ping_timeout=15, max_size=MAX_FRAME, max_queue=4, logger=logger)
