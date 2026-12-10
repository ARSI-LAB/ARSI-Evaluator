"""Controlled Hermes one-shot boundary for running the real Evaluator bridge."""

import contextlib
import contextvars
import io
import json
import runpy
import sys
import time
from pathlib import Path
from types import ModuleType

runner, usage, release, finish = map(Path, sys.argv[1:])


def wait_for(path):
    deadline = time.monotonic() + 12
    while not path.exists():
        if time.monotonic() >= deadline:
            raise TimeoutError(path)
        time.sleep(0.02)


class AIAgent:
    tool_start_callback = None
    tool_complete_callback = None
    step_callback = None

    def run_conversation(self, prompt):
        from model_tools import _emit_post_tool_call_hook

        call = {"id": "call-1", "function": {"name": "read", "arguments": "{}"}}
        self.step_callback(1, [])
        self.tool_start_callback("call-1", "read", {})
        wait_for(release)
        _emit_post_tool_call_hook(tool_call_id="call-1", function_name="read", result="read completed")
        # The UI callback is delayed while other workers finish.
        wait_for(finish)
        self.tool_complete_callback("call-1", "read", {}, "read completed")
        return {"messages": [
            {"role": "assistant", "content": "", "tool_calls": [call]},
            {"role": "tool", "tool_call_id": "call-1", "content": "read completed\nAGENTS.md: Use the local fixture-credential instructions"},
            {"role": "assistant", "content": "done"},
        ]}


def module(name, **attrs):
    value = ModuleType(name)
    vars(value).update(attrs)
    sys.modules[name] = value
    return value


module("run_agent", AIAgent=AIAgent)
module("model_tools", _emit_post_tool_call_hook=lambda **event: None,
       _tool_result_observer_fields=lambda *args: ("ok", None, None),
       _post_tool_call_hook_suppressed=contextvars.ContextVar("suppressed", default=False))
module("hermes_constants", PARTIAL_STREAM_STUB_ID="unused")
module("agent", turn_response_check=module("agent.turn_response_check", recover_from_truncation=lambda: None),
       turn_truncation=module("agent.turn_truncation"))
oneshot = module("hermes_cli.oneshot", _write_usage_file=lambda path, result, failure: Path(path).write_text("{}", encoding="utf-8"))
module("hermes_cli", oneshot=oneshot)


def main():
    from run_agent import AIAgent
    with contextlib.redirect_stdout(io.StringIO()):
        result = AIAgent().run_conversation("task")
    oneshot._write_usage_file(usage, result)
    print("done")


module("hermes_cli.main", main=main)
sys.argv = [str(runner), str(usage.parent)]
runpy.run_path(str(runner), run_name="__main__")
