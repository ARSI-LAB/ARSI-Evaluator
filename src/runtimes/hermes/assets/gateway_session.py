"""Bridge Hermes' gateway-backed one-shot CLI inside one Evaluator attempt."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


def read_messages(home: Path, session: str) -> list[dict]:
    from persistence.conversation.messages import TranscriptRead, TranscriptView
    from persistence_assembly import open_persistence_reader

    fields = ("role", "content", "tool_call_id", "tool_calls", "tool_name",
              "finish_reason", "reasoning", "reasoning_content")
    with open_persistence_reader(home) as reader:
        request = TranscriptRead(view=TranscriptView.DISPLAY, include_lineage=True)
        messages = []
        for item in reader.messages.read_transcript(session, request):
            row = item.as_wire_row()
            messages.append({key: row[key] for key in fields if row.get(key) is not None})
        return messages


def capture_transcript(home: Path) -> None:
    from hermes_cli import oneshot

    write_usage = oneshot._write_usage_file

    def report(path, result, failure=None):
        # Gateway receipts carry usage and a session ID. Only read the transcript
        # for that exact session, never the most recent session in a reused home.
        session = result.get("session_id")
        if path and session and not isinstance(result.get("messages"), list):
            try:
                result = {**result, "messages": read_messages(home, session)}
            except Exception as error:
                # A missing or locked transcript must not discard billed usage.
                print(f"Hermes transcript unavailable ({type(error).__name__})", file=sys.stderr)
        return write_usage(path, result, failure)

    oneshot._write_usage_file = report


def capture_events(writer) -> None:
    from hermes_cli.gateway_chat_view import GatewayChatView

    emit, started, returned = writer
    start, complete = GatewayChatView._tool_start, GatewayChatView._tool_complete

    def tool_start(view, admission, payload):
        call_id = payload.get("tool_call_id")
        name = payload.get("tool_name") or payload.get("name")
        if call_id and name:
            emit("tool_call", {"callId": call_id, "tool": name, "input": payload.get("args", {})}, started)
        return start(view, admission, payload)

    def tool_complete(view, admission, payload):
        call_id = payload.get("tool_call_id")
        name = payload.get("tool_name") or payload.get("name")
        if call_id in started and name and "result" in payload:
            emit("tool_result", {"callId": call_id, "tool": name, "result": payload["result"],
                                 "status": "error" if payload.get("is_error") else "completed"}, returned)
        return complete(view, admission, payload)

    GatewayChatView._tool_start, GatewayChatView._tool_complete = tool_start, tool_complete


def attach_images(media) -> None:
    from acp_adapter.gateway_media import stage_user_content
    from hermes_cli.gateway_client import GatewayClient

    submit = GatewayClient.rpc

    async def rpc(client, method, **params):
        if method == "prompt.submit" and media:
            parts = [{"type": "text", "text": params["text"]}]
            for item in media:
                if not item["mediaType"].startswith("image/"):
                    raise RuntimeError("Hermes requires image attachments")
                url = f"data:{item['mediaType']};base64,{item['data']}"
                parts.append({"type": "image_url", "image_url": {"url": url}})
            params["text"], params["attachments"] = await stage_user_content(parts)
            if len(params["attachments"]) != len(media):
                raise RuntimeError("Hermes could not stage every image")
            media.clear()
        return await submit(client, method, **params)

    GatewayClient.rpc = rpc


def run_gateway(relay, media, writer) -> None:
    from hermes_cli import gateway_chat_startup, gateway_runtime_start
    from hermes_cli.main import main

    home = Path(os.environ["HERMES_HOME"]).resolve()
    launch = gateway_chat_startup.launch_gateway_chat
    spawn = gateway_runtime_start.spawn_unmanaged_gateway
    children = []

    def launch_session(args):
        # The new CLI checks the launch route before resolving model_aliases.
        # Supply it in memory. No key goes into the command line or config file.
        args.base_url = relay["endpoint"] if relay else os.environ.pop("EVALUATOR_HERMES_ENDPOINT")
        if relay:
            os.environ["ARSI_EVALUATOR_API_KEY"] = relay["token"]
        args.api_key = os.environ["ARSI_EVALUATOR_API_KEY"]
        return launch(args)

    def start_owner(profile_home, **options):
        if Path(profile_home).resolve() != home or not options.get("sessions_only"):
            raise RuntimeError("Hermes requires an attempt-local sessions-only gateway")
        child = spawn(profile_home, **options)
        children.append(child)
        return child

    capture_transcript(home)
    if writer:
        capture_events(writer)
    if media:
        attach_images(media)
    gateway_chat_startup.launch_gateway_chat = launch_session
    gateway_runtime_start.spawn_unmanaged_gateway = start_owner
    # Native clients detach an owner for future sessions. Keep this attempt's
    # child in the supervised process group so cancellation reaches it too.
    if os.name == "posix":
        gateway_runtime_start.windows_detach_popen_kwargs = lambda: {}
        if sys.platform == "darwin":
            gateway_runtime_start.start_gateway_job = lambda *args, **kwargs: None
    try:
        main()
    finally:
        for child in children:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=2)
