"""Exercises the shipped runner and graph using the installed SDK and no credentials."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

assets = Path(__file__).resolve().parents[2] / "src/runtimes/deepagents/assets"
requests = []


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        requests.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
        message = {"role": "assistant", "content": "ok"}
        if len(requests) == 1 and delegate:
            message.update(content=None, tool_calls=[{
                "id": "call_delegate", "type": "function",
                "function": {"name": "task", "arguments": json.dumps({
                    "description": "reply ok", "subagent_type": "general-purpose"
                })},
            }])
        body = json.dumps({
            "id": "chatcmpl-test", "object": "chat.completion", "created": 1, "model": "test",
            "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}],
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def make_skill(path):
    path.mkdir(parents=True)
    (path / "SKILL.md").write_text(f"---\nname: {path.name}\ndescription: fixture {path.name}\n---\nTest.\n")
    return str(path)


with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    root = Path(directory)
    shutil.copyfile(assets / "default/agent.py", root / "agent.py")
    make_skill(root / "skills" / "selected")
    single = make_skill(root / "task" / "single")
    make_skill(root / "others" / "another")

    def run(*, delegate_agent=False, **policy):
        global delegate
        delegate = delegate_agent
        requests.clear()
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(assets / "runner.py"), "--graph-dir", str(root), "--factory-module", "agent.py"],
            input=json.dumps({"prompt": "go", "skillsDirectories": [single, str(root / "others")],
                              "reasoningEffort": "low", "toolPolicy": policy}),
            env={**{k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ},
                 "OPENAI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1",
                 "OPENAI_API_KEY": "fixture", "AGENT_MODEL_NAME": "test", "HOME": directory},
            capture_output=True, cwd=root, text=True, timeout=40,
        )
        assert result.returncode == 0, result.stdout[-500:] + result.stderr[-500:]
        assert len(requests) == (3 if delegate else 1), len(requests)
        req = requests[0]
        if delegate:
            child = requests[1]
            names = {t["function"]["name"] for t in child.get("tools", [])}
            assert "task" not in names and "read_file" in names, names
            assert child.get("reasoning_effort") == "low"
            assert "fixture single" in str(child["messages"])
        names = {t["function"]["name"] for t in req.get("tools", [])}
        print(policy, names,req.get("reasoning_effort"))
        assert req["reasoning_effort"] == "low"
        for skill in ("selected", "single", "another"):
            assert (f"fixture {skill}" in str(req["messages"])) == (policy.get("skills") != "disabled"), skill
        return names

    baseline = run(delegate_agent=True)
    assert {"read_file", "task"} <= baseline
    assert run(subagent="disabled") == baseline - {"task"}
    assert not run(tools="none")
    assert not run(tools="none", subagent="disabled", skills="disabled")
    server.shutdown()
