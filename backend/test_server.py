import json
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from server import Archive, Problem, digest

OWNER, PEER = "0000000A", "0000000B"
KEY = "a" * 64
ROOM = "c" * 32
CONFIG = {"TANDEM_DIGEST": digest(KEY), "TANDEM_OWNER": OWNER,
          "TANDEM_ROOM": ROOM[:8], "TANDEM_PROJECT": "orders-demo"}
MEMBERS = [{"device": d, "name": n, "online": True, "reachable": True}
           for d, n in [(OWNER, "项目组"), (PEER, "同事")]]
QUERY = {"keyword": "", "before": 0, "filter": "all"}


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "test.sqlite"
        self.service = Archive(self.db, CONFIG)
        now = int(time.time()) * 1000
        self.group = dict(id="1"*32, at=now, sender=PEER, recipient=None,
                          state="received", body="检查订单是否超时")
        self.direct = dict(id="2"*32, at=now, sender=OWNER, recipient=PEER, state="sent")
        self.payload = dict(room=ROOM, members=MEMBERS, messages=[self.group, self.direct])
        self.sync()
        ticket = self.service.handle("open", {"room": ROOM}, KEY)[0]
        self.admin = self.service.handle("login", ticket)[1]

    def sync(self, **changes):
        self.service.handle("sync", {**self.payload, **changes}, KEY)

    def call(self, action, data, user=None):
        return self.service.handle(action, data, session=user or self.admin)[0]

    def test_scope_and_privacy(self):
        for update in [{"room": ROOM[:-1] + "d"}, {"members": MEMBERS[:1]},
                       {"messages": [{**self.direct, "body": "私信原文"}]},
                       {"messages": [{**self.direct, "result": "分析结果"}]},
                       {"messages": [{**self.direct, "sender": PEER}]},
                       {"messages": [{**self.group, "body": "替换原文"}]}]:
            with self.assertRaises(Problem):
                self.sync(**update)
        with self.assertRaises(Problem):
            self.service.handle("sync", self.payload, "wrong")
        self.sync(messages=[{**self.direct, "state": "delivered"}])
        self.service = Archive(self.db, CONFIG)
        rows = self.call("query", QUERY)["messages"]
        self.assertEqual(len(rows), 2)
        self.assertIsNone(rows[0]["body"])
        self.assertEqual(rows[0]["state"], "delivered")
        self.assertEqual(rows[1]["body"], self.group["body"])

    def test_invite_replay_permissions_revoke(self):
        who = {"device": PEER}
        self.call("note", {**who, "note": "私有备注"})
        ticket = self.call("invite", who)
        guest = self.service.handle("login", ticket)[1]
        with self.assertRaises(Problem):
            self.service.handle("login", ticket)
        data = self.call("query", QUERY, guest)
        self.assertEqual(len(data["messages"]), 1)
        self.assertNotIn("私有备注", json.dumps(data, ensure_ascii=False))
        for action, payload in [("note", {**who, "note":"x"}), ("revoke",who), ("invite", who),
                                ("archive", {"seq":1,"archived":True}),
                                ("query", {**QUERY, "filter":"direct"}),
                                ("query", {**QUERY, "filter":"archived"})]:
            with self.assertRaises(Problem):
                self.call(action, payload, guest)
        self.call("archive", {"seq":1, "archived":True})
        self.sync()
        self.assertFalse(self.call("query", QUERY, guest)["messages"])
        self.call("archive", {"seq":1, "archived":False})
        self.assertEqual(len(self.call("query", QUERY, guest)["messages"]), 1)
        self.call("revoke", who)
        with self.assertRaises(Problem):
            self.call("query", QUERY, guest)

    def test_filter_pagination_timeout_retention(self):
        for page in range(2):
            self.sync(messages=[{**self.group, "id":f"{page*16+n:032x}"} for n in range(16)])
        data = self.call("query", {**QUERY,"keyword":"订单"})
        self.assertTrue(data["more"])
        self.assertEqual(len(data["messages"]),30)
        tail = self.call("query", {**QUERY,"filter":"group","before":data["messages"][-1]["seq"]})
        self.assertEqual(len(tail["messages"]),3)
        ticket = self.call("invite", {"device":PEER})
        with patch("server.time.time", return_value=time.time()+610):
            self.assertFalse(self.call("query", QUERY)["fresh"])
            with self.assertRaises(Problem):
                self.service.handle("login", ticket)
        with patch("server.time.time", return_value=time.time()+31*86400):
            self.service.cleanup()
            with closing(self.service.connect()) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM message").fetchone()[0],0)
                self.assertEqual(db.execute("SELECT count(*) FROM access").fetchone()[0],0)


if __name__ == "__main__":
    unittest.main()
