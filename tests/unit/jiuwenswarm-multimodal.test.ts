import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { mergeJiuwenswarmModelConfig } from "../../src/runtimes/jiuwenswarm/prepare.js";

test("JiuwenSwarm keeps candidate model settings while enabling native input and tool images", () => {
  const config = parse(mergeJiuwenswarmModelConfig(`react:
  max_iterations: 7
models:
  defaults:
    - model_client_config:
        model_name: \${MODEL_NAME}
      model_config_obj:
        temperature: 0.2
`, true));
  expect(config.react).toEqual({ max_iterations: 7, enable_read_image_multimodal: true });
  expect(config.models.defaults[0]).toMatchObject({ model_client_config: { model_name: "${MODEL_NAME}", supports_vision: true }, model_config_obj: { temperature: 0.2 } });
});

test("JiuwenSwarm overrides native output, loop and compaction settings without dropping model or engine options", () => {
  const original = "react:\n  max_iterations: 40\n  context_engine_config: { enabled: false, enable_reload: true }\nmodels:\n  defaults:\n    - model_config_obj: { temperature: 0.2, max_tokens: 8192 }";
  const limits = { maxTurns: 3, maxTokens: 512, contextWindow: 100000 };
  const config = parse(mergeJiuwenswarmModelConfig(original, false, undefined, limits));
  expect(config.react).toEqual({ max_iterations: 3, context_engine_config: {
    enabled: true, enable_reload: true, context_window_tokens: 100000,
  } });
  expect(config.models.defaults[0].model_config_obj).toEqual({ temperature: 0.2, max_tokens: 512, context_window: 100000 });
  expect(parse(mergeJiuwenswarmModelConfig(original)).react).toEqual(parse(original).react);
});

test.each([
  "react:\n  enable_read_image_multimodal: false\n",
  "models:\n  defaults:\n    - model_client_config:\n        supports_vision: false\n",
])("JiuwenSwarm refuses candidate settings that disable native images", config => {
  expect(() => mergeJiuwenswarmModelConfig(config, true)).toThrow(/disables native image/);
});

test("text-only JiuwenSwarm does not enable vision or erase an explicit opt-out", () => {
  const config = parse(mergeJiuwenswarmModelConfig("react:\n  enable_read_image_multimodal: false\n"));
  expect(config.react.enable_read_image_multimodal).toBe(false);
  expect(config.models.defaults[0].model_client_config.supports_vision).toBeUndefined();
});

const python = process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3");

test("JiuwenSwarm removes empty proxy values before the native CLI loads", () => {
  const runner = fileURLToPath(new URL("../../src/runtimes/jiuwenswarm/assets/multimodal-runner.py", import.meta.url));
  const result = spawnSync(python, ["-c", `
import io
import os
import runpy
import sys
from types import ModuleType
from unittest.mock import patch

proxy_names = ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY")
empty = {name: "" for name in proxy_names}
empty["ALL_PROXY"] = " "
no_proxy = {"NO_PROXY": "excluded-host.test"}

resources = ModuleType("tool_policy")
process_cli = ModuleType("jiuwenswarm.channels.process_cli")
process_cli.app = object()
cli_main = ModuleType("jiuwenswarm.channels.process_cli.main")

def run(env, expected):
    def assert_proxy_env(*_):
        assert dict(os.environ) == expected

    resources.install_task_resources = assert_proxy_env
    cli_main.main = assert_proxy_env
    with patch.dict(os.environ, env, clear=True):
        sys.stdin = io.StringIO("{}")
        runpy.run_path(sys.argv[1], run_name="__main__")

with patch.dict(sys.modules, {resources.__name__: resources, process_cli.__name__: process_cli, cli_main.__name__: cli_main}):
    configured = {"HTTPS_PROXY": "http://configured-proxy.test:3128"}
    run(empty | no_proxy, no_proxy)
    run(empty | configured | no_proxy, configured | no_proxy)
`, runner], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
});

test("JiuwenSwarm binds missing coding memory to the private project directory before indexing", () => {
  const runner = fileURLToPath(new URL("../../src/runtimes/jiuwenswarm/assets/multimodal-runner.py", import.meta.url));
  const result = spawnSync(python, ["-c", `
import runpy
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

class Workspace:
    def __init__(self, root):
        self.root_path = root
        self.nodes = {}

    def get_node_path(self, name):
        return self.root_path / self.nodes[name] if name in self.nodes else None

    def set_directory(self, node):
        self.nodes[node["name"]] = node["path"]

class CodingMemoryRail:
    def __init__(self, directory):
        self._coding_memory_dir = str(directory)

    def set_workspace(self, workspace):
        self.workspace = workspace

install = runpy.run_path(sys.argv[1])["install_coding_memory_path"]
with TemporaryDirectory() as tmp:
    state = Path(tmp).resolve() / "state"
    root = state / "agent" / "workspace"
    directory = root / "coding_memory" / "project-123"
    directory.mkdir(parents=True)
    install(CodingMemoryRail, state)
    rail = CodingMemoryRail(directory)
    workspace = Workspace(root)
    rail.set_workspace(workspace)
    assert not Path(workspace.nodes["coding_memory"]).is_absolute()
    assert rail.workspace.get_node_path("coding_memory") == directory

    # A code subagent may bind the same rail to the task workspace.
    rail.set_workspace(Workspace(state.parent / "task"))
    assert rail.workspace.get_node_path("coding_memory") == directory

    configured = Workspace(root)
    configured.set_directory({"name": "coding_memory", "path": "custom"})
    rail.set_workspace(configured)
    assert rail.workspace.get_node_path("coding_memory") == root / "custom"

    for invalid in ["relative", state / ".." / "task"]:
        try:
            CodingMemoryRail(invalid).set_workspace(Workspace(root))
        except ValueError:
            continue
        raise AssertionError("expected a private coding memory directory")
`, runner], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
});

test("retries only native projects.json lock acquisition, never the operation or release", () => {
  const runner = fileURLToPath(new URL("../../src/runtimes/jiuwenswarm/assets/multimodal-runner.py", import.meta.url));
  const result = spawnSync(python, ["-c", `
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
import runpy
import sys

install = runpy.run_path(sys.argv[1])["install_project_lock_retry"]
state = Path.cwd().resolve() / "private"
project = state / "profile" / "agent" / "projects.json"
for case in ["busy", "exhausted", "body", "release", "other", "nonblocking", "different", "outside", "wrong-cause"]:
    actions = []
    timeout = OSError("timeout acquiring projects.json lock")
    def fail():
        raise timeout from (PermissionError() if case == "wrong-cause" else BlockingIOError())

    @contextmanager
    def native(path, *, blocking=True):
        actions.append("enter")
        if case == "other":
            raise OSError("disk failure")
        if case not in ("body", "release") and not (case == "busy" and len(actions) == 3):
            fail()
        try:
            yield "acquired"
        finally:
            actions.append("release")
            if case == "release":
                fail()

    store = SimpleNamespace(file_lock=native)
    install(store, state)
    path = project.with_name("other.json") if case == "different" else project
    if case == "outside":
        path = state.parent / "projects.json"
    try:
        with store.file_lock(path, blocking=case != "nonblocking") as acquired:
            assert acquired == "acquired"
            actions.append("body")
            if case == "body":
                fail()
        assert case == "busy"
    except OSError as error:
        assert case != "busy"
        assert str(error) == "disk failure" if case == "other" else error is timeout
    expected = ["enter"] * (3 if case in ("busy", "exhausted") else 1)
    if case in ("busy", "body", "release"):
        expected += ["body", "release"]
    assert actions == expected, (case, actions)
`, runner], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
});
