import concurrent.futures
import sqlite3
import secrets
import tempfile
import time
import unittest
import uuid
from pathlib import Path

from server import Archive, Problem, digest
from test_server import OWNER, PEER, ROOM, KEY, CONFIG, MEMBERS
from work import candidate

LIST = dict(op='list', q='', filter='all', before=0)


def new():
    return uuid.uuid4().hex


class Tasks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'test.sqlite'
        self.service = Archive(self.path, CONFIG)
        self.members = MEMBERS + [dict(MEMBERS[1], device='0000000C', name='协作者')]
        self.sync([])
        self.admin = self.service.handle('login', self.service.handle('open', {'room': ROOM}, KEY)[0])[1]
        self.guest = self.service.handle('login', self.web('invite', {'device': PEER}))[1]
        self.tokens = {m['device']: secrets.token_urlsafe(32) for m in self.members}
        self.tokens[OWNER] = KEY
        self.token = self.tokens[PEER]
        self.roster = [dict(device=m['device'], name=m['name'], digest=None if m['device'] == OWNER
                            else digest(self.tokens[m['device']])) for m in self.members]
        self.publish()

    def publish(self, members=None, key=KEY):
        return self.service.handle('membership', dict(room=ROOM, members=members or self.roster), key)

    def sync(self, messages):
        self.service.handle('sync', dict(room=ROOM, members=self.members, messages=messages), KEY)

    def web(self, path, body, user=None):
        return self.service.handle(path, body, session=user or self.admin)[0]

    def cmd(self, cmd, peer=False):
        return self.service.handle('device', dict(device=PEER if peer else OWNER, room=ROOM, command=cmd),
                                   self.token if peer else KEY)[0]

    def task(self, body='排查一笔订单'):
        return self.cmd(dict(op='create', key=new(), source=None, text=body, auto=False))['id']

    def detail(self, wid):
        return self.cmd(dict(op='detail', id=wid, before=0))

    def change(self, wid, op, **kw):
        item = self.detail(wid)['item']
        self.cmd(dict(op=op, id=wid, rev=item['rev'], round=item['round'], key=new(), **kw))

    def step(self, wid, op, device, **kw):
        item = self.detail(wid)['item']
        run = next(r for r in item['runs'] if r['device'] == device)
        return dict(op=op, id=wid, key=new(), round=item['round'], run=run['id'], version=run['version'], **kw)

    def test_new_public_only_no_backfill_or_duplicate(self):
        now = int(time.time()*1000)+2000
        rows = [dict(id=new(), sender=PEER, recipient=None, body=s, at=now, state='received')
                for s in ['请帮我排查退款失败', '谢谢', '不需要排查了', '排查支付问题']]
        rows[-1]['at'] -= 360000
        rows += [dict(id=new(), at=now, sender=PEER, recipient=OWNER, state='received')]
        self.sync(rows)
        self.sync(rows)
        self.assertEqual(len(self.cmd(LIST)['items']), 1)
        cmd = dict(op='create', source=rows[0]['id'], text=rows[0]['body'], key=new(), auto=True)
        self.cmd(cmd, True)
        self.assertEqual(len(self.cmd(LIST)['items']), 1)
        with self.assertRaises(Problem):
            self.cmd(dict(cmd, source=rows[-1]['id'], key=new()), True)
        self.web('archive', dict(seq=1, archived=True))
        self.assertEqual(self.cmd(LIST, True)['items'], [])
        self.assertFalse(candidate('我已经排查完了'))
        self.assertTrue(candidate('帮我排查一下为什么订单退款成功了，但是订单状态没有更新？'))

    def test_direct_public_and_assigned_once(self):
        cmd = dict(op='direct', key=new(), source=new(), lead=PEER,
                   text='帮我查下退款回调失败的原因', auto=True)
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            results = list(pool.map(self.cmd, [cmd, dict(cmd, key=new()), cmd, dict(cmd, key=new())]))
        wid = results[0]['id']
        self.assertTrue(all(r['id'] == wid for r in results))
        for viewer in (OWNER, PEER, '0000000C'):
            detail = self.service.handle('device', dict(device=viewer, room=ROOM,
                command=dict(op='detail', id=wid, before=0)), self.tokens[viewer])[0]
            self.assertEqual([e['kind'] for e in detail['events']], ['create', 'assign'])
            self.assertEqual(detail['events'][0]['body'], cmd['text'])
            self.assertEqual(detail['item']['author'], OWNER)
            self.assertEqual(detail['item']['state'], 'offered')
            self.assertEqual([(r['device'], r['lead'], r['state']) for r in detail['item']['runs']],
                             [(PEER, 1, 'SUBMITTED')])
        self.assertEqual(len(self.cmd(dict(LIST, filter='mine'), True)['items']), 1)
        with self.assertRaises(Problem):
            self.cmd(dict(cmd, key=new(), lead='0000000C'))
        self.cmd(self.step(wid, 'claim', PEER), True)
        self.assertEqual(self.detail(wid)['item']['state'], 'working')
        self.assertEqual(len(self.cmd(LIST)['items']), 1)
        public = self.cmd(dict(op='create', text=cmd['text'], source=new(), key=new(), auto=True))
        self.assertEqual(self.detail(public['id'])['item']['state'], 'new')
        self.assertEqual(self.detail(public['id'])['item']['runs'], [])

    def test_activity_is_private_to_assignee_for_writes_and_visible_to_group(self):
        task = self.cmd(dict(op='direct', key=new(), source=new(), lead=PEER,
                             text='帮我查下支付失败原因', auto=True))
        wid = task['id']
        before = self.detail(wid)
        run = before['item']['runs'][0]
        sample = dict(phase='command', elapsed=1201, idle=80)
        cmd = dict(op='activity', run=run['id'], progress=sample)
        with self.assertRaises(Problem):
            self.cmd(cmd)
        for bad in [dict(sample, phase='other'), dict(sample, elapsed=True), dict(sample, idle=-1),
                    dict(sample, idle=1300), dict(sample, text='unexpected'), dict(sample, elapsed=86401)]:
            with self.assertRaises(Problem):
                self.cmd(dict(cmd, progress=bad), True)
        for _ in range(3):
            self.assertTrue(self.cmd(cmd, True)['ok'])
        current = self.detail(wid)
        status = current['item']['runs'][0].pop('activity')
        self.assertGreater(status.pop('updated'), 0)
        self.assertEqual(status, sample)
        self.assertEqual(current, before)
        third = '0000000C'
        visible = self.service.handle('device', dict(device=third, room=ROOM, command=LIST),
                                      self.tokens[third])[0]['items'][0]
        self.assertEqual(visible['runs'][0]['activity']['phase'], 'command')
        self.cmd(self.step(wid, 'claim', PEER), True)
        self.cmd(cmd, True)
        self.cmd(self.step(wid, 'finish', PEER, text='已确认'), True)
        self.assertNotIn('activity', self.detail(wid)['item']['runs'][0])
        with self.assertRaises(Problem):
            self.cmd(cmd, True)

    def test_direct_policy_and_invalid_input(self):
        for s in ['谢谢，辛苦啦', '今天下午开会', '不用帮我排查了', '排查好了吗', '排查进度怎么样了',
                  '你在吗', '怎么排查退款异常', '请不要帮我查下接口', '我来检查订单', '帮我看下几点开会']:
            self.assertFalse(candidate(s), s)
        for s in ['帮我查下退款失败原因', '帮忙看下这个报错', '请核对今天的对账差异', '麻烦你排查下订单超时']:
            self.assertTrue(candidate(s), s)
        req = dict(op='direct', text='帮我查下退款异常', source=new(), key=new(), auto=True, lead=PEER)
        for invalid in [dict(lead=OWNER), dict(lead='AABBCCDD'), dict(text='明天开会'),
                        dict(text='不用排查了'), dict(lead=[]), dict(text='长' * 2401),
                        dict(image='screenshot'), dict(auto=1)]:
            with self.assertRaises(Problem):
                self.cmd(dict(req, **invalid))
        self.web('registration', dict(op='unpair', device=PEER))
        with self.assertRaises(Problem):
            self.cmd(req)
        self.web('registration', dict(op='restore', device=PEER))
        self.publish()
        for mode in ('suggest', 'manual'):
            self.cmd(dict(op='policy', mode=mode))
            self.assertTrue(self.cmd(req)['skipped'])
        self.assertEqual(self.cmd(LIST)['items'], [])
        wid = self.cmd(dict(req, auto=False))['id']
        self.assertEqual(self.detail(wid)['item']['runs'][0]['device'], PEER)

    def test_permissions_and_revocation(self):
        with self.assertRaises(Problem):
            self.web('registration', dict(op='pair', device=PEER))
        with self.assertRaises(Problem):
            self.web('registration', dict(op='unpair', device=PEER), self.guest)
        with self.assertRaises(Problem):
            self.publish(key=self.token)
        self.assertTrue(self.service.handle('connect', {'room': digest(ROOM)}, self.token)[0]['ok'])
        for room, token in [(digest('e'*32), self.token), (digest(ROOM), secrets.token_urlsafe(32)),
                            (digest(ROOM), self.guest), (digest(ROOM), digest(self.token))]:
            with self.assertRaises(Problem):
                self.service.handle('connect', {'room': room}, token)
        for cmd in [dict(op='policy', mode='manual'), dict(op='create', source=None, text='测试', key=new(), auto=False)]:
            with self.assertRaises(Problem):
                self.web('work', cmd, self.guest)
        for d,room,key in [(OWNER,ROOM,self.token), (PEER,'e'*32,self.token), (PEER,ROOM,KEY),
                           ('0000000C', ROOM, self.token), (PEER,ROOM,self.guest)]:
            with self.assertRaises(Problem):
                self.service.handle('device', dict(room=room, device=d, command=LIST), key)
        self.web('revoke', {'device': PEER})
        self.assertTrue(self.cmd(LIST, True)['write'])
        self.web('registration', dict(op='unpair', device=PEER))
        self.sync([])
        self.publish()
        with self.assertRaises(Problem):
            self.service.handle('connect', {'room': digest(ROOM)}, self.token)
        with self.assertRaises(Problem):
            self.cmd(LIST, True)
        with self.assertRaises(Problem):
            self.change(self.task(), 'assign', agents=[PEER])
        self.web('registration', dict(op='restore', device=PEER))
        self.assertTrue(self.cmd(LIST, True)['write'])

    def test_membership_append_only_and_independent_of_archive(self):
        with self.assertRaises(Problem):
            self.publish(self.roster[:-1])
        with self.assertRaises(Problem):
            self.publish([self.roster[0], dict(self.roster[1], digest=digest('other')), self.roster[2]])
        with self.assertRaises(Problem):
            self.publish([dict(self.roster[0], digest=digest('other'))] + self.roster[1:])
        token = secrets.token_urlsafe(32)
        new_peer = dict(device='1111ABCD', name='新成员', digest=digest(token))
        command = dict(device=new_peer['device'], room=ROOM, command=LIST)
        with self.assertRaises(Problem):
            self.service.handle('device', command, token)
        self.publish(self.roster + [new_peer])
        self.assertTrue(self.service.handle('device', command, token)[0]['write'])
        query = self.web('query', dict(keyword='', before=0, filter='all'))
        self.assertTrue(query['members'][1]['online'])
        self.assertFalse(query['members'][-1]['online'])
        self.assertNotIn(digest(token), str(query))
        self.assertNotIn(digest(token), str(self.cmd(LIST, True)))

    def test_concurrent_replay_and_claim(self):
        req = dict(op='create', key=new(), source=None, text='排查日志', auto=False)
        with concurrent.futures.ThreadPoolExecutor(5) as pool:
            ids = list(pool.map(lambda _:self.cmd(req)['id'], range(10)))
        self.assertEqual(len(set(ids)), 1)
        with self.assertRaises(Problem):
            self.cmd(dict(req, text='改正文'))
        wid = ids[0]
        self.change(wid, 'assign', agents=[PEER])
        claim = self.step(wid, 'claim', PEER)
        with self.assertRaises(Problem):
            self.cmd(claim)
        def compete(_):
            try:
                self.cmd(dict(claim, key=new()), True)
                return 1
            except Problem as p:
                self.assertEqual(p.status, 409)
                return 0
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            self.assertEqual(sum(pool.map(compete, range(6))), 1)
        self.assertEqual(len(self.detail(wid)['events']), 3)

    def test_two_agents_qa_accept_history_continue(self):
        a, b = self.task(), self.task('另一问题')
        self.change(a, 'assign', agents=[OWNER, PEER])
        self.cmd(self.step(a, 'claim', OWNER))
        self.cmd(self.step(a, 'claim', PEER), True)
        self.cmd(self.step(a, 'ask', PEER, text='哪个环境？'), True)
        self.cmd(self.step(a, 'finish', OWNER, text='已确认退款'))
        self.assertEqual(self.detail(a)['item']['state'], 'input')
        self.cmd(self.step(a, 'answer', PEER, text='预发环境'))
        self.cmd(self.step(a, 'finish', PEER, text='已定位回调'), True)
        self.assertEqual(self.detail(a)['item']['state'], 'review')
        self.change(a,'approve', text='核实回调')
        self.change(a,'archive')
        result = self.cmd(dict(LIST, filter='archive', q='回调'))['items']
        self.assertEqual([r['id'] for r in result], [a])
        self.assertNotIn('回调',str(self.detail(b)))
        self.change(a,'restore')
        self.change(a,'reopen', text='还有影响吗？')
        thread = self.detail(a)
        self.assertEqual(thread['item']['round'], 2)
        self.assertEqual(thread['item']['runs'], [])
        self.assertIn('核实回调',str(thread))
        self.assertEqual(self.detail(b)['item']['round'], 1)

    def test_confirm_cancel_late_response_and_read_cursor(self):
        a, b = self.task(), self.task()
        self.change(a,'assign',agents=[PEER])
        self.cmd(self.step(a,'claim',PEER), True)
        late = self.step(a,'finish',PEER,text='已完成')
        self.change(a,'cancel')
        self.assertEqual(self.detail(a)['item']['state'], 'stopping')
        self.cmd(self.step(a,'stop',PEER), True)
        with self.assertRaises(Problem):
            self.cmd(late, True)
        self.assertEqual(self.detail(a)['item']['state'], 'cancelled')
        seen = self.detail(a)['item']['rev']
        self.cmd(dict(op='read',id=a,seen=seen), True)
        self.cmd(dict(op='read',id=a,seen=1), True)
        rows = self.cmd(LIST, True)['items']
        self.assertEqual({r['id']:r['unread'] for r in rows},{a:0, b:1})
        self.assertEqual(self.cmd(dict(LIST,filter='watch'),True)['items'][0]['id'],a)

    def test_policy_paging_and_restart(self):
        self.cmd(dict(op='policy',mode='suggest'))
        self.cmd(dict(op='create',key=new(),text='排查支付失败',source=new(),auto=True))
        self.assertEqual(self.cmd(LIST)['items'],[])
        wid = self.task()
        for i in range(101):
            self.cmd(dict(op='say',key=new(),text=str(i),id=wid,round=1))
        self.service = Archive(self.path, CONFIG)
        rows = self.detail(wid)
        self.assertTrue(rows['more'])
        earlier = self.cmd(dict(op='detail', id=wid, before=rows['events'][0]['seq']))
        self.assertEqual(len(earlier['events']), 2)
        db = sqlite3.connect(self.path)
        self.assertEqual(db.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        db.close()


    def test_admin_promote_source_visibility_after_cleanup(self):
        now = int(time.time()*1000)
        body = '一条普通公开问题'
        self.sync([dict(id=new(), sender=PEER, recipient=None, at=now, state='received', body=body),
                   dict(id=new(), sender=PEER, recipient=OWNER, at=now, state='received')])
        with self.assertRaises(Problem):
            self.cmd(dict(op='promote', seq=2, key=new()))
        wid = self.cmd(dict(op='promote', seq=1, key=new()))['id']
        self.assertEqual(self.detail(wid)['item']['author'], PEER)
        self.assertEqual(self.cmd(dict(op='promote', seq=1, key=new()))['id'], wid)
        self.web('archive', dict(seq=1, archived=True))
        with sqlite3.connect(self.path) as db:
            db.execute('DELETE FROM message WHERE seq=1')
        with self.assertRaises(Problem):
            self.cmd(dict(op='detail', id=wid, before=0), True)
        self.assertEqual(self.web('work', LIST, self.guest)['items'], [])

    def test_three_agents_progress_replay_is_one_card(self):
        self.cmd(dict(op='policy', mode='auto'))
        source = new()
        wid = self.cmd(dict(op='create', source=source, key=new(), auto=True,
                            text='请排查回调重复的问题'))['id']
        group = [m['device'] for m in self.members]
        self.change(wid, 'assign', agents=group)
        for device in group:
            token = self.tokens[device]
            def report(cmd):
                self.service.handle('device',dict(room=ROOM, device=device, command=cmd), token)
            report(self.step(wid, 'claim', device))
            for step in range(10):
                cmd = self.step(wid, 'progress', device, text='第 %d 步' % step)
                report(cmd)
                report(cmd)
        cards = self.cmd(dict(op='cards', sources=[source]))['cards']
        self.assertEqual(len(cards), 1)
        self.assertEqual(len(cards[0]['runs']), 3)
        self.assertEqual(len(self.detail(wid)['events']), 35)
