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
        if len(requests) <= len(workspace_calls):
            name, args = workspace_calls[len(requests) - 1]
            message.update(content=None, tool_calls=[{
                "id": f"workspace_{len(requests)}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }])
        elif len(requests) == 1 and delegate:
            message.update(content=None, tool_calls=[{
                "id": "call_delegate", "type": "function",
                "function": {"name": "task", "arguments": json.dumps({
                    "description": "reply ok", "subagent_type": "general-purpose"
                })},
            }])
        body = json.dumps({
            "id": "chatcmpl-test", "object": "chat.completion", "created": 1, "model": "test",
            "usage": {"prompt_tokens": 100 * len(requests), "completion_tokens": 10 * len(requests),
                      "total_tokens": 110 * len(requests), "prompt_tokens_details": {"cached_tokens": 30}},
            "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}],
        }).encode()
        self.send_response(500 if retry and len(requests) == 2 else 200)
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
    runtime = root / "runtime"
    runtime.mkdir()
    shutil.copyfile(assets / "runner.py", runtime / "runner.py")
    for name in ("model_usage.py", "python-relay.mjs", "model-relay.mjs"):
        shutil.copyfile(assets.parents[1] / "shared/assets" / name, runtime / name)
    shutil.copyfile(assets / "default/agent.py", root / "agent.py")
    make_skill(root / "skills" / "selected")
    single = make_skill(root / "task" / "single")
    make_skill(root / "others" / "another")

    def run(*, delegate_agent=False, retry_child=False, workspace=False, docker=False, **policy):
        global delegate, retry, workspace_calls
        workspace_calls = []
        if workspace:
            name = "docker.txt" if docker else "local.txt"
            path = str(root / name) if docker else "/" + name
            workspace_calls = [("write_file", {"file_path": path, "content": "workspace-content"})]
            if docker:
                workspace_calls.append(("execute", {"command":
                    'test -z "$OPENAI_API_KEY$OPENAI_BASE_URL$EVALUATOR_RELAY_NODE" && cat docker.txt > shell.txt'
                }))
        delegate = delegate_agent
        retry = retry_child
        requests.clear()
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(runtime / "runner.py"), "--graph-dir", str(root), "--factory-module", "agent.py"],
            input=json.dumps({"prompt": "go", "skillsDirectories": [single, str(root / "others")],
                              "reasoningEffort": "low", "toolPolicy": policy}),
            env={**{k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ},
                 "OPENAI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1",
                 "EVALUATOR_RELAY_NODE": shutil.which("node") or "node",
                 "EVALUATOR_DEEPAGENTS_DOCKER": "1" if docker else "0",
                 "OPENAI_API_KEY": "fixture", "AGENT_MODEL_NAME": "test", "HOME": directory},
            capture_output=True, cwd=root, text=True, timeout=40,
        )
        assert result.returncode == 0, result.stdout[-500:] + result.stderr[-500:]
        calls = 3 if delegate else 1 + len(workspace_calls)
        assert len(requests) == calls + int(retry), len(requests)
        # Count every actual HTTP attempt, including a failed child request
        # hidden inside one ChatOpenAI invocation. The SDK reuses its messages.
        if retry:
            assert requests[1]["messages"] == requests[2]["messages"]
        marker = "EVALUATOR_MODEL_USAGE "
        ledger = [json.loads(line[len(marker):]) for line in result.stderr.splitlines() if line.startswith(marker)]
        units = sum(range(1, len(requests) + 1))
        counts = {"inputTokens": 100 * units, "outputTokens": 10 * units, "totalTokens": 110 * units,
                  "cacheReadTokens": 30 * len(requests)}
        assert ledger == [{"requests": len(requests), "reported": len(requests),
                           "usage": {**counts, "modelUsage": {"test": counts}}}], ledger
        usage = [e for e in map(json.loads, result.stdout.splitlines()) if e["type"] == "evaluator.model_usage"]
        # Each terminal callback checkpoints cumulative usage. The graph
        # emits the final snapshot again, including any unreported runs.
        assert [e["reported"] for e in usage] == list(range(1, calls + 1)) + [calls]
        assert usage[-1]["requests"] == usage[-1]["reported"] == calls
        callback_units = units - (2 if retry else 0)
        assert usage[-1]["usage"] == {"inputTokens": 100 * callback_units, "outputTokens": 10 * callback_units,
                                      "cacheReadTokens": 30 * calls}
        assert usage[-1]["usage"] == usage[-2]["usage"]
        # Only parent messages appear on the graph trajectory. Child requests
        # and hidden SDK retries belong to the ledger, never the last reply.
        messages = [e["data"] for e in map(json.loads, result.stdout.splitlines())
                    if e.get("event") == "message" and e["data"]["role"] == "assistant"]
        expected_steps = [1, len(requests)] if delegate else range(1, calls + 1)
        assert [m["usage"]["inputTokens"] for m in messages] == [100 * n for n in expected_steps]
        assert [m["usage"]["outputTokens"] for m in messages] == [10 * n for n in expected_steps]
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
    assert run(delegate_agent=True, retry_child=True) == baseline
    assert {"read_file", "task"} <= baseline
    assert "execute" not in run(workspace=True)
    assert (root / "local.txt").read_text().strip() == "workspace-content"
    assert "execute" in run(workspace=True, docker=True)
    assert (root / "shell.txt").read_text().strip() == "workspace-content"
    assert not run(docker=True, tools="none")
    assert run(subagent="disabled") == baseline - {"task"}
    assert not run(tools="none")
    assert not run(tools="none", subagent="disabled", skills="disabled")
    server.shutdown()
