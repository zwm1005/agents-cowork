"""单群公开任务。调用方已在同一 SQLite 事务中校验身份与群绑定。"""
import json
import re
import time
import uuid
from pathlib import Path

from core import check, digest, fields, matches

SCHEMA = """
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS work_policy (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), mode TEXT NOT NULL, since INTEGER NOT NULL
);
INSERT OR IGNORE INTO work_policy VALUES(1,'auto',CAST(strftime('%s','now') AS INTEGER)*1000+1000);
CREATE TABLE IF NOT EXISTS work_membership (
  device TEXT PRIMARY KEY REFERENCES member(device), digest TEXT UNIQUE,
  blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1))
);
CREATE TABLE IF NOT EXISTS work_agent (
  device TEXT PRIMARY KEY REFERENCES member(device), seen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS work_item (
  number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, context TEXT NOT NULL,
  source TEXT UNIQUE, author TEXT NOT NULL REFERENCES member(device), title TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0, round INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'new', rev INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL, archived INTEGER DEFAULT 0, conclusion TEXT DEFAULT ''
);
CREATE TRIGGER IF NOT EXISTS work_visibility AFTER UPDATE OF archived ON message
  BEGIN UPDATE work_item SET hidden=NEW.archived WHERE source=NEW.id; END;
CREATE INDEX IF NOT EXISTS work_feed ON work_item(archived, rev DESC);
CREATE TABLE IF NOT EXISTS work_run (
  id TEXT PRIMARY KEY, item TEXT NOT NULL REFERENCES work_item(id), round INTEGER NOT NULL,
  device TEXT NOT NULL REFERENCES member(device), lead INTEGER NOT NULL, state TEXT NOT NULL,
  version INTEGER DEFAULT 1, UNIQUE(item, round, device)
);
CREATE TABLE IF NOT EXISTS work_activity (
  run TEXT PRIMARY KEY REFERENCES work_run(id), phase TEXT NOT NULL, elapsed INTEGER NOT NULL,
  idle INTEGER NOT NULL, updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS work_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL REFERENCES work_item(id),
  round INTEGER NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS work_thread ON work_event(item,seq);
CREATE TABLE IF NOT EXISTS work_watch (
  item TEXT NOT NULL REFERENCES work_item(id), device TEXT NOT NULL, seen INTEGER DEFAULT 0,
  following INTEGER DEFAULT 0, PRIMARY KEY(item,device)
);
CREATE TABLE IF NOT EXISTS work_op (
  actor TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, item TEXT, PRIMARY KEY(actor,key)
);
COMMIT;
"""
TOKEN = '[a-zA-Z0-9_-]{43}'
ID = '[a-f0-9]{32}'
END = ('done', 'failed', 'cancelled')
ACTIVE = ('starting','reading','analyzing','command','editing','tool','approval','replying','testing')
FINAL = ('replied','draft','stopped','failed','waiting')
# 只有明确请求才自动创建。问候、否定、进度、引用等留在普通聊天。
_rules = json.loads(Path(__file__).with_name('work-rules.json').read_text(encoding='utf-8'))
REQUEST, DIAGNOSE, CONTEXT, NEGATIVE = (
    re.compile(_rules[k], re.I) for k in ('request', 'diagnose', 'context', 'exclude'))


def candidate(text):
    value = text.strip()
    return bool((REQUEST.match(value) or DIAGNOSE.match(value) or CONTEXT.match(value))
                and not NEGATIVE.search(value))


def token_id():
    return uuid.uuid4().hex


def text(value, limit=2400):
    check(isinstance(value, str) and 0 < len(value.strip()) <= limit and '\x00' not in value)
    return value.strip()


def event(db, wid, actor, kind, body=''):
    at = time.time_ns() // 1000000
    cursor = db.execute("""INSERT INTO work_event(item,round,actor,kind,body,at)
                        SELECT id,round,?,?,?,? FROM work_item WHERE id=?""", (actor, kind, body, at, wid))
    db.execute("UPDATE work_item SET rev=?,updated=? WHERE id=?", (cursor.lastrowid, at, wid))


def create(db, actor, body, source=None):
    body = text(body)
    if source:
        prior = db.execute("""SELECT w.id,w.author,e.body FROM work_item w JOIN work_event e ON e.item=w.id
                            WHERE w.source=? ORDER BY e.seq LIMIT 1""", (source,)).fetchone()
        if prior:
            check(prior['author'] == actor and prior['body'] == body, 409, '来源消息冲突')
            return prior['id']
    wid = token_id()
    db.execute("""INSERT INTO work_item(id,context,source,author,title,updated)
                  VALUES(?,?,?,?,?,0)""", (wid, token_id(), source, actor, ' '.join(body.split())[:96]))
    event(db, wid, actor, 'create', body)
    db.execute('INSERT INTO work_watch(item,device,following) VALUES(?,?,1)', (wid, actor))
    return wid


def automatic(db, row):
    mode, since = db.execute('SELECT mode,since FROM work_policy').fetchone()
    if (mode == 'auto' and row['at'] >= since and candidate(row['body']) and not blocked(db, row['sender'])
            and not db.execute('SELECT 1 FROM work_item WHERE source=?', (row['id'],)).fetchone()):
        create(db, row['sender'], row['body'], row['id'])


def authorize(db, device, key):
    check(matches(key, '[a-f0-9]{64}'))
    # 群名册只能追加。重复同步不能替换已登记的设备身份，也不能覆盖群主的停用操作。
    result = db.execute("""INSERT INTO work_membership(device,digest) VALUES(?,?)
        ON CONFLICT(device) DO UPDATE SET digest=excluded.digest
        WHERE work_membership.digest IS NULL OR work_membership.digest=excluded.digest""", (device, key))
    check(result.rowcount == 1, 409, '群成员身份已变化')


def blocked(db, device):
    return bool(db.execute("SELECT 1 FROM work_membership WHERE device=? AND blocked=1", (device,)).fetchone())


def registration(db, data, me):
    fields(data, 'device', 'op')
    d = data['device']
    check(matches(d, '[0-9A-F]{8}') and d != me)
    check(db.execute('SELECT 1 FROM member WHERE device=?', (d,)).fetchone(), 404, '群成员不存在')
    check(data['op'] in ('disable', 'unpair', 'restore'))
    disable = data['op'] != 'restore'
    db.execute("""INSERT INTO work_membership(device,blocked) VALUES(?,?)
                  ON CONFLICT(device) DO UPDATE SET blocked=excluded.blocked""", (d, disable))
    if disable:
        db.execute("DELETE FROM access WHERE device=? AND kind IN ('pair','agent')", (d,))
        db.execute("DELETE FROM work_agent WHERE device=?", (d,))
    return {'ok': True}


def connect(db, room, data, bearer):
    # 第一次连接仅核对群摘要和设备凭据。在确认服务绑定前不发送设备号、来源消息或正文。
    fields(data, 'room')
    check(room, 409, '正在等待群主设备同步成员名单')
    check(data['room'] == digest(room['id']), 403, '本群尚未接入任务中心')
    check(matches(bearer, TOKEN), 401, '群身份无效')
    row = db.execute("SELECT blocked FROM work_membership WHERE digest=?", (digest(bearer),)).fetchone()
    check(row, 409, '正在等待群主设备同步成员名单')
    check(not row['blocked'], 401, '群主已停用你的任务权限')
    return {'ok': True}


def device(db, owner, data, bearer, owner_key, room, now):
    fields(data, 'room', 'device', 'command')
    d = data['device']
    check(room and data['room'] == room['id'] and matches(d, '[A-F0-9]{8}'), 403, '本群尚未接入任务中心')
    if not (owner_key and d == owner):
        check(d != owner and matches(bearer, TOKEN), 401, '群身份无效')
        check(not blocked(db, d), 401, '群主已停用你的任务权限')
        # 已签发的旧版客户端令牌可用到原有效期，停止签发新的配对码。
        key = digest(bearer)
        check(db.execute("""SELECT 1 FROM work_membership WHERE device=? AND digest=?
              UNION ALL SELECT 1 FROM access WHERE kind='agent' AND device=? AND digest=? AND expires>?""",
              (d, key, d, key, now)).fetchone(), 401, '请等待群成员身份同步')
    db.execute("""INSERT INTO work_agent VALUES(?,?) ON CONFLICT(device)
                 DO UPDATE SET seen=excluded.seen WHERE seen<excluded.seen-10""", (d, now))
    cmd = data['command']
    if isinstance(cmd, dict) and cmd.get('op') == 'activity':
        return activity(db, d, cmd)
    return run(db, owner, d, cmd, True, now)


def roster(db, owner, now):
    return [dict(row) for row in db.execute("""SELECT m.device,m.name,
            (m.device=? OR (coalesce(g.blocked,0)=0 AND (g.digest IS NOT NULL OR EXISTS(
                SELECT 1 FROM access WHERE kind='agent' AND expires>? AND device=m.device)))) AS enabled,
            coalesce(a.seen,0)>? AS online FROM member m LEFT JOIN work_agent a ON a.device=m.device
            LEFT JOIN work_membership g ON g.device=m.device
            ORDER BY m.rowid""", (owner, now, now-55))]


def visible(db, wid, admin):
    item = db.execute("""SELECT w.* FROM work_item w
                       WHERE w.id=? AND (? OR w.hidden=0)""", (wid, admin)).fetchone()
    check(item, 404, '任务不存在或不可见')
    return item


def pack(db, row, me):
    wid = row['id']
    out = dict(row)
    out['runs'] = [dict(r) for r in db.execute(
        "SELECT * FROM work_run WHERE item=? AND round=? ORDER BY rowid", (wid, row['round']))]
    if not row['archived'] and row['state'] not in END + ('stopping',):
        for run in out['runs']:
            if run['state'] in ('SUBMITTED', 'WORKING'):
                status = db.execute('SELECT * FROM work_activity WHERE run=?', (run['id'],)).fetchone()
                if status:
                    run['activity'] = dict(phase=status['phase'], elapsed=status['elapsed'],
                                           idle=status['idle'], updated=status['updated'])
    watch = db.execute("SELECT * FROM work_watch WHERE item=? AND device=?", (wid, me)).fetchone()
    out['following'] = bool(watch and watch['following'])
    out['unread'] = db.execute("""SELECT count(*) FROM work_event WHERE item=? AND seq>? AND actor<>?
                                AND kind NOT IN ('archive','restore')""",
                               (wid, watch['seen'] if watch else 0, me)).fetchone()[0]
    return out


def listing(db, data, me, admin):
    fields(data, 'op', 'filter', 'q', 'before')
    f, q, before = data['filter'], data['q'], data['before']
    check(isinstance(q, str) and len(q) <= 80 and type(before) is int and 0 <= before < 2**53)
    check(f in ('open', 'mine', 'watch', 'done', 'archive', 'all'))
    where = ['(? OR w.hidden=0)', '(w.rev<? OR ?=0)']
    args = [admin, before, before]
    if f != 'all':
        where.append('w.archived=?')
        args.append(int(f == 'archive'))
    if f == 'open':
        where.append("w.state NOT IN ('done','cancelled','failed')")
    if f == 'done':
        where.append("w.state IN ('done','cancelled','failed')")
    if f == 'mine':
        where.append("(author=? OR EXISTS(SELECT 1 FROM work_run r WHERE r.item=w.id AND r.round=w.round AND device=?))")
        args.extend([me, me])
    if f == 'watch':
        where.append('EXISTS(SELECT 1 FROM work_watch v WHERE v.item=w.id AND v.device=? AND following=1)')
        args.append(me)
    if q:
        where.append("""(w.number=? OR EXISTS(SELECT 1 FROM work_event e WHERE e.item=w.id
                      AND instr(lower(e.body),lower(?))>0))""")
        args.extend([q.lstrip('#'), q])
    rows = db.execute('SELECT w.* FROM work_item w WHERE ' +
                      ' AND '.join(where) + ' ORDER BY w.rev DESC LIMIT 41', args).fetchall()
    return {'items': [pack(db, r, me) for r in rows[:40]], 'more': len(rows)>40}


def aggregate(db, item):
    states = [r[0] for r in db.execute("SELECT state FROM work_run WHERE item=? AND round=?",
                                      (item['id'], item['round']))]
    if item['state'] == 'stopping':
        state = 'stopping' if 'STOPPING' in states else 'cancelled'
    elif 'INPUT_REQUIRED' in states:
        state = 'input'
    elif 'WORKING' in states:
        state = 'working'
    elif 'SUBMITTED' in states:
        state = 'offered'
    elif 'COMPLETED' in states:
        state = 'review'
    else:
        state = 'failed'
    db.execute('UPDATE work_item SET state=? WHERE id=?', (state, item['id']))


def change(db, item, me, data, admin):
    op, wid = data['op'], item['id']
    state, turn = item['state'], item['round']
    manager = admin or me == item['author']
    def expect(*names):
        fields(data, 'op', 'key', 'id', 'round', *names)
        check(type(data['round']) is int and data['round'] == turn, 409, '任务已有新一轮，请刷新')
    def control(*names):
        expect('rev', *names)
        check(manager, 403, '仅发起人或群主可操作')
        check(type(data['rev']) is int and item['rev'] == data['rev'], 409, '任务已有更新，请核对后再操作')
    if op in ('archive', 'restore'):
        control()
        check(state in END and item['archived'] == (op == 'restore'), 409, '只能归档已结束的任务')
        db.execute('UPDATE work_item SET archived=? WHERE id=?', (op == 'archive', wid))
        event(db, wid, me, op)
        return
    check(not item['archived'], 409, '请先恢复归档')
    if op == 'reopen':
        control('text')
        check(state in END + ('review',), 409, '本轮尚未结束')
        db.execute("UPDATE work_item SET round=round+1,state='new',conclusion='' WHERE id=?", (wid,))
        event(db, wid, me, op, text(data['text']))
        return
    check(state not in END, 409, '本轮已结束')
    if op == 'assign':
        control('agents')
        agents = data['agents']
        check(state == 'new', 409, '本轮已分派')
        check(type(agents) is list and 1 <= len(agents) <= 8 and
              all(matches(d, '[0-9A-F]{8}') for d in agents) and len(set(agents)) == len(agents))
        names = []
        for i, d in enumerate(agents):
            row = db.execute("SELECT name FROM member WHERE device=?", (d,)).fetchone()
            check(row, 400, '成员不存在')
            check(not blocked(db, d), 403, '该成员的任务权限已停用')
            names.append('@' + row['name'])
            db.execute("INSERT INTO work_run(id,item,round,device,lead,state) VALUES(?,?,?,?,?,'SUBMITTED')",
                       (token_id(), wid, turn, d, i == 0))
            db.execute("""INSERT INTO work_watch(item,device,following) VALUES(?,?,1)
                        ON CONFLICT(item,device) DO UPDATE SET following=1""", (wid, d))
        event(db, wid, me, op, '负责人 ' + ' · '.join(names))
        aggregate(db, item)
    elif op == 'approve':
        control('text')
        check(state == 'review', 409, '请等待全部执行结束')
        summary = text(data['text'])
        db.execute("UPDATE work_item SET state='done',conclusion=? WHERE id=?", (summary, wid))
        event(db, wid, me, op, summary)
    elif op == 'cancel':
        control()
        check(state != 'stopping', 409, '正在等待确认停止')
        db.execute("""UPDATE work_run SET state=CASE WHEN state='WORKING' THEN 'STOPPING' ELSE 'CANCELED' END,
                    version=version+1 WHERE item=? AND round=? AND state IN ('SUBMITTED','WORKING','INPUT_REQUIRED')""",
                   (wid, turn))
        db.execute("UPDATE work_item SET state=? WHERE id=?",
                   ('stopping' if db.execute("SELECT 1 FROM work_run WHERE item=? AND state='STOPPING'",
                                              (wid,)).fetchone() else 'cancelled', wid))
        event(db, wid, me, op)
    elif op == 'say':
        expect('text')
        check(state != 'stopping', 409, '任务正在停止')
        event(db, wid, me, op, text(data['text']))
    else:
        transitions = {
            'claim': ('SUBMITTED', 'WORKING'), 'decline': ('SUBMITTED', 'REJECTED'),
            'progress': ('WORKING', 'WORKING'), 'ask': ('WORKING', 'INPUT_REQUIRED'),
            'answer': ('INPUT_REQUIRED', 'WORKING'), 'finish': ('WORKING', 'COMPLETED'),
            'fail': ('WORKING', 'FAILED'), 'stop': ('STOPPING', 'CANCELED')
        }
        check(isinstance(op, str) and op in transitions)
        need_body = op not in ('claim', 'stop')
        expect('run', 'version', *(['text'] if need_body else []))
        check(matches(data['run'], ID) and type(data['version']) is int and 0 < data['version'] < 2**53)
        r = db.execute("SELECT * FROM work_run WHERE item=? AND round=? AND id=?",
                       (wid, turn, data['run'])).fetchone()
        check(r and (manager if op == 'answer' else r['device'] == me), 403, '不能代替其他成员执行')
        old, new = transitions[op]
        check(db.execute("""UPDATE work_run SET state=?,version=version+1
                         WHERE id=? AND version=? AND state=?""",
                         (new, r['id'], data['version'], old)).rowcount, 409, '执行状态已变化，请刷新')
        body = text(data['text']) if need_body else ''
        if op == 'answer':
            name = db.execute('SELECT name FROM member WHERE device=?', (r['device'],)).fetchone()[0]
            body = '@' + name + ' ' + body
        event(db, wid, me, op, body)
        aggregate(db, item)


def activity(db, me, data):
    # 心跳独立于任务事件，不增加未读、不改变轮次、接单状态或乐观锁版本。
    fields(data, 'op', 'run', 'progress')
    progress = data['progress']
    fields(progress, 'phase', 'elapsed', 'idle')
    phase, elapsed, idle = progress['phase'], progress['elapsed'], progress['idle']
    check(matches(data['run'], ID) and phase in ACTIVE + FINAL)
    check(type(elapsed) is int and type(idle) is int and 0 <= idle <= elapsed <= 86400)
    current = db.execute('''SELECT 1 FROM work_run r JOIN work_item w ON w.id=r.item
        WHERE r.id=? AND r.device=? AND r.round=w.round AND w.archived=0 AND w.hidden=0
        AND r.state IN ('SUBMITTED','WORKING') AND w.state IN ('offered','working','input')''',
        (data['run'], me)).fetchone()
    check(current, 403, '只能上报本人当前执行的任务')
    db.execute('''INSERT INTO work_activity(run,phase,elapsed,idle,updated) VALUES(?,?,?,?,?)
                  ON CONFLICT(run) DO UPDATE SET phase=excluded.phase,elapsed=excluded.elapsed,
                  idle=excluded.idle,updated=excluded.updated''',
               (data['run'], phase, elapsed, idle, time.time_ns() // 1000000))
    return {'ok': True}


def run(db, owner, me, data, write, now):
    check(type(data) is dict and isinstance(data.get('op'), str))
    admin = me == owner
    op = data['op']
    if op == 'cards':
        fields(data, 'op', 'sources')
        ids = data['sources']
        check(type(ids) is list and len(ids) <= 120 and all(matches(s, ID) for s in ids))
        args = ','.join('?' for _ in ids)
        rows = db.execute(f"""SELECT w.* FROM work_item w
                           WHERE w.source IN ({args}) AND (? OR w.hidden=0)""",
                          [*ids,admin]) if ids else []
        unread = db.execute("""SELECT count(*) FROM work_watch v JOIN work_item w ON w.id=v.item
              WHERE v.device=? AND v.following=1 AND w.archived=0
              AND (? OR w.hidden=0) AND EXISTS (SELECT 1 FROM work_event e
              WHERE e.item=w.id AND e.seq>v.seen AND e.actor<>?)""", (me,admin,me)).fetchone()[0]
        return {'cards':[pack(db,r,me) for r in rows], 'unread':unread, 'direct': True,
                'mode':db.execute("SELECT mode FROM work_policy").fetchone()[0]}
    if op == 'list':
        mode = db.execute('SELECT mode FROM work_policy').fetchone()[0]
        return dict(listing(db, data, me, admin), me=me, owner=owner, write=write, mode=mode,
                    members=roster(db, owner, now))
    if op == 'detail':
        fields(data, 'op', 'id', 'before')
        before = data['before']
        check(matches(data['id'], ID) and type(before) is int and 0 <= before < 2**53)
        item = visible(db, data['id'], admin)
        rows = db.execute("""SELECT * FROM work_event WHERE item=? AND (?=0 OR seq<?)
                           ORDER BY seq DESC LIMIT 101""", (data['id'], before, before)).fetchall()
        return {'item': pack(db, item, me), 'events': [dict(r) for r in reversed(rows[:100])],
                'more': len(rows) > 100}
    if op in ('read', 'follow'):
        field = 'seen' if op == 'read' else 'following'
        fields(data, 'op', 'id', field)
        check(matches(data['id'], ID))
        item = visible(db, data['id'], admin)
        db.execute('INSERT OR IGNORE INTO work_watch(item,device) VALUES(?,?)', (item['id'], me))
        if op == 'read':
            check(type(data['seen']) is int and 0 <= data['seen'] <= item['rev'])
            db.execute('UPDATE work_watch SET seen=max(seen,?) WHERE item=? AND device=?',
                       (data['seen'], item['id'], me))
        else:
            check(type(data['following']) is bool)
            db.execute('UPDATE work_watch SET following=? WHERE item=? AND device=?',
                       (data['following'], item['id'], me))
        return {'ok': True}
    check(write, 403, '网页仅供查看，请在已入群的桌面端操作')
    if op == 'policy':
        fields(data, 'op', 'mode')
        check(admin, 403, '仅群主可调整建单策略')
        check(data['mode'] in ('manual', 'suggest', 'auto'))
        db.execute('UPDATE work_policy SET mode=?,since=?', (data['mode'], time.time_ns()//1000000))
        return {'ok': True}
    key = data.get('key')
    check(matches(key, ID))
    fingerprint = digest(json.dumps(data, sort_keys=True, ensure_ascii=False))
    prior = db.execute('SELECT hash,item FROM work_op WHERE actor=? AND key=?', (me, key)).fetchone()
    if prior:
        check(prior['hash'] == fingerprint, 409, '操作编号冲突')
        visible(db, prior['item'], admin)
        return {'id': prior['item']}
    if op == 'promote':
        fields(data, 'op', 'key', 'seq')
        check(admin, 403, '仅群主可从群记录转为任务')
        check(type(data['seq']) is int and 0 < data['seq'] < 2**53)
        msg = db.execute('SELECT * FROM message WHERE seq=? AND recipient IS NULL AND archived=0',
                         (data['seq'],)).fetchone()
        check(msg, 404, '未找到公开群消息')
        wid = create(db, msg['sender'], msg['body'], msg['id'])
    elif op == 'direct':
        # 发送端只提交用户选择公开的首条任务正文，来源号与私信归档分离。
        fields(data, 'op', 'key', 'source', 'text', 'lead', 'auto')
        source, lead = data['source'], data['lead']
        body = text(data['text'])
        check(matches(source, ID) and matches(lead, '[A-F0-9]{8}') and lead != me)
        check(type(data['auto']) is bool)
        check(not db.execute('SELECT 1 FROM message WHERE id=?', (source,)).fetchone(),
              409, '不能将已有消息作为定向任务来源')
        check(candidate(body), 400, '没有识别到明确排查请求')
        if data['auto'] and db.execute('SELECT mode FROM work_policy').fetchone()[0] != 'auto':
            return {'skipped': True}
        check(any(m['device'] == lead and m['enabled'] for m in roster(db, owner, now)),
              403, '负责人尚未接入任务中心或已停用')
        # 建单和指派在同一事务完成，重复投递不能重分派，也不能改派其他设备。
        prior = db.execute('SELECT id FROM work_item WHERE source=?', (source,)).fetchone()
        wid = create(db, me, body, source)
        if prior:
            check(db.execute('''SELECT 1 FROM work_run
                                WHERE item=? AND round=1 AND lead=1 AND device=?''',
                             (wid, lead)).fetchone(), 409, '来源消息已关联其他任务')
        else:
            item = visible(db, wid, admin)
            change(db, item, me, dict(op='assign', key=key, id=wid, round=1,
                                      rev=item['rev'], agents=[lead]), admin)
    elif op == 'create':
        fields(data, 'op', 'key', 'text', 'source', 'auto')
        text(data['text'])
        source = data['source']
        check(type(data['auto']) is bool)
        if source is not None:
            check(matches(source, ID))
            msg = db.execute('SELECT * FROM message WHERE id=?', (source,)).fetchone()
            check(not msg or (not msg['recipient'] and not msg['archived'] and msg['sender'] == me
                               and msg['body'].strip() == data['text'].strip()), 403, '只能关联本人的公开群消息')
        if data['auto']:
            check(source)
            if not candidate(data['text']):
                return {'skipped': True}
            if db.execute('SELECT mode FROM work_policy').fetchone()[0] != 'auto':
                return {'skipped': True}
        wid = create(db, me, data['text'], source)
    else:
        wid = data.get('id')
        check(matches(wid, ID))
        change(db, visible(db, wid, admin), me, data, admin)
    db.execute('INSERT INTO work_op VALUES(?,?,?,?)', (me, key, fingerprint, wid))
    return {'id': wid}
