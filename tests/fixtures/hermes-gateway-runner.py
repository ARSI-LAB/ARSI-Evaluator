"""Native boundaries used by the gateway-backed Hermes one-shot runner."""

import asyncio
import contextlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

sys.dont_write_bytecode = True
entry, target, scenario = sys.argv[1:]
home = Path(target).parent
sys.path.insert(0, str(Path(entry).parent))
import runner

(home / "hermes_cli").mkdir()
(home / "hermes_cli" / "gateway_chat_startup.py").touch()
os.environ.update(HERMES_HOME=str(home), ARSI_EVALUATOR_API_KEY="provider-secret",
                  EVALUATOR_HERMES_ENDPOINT="https://model.invalid/v1", EVALUATOR_HERMES_LIVE_EVENT_ID="live")


def module(name, **attrs):
    value = ModuleType(name)
    vars(value).update(attrs)
    sys.modules[name] = value
    return value


class Child:
    stopped = killed = False

    def poll(self):
        return None

    def terminate(self):
        self.stopped = True

    def wait(self, timeout):
        if scenario == "cancel" and not self.killed:
            raise subprocess.TimeoutExpired("gateway", timeout)

    def kill(self):
        self.killed = True


class View:
    def _tool_start(self, admission, payload):
        pass

    def _tool_complete(self, admission, payload):
        pass


class Client:
    async def rpc(self, method, **params):
        return params


async def stage(parts):
    assert parts[1]["image_url"]["url"] == "data:image/png;base64,eA=="
    return parts[0]["text"], [{"path": "staged"}]


def transcript(session, request):
    assert session == "selected" and request.include_lineage
    if scenario == "unavailable":
        raise OSError("private store provider-secret")
    call = {"id": "read-1", "function": {"name": "read", "arguments": "{}"}}
    answer = "answer" if scenario == "media" else "answer provider-secret relay-secret"
    for row in [{"role": "assistant", "tool_calls": [call]},
                {"role": "tool", "tool_call_id": "read-1", "content": "done"},
                {"role": "assistant", "content": answer, "extra": "unused"}]:
        yield SimpleNamespace(as_wire_row=lambda row=row: row)


def usage(path, result, failure):
    Path(path).write_text(json.dumps({"input_tokens": 7, "output_tokens": 3, "total_tokens": 10}), encoding="utf-8")


child = Child()
module("agent", turn_response_check=SimpleNamespace(recover_from_truncation=None), turn_truncation=None)
module("hermes_constants", PARTIAL_STREAM_STUB_ID="unused")
module("hermes_cli.gateway_client", GatewayClient=Client)
module("hermes_cli.gateway_chat_view", GatewayChatView=View)
module("acp_adapter.gateway_media", stage_user_content=stage)
module("persistence.conversation.messages", TranscriptRead=SimpleNamespace, TranscriptView=SimpleNamespace(DISPLAY="display"))
module("persistence_assembly", open_persistence_reader=lambda path: contextlib.nullcontext(
    SimpleNamespace(messages=SimpleNamespace(read_transcript=transcript))))
oneshot = module("hermes_cli.oneshot", _write_usage_file=usage)
startup = module("hermes_cli.gateway_chat_startup")
owner = module("hermes_cli.gateway_runtime_start", spawn_unmanaged_gateway=lambda *args, **kwargs: child)
module("hermes_cli", oneshot=oneshot, gateway_chat_startup=startup, gateway_runtime_start=owner)
finished = []
relay = {"token": "relay-secret", "endpoint": "http://127.0.0.1:1/v1", "finish": lambda: finished.append(True)}


def launch(args):
    assert all("secret" not in flag for flag in sys.argv)
    if scenario == "direct":
        assert args.base_url == "https://model.invalid/v1" and args.api_key == "provider-secret"
    else:
        assert args.base_url == relay["endpoint"] and args.api_key == os.environ["ARSI_EVALUATOR_API_KEY"] == "relay-secret"
    owner.spawn_unmanaged_gateway(home, sessions_only=True)
    if scenario == "cancel":
        raise KeyboardInterrupt()
    if scenario == "media":
        client = Client()
        assert asyncio.run(client.rpc("prompt.submit", text="one"))["attachments"] == [{"path": "staged"}]
        assert "attachments" not in asyncio.run(client.rpc("prompt.submit", text="two"))
    view = View()
    call = {"tool_call_id": "read-1", "tool_name": "read", "args": {}}
    for _ in range(2):
        view._tool_start(None, call)
        view._tool_complete(None, {**call, "result": "done"})
    oneshot._write_usage_file(target, {"session_id": "selected"})
    print("answer")


startup.launch_gateway_chat = launch
module("hermes_cli.main", main=lambda: startup.launch_gateway_chat(SimpleNamespace()))
sys.argv = [entry, str(home), "-z", "task"]
if scenario != "direct":
    def model_relay(endpoint, key):
        assert endpoint == "https://model.invalid/v1" and key == "provider-secret"
        return contextlib.nullcontext(relay)

    module("model_usage", model_relay=model_relay)
    os.environ["EVALUATOR_RELAY_NODE"] = "fixture"
    del os.environ["ARSI_EVALUATOR_API_KEY"]
    media = [{"mediaType": "image/png", "data": "eA=="}] if scenario == "media" else []
    sys.stdin = io.StringIO(json.dumps({"apiKey": "provider-secret", "media": media}))
try:
    runner.run()
except KeyboardInterrupt:
    assert scenario == "cancel" and child.killed
    print("cancelled")
assert child.stopped
assert len(finished) == (0 if scenario in ("cancel", "direct") else 1)
