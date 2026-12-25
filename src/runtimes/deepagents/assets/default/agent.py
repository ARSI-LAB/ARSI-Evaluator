"""DeepAgents graph for named, trusted resources in an isolated project."""

import atexit
import importlib.util
import os
import shutil
import sys
import tempfile
from pathlib import Path

from deepagents import create_deep_agent
from langchain_openai import ChatOpenAI

ROOT = Path(__file__).resolve().parent
# The default graph shares one OpenAI-compatible endpoint with its delegates.
USE_MODEL_RELAY = True


def components(role):
    """Each selected package returns one native object from its build() factory."""
    for path in sorted((ROOT / role).glob("*/__init__.py")):
        name = f"arsi_{role}_{path.parent.name}"
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
        yield module.build()


def workspace_backend():
    """Enable command execution only in the Docker task environment."""
    from deepagents.backends import FilesystemBackend

    if os.environ.get("EVALUATOR_DEEPAGENTS_DOCKER") != "1":
        return FilesystemBackend(root_dir=Path.cwd(), virtual_mode=True)

    from deepagents.backends import LocalShellBackend

    return LocalShellBackend(
        root_dir=Path.cwd(), virtual_mode=False, inherit_env=False,
        env={key: os.environ[key] for key in ("PATH", "HOME", "LANG") if key in os.environ},
    )


def skill_backend(directories, workspace):
    """Merge task and solver skills without writing into either source tree."""
    from deepagents.backends import CompositeBackend, FilesystemBackend, StateBackend

    temp = tempfile.TemporaryDirectory(prefix="deepagents-skills-")
    atexit.register(temp.cleanup)
    names = set()
    for root in directories:
        candidates = [root] if (root / "SKILL.md").is_file() else sorted(root.iterdir())
        for path in candidates:
            if not (path / "SKILL.md").is_file():
                continue
            if not path.name or path.name.casefold() in names:
                raise ValueError(f"Conflicting or invalid skill: {path.name}")
            if root.is_symlink() or path.is_symlink() or any(p.is_symlink() for p in path.rglob("*")):
                raise ValueError(f"Symlinks are not supported in skill: {path.name}")
            names.add(path.name.casefold())
            shutil.copytree(path, Path(temp.name) / path.name)
    return CompositeBackend(
        default=workspace if workspace is not None else StateBackend(),
        routes={"/skills/": FilesystemBackend(root_dir=temp.name, virtual_mode=True)},
    )


async def build_agent_for_run(
    *, tools, middleware, policy=None, mcp_servers=(), skills_directories=(), reasoning_effort=None
):
    policy = policy or {}
    model_name = os.environ["AGENT_MODEL_NAME"]
    model_options = {} if reasoning_effort is None else {"reasoning_effort": reasoning_effort}
    no_tools = policy.get("tools") == "none"
    options = {} if no_tools else {"backend": workspace_backend()}
    if policy.get("skills") != "disabled":
        roots = [Path(d) for d in skills_directories]
        if (ROOT / "skills").is_dir():
            roots.append(ROOT / "skills")
        if roots:
            options.update(backend=skill_backend(roots, options.get("backend")), skills=["/skills/"])
    layers = [*middleware, *components("middleware")]
    if no_tools or policy.get("subagent") == "disabled":
        try:
            from deepagents import GeneralPurposeSubagentProfile, HarnessProfile, register_harness_profile
            from deepagents.middleware.filesystem import FilesystemMiddleware
        except ImportError as error:
            raise ValueError("DeepAgents SDK lacks the harness profile API required by the tool policy") from error

        excluded = {"task"}
        if no_tools:
            # The SDK requires read_file on FilesystemMiddleware. The profile
            # removes tools from both model requests and tool dispatch.
            filesystem = FilesystemMiddleware(backend=options.get("backend"))
            layers.append(filesystem)
            excluded.update(tool.name for tool in filesystem.tools)
        # The SDK creates a general-purpose delegate even with subagents=[].
        # Profile registration is process-local; runner.py starts once per attempt.
        register_harness_profile(
            "openai:" + model_name,
            HarnessProfile(
                general_purpose_subagent=GeneralPurposeSubagentProfile(enabled=False),
                excluded_tools=frozenset(excluded),
            ),
        )
    elif (ROOT / "subagents").is_dir():
        options["subagents"] = list(components("subagents"))
    extra = [] if no_tools else [*tools, *components("tools")]
    if mcp_servers and policy.get("mcp") != "disabled":
        from langchain_mcp_adapters.client import MultiServerMCPClient

        connections = {
            server["name"]: {"transport": server["transport"], "url": server["url"]}
            for server in mcp_servers
        }
        client = MultiServerMCPClient(connections, tool_name_prefix=True)
        extra.extend(await client.get_tools())
    return create_deep_agent(
        model=ChatOpenAI(model=model_name, **model_options),
        tools=extra,
        middleware=layers,
        **options,
    )
