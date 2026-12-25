"""Drive the staged Python entry points with controlled upstream agent classes."""

import concurrent.futures
import contextvars
import io
import json
import os
import runpy
import sys
from pathlib import Path
from types import ModuleType
from urllib.request import Request, urlopen


def module(name, **attributes):
    value = ModuleType(name)
    vars(value).update(attributes)
    sys.modules[name] = value
    return value


def query(endpoint, key, index):
    assert endpoint != origin and key != "upstream"
    request = Request(endpoint + "/chat/completions", json.dumps({"n": index}).encode(),
                      headers={"Content-Type": "application/json", "Authorization": "Bearer " + key})
    with urlopen(request, timeout=8) as response:
        assert json.load(response)["usage"]["completion_tokens"] == index * 10


def delegate(endpoint, key):
    query(endpoint, key, 1)
    with concurrent.futures.ThreadPoolExecutor() as pool:
        children = [pool.submit(query, endpoint, key, i) for i in (2, 3)]
        for child in children:
            child.result()


name, runner, origin = sys.argv[1:]
sys.path.insert(0, str(Path(runner).parent))
sys.argv = [runner, str(Path(runner).parent)]
if name == "jiuwenswarm":
    def main():
        delegate(os.environ["API_BASE"], os.environ["API_KEY"])

    os.environ.update(API_BASE=origin, API_KEY="upstream")
    sys.stdin = io.StringIO("{}")
    module("tool_policy", install_task_resources=lambda *_: None)
    module("jiuwenswarm.channels.process_cli", app=object())
    module("jiuwenswarm.channels.process_cli.main", main=main)
else:
    class Agent:
        def __init__(self, *, base_url, api_key):
            delegate(base_url, api_key)

    def main():
        from run_agent import AIAgent
        assert os.environ["OPENAI_BASE_URL"] != origin
        assert os.environ["OPENAI_API_KEY"] == os.environ["ARSI_EVALUATOR_API_KEY"] != "upstream"
        AIAgent(base_url=os.environ["OPENAI_BASE_URL"], api_key=os.environ["ARSI_EVALUATOR_API_KEY"])
        sys.modules["hermes_cli.oneshot"]._write_usage_file(None, {})
        os._exit(0)

    os.environ.update(EVALUATOR_HERMES_ENDPOINT=origin, EVALUATOR_HERMES_LIVE_EVENT_ID="fixture")
    sys.stdin = io.StringIO(json.dumps({"apiKey": "upstream", "media": []}))
    module("run_agent", AIAgent=Agent)
    module("model_tools", _emit_post_tool_call_hook=lambda **kwargs: None,
           _post_tool_call_hook_suppressed=contextvars.ContextVar("suppressed", default=False))
    module("hermes_constants", PARTIAL_STREAM_STUB_ID="unused")
    module("agent", turn_response_check=module("agent.turn_response_check", recover_from_truncation=lambda: None),
           turn_truncation=module("agent.turn_truncation"))
    module("hermes_cli", oneshot=module("hermes_cli.oneshot", _write_usage_file=lambda *_: None))
    module("hermes_cli.main", main=main)

runpy.run_path(runner, run_name="__main__")
