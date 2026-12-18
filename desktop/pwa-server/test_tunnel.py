"""用真实环回 WebSocket 和临时密钥验证通道边界，不读生产配置。"""
import asyncio
import base64
import hashlib
import hmac
import json
import unittest

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

import gateway as g
import tunnel


class TunnelTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        g.hosts.clear()
        g.invite_failures.clear()
        self.hub = tunnel.Hub(g.register_channel, g.remove_channel)
        server = await self.enterAsyncContext(self.hub.serve(0))
        self.url = 'ws://127.0.0.1:' + str(server.sockets[0].getsockname()[1]) + tunnel.PATH
        self.private = ec.generate_private_key(ec.SECP256R1())
        self.key = tunnel.encode(self.private.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint))
        self.phone = tunnel.encode(b'\x04' + b'a' * 64)
        self.device = g.device_id('101', self.phone, {'key': self.key})
        self.wire = {'key': self.phone, 'iv': 'a' * 16, 'box': 'test'}

    async def client(self, **kwargs):
        return await self.enterAsyncContext(connect(
            self.url, additional_headers={'X-Cowork-Peer': '192.0.2.1'}, proxy=None, **kwargs))

    async def hello(self, ws, legacy=''):
        frame = json.loads(await ws.recv())
        public = ec.EllipticCurvePublicKey.from_encoded_point(
            ec.SECP256R1(), base64.b64decode(frame['key']))
        info = ('cowork/tunnel/v1|' + self.key + '|' + legacy).encode()
        session = HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=info).derive(
            self.private.exchange(ec.ECDH(), public))
        return dict(op='hello', key=self.key, legacy=legacy,
                    proof=hmac.digest(session, b'host', 'sha256').hex()), session

    async def register(self, legacy=''):
        ws = await self.client()
        hello, secret = await self.hello(ws, legacy)
        await ws.send(json.dumps(hello))
        await ws.send(json.dumps(dict(op='sync', seq=1, invite=None, devices=[self.device])))
        ack = json.loads(await ws.recv())
        self.assertEqual(ack, dict(op='ack', seq=1,
                                   route=g.digest((legacy or 'wss-v1') + '|' + self.key)))
        return ws, ack['route'], secret

    async def test_origin_and_peer(self):
        with self.assertRaises(InvalidStatus):
            await self.client(origin='https://mobile.invalid')
        with self.assertRaises(InvalidStatus):
            async with connect(self.url, proxy=None):
                self.fail()

    async def test_replay_cannot_replace_owner(self):
        ws, route, _ = await self.register()
        old = g.hosts[route]
        another = await self.client()
        message, _ = await self.hello(another)
        replay = await self.client()
        await replay.recv()
        await replay.send(json.dumps(message))
        with self.assertRaises(ConnectionClosed):
            await replay.recv()
        self.assertIs(g.hosts[route], old)
        await ws.close()

    async def test_registration_rejects_extra_destination_and_old_sequence(self):
        ws, route, _ = await self.register()
        await ws.send(json.dumps(dict(op='sync', seq=2, invite=None, devices=[], ip='127.0.0.1')))
        with self.assertRaises(ConnectionClosed):
            await ws.recv()
        ws, _, _ = await self.register()
        await ws.send(json.dumps(dict(op='sync', seq=1, invite=None, devices=[])))
        with self.assertRaises(ConnectionClosed):
            await ws.recv()

    async def test_replacement_and_no_resend(self):
        old, route, _ = await self.register('100.100.1.1')
        data = dict(route=route, wire=self.wire)
        task = asyncio.create_task(asyncio.to_thread(g.forward, '101', *g.resolve_host('101', data)))
        self.assertEqual(json.loads(await old.recv())['op'], 'call')
        new, after, _ = await self.register('100.100.1.1')
        self.assertEqual(after, route)
        with self.assertRaises(ConnectionError):
            await asyncio.wait_for(task, 2)
        await old.wait_closed()
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(new.recv(), 0.1)
        self.assertIsNotNone(g.resolve_host('101', data))
        with self.assertRaises(LookupError):
            g.resolve_host('202', data)
        await new.send(json.dumps(dict(op='sync', seq=2, devices=[], invite=None)))
        self.assertEqual(json.loads(await new.recv())['seq'], 2)
        with self.assertRaises(LookupError):
            g.resolve_host('101', data)

    async def test_concurrent_large_replies_and_signature(self):
        ws, route, secret = await self.register()
        host = g.hosts[route]
        jobs = [asyncio.create_task(asyncio.to_thread(
            g.forward, '101', host, dict(self.wire, box=str(i)))) for i in range(2)]
        calls = [json.loads(await ws.recv()) for _ in jobs]
        for call in reversed(calls):
            tag = hmac.digest(secret, call['body'].encode(), 'sha256').hex()
            self.assertEqual(tag, call['tag'])
            text = json.dumps({'iv': 'a' * 16, 'box': json.loads(call['body'])['wire']['box'] * 100000})
            for start in range(0, len(text), 48000):
                op = 'part' if start + 48000 < len(text) else 'result'
                await ws.send(json.dumps(dict(op=op, id=call['id'], data=text[start:start+48000])))
        for i, job in enumerate(jobs):
            status, result = await asyncio.wait_for(job, 2)
            self.assertEqual(status, 200)
            self.assertEqual(result['box'], str(i) * 100000)
        self.assertEqual((self.hub.buffered, self.hub.inflight), (0, 0))

    async def test_disconnect_drops_route(self):
        ws, route, _ = await self.register()
        await ws.close()
        for _ in range(20):
            if route not in g.hosts:
                break
            await asyncio.sleep(0.01)
        self.assertNotIn(route, g.hosts)
