#!/usr/bin/env python3
"""arsi-evaluator deepagents runner: run one graph task headlessly.

Launched by the evaluator as ``<venv>/bin/python runner.py --graph-dir <graph> --factory-module <module>``
with the task prompt on stdin and cwd set to the task workspace. Emits the
evaluator harness event stream (same wire shape as the DSH 0.1.6-alpha.2
``--json`` protocol) on stdout, so the evaluator consumes both harnesses with
one stream consumer:

    session -> [system_prompt]* -> status turn_start
            -> (status step_start -> [text|tool_call|tool_result]*
                -> status step_end [usage])* per model round
            -> status turn_end -> final

Stdout fd 1 is redirected to stderr before the graph import: anything the
composition, plugins or tools print goes to stderr evidence, never into the
protocol stream. The declared factory receives the run policy and resources before graph construction.
"""

import argparse
import asyncio
import importlib.util
import inspect
import base64
import hashlib
import json
import os
import subprocess
import sys
import threading
import uuid
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path


def _serialize_content(content) -> str:
    if isinstance(content, str):
        return content
    return json.dumps(_media_evidence(content), ensure_ascii=False, default=str)


def _media_evidence(value):
    if isinstance(value, list):
        return [_media_evidence(item) for item in value]
    if isinstance(value, dict):
        return {key: _media_evidence(item) for key, item in value.items()}
    if isinstance(value, str) and value.startswith("data:") and ";base64," in value:
        header, encoded = value.split(";base64,", 1)
        data = base64.b64decode(encoded, validate=True)
        digest = hashlib.sha256(data).hexdigest()
        directory = Path(os.environ["EVALUATOR_MEDIA_OUTPUT"]) / "media"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / digest).write_bytes(data)
        return f"artifact:media/{digest} ({header[5:]})"
    return value


def _usage_record(usage_metadata) -> dict | None:
    if not isinstance(usage_metadata, dict):
        return None
    record: dict = {}
    input_tokens = usage_metadata.get("input_tokens")
    output_tokens = usage_metadata.get("output_tokens")
    if not isinstance(input_tokens, int) or not isinstance(output_tokens, int):
        return None
    record["inputTokens"] = input_tokens
    record["outputTokens"] = output_tokens
    total_tokens = usage_metadata.get("total_tokens")
    if isinstance(total_tokens, int):
        record["totalTokens"] = total_tokens
    details = usage_metadata.get("input_token_details")
    if isinstance(details, dict):
        cache_read = details.get("cache_read")
        if isinstance(cache_read, int):
            record["cacheReadTokens"] = cache_read
        cache_write = details.get("cache_write")
        if isinstance(cache_write, int):
            record["cacheWriteTokens"] = cache_write
    output_details = usage_metadata.get("output_token_details")
    if isinstance(output_details, dict) and isinstance(output_details.get("reasoning"), int):
        record["reasoningTokens"] = output_details["reasoning"]
    return record


class Emitter:
    """Line-buffered protocol writer holding the original stdout fd."""

    def __init__(self) -> None:
        self._stream = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
        self._lock = threading.Lock()
        os.dup2(2, 1)

    def emit(self, record: dict) -> None:
        line = json.dumps(_media_evidence(record), ensure_ascii=False, default=str) + "\n"
        with self._lock:
            self._stream.write(line)

    def trace(self, event: str, data: dict) -> None:
        self.emit({"type": "trajectory_event", "event": event, "at": datetime.now(timezone.utc).isoformat(), "data": data})

    def flush(self) -> None:
        self._stream.flush()


def _message_role(msg) -> str:
    return str(getattr(msg, "type", type(msg).__name__.lower()))


async def _run(graph_dir: Path, factory_module: str, emitter: Emitter, stack: ExitStack) -> int:
    request = json.loads(sys.stdin.read())
    task = request["prompt"]
    media = request.get("media", [])
    policy = request.get("toolPolicy", {})

    def check_tool(call):
        # A custom graph owns model binding. Catch observable policy violations
        # before dispatch via the recorder, or on replay if it omitted the hook.
        name = call.get("name")
        if name == "task" and policy.get("subagent") == "disabled":
            raise ValueError("DeepAgents attempted task with subagent disabled")
        if policy.get("tools") == "none":
            servers = request.get("mcpServers", []) if policy.get("mcp") != "disabled" else []
            if not any(str(name).startswith(server["name"] + "_") for server in servers):
                raise ValueError("DeepAgents attempted a non-MCP tool with tools set to none")
    if task.strip() == "":
        raise RuntimeError("the task prompt on stdin is empty")

    session_id = str(uuid.uuid4())
    cwd = os.getcwd()
    provider = os.environ.get("AGENT_MODEL_PROVIDER", "") or "deepagents-default"
    model_name = os.environ.get("AGENT_MODEL_NAME", "")
    emitter.emit({
        "type": "session",
        "sessionId": session_id,
        "cwd": cwd,
        "model": {"provider": provider, "name": model_name},
        "imageTools": ["view_image"] if request.get("imageTools") else [],
        "inputMediaTypes": [item["mediaType"] for item in media],
    })

    # The factory and its imports may live in a shared, content-addressed
    # resource snapshot. A .pyc there breaks the next validation and export.
    sys.dont_write_bytecode = True
    if str(graph_dir) not in sys.path:
        sys.path.insert(0, str(graph_dir))
    module_path = (graph_dir / factory_module).resolve()
    if not module_path.is_relative_to(graph_dir) or module_path.suffix != ".py":
        raise ValueError("DeepAgents factory module must be a Python file inside the graph")
    module_name = ".".join(module_path.relative_to(graph_dir).with_suffix("").parts)
    spec = importlib.util.spec_from_file_location(module_name, module_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Could not load DeepAgents factory at {module_path}")
    composition = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = composition
    spec.loader.exec_module(composition)

    # Bind before constructing ChatOpenAI. One LangChain run can issue several
    # billable HTTP requests when the SDK retries, including inside a delegate.
    if getattr(composition, "USE_MODEL_RELAY", False) and "EVALUATOR_RELAY_NODE" in os.environ and "OPENAI_BASE_URL" in os.environ:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from model_usage import model_relay

        service = stack.enter_context(model_relay(os.environ["OPENAI_BASE_URL"], os.environ.pop("OPENAI_API_KEY")))
        os.environ["OPENAI_BASE_URL"] = service["endpoint"]
        os.environ["OPENAI_API_KEY"] = service["token"]

    try:
        from langchain.agents.middleware import AgentMiddleware
    except ModuleNotFoundError:  # dependency-free fixture graphs
        class AgentMiddleware:  # type: no-redef
            pass

    class RecorderMiddleware(AgentMiddleware):
        """Project observed events as the graph runs, before retrieving final state."""

        def __init__(self) -> None:
            super().__init__()
            self.messages = set()
            self.calls = set()
            self.result_digests: dict[str, bytes] = {}
            self.active = False

        def model_start(self, request):
            self.active = True
            system_message = getattr(request, "system_message", None)
            if system_message is not None:
                emitter.trace("system_prompt", {"text": _serialize_content(system_message.content)})
            emitter.trace("status", {"phase": "model_start", "message": "Model call started"})

        @staticmethod
        def message_key(message):
            return getattr(message, "id", None) or id(message)

        def model_end(self, response):
            for message in getattr(response, "result", None) or []:
                if _message_role(message) != "ai":
                    continue
                content = _serialize_content(message.content)
                calls = getattr(message, "tool_calls", None) or []
                if content.strip() or calls:
                    # The graph later replays this message in step_end. Attach
                    # its own inclusive usage here, including tool-only turns.
                    data = {"role": "assistant", "content": content, "tool_calls": calls}
                    usage = _usage_record(getattr(message, "usage_metadata", None))
                    if usage is not None:
                        data["usage"] = usage
                    if getattr(message, "id", None):
                        data["id"] = message.id
                    emitter.trace("message", data)
                    self.messages.add(self.message_key(message))
            return response

        def wrap_model_call(self, request, handler):
            self.model_start(request)
            return self.model_end(handler(request))

        async def awrap_model_call(self, request, handler):
            self.model_start(request)
            return self.model_end(await handler(request))

        def tool_start(self, request):
            call = request.tool_call
            check_tool(call)
            call_id = call.get("id")
            if call_id:
                self.active = True
                emitter.trace("tool_call", {"callId": call_id, "tool": str(call.get("name", "")), "input": call.get("args", {})})
                self.calls.add(call_id)
            return call_id

        def tool_end(self, call_id, result):
            update = getattr(result, "update", None)
            if isinstance(update, list):
                update = dict(update)
            messages = update.get("messages", []) if isinstance(update, dict) else [result]
            if not isinstance(messages, (list, tuple)):
                messages = [messages]
            for message in messages:
                if call_id and getattr(message, "tool_call_id", None) == call_id:
                    status = "error" if getattr(message, "status", "success") == "error" else "completed"
                    self.tool_result(call_id, status, _serialize_content(message.content))
                    break
            return result

        def tool_result(self, call_id, status, result):
            if call_id:
                emitter.trace("tool_result", {"callId": call_id, "status": status, "result": result})
                self.result_digests[call_id] = hashlib.sha256(result.encode("utf-8")).digest()

        def wrap_tool_call(self, request, handler):
            call_id = self.tool_start(request)
            try:
                result = handler(request)
            except (Exception, asyncio.CancelledError) as error:
                self.tool_result(call_id, "error", str(error))
                raise
            return self.tool_end(call_id, result)

        async def awrap_tool_call(self, request, handler):
            call_id = self.tool_start(request)
            try:
                result = await handler(request)
            except (Exception, asyncio.CancelledError) as error:
                self.tool_result(call_id, "error", str(error))
                raise
            return self.tool_end(call_id, result)

    recorder = RecorderMiddleware()
    tools = []
    if request.get("imageTools"):
        from langchain.tools import tool, ToolRuntime
        from langchain_core.messages import HumanMessage, ToolMessage
        from langgraph.types import Command

        @tool
        def view_image(path: str, runtime: ToolRuntime) -> Command:
            """View a PNG, JPEG, or WebP image or screenshot in the public task workspace."""
            target = (Path.cwd() / path).resolve()
            if not target.is_relative_to(Path.cwd().resolve()):
                raise ValueError("image path must stay inside the task workspace")
            if not target.is_file() or not 0 < target.stat().st_size <= 50 * 1024 * 1024:
                raise ValueError("image must be a file of at most 50 MiB")
            data = target.read_bytes()
            mime = ("image/png" if data.startswith(b"\x89PNG\r\n\x1a\n") else
                    "image/jpeg" if data.startswith(b"\xff\xd8\xff") else
                    "image/webp" if data[:4] == b"RIFF" and data[8:12] == b"WEBP" else None)
            if mime is None:
                raise ValueError("unsupported or damaged image")
            uri = f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"
            # Chat Completions tool messages are textual. Keep its tool-call reply,
            # then send the image as a user message to the same target model.
            return Command(update={"messages": [
                ToolMessage(content=f"Image: {path}", tool_call_id=runtime.tool_call_id),
                HumanMessage(content=[{"type": "image_url", "image_url": {"url": uri}}]),
            ]})

        tools.append(view_image)
    def supplementary_web(mode, value, config=None):
        script = Path(__file__).resolve().parents[1] / "runtimes/shared/assets/search-stdio.mjs"
        args = ["node", str(script), mode]
        if config is not None:
            args.append(json.dumps(config))
        result = subprocess.run(args, input=value, capture_output=True, text=True, timeout=100, check=False)
        if result.returncode:
            raise RuntimeError(result.stderr.strip() or "Supplementary web tool failed")
        return result.stdout

    if request.get("webSearch"):
        from langchain.tools import tool

        @tool
        def evaluator_web_search(query: str) -> str:
            """Search public sources when native search is unavailable or returns no sources."""
            return supplementary_web("--query", query)

        tools.append(evaluator_web_search)
    if request.get("webFetch") is not None:
        from langchain.tools import tool

        @tool
        def evaluator_web_fetch(url: str) -> str:
            """Read a public URL when the native fetch tool is unavailable or fails."""
            return supplementary_web("--fetch", url, request["webFetch"])

        tools.append(evaluator_web_fetch)
    factory = composition.build_agent_for_run
    effort = request.get("reasoningEffort")
    effort_options = {} if effort is None else {"reasoning_effort": effort}
    if effort_options:
        try:
            inspect.signature(factory).bind_partial(**effort_options)
        except TypeError as error:
            raise ValueError("DeepAgents graph must accept reasoning_effort in build_agent_for_run to use service reasoningEffort") from error
    graph = factory(
        policy=policy,
        mcp_servers=request.get("mcpServers", []),
        skills_directories=request.get("skillsDirectories", []),
        tools=tools,
        middleware=(recorder,),
        **effort_options,
    )
    if inspect.isawaitable(graph):
        graph = await graph
    content = [{"type": "text", "text": task}]
    for item in media:
        uri = f"data:{item['mediaType']};base64,{item['data']}"
        if item["mediaType"] == "application/pdf":
            content.append({"type": "file", "file": {"filename": item["name"], "file_data": uri}})
        else:
            content.append({"type": "image_url", "image_url": {"url": uri}})
    state = {"messages": [("user", content if media else task)]}
    # LangGraph inherits callbacks into parallel/nested tasks. Only terminal
    # model runs count, not outer chains, streamed deltas or tool replies.
    calls = {}

    def publish_usage():
        known = [usage for usage in calls.values() if usage is not None]
        emitter.emit({
            "type": "evaluator.model_usage", "requests": len(calls), "reported": len(known),
            "usage": {key: sum(item[key] for item in known)
                      for key in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens")
                      if known and all(key in item for item in known)},
        })
        emitter.flush()

    if hasattr(graph, "with_config"):
        from langchain_core.callbacks import BaseCallbackHandler

        class RequestUsage(BaseCallbackHandler):
            run_inline = True

            def on_chat_model_start(self, serialized, messages, *, run_id, **kwargs):
                calls.setdefault(run_id, None)

            def on_llm_start(self, serialized, prompts, *, run_id, **kwargs):
                calls.setdefault(run_id, None)

            def on_llm_end(self, response, *, run_id, **kwargs):
                message = response.generations[0][0].message
                calls[run_id] = _usage_record(getattr(message, "usage_metadata", None))
                publish_usage()

        graph = graph.with_config(callbacks=[RequestUsage()])
    result = await graph.ainvoke(state) if hasattr(graph, "ainvoke") else graph.invoke(state)
    publish_usage()

    messages = list(result.get("messages", []))
    final_msg = None
    for msg in messages:
        if _message_role(msg) == "ai":
            final_msg = msg

    emitter.emit({"type": "status", "phase": "turn_start", "turn": 1, "replayed": recorder.active})
    step = 0
    step_open = False
    step_replayed = False
    pending_calls: set[str] = set()
    usage: dict | None = None

    def close_step() -> None:
        nonlocal step_open
        if pending_calls:
            raise RuntimeError(f"model round ended with {len(pending_calls)} unresolved tool calls")
        record: dict = {"type": "status", "phase": "step_end", "turn": 1, "step": step, "replayed": step_replayed}
        if usage is not None:
            record["usage"] = usage
        emitter.emit(record)
        step_open = False

    for msg in messages:
        role = _message_role(msg)
        if role == "tool":
            if not step_open:
                raise RuntimeError("tool result arrived outside an active model round")
            call_id = getattr(msg, "tool_call_id", None)
            if not call_id or call_id not in pending_calls:
                raise RuntimeError(f"tool result {call_id!r} has no pending tool call")
            pending_calls.discard(call_id)
            status = "error" if getattr(msg, "status", "success") == "error" else "completed"
            result = _serialize_content(getattr(msg, "content", ""))
            previous = recorder.result_digests.get(call_id)
            record = {"type": "tool_result", "callId": call_id, "status": status, "replayed": previous is not None}
            # Replay preserves the final message without spending the stdout budget twice.
            if previous is None or previous != hashlib.sha256(result.encode("utf-8")).digest():
                record["result"] = result
            emitter.emit(record)
            continue
        if role != "ai":
            continue
        if step_open:
            close_step()
        step += 1
        usage = _usage_record(getattr(msg, "usage_metadata", None))
        content = _serialize_content(getattr(msg, "content", ""))
        shown = recorder.message_key(msg) in recorder.messages
        tool_calls = getattr(msg, "tool_calls", None) or []
        step_replayed = recorder.active and (shown or not content.strip()) and all(call.get("id") in recorder.calls for call in tool_calls)
        emitter.emit({"type": "status", "phase": "step_start", "turn": 1, "step": step, "replayed": step_replayed})
        step_open = True
        if content.strip() and msg is not final_msg:
            emitter.emit({"type": "text", "text": content, "replayed": shown})
        for tool_call in tool_calls:
            check_tool(tool_call)
            call_id = tool_call.get("id")
            if not call_id:
                raise RuntimeError("model produced a tool call without an id")
            if call_id in pending_calls:
                raise RuntimeError(f"duplicate tool call {call_id}")
            pending_calls.add(call_id)
            emitter.emit({
                "type": "tool_call",
                "callId": call_id,
                "tool": str(tool_call.get("name", "")),
                "input": tool_call.get("args", {}),
                "replayed": call_id in recorder.calls,
            })
    if step_open:
        close_step()
    if final_msg is None:
        raise RuntimeError("the run produced no final model message")

    metadata = getattr(final_msg, "response_metadata", None) or {}
    finish_reason = metadata.get("finish_reason") or metadata.get("stop_reason")
    reason = "max-tokens" if finish_reason in ("length", "max_tokens") else "completed"
    if reason == "completed" and not _serialize_content(final_msg.content).strip():
        raise RuntimeError("the run produced no final model text")
    emitter.emit({"type": "status", "phase": "turn_end", "turn": 1, "reason": {"kind": reason}, "replayed": recorder.active})
    emitter.emit({"type": "final", "text": _serialize_content(final_msg.content)})
    emitter.flush()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--graph-dir", required=True, help="installed graph directory containing the composition entry")
    parser.add_argument("--factory-module", required=True)
    parser.add_argument("--json", action="store_true", help="accepted for CLI symmetry; output is always the event stream")
    args = parser.parse_args()

    emitter = Emitter()
    try:
        with ExitStack() as stack:
            return asyncio.run(_run(Path(args.graph_dir).resolve(), args.factory_module, emitter, stack))
    except BaseException as error:  # noqa: BLE001 - the protocol owns failure reporting
        emitter.emit({"type": "error", "message": f"{type(error).__name__}: {error}"})
        emitter.flush()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
