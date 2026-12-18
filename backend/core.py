import hashlib
import re
import secrets
import time


class Problem(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def check(condition, status=400, message="请求格式不正确"):
    if not condition:
        raise Problem(status, message)


def fields(data, *names):
    check(type(data) is dict and data.keys() == set(names))


def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def issue(db, device, kind, lifetime):
    secret = secrets.token_urlsafe(32)
    expires = int(time.time()) + lifetime
    db.execute("DELETE FROM access WHERE device=? AND kind=?", (device, kind))
    db.execute("INSERT INTO access VALUES (?,?,?,?)", (digest(secret), device, kind, expires))
    return secret
