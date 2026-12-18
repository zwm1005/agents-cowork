"""Agents CoWork 群管理。每个实例绑定一个群主设备和一个常驻群。"""
import sys
import hmac
import json
import os
import shutil
import threading
import sqlite3
import time
from contextlib import closing
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# systemd 以 -I 隔离启动，仅加载与本文件同一只读发布目录的模块。
if sys.flags.isolated:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from core import Problem, check, fields, matches, digest, issue
import work

BASE = "/tandem/"
WEB = Path(__file__).with_name("web")
COOKIE = "td_session"
DAY = 86400
SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS room (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT, project TEXT, owner TEXT, synced INTEGER
);
CREATE TABLE IF NOT EXISTS member (
  device TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, online INTEGER, reachable INTEGER,
  last_seen INTEGER, note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS message (
  seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, at INTEGER, sender TEXT, recipient TEXT,
  state TEXT, body TEXT, archived INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS message_at ON message(at);
CREATE TABLE IF NOT EXISTS access (
  digest TEXT PRIMARY KEY, device TEXT REFERENCES member(device), kind TEXT, expires INTEGER
);
CREATE INDEX IF NOT EXISTS access_expiry ON access(expires);
"""


class Archive:
    def __init__(self, path, config):
        self.path = path
        self.owner = config["TANDEM_OWNER"]
        self.prefix = config["TANDEM_ROOM"]
        self.project = config["TANDEM_PROJECT"]
        self.key = config["TANDEM_DIGEST"]
        check(matches(self.owner, "[A-F0-9]{8}") and matches(self.prefix, "[a-f0-9]{8,32}"))
        check(matches(self.project, "[a-z][a-z0-9-]{0,31}") and matches(self.key, "[a-f0-9]{64}"))
        with closing(self.connect()) as db:
            db.executescript(SCHEMA)
            db.executescript(work.SCHEMA)
        self.cleanup()

    def connect(self):
        db = sqlite3.connect(self.path, timeout=3)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def cleanup(self):
        now = int(time.time())
        with closing(self.connect()) as db, db:
            db.execute("DELETE FROM access WHERE expires <= ?", (now,))
            db.execute("DELETE FROM message WHERE at < ?", ((now - 30 * DAY) * 1000,))

    def sync(self, db, payload, now, membership=False):
        fields(payload, "room", "members", *([] if membership else ["messages"]))
        room = payload["room"]
        members = payload["members"]
        check(matches(room, "[a-f0-9]{32}") and room.startswith(self.prefix), 403, "群不匹配")
        db.execute("INSERT OR IGNORE INTO room VALUES (1,?,?,?,?)",
                   (room, self.project, self.owner, 0))
        check(db.execute("SELECT 1 FROM room WHERE id=? AND project=? AND owner=?",
                         (room, self.project, self.owner)).fetchone(), 403, "群不匹配")
        check(type(members) is list and 1 <= len(members) <= 8)
        known = {r["device"]: r["name"] for r in db.execute("SELECT device,name FROM member")}
        devices = set()
        for row in members:
            fields(row, "device", "name", *(["digest"] if membership else ["online", "reachable"]))
            device, name = row["device"], row["name"]
            check(matches(device, "[A-F0-9]{8}") and matches(name, r"[\w-]{1,16}"))
            check(device not in devices and known.get(device, name) == name)
            devices.add(device)
            if membership:
                # 后台批准或重连仅更新身份，不覆盖归档心跳记录的在线状态。
                db.execute("""INSERT INTO member(device,name,online,reachable) VALUES(?,?,0,0)
                              ON CONFLICT(device) DO NOTHING""", (device, name))
                if device == self.owner:
                    check(row["digest"] is None)
                else:
                    work.authorize(db, device, row["digest"])
                continue
            online, reachable = row["online"], row["reachable"]
            check(type(online) is bool and type(reachable) is bool and (online or not reachable))
            db.execute("""
                INSERT INTO member(device,name,online,reachable,last_seen) VALUES(?,?,?,?,?)
                ON CONFLICT(device) DO UPDATE SET online=excluded.online,reachable=excluded.reachable,
                    last_seen=coalesce(excluded.last_seen,member.last_seen)
            """, (device, name, online, reachable, now if online else None))
        check(self.owner in devices and known.keys() <= devices)
        if membership:
            return {"ok": True}
        db.execute("UPDATE room SET synced=?", (now,))
        messages = payload["messages"]
        check(type(messages) is list and len(messages) <= 16)
        for row in messages:
            check(type(row) is dict)
            group = row.get("recipient") is None
            # 私信不接收正文字段，防止客户端误传原文或结果。
            columns = ["id", "at", "sender", "recipient", "state"]
            fields(row, *columns, *(["body"] if group else []))
            mid, at, sender, recipient, state = (row[k] for k in columns)
            check(matches(mid, "[a-f0-9]{32}") and type(at) is int)
            check((now - 30 * DAY) * 1000 <= at <= (now + 300) * 1000)
            check(isinstance(sender, str) and sender in devices)
            if group:
                check(state == ("sent" if sender == self.owner else "received"))
                check(isinstance(row["body"], str) and 1 <= len(row["body"]) <= 2400)
            else:
                check(isinstance(recipient, str) and recipient in devices and sender != recipient)
                check(self.owner in (sender, recipient))
                allowed = ("sent", "delivered", "accepted", "replied") if sender == self.owner else (
                    "received", "accepted", "returning", "confirmed")
                check(state in allowed)
            fresh = group and not db.execute('SELECT 1 FROM message WHERE id=?', (mid,)).fetchone()
            updated = db.execute("""
                INSERT INTO message(id,at,sender,recipient,state,body) VALUES (?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET state=excluded.state
                WHERE message.sender=excluded.sender AND message.recipient IS excluded.recipient
                  AND message.at=excluded.at AND message.body IS excluded.body
            """, (mid, at, sender, recipient, state, row.get("body")))
            check(updated.rowcount == 1, 409, "消息编号已使用")
            if fresh:
                db.execute("SAVEPOINT work_capture")
                try:
                    work.automatic(db, row)
                except (Problem, sqlite3.IntegrityError):
                    db.execute("ROLLBACK TO work_capture")
                db.execute("RELEASE work_capture")
        if messages:
            db.execute("""DELETE FROM message WHERE seq <=
                          (SELECT seq FROM message ORDER BY seq DESC LIMIT 1 OFFSET 10000)""")
        return {"ok": True}

    def query(self, db, payload, now, me):
        fields(payload, "keyword", "filter", "before")
        keyword, category, before = payload["keyword"], payload["filter"], payload["before"]
        admin = me == self.owner
        check(isinstance(keyword, str) and len(keyword) <= 80)
        check(type(before) is int and 0 <= before < 2**53)
        check(category in ("all", "group", "direct", "archived"))
        check(admin or category in ("all", "group"), 403, "只允许查询群消息")
        room = db.execute("SELECT * FROM room").fetchone()
        fresh = now - room["synced"] < 65
        members = []
        for row in db.execute("SELECT * FROM member ORDER BY rowid"):
            member = {"device": row["device"], "name": row["name"],
                      "online": fresh and bool(row["online"]),
                      "reachable": fresh and bool(row["reachable"])}
            if admin:
                grants = db.execute("SELECT kind FROM access WHERE device=? AND expires>?",
                                    (row["device"], now))
                member.update(note=row["note"], lastSeen=row["last_seen"], grants=[g[0] for g in grants],
                              taskBlocked=work.blocked(db, row["device"]))
            members.append(member)
        where = ["archived=?", "at>=?"]
        params = [int(category == "archived"), (now - 30 * DAY) * 1000]
        if not admin or category == "group":
            where.append("recipient IS NULL")
        elif category == "direct":
            where.append("recipient IS NOT NULL")
        if before:
            where.append("seq<?")
            params.append(before)
        if keyword:
            where.append("""(instr(lower(body),lower(?)) OR sender IN
              (SELECT device FROM member WHERE instr(lower(name),lower(?))) OR recipient IN
              (SELECT device FROM member WHERE instr(lower(name),lower(?))))""")
            params.extend([keyword] * 3)
        sql = ("SELECT seq,at,sender,recipient,state,body,archived FROM message WHERE " +
               " AND ".join(where) + " ORDER BY seq DESC LIMIT 31")
        rows = [dict(r) for r in db.execute(sql, params)]
        if admin:
            for row in rows:
                if not row["recipient"] and not row["archived"]:
                    task = db.execute("""SELECT id,number,state FROM work_item WHERE source=
                                      (SELECT id FROM message WHERE seq=?)""", (row["seq"],)).fetchone()
                    row["work"] = dict(task) if task else None
        return {"project": self.project, "synced": room["synced"], "fresh": fresh, "me": me,
                "owner": self.owner, "members": members, "messages": rows[:30], "more": len(rows) > 30}

    def handle(self, action, data, bearer="", session=""):
        now = int(time.time())
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            room = db.execute("SELECT * FROM room").fetchone()
            if room:
                check(room["owner"] == self.owner and room["project"] == self.project
                      and room["id"].startswith(self.prefix), 403, "群配置不匹配")
            if action == "connect":
                return work.connect(db, room, data, bearer), None
            if action == "device":
                return work.device(db, self.owner, data, bearer, hmac.compare_digest(digest(bearer), self.key),
                                   room, now), None
            if action in ("sync", "open", "membership"):
                check(hmac.compare_digest(digest(bearer), self.key), 401, "设备未授权")
                if action in ("sync", "membership"):
                    return self.sync(db, data, now, membership=action == "membership"), None
                fields(data, "room")
                check(room and data["room"] == room["id"], 403, "请等待本群同步完成")
                return {"ticket": issue(db, self.owner, "ticket", 60)}, None
            if action == "login":
                fields(data, "ticket")
                check(matches(data["ticket"], "[a-zA-Z0-9_-]{43}"))
                row = db.execute("""DELETE FROM access WHERE digest=? AND kind='ticket'
                                    AND expires>? RETURNING device""",
                                 (digest(data["ticket"]), now)).fetchone()
                check(row, 401, "链接已使用或已过期，请重新获取")
                me = row["device"]
                return {"ok": True}, issue(db, me, "session", 7 * DAY)
            row = db.execute("""SELECT device FROM access WHERE digest=? AND kind='session'
                                AND expires>?""", (digest(session), now)).fetchone()
            check(row, 401, "请重新登录")
            me = row["device"]
            if action == "work":
                return work.run(db, self.owner, me, data, me == self.owner, now), None
            if action == "logout":
                db.execute("DELETE FROM access WHERE digest=?", (digest(session),))
                return {"ok": True}, ""
            if action == "query":
                return self.query(db, data, now, me), None
            check(me == self.owner, 403, "仅群主可操作")
            if action == "registration":
                return work.registration(db, data, me), None
            if action == "archive":
                fields(data, "seq", "archived")
                check(type(data["seq"]) is int and 0 < data["seq"] < 2**53)
                check(type(data["archived"]) is bool)
                check(db.execute("UPDATE message SET archived=? WHERE seq=?",
                                 (data["archived"], data["seq"])).rowcount, 404, "消息不存在")
                return {"ok": True}, None
            check(action in ("invite", "revoke", "note"), 404, "路径不存在")
            fields(data, "device", *(["note"] if action == "note" else []))
            device = data["device"]
            check(matches(device, "[A-F0-9]{8}") and device != self.owner)
            check(db.execute("SELECT 1 FROM member WHERE device=?", (device,)).fetchone(), 404, "成员不存在")
            if action == "invite":
                return {"ticket": issue(db, device, "ticket", 600)}, None
            if action == "revoke":
                db.execute("DELETE FROM access WHERE device=? AND kind IN ('session','ticket')", (device,))
            else:
                check(isinstance(data["note"], str) and len(data["note"]) <= 60)
                db.execute("UPDATE member SET note=? WHERE device=?", (data["note"].strip(), device))
            return {"ok": True}, None


class Handler(BaseHTTPRequestHandler):
    server_version = "Tandem"
    sys_version = ""

    def log_message(self, fmt, *args):
        # 不记录路径参数、登录链接、请求头或消息内容。
        pass

    def reply(self, status, data, mime="application/json", cookie=None):
        if not isinstance(data, bytes):
            data = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; "
                         "object-src 'none'; form-action 'none'")
        if cookie is not None:
            self.send_header("Set-Cookie", f"{COOKIE}={cookie}; Path={BASE}; Secure; HttpOnly; "
                             f"SameSite=Strict; Max-Age={7 * DAY if cookie else 0}")
        self.end_headers()
        self.wfile.write(data)

    def stream(self):
        # SSE 仅通知刷新。每个心跳重新查会话，详情仍走完整鉴权。
        cookies = SimpleCookie(self.headers.get("Cookie", ""))
        token = cookies[COOKIE].value if COOKIE in cookies else ''
        if not self.server.streams.acquire(False):
            self.reply(429, {"error": "订阅繁忙"})
            return
        try:
            last = None
            for _ in range(100):
                with closing(self.server.archive.connect()) as db:
                    if not db.execute("SELECT 1 FROM access WHERE kind='session' AND digest=? AND expires>?",
                                      (digest(token), int(time.time()))).fetchone():
                        if last is None:
                            self.reply(401, {"error": "请重新登录"})
                        return
                    stamp = db.execute("""SELECT coalesce(max(w.rev),0) FROM work_item w
                              WHERE w.hidden=0 OR (SELECT device FROM access WHERE digest=?)=?""",
                                       (digest(token), self.server.archive.owner)).fetchone()[0]
                if last is None:
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/event-stream')
                    self.send_header('Cache-Control', 'no-store')
                    self.send_header('X-Accel-Buffering', 'no')
                    self.end_headers()
                self.wfile.write(b'data: refresh\n\n' if last != stamp else b': alive\n\n')
                self.wfile.flush()
                last = stamp
                time.sleep(3)
        except (OSError, sqlite3.Error):
            pass
        finally:
            self.server.streams.release()

    def desktop_update(self, name):
        # 下载凭据独立于群主、群成员和网页登录身份。发布走 SSH，HTTP 入口只读。
        folder = Path(self.server.archive.path).parent / "desktop"
        auth = self.headers.get("Authorization", "")
        if not matches(auth, r"Bearer [0-9a-f]{64}"):
            self.reply(401, {"error": "需要客户端凭据"})
            return
        try:
            expected = (folder / "read.sha256").read_text("ascii").strip()
            if not hmac.compare_digest(expected, digest(auth[7:])):
                self.reply(401, {"error": "客户端凭据无效"})
                return
            metadata = name == "latest.json"
            if not metadata and not matches(name, r"[0-9a-f]{64}\.gz"):
                self.reply(404, {"error": "更新文件不存在"})
                return
            path = folder / name
            if path.is_symlink() or not path.is_file():
                raise FileNotFoundError()
            with path.open("rb") as stream:
                length = os.fstat(stream.fileno()).st_size
                if not 0 < length <= (16384 if metadata else 16 * 1024 * 1024):
                    raise ValueError()
                self.send_response(200)
                self.send_header("Content-Type", "application/json" if metadata else "application/octet-stream")
                self.send_header("Cache-Control", "private, no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Length", str(length))
                self.end_headers()
                shutil.copyfileobj(stream, self.wfile, 65536)
        except (FileNotFoundError, ValueError):
            self.reply(404, {"error": "更新文件不存在"})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return

    def do_GET(self):
        files = {"": ("index.html", "text/html"), "app.js": ("app.js", "text/javascript"),
                 "app.css": ("app.css", "text/css"), "work.js": ("work.js", "text/javascript"),
                 "work.css": ("work.css", "text/css")}
        if self.path == BASE + "health":
            self.reply(200, {"ok": True})
        elif self.path.startswith(BASE + "desktop/"):
            self.desktop_update(self.path[len(BASE + "desktop/"):])
        elif self.path == BASE + "events":
            self.stream()
        elif self.path.startswith(BASE) and self.path[len(BASE):] in files:
            name, mime = files[self.path[len(BASE):]]
            self.reply(200, (WEB / name).read_bytes(), mime)
        else:
            self.reply(404, {"error": "路径不存在"})

    def do_POST(self):
        try:
            check(self.path.startswith(BASE + "api/"), 404, "路径不存在")
            action = self.path[len(BASE + "api/"):]
            check(self.headers.get_content_type() == "application/json", 415, "仅支持 JSON")
            size = int(self.headers.get("Content-Length", "0"))
            check(0 < size <= 192 * 1024, 413, "请求过大")
            bearer = ""
            if action in ("sync", "open", "membership", "device", "connect"):
                auth = self.headers.get("Authorization", "")
                check(auth.startswith("Bearer "), 401, "设备未授权")
                bearer = auth[7:]
            else:
                check(self.headers.get("Origin") == self.server.origin, 403, "来源不符")
            cookies = SimpleCookie(self.headers.get("Cookie", ""))
            session = cookies[COOKIE].value if COOKIE in cookies else ""
            data = json.loads(self.rfile.read(size).decode())
            check(type(data) is dict)
            response, cookie = self.server.archive.handle(action, data, bearer, session)
            self.reply(200, response, cookie=cookie)
        except Problem as error:
            self.reply(error.status, {"error": str(error)})
        except (ValueError, RecursionError, sqlite3.IntegrityError):
            self.reply(400, {"error": "请求格式不正确"})
        except sqlite3.Error:
            self.reply(503, {"error": "存储暂时不可用"})


class Server(ThreadingHTTPServer):
    def __init__(self, archive, origin, port):
        self.streams = threading.BoundedSemaphore(4)
        self.archive = archive
        self.origin = origin
        self.next_cleanup = time.monotonic() + 3600
        super().__init__(("127.0.0.1", port), Handler)

    def get_request(self):
        sock, address = super().get_request()
        sock.settimeout(8)
        return sock, address

    def service_actions(self):
        if time.monotonic() >= self.next_cleanup:
            self.archive.cleanup()
            self.next_cleanup = time.monotonic() + 3600


if __name__ == "__main__":
    os.umask(0o077)
    archive = Archive(Path(os.environ["STATE_DIRECTORY"]) / "archive.sqlite", os.environ)
    with Server(archive, os.environ["TANDEM_ORIGIN"], int(os.getenv("TANDEM_PORT", "9466"))) as server:
        server.serve_forever(poll_interval=5)
