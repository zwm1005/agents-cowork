import secrets
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path

from server import Archive, Server, digest
from test_server import CONFIG, KEY


class DesktopUpdates(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.server = Server(Archive(root / "test.sqlite", CONFIG), "", 0)
        self.addCleanup(self.server.server_close)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.folder = root / "desktop"
        self.folder.mkdir()
        self.token = secrets.token_hex(32)
        self.blob = "7" * 64 + ".gz"
        (self.folder / "read.sha256").write_text(digest(self.token))
        (self.folder / "latest.json").write_bytes(b"{}")
        (self.folder / self.blob).write_bytes(b"update" * 30000)

    def fetch(self, path, status, key="", method="GET"):
        http = HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        try:
            http.request(method, "/tandem/desktop/" + path, headers={"Authorization": "Bearer " + key})
            result = http.getresponse()
            self.assertEqual(result.status, status)
            self.assertIn("no-store", result.getheader("Cache-Control"))
            return result.read()
        finally:
            http.close()

    def test_read_only_and_separate_from_group_tokens(self):
        for key in ("", KEY, "0" * 64, digest(self.token)):
            self.fetch("latest.json", 401, key)
            self.fetch(self.blob, 401, key)
        self.assertEqual(self.fetch("latest.json", 200, self.token), b"{}")
        self.assertEqual(self.fetch(self.blob, 200, self.token), b"update" * 30000)
        self.fetch("latest.json", 404, self.token, "POST")
        self.assertEqual(self.fetch("latest.json", 200, self.token), b"{}")

    def test_no_browsing_or_arbitrary_files(self):
        for path in ("", "../test.sqlite", "read.sha256", self.blob + "?foo", "A" * 64 + ".gz"):
            self.fetch(path, 404, self.token)
        (self.folder / self.blob).unlink()
        (self.folder / self.blob).symlink_to(self.folder / "read.sha256")
        self.fetch(self.blob, 404, self.token)
        (self.folder / "latest.json").write_bytes(b"x" * 16385)
        self.fetch("latest.json", 404, self.token)
