"""临时 A2A 1.0 合成对端。python3 -I agent-public-a2a-peer.py < 仅当前用户可读的配置文件。

JSON 字段 endpoint（公网 HTTPS 的 /可选前缀/rpc）、token（32 至 256 位专用 base64url）、
port（本机端口）。同时提供 cert 和 key 的绝对路径时在 IPv4 上提供 TLS，否则仅绑定
127.0.0.1 供本机 TLS 反代使用。loopback 为 true 时 TLS 也仅监听回环。
反代保留外部 Host、原路径并关闭敏感日志。
不调用任何外部服务。仅支持规定的计算用例，最多运行 30 分钟，无持久任务或管理接口。
"""
import hmac
import json
import os
import re
import ssl
import stat
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import TCPServer
from urllib.parse import urlsplit
from uuid import uuid4


def require(condition):
    if not condition:
        raise ValueError()


def log(operation, status):
    print(json.dumps({"operation": operation, "status": status}), flush=True)


def config():
    info = os.fstat(0)
    require(len(sys.argv) == 1 and stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid())
    require(info.st_nlink == 1 and not info.st_mode & 0o077 and 0 < info.st_size <= 8192)
    value = json.loads(sys.stdin.buffer.read(8193))
    require(type(value.get("loopback", False)) is bool)
    require(set(value) - {"loopback"} in ({"endpoint", "token", "port"}, {"endpoint", "token", "port", "cert", "key"}))
    require(re.fullmatch(r"[a-zA-Z0-9_-]{32,256}", value["token"]))
    require(type(value["port"]) is int and 0 <= value["port"] <= 65535)
    endpoint = urlsplit(value["endpoint"])
    require(endpoint.scheme == "https" and endpoint.netloc == endpoint.hostname)
    require(re.fullmatch(r"[a-z0-9.-]+\.[a-z0-9-]+", endpoint.hostname))
    require(re.fullmatch(r"(?:/[a-zA-Z0-9_-]+)*/rpc", endpoint.path))
    require(value["endpoint"] == "https://" + endpoint.hostname + endpoint.path)
    require(value["token"] not in value["endpoint"])
    return value, endpoint


def message(text, context):
    return {"role": "ROLE_AGENT", "messageId": str(uuid4()), "contextId": context,
            "parts": [{"text": text, "mediaType": "text/plain"}]}


def complete(task, answer):
    task["status"] = {"state": "TASK_STATE_COMPLETED"}
    task["artifacts"] = [{"artifactId": str(uuid4()), "parts": [{"text": answer}]}]
    return task


def dispatch(method, params):
    require(params["tenant"] == "math")
    if method == "SendMessage":
        item = params["message"]
        require(set(item) <= {"messageId", "contextId", "taskId", "role", "parts"})
        require(item["role"] == "ROLE_USER" and len(item["parts"]) == 1)
        require(set(item["parts"][0]) == {"text"})
        require(params["configuration"] == {
            "historyLength": 0, "returnImmediately": True, "acceptedOutputModes": ["text/plain"]})
        text = item["parts"][0]["text"]
        if text == "22":
            task = tasks[item["taskId"]]
            require(item["contextId"] == task["contextId"])
            require(task["status"]["state"] == "TASK_STATE_INPUT_REQUIRED")
            return {"task": complete(task, "42")}
        require("taskId" not in item and "contextId" not in item)
        context = str(uuid4())
        if text in ("直接 12 30", "直接 12 32"):
            return {"message": message("42" if text.endswith("30") else "44", context)}
        require(len(tasks) < 64 and text in ("异步 12 31", "20 加多少"))
        status = {"state": "TASK_STATE_SUBMITTED"}
        if text == "20 加多少":
            status = {"state": "TASK_STATE_INPUT_REQUIRED", "message": message("请补充第二个数", context)}
        task = {"id": str(uuid4()), "contextId": context, "status": status}
        tasks[task["id"]] = task
        return {"task": task}
    task = tasks[params["id"]]
    state = task["status"]["state"]
    if method == "CancelTask":
        require(state == "TASK_STATE_INPUT_REQUIRED")
        task["status"] = {"state": "TASK_STATE_CANCELED"}
    else:
        require(method == "GetTask" and params["historyLength"] == 0)
        if state == "TASK_STATE_SUBMITTED":
            task["status"] = {"state": "TASK_STATE_WORKING"}
        elif state == "TASK_STATE_WORKING":
            complete(task, "43")
    return task


class Server(HTTPServer):
    def server_bind(self):
        # 避免 HTTPServer 默认反向解析本机名。
        TCPServer.server_bind(self)

    def get_request(self):
        sock, address = super().get_request()
        sock.settimeout(6)
        if tls:
            sock = tls.wrap_socket(sock, server_side=True)
        return sock, address

    def handle_error(self, request, client_address):
        log("request", "failed")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_error(self, code, *args, **kwargs):
        self.respond({}, code)

    def respond(self, data, code=200):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response_only(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def host_ok(self):
        hosts = self.headers.get_all("Host", [])
        return len(hosts) == 1 and hosts[0].lower() in (url.hostname, url.hostname + ":443")

    def do_GET(self):
        if not self.host_ok() or self.path != card_path or "Authorization" in self.headers:
            return self.respond({}, 404)
        log("card", 200)
        self.respond(card)

    def do_POST(self):
        if not self.host_ok() or self.path != url.path:
            return self.respond({}, 404)
        auth = self.headers.get_all("Authorization", [])
        if len(auth) != 1 or not hmac.compare_digest(auth[0].encode(), bearer):
            log("authentication", 401)
            return self.respond({}, 401)
        try:
            require(self.headers.get_all("A2A-Version") == ["1.0"])
            require(self.headers.get_content_type() == "application/json")
            require("Transfer-Encoding" not in self.headers and len(self.headers.get_all("Content-Length", [])) == 1)
            size = int(self.headers["Content-Length"])
            require(0 < size <= 8192)
            rpc = json.loads(self.rfile.read(size))
            require(rpc["jsonrpc"] == "2.0" and type(rpc["id"]) in (str, int))
            method = rpc["method"]
            require(method in ("SendMessage", "GetTask", "CancelTask"))
            result = dispatch(method, rpc["params"])
        except Exception:
            log("protocol", 400)
            return self.respond({}, 400)
        log(method, result.get("task", result).get("status", {}).get("state", "message"))
        self.respond({"jsonrpc": "2.0", "id": rpc["id"], "result": result})


try:
    settings, url = config()
    bearer = ("Bearer " + settings["token"]).encode()
    card_path = url.path[:-4] + "/.well-known/agent-card.json"
    card = {
        "name": "CoWork test calculator", "description": "Synthetic addition", "version": "1.0",
        "supportedInterfaces": [{"url": settings["endpoint"], "protocolBinding": "JSONRPC",
                                 "protocolVersion": "1.0", "tenant": "math"}],
        "capabilities": {},
        "securitySchemes": {"auth": {"httpAuthSecurityScheme": {"scheme": "bearer"}}},
        "securityRequirements": [{"schemes": {"auth": {}}}],
        "defaultInputModes": ["text/plain"], "defaultOutputModes": ["text/plain"],
        "skills": [{"id": "sum", "name": "Addition", "description": "Synthetic addition", "tags": ["math"]}],
    }
    tasks = {}
    tls = None
    if "cert" in settings:
        require(os.path.isabs(settings["cert"]) and os.path.isabs(settings["key"]))
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(settings["cert"], settings["key"])
    host = "0.0.0.0" if tls and not settings.get("loopback") else "127.0.0.1"
    with Server((host, settings["port"]), Handler) as server:
        server.timeout = 1
        print(json.dumps({"ready": True, "tls": bool(tls), "port": server.server_address[1]}), flush=True)
        end = time.monotonic() + 1800
        while time.monotonic() < end:
            server.handle_request()
except KeyboardInterrupt:
    pass
except Exception:
    log("startup", "failed")
    sys.exit(1)
