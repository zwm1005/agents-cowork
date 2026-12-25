"""独立的 HTTPS 小型计算服务。只收本次测试发来的合成数据，不导入 CoWork。"""
import json
import ssl
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from importlib.metadata import version
from threading import Thread
from uuid import uuid4

config = json.loads(sys.stdin.readline())
if config["sdk"]:
    from a2a.types import a2a_pb2
    from google.protobuf.json_format import MessageToDict, ParseDict


def wire(model, value):
    if config["sdk"]:
        return MessageToDict(ParseDict(value, getattr(a2a_pb2, model)()))
    return value


card = {
    "name": "Independent Calculator",
    "description": "Add two numbers",
    "version": "1.0",
    "supportedInterfaces": [{
        "url": "https://calculator.example/rpc",
        "protocolBinding": "JSONRPC",
        "protocolVersion": "1.0",
        "tenant": "math",
    }],
    "capabilities": {},
    "securitySchemes": {"auth": {"httpAuthSecurityScheme": {"scheme": "bearer"}}},
    "securityRequirements": [{"schemes": {"auth": {}}}],
    "defaultInputModes": ["text/plain"],
    "defaultOutputModes": ["text/plain"],
    "skills": [{"id": "sum", "name": "求和", "description": "Addition", "tags": ["math"]}],
}
report = {"cards": 0, "calls": [], "unauthorized": 0, "violations": []}
tasks = {}
results = {}


def reply(text, context):
    return {
        "role": "ROLE_AGENT",
        "messageId": str(uuid4()),
        "contextId": context,
        "parts": [{"text": text, "mediaType": "text/plain"}],
    }


def calculate(text):
    _, left, right = text.split()
    return str(int(left) + int(right))


def dispatch(method, params):
    if method == "SendMessage":
        request = params["message"]
        text = request["parts"][0]["text"]
        if text == "收件后断线":
            return None
        if text.startswith("直接 "):
            return {"message": reply(calculate(text), str(uuid4()))}
        if "taskId" in request:
            task = tasks[request["taskId"]]
            assert request["contextId"] == task["contextId"]
            assert task["status"]["state"] == "TASK_STATE_INPUT_REQUIRED"
            task["status"] = {"state": "TASK_STATE_COMPLETED"}
            task["artifacts"] = [{"artifactId": str(uuid4()), "parts": [{"text": str(20 + int(text))}]}]
        else:
            task = {
                "id": str(uuid4()),
                "contextId": str(uuid4()),
                "status": {"state": "TASK_STATE_SUBMITTED"},
            }
            if text == "20 加多少":
                task["status"] = {
                    "state": "TASK_STATE_INPUT_REQUIRED",
                    "message": reply("请补充第二个数", task["contextId"]),
                }
            else:
                results[task["id"]] = calculate(text)
            tasks[task["id"]] = task
        return {"task": task}

    task = tasks[params["id"]]
    if method == "CancelTask":
        task["status"] = {"state": "TASK_STATE_CANCELED"}
        # 服务已取消，但应答在传输中丢失，需由 GetTask 核实。
        return None
    assert method == "GetTask"
    if task["status"]["state"] == "TASK_STATE_SUBMITTED":
        task["status"] = {"state": "TASK_STATE_WORKING"}
        return None
    if task["status"]["state"] == "TASK_STATE_WORKING":
        task["status"] = {"state": "TASK_STATE_COMPLETED"}
        answer = results.pop(task["id"])
        task["artifacts"] = [{"artifactId": str(uuid4()), "parts": [{"text": answer}]}]
    return task


class Server(HTTPServer):
    def handle_error(self, request, client_address):
        # 异常断开和主动注入的断线必须区分，避免断线用例误通过。
        report["violations"].append("handler")
        super().handle_error(request, client_address)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, value, code=200):
        data = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Set-Cookie", "sample=never-forward")
        self.end_headers()
        self.wfile.write(data)

    def headers_ok(self):
        if (self.headers.get("Host") != "calculator.example"
                or self.connection.sni != "calculator.example"
                or "Cookie" in self.headers or "Proxy-Authorization" in self.headers):
            report["violations"].append("host/sni/headers")

    def do_GET(self):
        self.headers_ok()
        if self.path != "/.well-known/agent-card.json" or "Authorization" in self.headers:
            report["violations"].append("discovery")
            return self.respond({}, 403)
        report["cards"] += 1
        self.respond(wire("AgentCard", card))

    def do_POST(self):
        self.headers_ok()
        if (self.path != "/rpc" or self.headers.get("A2A-Version") != "1.0"
                or self.headers.get_content_type() != "application/json"):
            report["violations"].append("endpoint/version/format")
            return self.respond({}, 400)
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if self.headers.get_all("Authorization") != ["Bearer " + config["token"]]:
            report["unauthorized"] += 1
            return self.respond({}, 401)
        rpc = json.loads(body)
        method, params = rpc["method"], rpc["params"]
        if rpc["jsonrpc"] != "2.0" or params.get("tenant") != "math":
            report["violations"].append("protocol/tenant")
            return self.respond({}, 400)
        report["calls"].append(method)
        if method == "SendMessage":
            msg = params["message"]
            assert set(msg) <= {"messageId", "contextId", "taskId", "role", "parts"}
            assert msg["role"] == "ROLE_USER" and len(msg["parts"]) == 1
            assert set(msg["parts"][0]) == {"text"}
            assert params["configuration"] == {
                "historyLength": 0,
                "returnImmediately": True,
                "acceptedOutputModes": ["text/plain"],
            }
        elif method == "GetTask":
            assert params["historyLength"] == 0
        result = dispatch(method, wire(method + "Request", params))
        if result is None:
            self.close_connection = True
            return
        model = "SendMessageResponse" if method == "SendMessage" else "Task"
        self.respond({"jsonrpc": "2.0", "id": rpc["id"], "result": wire(model, result)})


tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain("cert.pem", "key.pem")
tls.set_servername_callback(lambda sock, name, ctx: setattr(sock, "sni", name))
with Server(("127.0.0.1", 0), Handler) as server:
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    sdk = version("a2a-sdk") if config["sdk"] else None
    print(json.dumps({"port": server.server_port, "sdk": sdk}), flush=True)
    # 状态、故障注入等管理指令只在测试管道传递，不提供 HTTP 管理接口。
    for command in sys.stdin:
        if command.strip() == "move":
            card["supportedInterfaces"][0]["url"] = "https://calculator.example/new"
        elif command.strip() == "rotate":
            config["token"] = config.pop("replacement")
        print(json.dumps(report), flush=True)
    server.shutdown()
