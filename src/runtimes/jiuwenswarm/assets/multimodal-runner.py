"""Add optional tool policy and validated images to the pinned process CLI."""

from __future__ import annotations

import base64
import contextlib
import io
import json
import os
import sys
import tempfile
from pathlib import Path


def install_coding_memory_path(rail_type, state: Path) -> None:
    """Use the coding tools' project directory for the background index too."""
    native = rail_type.set_workspace

    def set_workspace(rail, workspace):
        # Some SDK workspaces omit this node. The index then opens a relative
        # memory.db after the CLI has changed into the task repository.
        if workspace is not None and workspace.get_node_path("coding_memory") is None:
            directory = Path(rail._coding_memory_dir)
            if not directory.is_absolute() or not directory.resolve().is_relative_to(state):
                raise ValueError("JiuwenSwarm coding memory must be inside JIUWENSWARM_DATA_DIR")
            # Native nodes are relative to the agent workspace. A code subagent
            # can instead use the task root, with memory outside that tree.
            root = Path(workspace.root_path).resolve()
            path = directory.relative_to(root) if directory.is_relative_to(root) else directory
            workspace.set_directory({"name": "coding_memory", "path": str(path)})
        return native(rail, workspace)

    rail_type.set_workspace = set_workspace


def install_project_lock_retry(project_store, state: Path) -> None:
    """Allow slow Docker fsyncs to finish without replaying a project operation."""
    native = project_store.file_lock

    @contextlib.contextmanager
    def file_lock(data_path: Path, *, blocking: bool = True):
        with contextlib.ExitStack() as stack:
            for attempt in range(3):
                try:
                    locked = stack.enter_context(native(data_path, blocking=blocking))
                    break
                except OSError as error:
                    # In workswarm 0.2.11 only the Linux flock acquisition timeout
                    # has this cause and message. File I/O and nonblocking calls fail as-is.
                    if (attempt == 2 or not blocking or data_path.name != "projects.json"
                            or not data_path.resolve().is_relative_to(state)
                            or str(error) != "timeout acquiring projects.json lock"
                            or not isinstance(error.__cause__, BlockingIOError)):
                        raise
                    print("JiuwenSwarm projects.json lock still busy, retrying acquisition", file=sys.stderr)
            # Body and release exceptions must never be handled as acquisition failures.
            yield locked

    project_store.file_lock = file_lock


def main() -> None:
    # The SDK passes an empty proxy URL to HTTPX instead of connecting directly.
    # Docker uses empty values to clear inherited proxies.
    for name in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"):
        if name in os.environ and not os.environ[name].strip():
            del os.environ[name]

    incoming = json.load(sys.stdin)
    # Older image-only callers send a media array.
    media = incoming if isinstance(incoming, list) else incoming.get("media", [])
    resources = {} if isinstance(incoming, list) else incoming
    policy_errors = []
    tool_policy = json.loads(os.environ.pop("EVALUATOR_JIUWENSWARM_TOOL_POLICY", "{}"))
    with contextlib.redirect_stdout(sys.stderr):
        if tool_policy:
            from tool_policy import install_tool_policy

            install_tool_policy(tool_policy, policy_errors.append)
        from tool_policy import install_task_resources

        install_task_resources(tool_policy, resources)
    # Keep the original CLI's renderer, cancellation, permissions and Runtime close.
    # Only its text-only request builder needs an attachment bridge.
    with contextlib.redirect_stdout(sys.stderr):
        from jiuwenswarm.channels.process_cli import app
        from jiuwenswarm.channels.process_cli.main import main as cli_main
    run = resources.get("run")
    machine = None
    if run:
        # Bind SDK state before the CLI changes to the task workspace.
        with contextlib.redirect_stdout(sys.stderr):
            from jiuwenswarm.channels import process_cli
            from jiuwenswarm.server.runtime.agent_adapter import interface_code

            state = Path(os.environ["JIUWENSWARM_DATA_DIR"]).resolve()
            rail = getattr(interface_code, "CodingMemoryRail", None)
            if rail is not None and rail.__module__ == interface_code.__name__:
                install_coding_memory_path(rail, state)

            if Path(process_cli.__file__).with_name("machine_entry.py").is_file():
                from openjiuwen.core.common.logging.log_config import configure_log_config, get_log_config_snapshot
                from jiuwenswarm.channels.process_cli import machine

                # Lazy per-module loggers resolve relative paths after chdir.
                config = get_log_config_snapshot()
                logs = os.environ.get("EVALUATOR_JIUWENSWARM_LOG_DIR") or state / "logs"
                config["log_path"] = str(Path(logs) / "core")
                configure_log_config(config)
                if resources.get("retryProjectLock") is True:
                    from jiuwenswarm.server.runtime.session import project_store

                    install_project_lock_retry(project_store, state)
        if machine:
            sys.argv[1:] = ["--run-json", "-"]
            sys.stdin = io.StringIO(json.dumps(run))
        else:
            sys.argv[1:] = [run["input"], "--output", "json", "--cwd", run["workspace"]["cwd"],
                            "--timeout", str(run["timeout_seconds"])]
            if "model" in run:
                sys.argv.append("--_model-selection=" + run["model"])

    def run_cli():
        try:
            cli_main()
        finally:
            # The SDK can finish a turn normally after a rail stops it. Keep the
            # diagnostic out of scored answers and let the host classify it.
            if policy_errors:
                print("\n" + json.dumps({"evaluatorConfigurationError": policy_errors[0]}), flush=True)
                raise SystemExit(78)

    if not media:
        run_cli()
        return
    with contextlib.redirect_stdout(sys.stderr):
        from jiuwenswarm.server.runtime.agent_adapter.interface_deep import JiuWenSwarmDeepAdapter
        from jiuwenswarm.server.runtime.agent_adapter.interface_code import JiuwenSwarmCodeAdapter
        from jiuwenswarm.agents.harness.common.rails.multimodal_image_rail import MultimodalImageRail
        from jiuwenswarm.agents.harness.common.prompt import user_prompt_builder
        from jiuwenswarm.agents.harness.common.prompt.user_prompt_builder import ensure_multimodal_image_window_mutator

    original_build = machine._workspace_params if machine else app._build_request
    original_status = JiuWenSwarmDeepAdapter._native_image_input_status

    def require_native(config, model):
        status = original_status(config, model)
        if status != "supported":
            raise RuntimeError(f"Evaluator requires native image input; JiuwenSwarm reports {status}")
        return status

    JiuWenSwarmDeepAdapter._native_image_input_status = staticmethod(require_native)
    # The pinned builder replaces the latest user's content when attaching files.
    # That user message may already contain a native read_file image from a tool.
    original_append = user_prompt_builder._append_image_files_to_content

    def append_images(content, image_files):
        updated, count = original_append(content, image_files)
        if count and isinstance(content, list):
            for part in content:
                if user_prompt_builder.is_image_content_block(part) and part not in updated:
                    updated.append(part)
        return updated, count

    user_prompt_builder._append_image_files_to_content = append_images
    if machine:
        # In 0.2.11 the XML projection skips list-valued read_file messages,
        # consuming the attachment slot without rendering the original image.
        project = user_prompt_builder._project_user_messages_as_xml

        def project_with_images(messages, image_files):
            projected, count = project(messages, image_files)
            if image_files and not count:
                return user_prompt_builder.prepare_multimodal_image_messages(projected, image_files)
            return projected, count

        user_prompt_builder._project_user_messages_as_xml = project_with_images
    else:
        # The pinned Code adapter omits the image rail that its Work adapter uses.
        # Add that upstream rail to the existing list; keep every permission/tool rail.
        original_rails = JiuwenSwarmCodeAdapter._build_agent_rails

        class AttachedImageRail(MultimodalImageRail):
            async def before_model_call(self, ctx):
                if images and (ctx.context is None or not ensure_multimodal_image_window_mutator(ctx.context, images)):
                    raise RuntimeError("JiuwenSwarm cannot attach images to the native model context")

        def build_rails(adapter, *args, **kwargs):
            rails = original_rails(adapter, *args, **kwargs)
            if not any(isinstance(rail, MultimodalImageRail) for rail in rails):
                rails.append(AttachedImageRail(enable_image_multimodal=True))
            return rails

        JiuwenSwarmCodeAdapter._build_agent_rails = build_rails
    with tempfile.TemporaryDirectory(prefix=".evaluator-images-", dir=Path.cwd()) as directory:
        images = []
        extensions = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}
        for index, item in enumerate(media):
            mime = item["mediaType"]
            if mime not in extensions:
                raise ValueError("JiuwenSwarm accepts image attachments only")
            data = base64.b64decode(item["data"], validate=True)
            # The pinned upstream silently omits files larger than 10 MiB.
            if not data or len(data) > 10 * 1024 * 1024:
                raise ValueError("JiuwenSwarm image must be between 1 byte and 10 MiB")
            target = Path(directory) / f"{index}{extensions[mime]}"
            target.write_bytes(data)
            images.append({"type": "image", "path": str(target), "filename": item["name"],
                           "mime_type": mime, "size_bytes": len(data)})

        def build_request(*args, **kwargs):
            request = original_build(*args, **kwargs)
            params = request if machine else request.params
            params["files"] = {"uploaded_images": images}
            return request

        if machine:
            machine._workspace_params = build_request
        else:
            app._build_request = build_request
        run_cli()


if __name__ == "__main__":
    if "EVALUATOR_RELAY_NODE" in os.environ:
        from model_usage import model_relay

        # The native CLI disconnects its next-input suggestion on shutdown.
        # The outer solve deadline still bounds this wait for its usage.
        with model_relay(os.environ["API_BASE"], os.environ["API_KEY"], drain_nonstream_seconds=30) as service:
            os.environ.update(API_BASE=service["endpoint"], API_KEY=service["token"])
            main()
    else:
        main()
