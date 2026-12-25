"""Run pinned Hermes while retaining typed terminal output-length evidence."""

from __future__ import annotations

import json
import os
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote


def install_output_capture(relay=None, provider_key=None) -> None:
    # These hooks belong to the pinned Hermes runtime. Keep its recovery,
    # cleanup and exit-code decisions; only enrich the existing usage report.
    from agent import turn_response_check, turn_truncation
    from hermes_cli import oneshot
    from hermes_constants import PARTIAL_STREAM_STUB_ID

    recover = turn_response_check.recover_from_truncation
    write_usage = oneshot._write_usage_file
    secrets = {provider_key, os.environ.get("ARSI_EVALUATOR_API_KEY", ""), (relay or {}).get("token", "")}
    sensitive_values = {value for secret in secrets if secret for value in (secret, quote(secret, safe="~()*!.'-_"))}

    def capture(agent, response, finish_reason, *args, **kwargs):
        verdict = recover(agent, response, finish_reason, *args, **kwargs)
        result = verdict.result
        if (
            verdict.action != "return" or not isinstance(result, dict)
            or result.get("failure_reason") != "truncated"
            or result.get("interrupted") or result.get("compression_exhausted")
            or getattr(response, "id", None) == PARTIAL_STREAM_STUB_ID
            or getattr(response, "_runaway_repetition", False)
            or getattr(response, "_content_filter_terminated", False)
        ):
            return verdict
        message = turn_truncation.normalize_response_for_agent(agent, response)
        # Hermes also routes broken streams through its truncation recovery.
        # Require the provider's own length reason before permitting scoring.
        if getattr(message, "finish_reason", None) not in ("length", "max_tokens"):
            return verdict
        actual = getattr(message, "content", None) or ""
        # Native continuation recovery may already have stitched several replies.
        for item in reversed(result.get("messages") or []):
            if item.get("role") == "assistant" and item.get("finish_reason") == "length":
                actual = item.get("content") or ""
                break
        result["evaluator_output"] = {
            "finishReason": "length", "finalText": agent._strip_think_blocks(actual),
        }
        return verdict

    def report(path, result, failure=None):
        # Hermes one-shot mode may call os._exit, bypassing the context manager.
        if relay:
            relay["finish"]()
        write_usage(path, result, failure)
        if path and isinstance(result.get("messages"), list):
            target = Path(path).expanduser()
            data = json.loads(target.read_text(encoding="utf-8"))

            def clean(value):
                if isinstance(value, str):
                    for token in sensitive_values:
                        value = value.replace(token, "[redacted]")
                    if value.startswith("data:image/") and ";base64," in value:
                        import base64
                        import hashlib
                        mime, encoded = value.split(";base64,", 1)
                        media = base64.b64decode(encoded, validate=True)
                        name = hashlib.sha256(media).hexdigest()
                        directory = target.parent / "media"
                        directory.mkdir(exist_ok=True)
                        (directory / name).write_bytes(media)
                        return f"artifact:media/{name} ({mime[5:]})"
                    return value
                if isinstance(value, list):
                    return [clean(item) for item in value]
                if isinstance(value, dict):
                    return {clean(key): clean(item) for key, item in value.items()}
                return value
            data["evaluator_messages"] = clean(result["messages"])
            target.write_text(json.dumps(data) + "\n", encoding="utf-8")
        if (
            not path or failure is not None or "evaluator_output" not in result
            or result.get("failure_reason") != "truncated" or result.get("interrupted")
        ):
            return
        target = Path(path).expanduser()
        data = json.loads(target.read_text(encoding="utf-8"))
        captured = dict(result["evaluator_output"])
        for sensitive in sensitive_values:
            captured["finalText"] = captured["finalText"].replace(sensitive, "[redacted]")
        data["evaluator_output"] = captured
        target.write_text(json.dumps(data) + "\n", encoding="utf-8")

    turn_response_check.recover_from_truncation = capture
    oneshot._write_usage_file = report


def event_writer(event_id: str):
    # The one-shot CLI redirects sys.stdout while the conversation runs. Keep
    # its original stream so events can reach the evaluator before the answer.
    output = sys.stdout
    lock = threading.Lock()
    started = set()
    returned = set()

    def emit(event, data, observed=None):
        record = {"type": "trajectory_event", "event": event, "at": datetime.now(timezone.utc).isoformat(), "data": data}
        line = "\x1e" + event_id + " " + json.dumps(record, default=str) + "\n"
        with lock:
            if observed is not None:
                call_id = data["callId"]
                if call_id in observed:
                    return
                observed.add(call_id)
            output.write(line)
            output.flush()

    return emit, started, returned


def install_event_capture(event_id: str, relay=None) -> None:
    import model_tools
    import run_agent

    emit, started, returned = event_writer(event_id)
    base = run_agent.AIAgent
    post = model_tools._emit_post_tool_call_hook

    def tool_return(**event):
        # Parallel workers emit this hook as they return. The display callback
        # waits for all workers and session persistence.
        call_id = event.get("tool_call_id")
        if call_id in started and not model_tools._post_tool_call_hook_suppressed.get():
            status = event.get("status") or model_tools._tool_result_observer_fields(event["function_name"], event["result"])[0]
            emit("tool_result", {"callId": call_id, "tool": event["function_name"], "result": event["result"],
                                 "status": "completed" if status == "ok" else "error"}, returned)
        return post(**event)

    class TracedAgent(base):
        def __init__(self, *args, **kwargs):
            # The pinned oneshot CLI resolves the selected alias before creating
            # AIAgent. Delegates inherit the parent's resolved endpoint.
            if relay and str(kwargs.get("base_url", "")).rstrip("/") == relay["origin"].rstrip("/"):
                kwargs.update(base_url=relay["endpoint"], api_key=relay["token"])
            super().__init__(*args, **kwargs)

        def run_conversation(self, *args, **kwargs):
            start = self.tool_start_callback
            complete = self.tool_complete_callback
            step = self.step_callback

            def tool_start(call_id, name, inputs):
                if call_id:
                    emit("tool_call", {"callId": call_id, "tool": name, "input": inputs}, started)
                if start is not None:
                    start(call_id, name, inputs)

            def tool_complete(call_id, name, inputs, result):
                if call_id:
                    emit("tool_result", {"callId": call_id, "tool": name, "result": result}, returned)
                if complete is not None:
                    complete(call_id, name, inputs, result)

            def step_start(index, previous):
                emit("status", {"phase": "model_start", "step": index, "message": "Model call started"})
                if step is not None:
                    step(index, previous)

            self.tool_start_callback = tool_start
            self.tool_complete_callback = tool_complete
            self.step_callback = step_start
            try:
                return super().run_conversation(*args, **kwargs)
            finally:
                self.tool_start_callback = start
                self.tool_complete_callback = complete
                self.step_callback = step

    run_agent.AIAgent = TracedAgent
    model_tools._emit_post_tool_call_hook = tool_return


def main(relay=None, media=None, provider_key=None) -> None:
    root = Path(sys.argv.pop(1)).resolve()
    sys.path.insert(0, str(root))
    install_output_capture(relay, provider_key)
    event_id = os.environ.pop("EVALUATOR_HERMES_LIVE_EVENT_ID", "")
    if (root / "hermes_cli" / "gateway_chat_startup.py").is_file():
        from hermes_cli import oneshot
        if not hasattr(oneshot, "run_oneshot"):
            from gateway_session import run_gateway
            return run_gateway(relay, media, event_writer(event_id) if event_id else None)

    if media:
        import run_agent
        original_agent = run_agent.AIAgent
        pending = True

        class MultimodalAgent(original_agent):
            def run_conversation(self, user_message, *args, **kwargs):
                nonlocal pending
                if not pending:
                    return super().run_conversation(user_message, *args, **kwargs)
                pending = False
                if not self._model_supports_vision():
                    raise RuntimeError("Target Hermes model does not support native image input")
                if not self._provider_supports_vision_tool_messages():
                    raise RuntimeError("Target Hermes protocol cannot preserve image tool results")
                content = [{"type": "text", "text": user_message}]
                for item in media:
                    if item["mediaType"] == "application/pdf":
                        raise RuntimeError("Hermes native PDF input is unsupported")
                    content.append({"type": "image_url", "image_url": {"url": f"data:{item['mediaType']};base64,{item['data']}"}})
                return super().run_conversation(content, *args, **kwargs)

        run_agent.AIAgent = MultimodalAgent
    if event_id:
        install_event_capture(event_id, relay)
    from hermes_cli.main import main as hermes_main

    hermes_main()


def run() -> None:
    if "EVALUATOR_RELAY_NODE" in os.environ:
        from model_usage import model_relay

        endpoint = os.environ.pop("EVALUATOR_HERMES_ENDPOINT")
        request = json.load(sys.stdin)
        provider_key = request.pop("apiKey")
        with model_relay(endpoint, provider_key) as service:
            # New Hermes launches may create the actual agent in a gateway
            # process. Give both the alias and provider discovery the same
            # local endpoint before either launch path reads its config.
            os.environ.update(OPENAI_BASE_URL=service["endpoint"], OPENAI_API_KEY=service["token"],
                              ARSI_EVALUATOR_API_KEY=service["token"])
            main({**service, "origin": endpoint}, request.get("media"), provider_key)
    else:
        main()


if __name__ == "__main__":
    run()
