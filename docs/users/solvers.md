# Choosing Solvers and Model Services

> English | [中文](./solvers.zh-CN.md)

This page covers models and agents for `harness`. The benchmark supplies the task and grading rules. `evaluation.solver` selects who answers. Start with SimpleAgent. For load tests see [inference workloads](benchmarks/inference-workloads.md). For kernels see the [kernel guide](benchmarks/kernel-npu.md).

To select individual Skills, plugins, MCP servers or subagents, see [resource activation](resource-activation.md).

| Goal | Start here |
| --- | --- |
| Pick an agent for the first run | [Choose a Solver](#choose-a-solver) · [SimpleAgent](#simpleagent-based-on-pi) |
| Configure an API, a judge or a subscription | [Services and judges](#model-services-and-independent-judges) · [Native login](native-auth.md) |
| Use Codex, Claude Code or a local program | [Codex](#codex) · [Claude Code](#claude-code) · [Runtime sources](#choose-a-runtime-source) |
| Load skills, plugins or subagents | [Native resources](#native-harness-resources) · [Tool permissions](#configure-tools-and-web-access) |

## Credentials and resources

Use only an environment reference such as `${MODEL_API_KEY}` for `api_key`. Select `auth: native` for the official CLI to authenticate during solving. Keep login directories and credentials outside source trees, build arguments and resources. Directory and list inputs reject known credential filenames. Renamed files and secrets embedded in code cannot be identified reliably.

Keep user information and credential query parameters out of `base_url`, including when it comes from an environment variable. A query such as `?api-version=2026` is allowed. The SDK's `collectCredentialReferences` checks replayable inputs and returns variable names without reading their values. Managed Claude `oauth.dpapi` and Kimi login directories' `device_id` are excluded from source snapshots or rejected in resources.

Pi and SimpleAgent accept files and directories in `pi.skills`. For example, `["./tools"]` discovers both `tools/direct.md` and `tools/audit/SKILL.md`. A directory with its own `SKILL.md` is one Skill. Its references are not separate Skills. Discovery observes `.gitignore`, `.ignore` and `.fdignore`. The SDK inventory callback receives the relative paths before publication, including disabled plugins. Manifest, settings and `dependencies.lock` JSON accept a UTF-8 BOM. Give file and inline MCP servers distinct names even when disabled.

Keep credentials outside project and resource trees. Source snapshots exclude local SSH and AWS state and reject sensitive tracked inputs. Resource lists and directories reject private attachments such as `id_ecdsa` and `_netrc`. For Pi and SimpleAgent, use a credential-free MCP URL without a query or fragment. Build package entry files before selecting an extension. The inventory check also covers disabled resources.

Built-in Solvers interpret their own runtime and resource fields. External Cordis Solvers own their entire config, including keys like `resources`. In a project build use `executable: ./build.sh` for a script relative to the command's working directory. A bare name uses PATH.

SDK clients can use `solverArgumentKind` to distinguish an interpreter entry script from literal arguments, and `solverResourceFormat.resourceLocation` to map resource IDs to snapshot paths. The optional final callback to `resolveSolverResources` validates the complete inventory including inactive resources before publication to the resource cache. Throw to reject it.

With `services.<name>.auth: native`, the solver uses the official login. Omit `base_url`, `api_key`, `api`, `provider` and `gateway`. See [Native subscription login](native-auth.md).

## Avoid conflicting native settings

Codex rejects conflicting service and native values for reasoning effort or context limits. The service's `contextWindow` controls both `model_context_window` and `model_auto_compact_token_limit`. To tune compaction independently, omit the service override and set both fields in the native file.

For SimpleAgent, the SDK's `resolveSolverResources` materializes inline `resources.settings` as `settings.json` in the snapshot. This replaces the captured settings file and leaves the original directory intact. Use the resolved tree for subsequent evaluations and omit the inline settings.

## Choose a runtime source

With the exceptions below, omit `evaluation.solver.config.runtime` or set `runtime: { version: latest }` to resolve the latest release during preparation. npm uses the configured registry's `latest` tag, which may point to an RC. TRAE uses the public stable channel. ZCode reads the CLI version from the latest GitHub release's source. Hermes uses the latest GitHub release. DeepAgents and JiuwenSwarm select the latest stable, non-yanked wheel on the configured Python index. Both the JSON and HTML forms of the Simple API are supported. An empty withdrawal reason still excludes a file. Dify uses the remote service.

`inspect` reports `latest` offline. Each `warmup` and new `run` resolves independently, so versions may differ. Check `runtimeProvenance.harnessVersion` or `runtimeProvenance.piSdkVersion` in `manifest.json` for the actual release. Workers, resume and retry reuse the archived inputs subject to the reproducibility limits below. Preparation fails if the registry is unavailable, the plugin version range excludes the release, or the release lacks a required patch. Configure access with `--network` or pin an exact version as shown below.

An exported TRAE or ZCode configuration can include a generated `runtime.releaseLock`. It identifies the release files by checksum or pins their source commit. Keep it intact so preparation and replay can find the same files after the upstream channel moves. For a new configuration, select a version and let the SDK generate a fresh lock. For versions outside the bundled mappings, the first lock needs network access to the versioned TRAE manifest or ZCode's published release list and CLI sources. The ZCode lookup checks the 100 most recent releases. Preserve the exported lock for older versions.

```yaml
benchmark:
  name: terminalbench
evaluation:
  solver:
    name: codex
    config:
      runtime:
        version: "0.166.0"
```

You can also use `runtime: { path: ./my-codex }` or `runtime: { source: local }`. Paths are relative to the experiment YAML. Recognized source checkouts are rebuilt from their current files. Supported CLI solvers can also use built packages or native executables. Local discovery uses the installation on the host running Evaluator. Docker requires a binary for the task platform. When submitting from Windows or macOS to Linux Docker, provide a supported source checkout or a Linux artifact if the installed binary cannot be moved.

| Solver / harness | Supported inputs |
| --- | --- |
| Codex, OpenCode, Qwen Code, ZCode | Recognized source checkouts built with Cargo, Bun, the Qwen build and bundle scripts, or pnpm, respectively. |
| Claude Code, CodeBuddy, Kimi Code, MiniMax Code | Exact npm releases, recognized installation directories, or npm packages. Options that require a pinned Evaluator patch are checked during configuration and preparation. |
| TRAE, ZCode | Releases with a verifiable release mapping, or supplied build artifacts with their resources. |
| SimpleAgent and Pi | Use the Pi SDK from the selected runtime. |
| DSH, Hermes, DeepAgents, JiuwenSwarm | `config.resources.path` selects resources and `config.runtime.path` selects runtime source. |
| Dify, other built-in or remote solvers | Configure the corresponding service or register a custom Solver through a [Cordis patch](../development/external-plugins.en.md). |

Local and Docker use uv to install the resolved `workswarm` version and its declared OpenJiuwen SDK. The minimum supported release is 0.2.11. Set `evaluation.solver.name: jiuwenswarm` and omit `config.runtime` and `config.resources`. Provide uv on PATH or set `UV_BIN`. Docker requires a Linux x86_64 uv binary. The initial installation needs access to Python 3.12 and package downloads. The release includes the headless CLI and requires no checkout or separate wheels.

| `config.runtime` | JiuwenSwarm source |
| --- | --- |
| Omitted or `{ version: latest }` | Resolve the latest stable release for each new run. Concurrent tasks and resumed runs reuse the archived version. Lookup failures stop preparation. |
| `{ version: "0.2.11" }` | Pin the release and skip latest-version discovery. Newer versions undergo distribution and entry point checks, though upstream interfaces can change. |
| `{ source: local }` | Local only. Discover a checkout or virtual environment via `JIUWENSWARM_CHECKOUT`, `JIUWENSWARM_BIN` or PATH. Set the binary variable to the absolute path of the environment's `jiuwenswarm-process`. |
| `{ path: ./jiuwenswarm }` | Use a checkout. On Local, run `uv sync` there or supply a matching CLI with `JIUWENSWARM_BIN`. Docker checkout builds still use `JIUWENSWARM_OPENJIUWEN_WHEEL` and `JIUWENSWARM_INTELLI_ROUTER_WHEEL`. |

For a local source lock, set `JIUWENSWARM_CHECKOUT` to the original project prepared with `uv sync` or set `JIUWENSWARM_BIN` to the absolute path of its matching `jiuwenswarm-process`. The snapshot excludes `.venv`. Keep the environment available for launcher and Python digest checks on retry. For replay on another host, prepare the matching version there and set `JIUWENSWARM_BIN` again.

The runner sends a request over stdin with `--run-json -` and reads the answer from the terminal JSONL result. Events may have a null payload. When a successful result has a null `output`, the runner uses the text received so far or an empty string. A stream without a terminal result retains its verified events and cannot succeed. Logs, memory databases and configuration stay in the attempt's private directory. Tools operate in the task workspace. Older checkouts retain the single JSON envelope protocol.

The JiuwenSwarm JSONL reader accepts up to 64 MiB per frame, excluding the line delimiter. The session can exceed that size across multiple frames. A malformed or oversized frame fails the solve and preserves the verified prefix. The legacy single JSON envelope remains limited to 64 MiB. See [session artifacts](reference/artifacts.md).

JiuwenSwarm stages each Docker candidate after container startup. Its release and standard source installations can reuse the final image across Skill revisions. Custom build steps retain their inputs. With version 0.2.11, a timeout acquiring the native `projects.json` lock can trigger at most two more acquisition attempts within the solve deadline. Writes never replay.

When provider usage is missing, the adapter compares the relay record, numeric checkpoint and native totals for the same solve. It retains known counts and marks incomplete coverage without summing overlapping sources or resending model calls.

Local and Docker set JiuwenSwarm's `timeout_seconds` from the remaining solve budget. `evaluation.solveTimeoutSeconds` overrides the task's solve limit. If both are absent, the remaining unit budget applies. The unit deadline always caps the solve. Set `evaluation.solver.config.jiuwenswarmTimeoutSeconds` to shorten it. For example, an eight-hour task with sufficient unit time can run past 600 seconds by default. With an explicit 600-second CLI limit, the evaluator grades the existing workspace if time remains and grading after timeout is enabled.

Run `arsi-evaluator inspect experiment.yaml` to see the source, detected layout, available version, and target platform in `solverRuntime`. Then run `arsi-evaluator warmup experiment.yaml` to prepare and verify the runtime in the task environment. In Docker-backed Ray or Ray Jobs experiments, Evaluator distributes the resolved runtime inputs.

### Match the input to the installation

- An installed CodeBuddy, Kimi Code, MiniMax Code or Qwen Code can be selected by its npm package directory or its declared command file. The package retains its sibling assets and dependency lock. Use the installed binary for standalone Claude Code, OpenCode and TRAE. Keep any companion files beside it. A supplied ZCode checkout uses the version in `apps/zcode-cli/package.json`.
- For DSH, use the pnpm workspace root, the installed `@deepseek-ai/dsh` package or its `lib/bin.js`. The Solver also needs the DSH SDK. Pi and SimpleAgent accept the Pi SDK package, its public entry or its installed `pi` command file. An arbitrary CLI cannot replace an SDK.
- For Hermes, provide the project with its PM activation scripts, lock and release stamp when its package version is `0.0.0`. For DeepAgents, choose a wheel, the Python project, or the monorepo root containing `libs/deepagents/pyproject.toml`. In a monorepo, `build` starts in the selected root and the installer uses the nested Python package. JiuwenSwarm source builds on Local require a prepared interpreter.

### Choose a source build

Keep the original Solver when a fork still speaks its native protocol. Evaluator prepares and runs the selected project. ARSI Application can optimize and deliver the source separately. A new Agent with its own execution protocol uses `name: custom`.

1. For an installed CLI or an official binary, keep the original installation method. Evaluator does not fetch a source checkout to replace a binary. Source-distributed releases retain the installation methods listed above.
2. For a standard project, provide only `runtime.path`. The Solver detects the layout and selects its build. For example, `runtime: { path: ../codex }` selects the Cargo workspace under `codex-rs`. For Pi or SimpleAgent, select the workspace root containing `package-lock.json` and `packages/coding-agent/src/index.ts`. A prebuilt SDK package remains a separate [supported input](deployment/runtime-verification.md).
3. For a project with a custom build that keeps the usual output, supply a nonempty `runtime.build` list with `path`. These steps replace the default source build for Codex, OpenCode, Qwen Code, ZCode, DSH and the Pi SDK. Hermes, DeepAgents and JiuwenSwarm execute them before installing or loading the Python project. The Solver still prepares its runner and checks the native interface. Builds execute with the permissions of the target environment, may require network access and have limited reproducibility. For a standard Codex checkout, Docker prepares rustup before an explicit `cargo` step. Run it in `codex-rs` and produce `target/release/codex`.
4. If the native CLI uses a different layout or output path, also supply `runtime.entry` as shown below. SDK and Python adapters expect their native project structure and reject `entry`. A build cannot be combined with a release version or `source: local`.

For a DSH checkout, the default build uses the pnpm version in the project's `packageManager`. An explicit `runtime.build` replaces those build steps. In both cases the Solver prepares a separate, pinned pnpm in the Evaluator runtime for native plugin installation. The same applies to a DSH package selected by path. Provision access to the npm registry or a configured mirror during environment preparation, even for a build that uses only local files. The plugin manager does not require a global pnpm installation. Switching plugins leaves the build recipe unchanged.

For example, a custom Qwen Code project can include its own `scripts/build-for-ci.mjs` to install dependencies and emit `dist/cli.js`. The Solver verifies the CLI and ACP protocol after the build.

```yaml
evaluation:
  solver:
    name: qwencode
    config:
      runtime:
        path: ../qwen-code
        build:
          - executable: node
            args: ["scripts/build-for-ci.mjs"]
```

### Build a compatible CLI

Use exactly one of `version`, `path` and `source`. For a native CLI with a different project layout, set `runtime.entry` alongside `runtime.path`. Omit `build` when the entry already exists. This example assumes a project with a pinned pnpm package manager and a Codex-compatible CLI.

```yaml
benchmark:
  name: terminalbench
evaluation:
  solver:
    name: codex
    config:
      runtime:
        path: ../my-code-agent
        build:
          - executable: pnpm
            args: ["install", "--frozen-lockfile"]
          - executable: pnpm
            args: ["build"]
        entry:
          executable: node
          args: ["dist/cli.js"]
```

Each command takes an executable, literal arguments and an optional working directory relative to the snapshot. For JavaScript or Python, use `node`, `python` or `python3` with a project-relative script as the first argument. For binaries, give a relative executable path. Keep paths inside the project. The commands execute during preparation with the permissions of the target build environment. Use trusted projects only. Local builds run on the host. Docker builds need a compatible toolchain. The CLI must pass its Solver's protocol checks.

For a compatible CLI written from scratch, a self-contained `.js`, `.cjs`, `.mjs` or `.py` outside the selected npm package can be passed directly as `runtime.path`. Only that file is copied. If the CLI needs more files, choose the project root and set `entry`. For a nonstandard npm fork using `build`, the Solver can infer an output from a single matching command in the `package.json` bin map. Specify `entry` if the map is ambiguous. An explicit entry takes priority.

For example, a Python fork supporting the Claude Code headless protocol can use this configuration. Docker uses the Evaluator's pinned Python. Local uses the requested interpreter on PATH. This example distributes only the two self-contained Python files.

```yaml
evaluation:
  solver:
    name: claudecode
    config:
      runtime:
        path: ./my-claude-cli
        entry: { executable: python3, args: [cli.py] }
        portable:
          files: [cli.py, tools.py]
environment: docker
```

Git checkouts use current tracked files and unignored additions, including changes under `src/session`. Include the lockfile, initialize submodules and remove credentials before staging. Keep results outside the source tree. Installed native CLIs selected with `source: local` use their actual installation on Local. When a dependency tree cannot be moved to Docker, provide an explicit checkout or a compatible build instead.

Check `manifest.json` for `runtimeProvenance`. Compare `runtimeSourceContent` and `runtimeDependencyContent` separately. `runtimeRecipeContent` identifies installation steps, launchers and probes. `runtimeContent` identifies the combined installation inputs. Native CLIs installed through the selected entry launcher also record the platform and entry checksum in `agent/solver-runtime.json`. The receipt includes a declared version or, when available, one unambiguous semantic version from the first line of `--version`. Offline inspection does not invoke the supplied program. Default installations may omit this file.

`runtimeReproducibility: limited` supports single-host execution. Local [resume](usage.md#resume-and-rebuild-reports) can only reuse completed results. This restriction applies to custom `build` commands, interpreter-based custom entries and direct reuse of host installations, except for supported Docker projects with explicit portable outputs. For Ray, new attempts on resume or retries, supply a portable binary or a recognized locked release package. Keep the original private `.solver-runtime` directory for retries. It can contain source code and should stay out of public reports.

`locked` indicates eligibility for distribution and recovery. Check `runtimeProvenance.runtimeArtifactMode` for the delivery boundary. A built-in source build (`built-on-target`) pins inputs and allows each target to build or reuse its cache. A staged checkout (`source-on-target`) can use target interpreters and libraries. Toolchains, system libraries and output bytes can differ. See `runtimeDependencyContent` when available. For identical artifacts, declare `runtime.portable` in a supported Docker project and check the `portable` mode, `runtimeArtifactContent` and platform. If the field is absent, check the installation method.

Managed ZCode uses a release tag to pin a source commit and archive digest and builds its CLI with pnpm on the target. The CLI version comes from the manifest at that commit. If the GitHub raw file service returns HTTP 5xx, the adapter reads the same file once through the configured GitHub API within the original timeout. Check for `preparation: build` in `inspect`. Select an existing executable with its companion resources through `runtime.path`.

Pi, DSH and JiuwenSwarm support `source: local` only on Local. For DeepAgents and Hermes, omit `runtime` to resolve the default release or provide a `path` or an exact version. The following dependencies determine whether an experiment can be resumed.

- Hermes pins a checkout or release commit but provisions the plugin environment at install time. Its transitive dependency graph remains `limited`. On Linux, Hermes 1.1.1 checks its packaged Node.js in a clean environment. Install `libatomic.so.1` on the host or in the image (the `libatomic1` package on Debian and Ubuntu). Setting `LD_LIBRARY_PATH` alone does not satisfy the check. The adapter supports the original in-process CLI and the gateway-backed one-shot CLI. The latter starts a sessions-only Hermes process for the attempt. Evaluator collects tool events and the selected session transcript, then stops the process it started. No preconfigured Hermes service or additional credentials are required.
- JiuwenSwarm pins the top-level release and resolves transitive dependencies during installation. Release, checkout and local installations all have `limited` reproducibility.
- Local DeepAgents requires POSIX. It prefers `UV_BIN` or `uv` on PATH. When uv is unavailable, it uses `PYTHON_BIN` or discovers Python 3.11 or later on PATH. The Python route requires venv and pip. Only the selected tool is passed to the installer. Dependency resolution at graph preparation time keeps reproducibility `limited`. Docker DeepAgents uses `uv pip compile` on the submitting host to generate a hashed wheel lock for Linux/amd64 and Python 3.12. Install uv there and ensure the required wheels are accessible.

The Hermes Docker runtime bundles `libatomic.so.1` for minimal task images. For custom Chat Completions services, the runner sets up the local relay before starting Hermes. The main process and delegates that inherit the configuration share the same relay for the attempt.

## Source input and independent delivery

In [Codex evaluations](deployment/codex-home.md), choose the program and optional resources independently. For a [Docker project using CustomSolver or a compatible native CLI](deployment/custom-artifacts.md), specify `runtime.entry` and `runtime.portable.files` to distribute verified outputs to Ray workers. The SDK can export the evaluated files from a completed run with a retained archive.

A Solver accepting a source directory can use the following runtime input instead of a local path. Replace the example repository, ref and subdirectory with a trusted project.

```yaml
runtime:
  repository:
    git: https://github.com/your-org/agent.git
    ref: v1.2.0
    path: packages/agent
    submodules: false
  entry: { executable: node, args: [main.mjs] }
```

Omit `path` for the repository root. Use `entry` only for a Solver with a custom entrypoint. The submitting host needs Git and public HTTPS access. Branches and tags resolve to a concrete commit at capture time. Pin the commit to reproduce that choice. Git metadata is removed before snapshotting. Links and implicit submodules are rejected. Opting in to recursive submodules contacts the project's public remotes. Only absolute HTTPS URLs and up to eight nested levels are accepted. Review the parent and all nested dependencies first. A checkout must still meet the Solver's own version, build, lock and runtime constraints.

### Load instructions and roles explicitly

Paths are relative to the experiment YAML. The role directory in this example contains one `agent.md`. If its YAML header specifies a name, use the directory name. Each attempt uses a separate directory.

```yaml
evaluation:
  solver:
    name: qwencode
    config:
      runtime: { version: '0.28.0' }
      resources:
        instructions: [./QWEN.md]
        plugins: [./extensions/arithmetic]
        subagents: [./agents/inspector]
        mcpServers:
          - { name: proof, transport: http, url: 'http://127.0.0.1:37429/mcp/reinspect' }
```

Use `solverCapabilities(name)` to inspect `resources`, `instructions` and `agentFormat` and `resolveSolverResources` to resolve explicit inputs. Codex and TRAE use `agent.toml`. Pi and SimpleAgent accept instructions and extensions. DSH configures subagent depth through Cordis. A prepared tree may be supplied through `resources.path`. Do not specify the same input twice. Execute code, plugins and MCP commands in a trusted isolated environment.

Program selection is independent of resource selection. The SDK does not discover, modify or roll back existing installations. Callers own selection, backup and delivery.

## Run your own program with YAML

`custom` launches a process in the task workspace. Paths resolve from the experiment YAML. For a standalone executable use only `runtime: { path: ./bin/agent }`. Siblings are excluded. A directory requires an entry. This example feeds a local GPQA prompt to Python. Print a final answer such as `Answer: B`.

```yaml
benchmark: { name: gpqa, config: { localPath: ./questions.csv } }
evaluation:
  solver:
    name: custom
    config:
      runtime:
        path: ./agent
        entry: { executable: python3, args: [main.py] }
      invocation: { input: stdin, output: stdout }
environment: local
```

Omit `invocation` for the default stdin and stdout protocol. For Node.js use `entry: { executable: node, args: [main.mjs] }`. Before a search, run `arsi-evaluator inspect experiment.yaml` to check the entry, host tools and target platform. An entry generated by a build is checked when the build runs. Docker builds use the image's tools. A portable build requires Linux amd64 Docker. To freeze a standalone program or project for multiple evaluations, use the [SDK runtime operations](sdk.md#keep-a-harness-fixed-across-experiments). Keep required companion files in a project directory. Do not put secrets in it.

- By default the program receives the prompt followed by a newline on stdin. Its final answer is up to 4 MiB of UTF-8 stdout. Use `invocation.args: ["--task", "{task}"]` to pass the prompt as one literal argument without shell expansion. Use `input: json` for one JSON line with `id`, `prompt` and optional `payload`. With `output: json` return an object with a nonempty string `finalText`. Send diagnostics to stderr. Nonzero exit, empty output, invalid JSON and excessive output fail the attempt.
- With `output: json`, a custom program can return `{"finalText":"ok","usage":{"inputTokens":120,"outputTokens":30,"totalTokens":150}}`. The program must count each parent and child request once across the solve. Input, output and their sum must be nonnegative safe integers. The optional total must equal the sum. Invalid usage fails the protocol check. Plain text and JSON without `usage` leave token counts unknown.
- Optional fields in `usage` include `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `costUsd` and `modelUsage`. Each model entry contains input, output and total counts with optional numeric details. Each group must balance, and grouped token counts cannot exceed the corresponding known solve totals. Omit unknown details. See [usage reporting](reference/results.md).
- Set `runtime.entry.executable` to `python`, `python3`, `node` or a project-relative executable. For interpreters the first argument is the relative script path. For compiled projects use e.g. `runtime.build: [{ executable: cargo, args: [build, --release] }]` with `entry: { executable: target/release/my-agent }`. Build steps run in order in an installed copy with an optional relative `cwd`. Provide the toolchain and dependencies. For a Python script without `runtime.portable`, the task image must provide Python. [Portable Python projects](deployment/custom-artifacts.md) use a private pinned interpreter. Use only trusted programs and builds.
- `ARSI_PROJECT_DIR` points to the installed project. If `resources.path` supplies `skills/<name>/SKILL.md`, the program reads skills from `ARSI_SKILLS_DIR`. The variable is absent without skills. The trace captures invocation boundaries and the answer. Internal tool events and token counts are not inferred.
- Programs that need no model can omit `services`. Configure a model service and opt into `invocation.modelEnv: true` to pass `MODEL_NAME`, `MODEL_API_KEY` and a configured `MODEL_ENDPOINT` to the solving process only. Use environment references for keys. Keep credentials out of output and arguments. Custom programs have no official release channel. For richer interaction use an [external Solver plugin](../development/external-plugins.en.md).

## Docker candidates and state across rounds

With the same task image, platform and installation inputs, revisions to dynamically loaded Skills, plugins, prompts and settings can reuse the final Solver image. DSH, Hermes, JiuwenSwarm, Pi, SimpleAgent and the built-in DeepAgents graph stage dynamic files after launch. Other native CLIs and Custom load their supported resources from the current snapshot. Dependency changes, source builds, editable custom graphs and custom builds that read resources can still require new images.

A candidate is part of the experiment identity. Start a new experiment for a different candidate. Resume and retry check the original candidate, retain completed results and allocate new containers and workspaces for new solves. Portable runs use archived inputs for replay. Each attempt gets private home, XDG and temporary directories. Steps that switch Unix users keep their state separate. Custom exposes `ARSI_STATE_DIR` for writable state. Users manage explicit persistent Local homes, storage selected by custom programs and server-side Dify state.

Supply initial inputs only. Native resource roots reject session history, trajectories, logs, runtime locks, undeclared databases and login files. JiuwenSwarm also checks native Agent directories and the home overlay under `templates/`. Explicit `initial-memory/MEMORY.md` and standalone `initial-memory/memory.db` snapshots are locked into the candidate digest and copied into `agent/workspace/memory/` on first initialization. Subsequent steps by the same user retain updates. Omit live databases and WAL or SHM files. Actual use depends on the native memory configuration. Skill references and plugin sources can contain legitimate database and log fixtures. Check the contents before sharing. Path validation cannot detect records or credentials disguised as ordinary text.

See [Docker native state storage](config.md#docker-native-state-storage) for the optional memory-backed mount.

## Select capabilities and resources

Use `evaluation.solver.config.capabilities` for explicit controls. Omit a field to keep its default. Duplicate declarations in flat and nested form are rejected. The existing tool table below describes the values. Codex accepts `shell: enabled` or `shell: disabled`. Claude Code also accepts `tools: { allow: [Read, Grep], deny: [Bash] }` and passes names to the native CLI. Tool filters do not isolate the filesystem or network. Use an appropriate execution environment. Unsupported capabilities and resource kinds are errors.

```yaml
evaluation:
  solver:
    name: codex
    config:
      capabilities:
        shell: disabled
        webSearch: disabled
        webFetch: disabled
        subagent: disabled
      resources:
        skills: [./instructions/product, ./instructions/format]
        nativeConfig: ./config.toml
        mcpServers:
          - { name: arithmetic, transport: http, url: "http://127.0.0.1:28964/mcp" }
```

Each resource list accepts individual local directories. A skill source may also be a parent directory. A Git entry such as `{ git: "https://github.com/your-org/project.git", ref: v1.0, path: skills/product }` selects one subdirectory. Use an explicit commit for reproducibility. The host needs Git and HTTPS access. Resolution records the commit and caches validated content under `~/.cache/arsi-evaluator/resources`. Skill folders for CLI solvers and CustomSolver accept `SKILL.md`, `references/`, `scripts/` and `assets/`. Supply trusted code only. Each selected file is limited to 8 MiB, the assembled tree to 32 MiB. Exclude credentials, links, dependency directories and private state. Names must be unique. Use either lists or an existing `resources.path` root. MCP servers may accompany either form.

With explicit Git sources, `inspect`, `doctor`, `warmup` and `run` resolve commits, fetch content and populate a local cache when loading YAML. HTTPS Git and nested submodules honor the submitting host’s `proxy.host` and `sources.github.repository` settings and support cancellation. Use local paths for offline checks.

CLI and CustomSolver skill snapshots also accept string-valued `metadata` and `agents/openai.yaml` containing `interface` and `policy.allow_implicit_invocation`. Declare MCP dependencies explicitly in the resource configuration. Disabling skills leaves independent plugins and settings available where supported. Explicit active skills conflict with that policy.

Use the SDK's `solverNames` and `solverCapabilities(name)` or inspect `solverRuntime.capabilities` before running. Adapters can impose additional version and transport checks. An HTTP endpoint must be reachable from the solve environment. Omit authentication, query strings and fragments from URLs. A stdio server uses `{ name: calc, transport: stdio, command: node, args: [server.mjs] }`. Provide the executable, dependencies and script in the target environment. Keep secrets out of arguments. Task servers and solver servers are combined with duplicate names rejected.

Capabilities describe the adapter contract. Check the model request, tool event and returned value for actual use. Exported configuration containing cache paths requires access to those snapshots. For transfer, include the active resources and update relative paths.

| Solver | List fields and native configuration | MCP transports |
| --- | --- | --- |
| Codex | plugins, skills, subagents, nativeConfig (TOML) | http, stdio |
| Claude Code | plugins, skills, nativeConfig (JSON) | http, sse, stdio |
| CodeBuddy, Qwen Code, Kimi Code, MiniMax Code, OpenCode, TRAE, ZCode | plugins, skills | http, subject to runtime negotiation |
| DSH, Hermes | skills, plugins with native manifests | http |
| Pi | plugins, skills, extensions, nativeConfig (settings.json) | http, sse |
| JiuwenSwarm | plugins, skills, packages, nativeConfig (config/config.yaml) | http |
| DeepAgents | skills, tools, middleware, subagents, path | http via graph |
| Dify | plugins, nativeConfig (workflow.yaml) or published app | none |
| SimpleAgent | plugins, extensions, packages, skills, nativeConfig (settings.json) | http, sse |
| CustomSolver | skills, plugins, nativeConfig (JSON) | http, sse, stdio declarations |
| choice-logprobs | no agent tools or resource lists | none |

Codex allows reasoning effort and summary, verbosity, context and compaction limits, personality, developer instructions, project documentation limits and fallback filenames, and compact prompt. Claude Code allows language, output style, thinking, effort, spinner tips and co-author attribution settings. Model routing and permission settings are reserved. Native resources can execute code. For CustomSolver, the program must read the supplied directories or declarations itself. The environment variables are `ARSI_RESOURCES_DIR`, `ARSI_SKILLS_DIR`, `ARSI_PLUGINS_DIR`, `ARSI_NATIVE_CONFIG` and `ARSI_MCP_SERVERS` (JSON). Only applicable variables are set. The evaluator does not start a custom program's MCP clients or control its internal tools.

### Native plugins and packages

```yaml
evaluation:
  solver:
    name: codex
    config:
      runtime: { version: '0.167.0' }
      resources:
        plugins:
          - ./arithmetic
          - { git: https://github.com/your-org/tools.git, ref: v1.0, path: plugins/review }
```

Each source selects one trusted package. Use a distinct directory name matching the manifest name. The directory is the selection key. Include the native manifest, code and assets. Provide dependencies in the runtime. The snapshot excludes installed dependencies and private state. Executable plugins can run arbitrary code with the solver’s access. Review hooks, tools and network use, and use isolation appropriate for that code. The loader rejects conflicting skill, agent and MCP declarations it can identify. It cannot infer the behavior of arbitrary code. For CLI plugins use a compatible CLI release. The supported resource kinds are available from `solverCapabilities(name)`, along with aliases, manifest names, the loader and runtime requirements.

| Harness | How the selected resource reaches the runtime |
| --- | --- |
| Codex | `.codex-plugin/plugin.json` or root `plugin.json` in a temporary marketplace under a private Codex home |
| Claude Code, CodeBuddy | Each directory goes to `--plugin-dir`. Include `.claude-plugin/plugin.json` or the CodeBuddy manifest for CodeBuddy. |
| Qwen Code | `qwen-extension.json` installed with the CLI in the private home. `extensions` aliases `plugins`. |
| Kimi Code | `kimi.plugin.json` or `.kimi-plugin/plugin.json`, using a private installed-plugin index compatible with Kimi 2.7 |
| MiniMax Code | Local plugin discovery under the private MiniMax data directory. The CLI must confirm the plugin is enabled. No third-party marketplace needed. |
| OpenCode | A self-contained module (`index.js`, `index.ts`, `index.mjs`) or package directory passed to native plugin configuration |
| TRAE, ZCode | Native local installation for TRAE and a temporary local marketplace for ZCode |
| Pi, SimpleAgent | `plugins` and `packages` select local Pi extension packages under `extensions/`. Declare `pi.extensions` and/or `pi.skills` in package.json. |
| JiuwenSwarm | `plugins`, `agentTemplates` and `agentGroups` select typed `packages/` directories with a matching `manifest.json` package_type. |
| DSH, Hermes, CustomSolver | Native DSH profile and Hermes installation, or a directory handed to a custom program. |

DSH and Hermes install selected skills under the private home’s `skills/` directory. For JiuwenSwarm plugins, list each skill in `manifest.json` as `{"skills":[{"dir":"./skills/review"}]}`. The headless agent registers the bare skill name. Duplicate skill directories across plugins and standalone skills are rejected.

When running `jiuwenswarm-process` independently, check your `config/config.yaml`. In JiuwenSwarm 0.2.5b1, a minimal Code configuration can register a skill on disk while omitting `skill_tool` from model requests. Add `SkillUseRail` once to `modes.code.rails` and keep all existing entries. If the list is missing, add it as shown below.

```yaml
modes:
  code:
    rails:
      - SkillUseRail
```

After installing the plugin, check that the model sees `skill_tool`. For example, if the plugin's `skills/review/SKILL.md` declares `name: review`, calling `skill_tool(skill_name="review")` should return the skill body from that file. Evaluator can supply the reader for a run even when this rail is missing from the user's configuration.

OpenCode’s bundled release prepares its plugin SDK and ripgrep with the runtime. A local or custom OpenCode build needs its own dependencies. Codex reads skill files using its shell, so keep shell access available when the task requires reading a skill.

Managed local and remote Ray Jobs resolve Solver resources on the submitting host. Use an absolute `resources.path`, a path relative to the YAML file, or a resource list supported by the Solver. `doctor` checks the resource directory on that host. At run time, Evaluator archives the selected files with their executable flags and sends them to Docker workers. Select a trusted directory containing only the resources you intend to share. Keep credentials elsewhere. Workers need no matching host mount. Remote MCP services must still be reachable from the task environment.

When running `pnpm ray:ensure` manually, operators can set `EVALUATOR_RESOURCES_DIR` to mount a directory read-only at `/builtin-experiment/resources` for a custom cluster setup. Managed local jobs ignore that environment variable and distribute the resources selected in the YAML file.

`solverCapabilities(name)` describes accepted configuration (`scope: declaration`). Check `patchRequired`, `patchVersion`, `policyRuntime` and `requires`. The runtime also checks the selected version, environment and network. CustomSolver hands resource locations to the program, which must load them. Single executables report `limited` because the interpreter or system libraries may change. With model environment variables enabled, Docker passes the key to its container helper over stdin. The program reads `MODEL_API_KEY`.

OpenCode prepares a locked plugin SDK and ripgrep for bundled releases, supplied executables and source builds. The SDK matches the bundled release. Other versions need a compatible plugin API. Even a local executable requires an npm cache or registry access on first preparation, since tasks can supply skills at run time. Warm the cache before offline runs.

To distribute a self-contained CustomSolver script through Ray Jobs, use a project directory, `runtime.entry` and `runtime.portable.files`. Prebuilt scripts need no `build` step. A standalone script path has limited reproducibility. To verify two Docker workers in the controlled Ray Jobs cluster, run `node scripts/ray-smoke/accept-extensions.mjs` in the coordinator. The check validates distinct worker receipts against random plugin and skill values. With BuildKit available on the coordinator, add `--python-project` to test a Python project and client reconnection. Add `--retry-project` to exercise a failed download and retry.

The default DeepAgents graph uses the attempt workspace. Docker installs a copy of the project to preserve the original resource digest. File tools and `execute` operate on the same files in the task container, so the verifier can inspect the results directly. On Local, the built-in file tools use the workspace as their virtual root and the default graph keeps the host shell disabled. Use `tools: none` to disable tools. Custom graphs select their own backend.

For DeepAgents, selecting named resources copies the default graph. The default graph loads HTTP MCP tools with a server name prefix. A custom graph must consume `mcp_servers` explicitly. Each directory under `tools`, `middleware` or `subagents` provides an `__init__.py` with a zero-argument `build()` returning one native object. Skills are mounted at `/skills/` in a temporary copy. Supply `resources.path` for your own graph instead.

The default graph mounts both selected skills and task skills. A task may supply a directory containing `SKILL.md` or a parent directory with multiple skills. Duplicate directory names and symlinks in skills cause startup to fail. Set `skills: disabled` to skip both sources. The graph passes the service's `reasoningEffort` to ChatOpenAI as `reasoning_effort`. The model determines the supported levels.

On the default graph, `subagent: disabled` removes both the SDK's general-purpose delegate and selected delegates. `tools: none` also removes filesystem and supplementary tools. The `mcp` switch separately controls declared MCP servers. A custom graph must implement `policy`, `skills_directories` and `reasoning_effort` in `build_agent_for_run`. The runner blocks forbidden calls observed by its recording middleware. Calls detected only on replay fail the evaluation after execution and cannot be undone. If a custom graph bypasses the middleware and omits calls from its results, Evaluator cannot verify which tools reached the model.

Dify plugins are workspace dependencies. Pair a workflow YAML via `nativeConfig` with `plugins: [./provider]`. Each plugin directory contains only `dependency.json` with an `identifier` equal to a marketplace dependency in the DSL (`publisher/plugin:version@sha256hex`). Console read access is required even when reusing a publication. The evaluator checks the exact installed identifier before importing or reusing the workflow. It never installs, upgrades or removes workspace plugins. For a published app the service manages all dependencies.

## Configure tools and web access

Set the following fields under `evaluation.solver.config`. Omitted fields and `default` preserve the harness defaults. Explicit restrictions take precedence over automatic permission approval.

| Field | Values | Effect |
| --- | --- | --- |
| `tools` | `default`, `none` | `none` disables built-in tools, including WebSearch, WebFetch and Evaluator’s automatic search fallback. MCP servers declared by the task, project or selected resources remain available. Add `mcp: disabled` to disable MCP as well. Use `shellTool: disabled` to disable just the Codex shell. |
| `webSearch`, `webFetch` | `default`, `enabled`, `disabled` | Control search and page fetching separately. With `tools: none`, both are disabled. |
| `subagent`, `mcp`, `skills` | `default`, `disabled` | Disable delegation, MCP connections or skill discovery. Codex and TRAE query their native skill list and disable each path. |

### Switches by Solver

All rows accept the six fields and values listed above. “Yes” means the harness can control that capability. The web columns also identify the tool source. “No built-in” refers to the default toolset. A project or project extension can supply its own implementation.

| Solver | `tools` | `webSearch` | `webFetch` | `subagent` | `mcp` | `skills` |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | Yes | Native or fallback MCP | Independent fetch via MCP | Yes | Yes | Yes |
| TRAE | Yes | Native or fallback MCP | Yes | Yes | Yes | Yes |
| Claude Code | Yes | Native / supplementary | Yes | Yes | Yes | Yes |
| CodeBuddy | Yes | Native or fallback MCP | Yes | Yes | Yes | Yes |
| Qwen Code | Yes | Native or fallback MCP | Yes | Yes | Yes | Yes |
| Kimi Code | Yes | Native or fallback MCP | Yes | Yes | Yes | Yes |
| MiniMax Code | Yes | Native or fallback MCP | Yes | Yes | Yes | Yes |
| ZCode | Yes | Fallback MCP | Yes | Yes | Yes | Yes |
| OpenCode | Yes | Native Exa | Yes | Yes | Yes | Yes |
| SimpleAgent | Yes | Pi / supplementary | Direct HTTP when explicitly enabled | No built-in | Yes | Yes |
| DSH  | Yes | Native / supplementary | Yes | Yes | Yes | Yes |
| Pi  | Yes | Pi / supplementary | Direct HTTP when explicitly enabled | Extension-provided | Yes | Yes |
| JiuwenSwarm  | Yes | Native or fallback MCP | Native default | Yes | Yes | Yes |
| DeepAgents  | Yes | Evaluator supplementary | project or supplementary fetch when enabled | Yes | Yes | Yes |

`tools: none` is compatible with `mcp: disabled` and either web field set to `disabled`. It conflicts with `webSearch: enabled` and `webFetch: enabled` because disabling built-ins disables both web tools. Omit `tools` to enable a web tool. Omit both web fields to keep only explicitly declared MCP tools.

Task networks `none` and `model-api` disable both WebSearch and WebFetch by default. Explicitly enabling either tool reports a configuration error. A domain allowlist permits fetching allowed URLs. Public search is disabled on allowlisted networks because the available search backends cannot enforce the same domain list.

Local file and shell operations run with the operating system user's permissions, including writable paths outside the task directory. Docker retains its configured user, mounts and network policy. CodeBuddy configures bypass for both the parent and child.

Evaluator prefers the harness's native web tools. Supplemental tools can help when native tools have no usable backend or require credentials the user has not provided. Hooks and model relays append supplemental evidence when a native failure can be paired with its call. With hosted tools or opaque results, the harness or model can select the supplemental tool.

With unrestricted web access, Exa-backed search and fetch call the public MCP tools `web_search_exa` and `web_fetch_exa` without model API keys. Search results require structured sources. Trajectories or web-tool logs record the backends and failed attempts. Pi and SimpleAgent use direct HTTP for their supplementary fetch. Supplementary fetch on a domain allowlist also uses direct HTTP and checks every redirect. See [web tool network policy](network.md#web-tool-network-policy).

For Hermes or DeepAgents installation, use `--network network.yaml` to configure package sources and proxies. WSL local needs a host-accessible proxy. Docker needs container-accessible addresses for the `build` and `runtime` stages. Include the local model gateway hostname in `noProxy`. See the [network guide](network.md).

The environment controls whether shell commands can access the network. For MMLU-Pro, `benchmark.config.solveNetwork: model-api` with Docker allows the solve container to reach only the model API. See the [MMLU-Pro Playbook](../../playbook/mmlu-pro/mmlu-pro-simpleagent.yaml).

## Generation limits and attachments

Set positive integers under `evaluation.solver.config`. `maxTokens` caps the output tokens in one model response. `maxTurns` caps iterations of the main agent during one solve, as counted by the harness. `contextWindow` configures the context capacity used for automatic compaction. Harnesses can compact earlier to reserve space for a response or a summary.

Solver values for `maxTokens` and `contextWindow` take precedence over the same service fields. Omitting both levels preserves harness and model defaults. An unsupported setting reports the harness and field name.

```yaml
evaluation:
  solver:
    name: claudecode
    config:
      maxTokens: 8192
      maxTurns: 12
      contextWindow: 200000
```

The table reports Docker behavior for the pinned versions. A pass requires an observed output cap or attachment bytes at the model endpoint, a stop at the requested main-agent turn count, or an actual compaction with the smaller window. Unsupported means the current harness or project entry rejects the setting.

| Solver / harness | `maxTokens` | `maxTurns` | `contextWindow` compaction | Image | PDF pages | Original PDF |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | Unsupported | Unsupported | Pass | Pass | Pass | Unsupported |
| TRAE CLI | Unsupported | Unsupported | Pass | Pass | Pass | Unsupported |
| Claude Code | Pass | Pass | Pass | Pass | Pass | Pass |
| CodeBuddy | Pass | Pass | Pass | Pass | Pass | Pass |
| Qwen Code | Pass | Pass | Pass | Pass | Pass | Pass on Chat Completions and Messages. Unsupported on Responses |
| Kimi Code | Pass | Pass | Pass | Pass | Pass | Unsupported |
| MiniMax Code | Pass | Pass | Pass | Pass | Pass | Unsupported |
| ZCode | Pass | Unsupported | Pass | Pass | Pass | Pass |
| OpenCode | Pass | Pass | Pass | Pass | Pass | Pass |
| SimpleAgent | Pass | Unsupported | Pass | Pass | Pass | Unsupported |
| DSH | Pass | Unsupported | Pass | Pass | Pass | Unsupported |
| Pi | Pass | Unsupported | Pass | Pass | Pass | Unsupported |
| JiuwenSwarm | Pass | Pass | Pass | Pass | Pass | Unsupported |
| DeepAgents | Unsupported | Unsupported | Unsupported | Pass | Pass | Pass |

The Evaluator patch for MiniMax Code 0.7.8 checks `maxTurns` before dispatching a main-agent model request. Docker runs with 200,000- and 36,000-token windows stopped at the requested 1 or 2 turns. Automatic checkpoints use a separate request path, and the last allowed turn can still produce a final answer.

Claude Code accepts windows from 100,000 to 1,000,000 tokens. Codex and TRAE configure the context window and automatic compaction threshold in `exec`. ZCode uses the model rules `properties.contextWindow` and `optionSpecs.maxOutputTokens.max`. JiuwenSwarm uses `react.max_iterations`, the model request's `max_tokens` and its native context engine. The DeepAgents project's Python factory owns model construction, the loop and summarization. Its current interface cannot override these limits for arbitrary graphs.

Images and rendered PDF pages require an image-capable model. Original PDFs require a PDF-capable model endpoint that accepts the harness's file format. The image column covers still images only. [Attachment modes and examples](multimodal.md)

## Choose a Solver

![Harness gives the solver only public inputs. Private tests are used during verification](imgs/05-framework-solver-harness.png)

| Solver | Purpose | Prerequisites |
| --- | --- | --- |
| `simpleagent` | Built-in Pi Agent for quality tasks and tool/file operations | Model API with tool calling; optional Pi resources |
| `dsh`, `pi`, `hermes`, `jiuwenswarm`, `deepagents`, `dify` | Run the selected Agent | Set `config.resources.path` to the native resources directory |
| `codex` | Codex CLI for text, images, PDF pages, commands, and workspace files | Model service with streaming Responses API and tool calling |
| `claudecode` | Claude Code for text, images, PDFs, and Bash in local and Docker runs | Model service with streaming Anthropic Messages API and tool calling |
| `zcode` | ZCode CLI for text, images, PDFs, and Bash in local and Docker runs | Model service with streaming Chat Completions, Responses, or Messages and tool calling |
| `trae` | TRAE CLI 2.0 for text, images, PDF pages, and shell commands | Model service with streaming Chat Completions, Responses, or Messages and tool calling |
| `codebuddy` | CodeBuddy Code for text, images, PDFs, and shell commands | Model service with streaming Chat Completions or Responses and tool calling |
| `qwencode`, `kimicode`, `minimaxcode`, `opencode` | Official Code CLIs for text, images, PDF pages and tool tasks | A streaming Chat Completions, Responses or Messages service |
| `choice-logprobs` | Candidate probabilities at one output position for MMLU | local environment; actual logprobs/top_logprobs support; disable thinking when needed |

Harness defaults to `simpleagent`. MMLU selects `choice-logprobs` and requires candidate probabilities from the service. See [scoring requirements](reference/scoring.md#mmlu-probability-scoring-and-service-requirements).

With Docker, plugin code can still run on the host and invoke tools through the task environment. A solver receives public input only. The benchmark or a private verifier grades the response. See [result files](reference/results.md).

## Model Services and Independent Judges

For supported endpoints, the evaluator starts a local relay for the solve. No separate deployment is needed. It replaces the local credential, forwards the native request body and streams the provider response while reading a copy for usage. It leaves `stream_options.include_usage` unchanged and passes errors back to the client, which controls retries. A service that omits usage may leave [accounting](reference/results.md) incomplete.

If Claude Code or Kimi Code receives HTTP 401 on the Messages route, check which authentication headers the service accepts. When the client uses `x-api-key`, the relay sends the provider credential in `x-api-key`. A service that accepts only `Authorization: Bearer` can reject the request. Check both protocol and authentication compatibility. After an authentication failure, check the number of valid grades. A response without usage cannot establish the charge.

Generation limits, tool restrictions and supplemental search are separate evaluation policies. They can change requests or validate tool events when applicable. For a native baseline, check the benchmark's tool policy and leave optional overrides unset.

This complete two-task example declares both the evaluated model and a judge:

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
  judge:
    model: ${JUDGE_NAME}
    base_url: ${JUDGE_ENDPOINT}
    api_key: ${JUDGE_API_KEY}
benchmark:
  name: simpleqa
  config:
    judgeService: judge
environment: local
run:
  maxUnits: 2
output:
  directory: ./results/simpleqa
```

Set all six environment variables as shown in [quick start](quick-start.md#3-set-model-variables), then `run` `doctor` and `run`. Replace `simpleqa` with `healthbench` to use its profile.

- `evaluation.solver.service` selects the solving service. If omitted, it prefers `services.default`, otherwise the sole service. Multiple non-default services require explicit selection.
- **SimpleQA/HealthBench** select judges through `benchmark.config.judgeService`; the evaluated model is not automatically used as judge. `init` generates judge variables. Use `judgeService: default` to reuse the default service explicitly.
- **Harbor/WorkBuddy** model verifiers use `evaluation.verifier.service`. Web requires a judge; Office model scoring is optional. See [Harbor](benchmarks/harbor.md). This differs from record-based benchmarks' `judgeService` field.

`api` defaults to `openai-completions`. With an explicit Chat Completions `base_url`, Pi/SimpleAgent and built-in judges send a client output cap only when an effective `maxTokens` is set. For SimpleAgent, `solver.config.maxTokens` takes precedence over the selected service value. Other providers and external harnesses retain their protocol-specific rules.

Use `maxTokens: 8192` on a service to cap replies. Supported adapters read `services.<name>.retry.maxAttempts`. Confirmed stream truncation may also trigger a whole-task retry. See [network retries](network-retry.md).

## SimpleAgent (Based on Pi)

SimpleAgent without a project provides supplementary search. Set `webFetch: enabled` to read known URLs through the Evaluator's direct HTTP tool. The tool needs no Exa account or MCP and respects the task network policy. Keep `webSearch: disabled` to expose fetch without search. Disabling subagents reports that no delegation tool is built in.

`simpleagent` is Evaluator's built-in solver, using the Pi SDK for the agent loop, model requests and tool calls. Without explicit resources, it runs with Evaluator's default instructions and tools. For example, `benchmark: gsm8k` selects default SimpleAgent and requires no Pi resources preparation.

Pi and SimpleAgent honor native `defaultTools`. Use `[read]` for read only, `[]` for no default tools or `["-bash"]` to remove the shell from the default set. Extensions, MCP and explicitly enabled supplementary capabilities are controlled separately. SimpleAgent can retain just `resources.settings` after its last skill is deactivated. Pi accepts HTTP and SSE servers in both `mcpServers` and `mcp/*.json`.

### Optional: Load Pi resources

Supply Pi resources to customize instructions, skills, extensions or settings. Apply this fragment while keeping services, environment and other fields:

```yaml
benchmark:
  name: gsm8k
evaluation:
  solver:
    name: simpleagent
    config:
      resources:
        path: ${PI_RESOURCES_PATH}
```

Set `resources.path` to a directory containing Pi extensions. `resources.settings` overrides the staged copy only.

Each attempt uses a separate Pi process. Before loading extensions, Evaluator writes the six capability settings to `PI_SOLVER_TOOL_POLICY`. Read that policy during activation before registering tools, connecting MCP, loading skills, or starting a child. Pass the same policy to children.

### Tool Command Timeouts

Tool commands have separate timeouts. Increasing the task budget does not make shell commands unlimited. To adjust them:

```yaml
benchmark:
  name: gsm8k
evaluation:
  solver:
    config:
      toolPolicy:
        shellTimeoutSeconds: 180
        shellMaxTimeoutSeconds: 600
```

Provide both fields; the maximum must be at least the default. This fragment retains default `simpleagent`. Actual tool call timeouts cannot exceed the maximum.

## Codex

The service’s `reasoningEffort` maps to Codex’s native `model_reasoning_effort`.

Each attempt gets a fresh `CODEX_HOME`. Codex reads the staged plugin configuration even with native authentication or MCP disabled. Local execution requires the selected CLI's `app-server` to support `skills/list`. The launcher retains built-in, plugin, selected, task and in-workspace project skills. It excludes discovered personal skills by path in the temporary configuration and stops if a second scan cannot confirm the exclusions. Set `skills: disabled` to exclude all discovered skills. The local execution directory's `solver-skills.json` reports counts by source and the total excluded. Verify actual skill use separately.

When Codex reports a malformed skill in a personal or ancestor skills directory verified outside the workspace and attempt home, only the `invalidExternal` count is recorded. In-scope errors, unknown or unverifiable paths and failed verification still stop execution.

To check the requests locally, set `EVALUATOR_CODEX_TEST_CLI` to a native Codex executable or `EVALUATOR_DEEPAGENTS_TEST_PYTHON` to a Python interpreter with DeepAgents and langchain-openai installed. Run `npx --no-install vitest run tests/integration/native-solver-boundaries.test.ts`. The tests use a loopback model service and synthetic credentials. Each real runtime test is skipped unless its variable is set.

Codex still runs through `exec`. The evaluator provides a separate `web_fetch` tool through its local MCP server, so a solver can fetch a page with search disabled. Disabling fetch also removes Codex's combined native search and page-opening tool. The supplementary search tool then returns source URLs. Set `webSearch: enabled`, `webFetch: enabled`, and `mcp: disabled` together to expose the native combined tool only. The model endpoint determines whether that tool can return page bodies. With MCP disabled, enabling fetch requires explicitly enabling search as well. Enabling search while explicitly disabling fetch also fails before startup. With `tools: none`, the evaluator removes both supplementary web tools and leaves independently declared MCP servers subject to the `mcp` setting.

`codex` runs Codex CLI in the task working directory on the local machine or in Docker. Evaluator installs the selected CLI release during environment preparation and authenticates with the selected model service. Save the following experiment YAML and set `CODEX_MODEL`, `CODEX_ENDPOINT`, and `CODEX_API_KEY` before running it.

```yaml
services:
  codex:
    model: ${CODEX_MODEL}
    base_url: ${CODEX_ENDPOINT}
    api: openai-responses
    api_key: ${CODEX_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
output:
  directory: ./results/codex
evaluation:
  solver:
    name: codex
    service: codex
```

- Set `base_url` to the API base, for example `https://api.openai.com/v1`. Codex sends requests to `/responses` under that base. `contextWindow` sets the automatic compaction threshold. The solver rejects the `maxTokens` and `retry` service fields.
- Codex uses `danger-full-access` and `approval_policy="never"` in local and Docker runs.
- For images and PDF attachments in `pages` mode, set `inputModalities: [text, image]` on the service. Codex passes both as images. Each attempt saves Codex events, the Evaluator trajectory, and stderr under `agent/`. See [image and PDF evaluations](multimodal.md).

## Claude Code

An explicit service `reasoningEffort` sets the main agent’s effort through the native `--effort` flag. The CLI resolves the setting against the model’s supported levels and selects the effort for subagents and auxiliary requests.

When task networking permits fetching, Claude Code enables native WebFetch for the main agent and subagents. The launcher sets `skipWebFetchPreflight` for those attempts to skip Anthropic’s domain safety lookup. Task networks `none` and `model-api`, `webFetch: disabled`, and `tools: none` all remove WebFetch.

Evaluator installs the selected Claude Code release for local and Docker tasks. Save this experiment YAML and set `CLAUDE_MODEL`, `CLAUDE_ENDPOINT`, and `CLAUDE_API_KEY` before running it.

```yaml
services:
  claude:
    model: ${CLAUDE_MODEL}
    base_url: ${CLAUDE_ENDPOINT}
    api: anthropic-messages
    api_key: ${CLAUDE_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
output:
  directory: ./results/claudecode
evaluation:
  solver:
    name: claudecode
    service: claude
```

- Set `base_url` to the API base. Claude Code sends requests to `/v1/messages` under that base and authenticates via `x-api-key`. Use `https://api.anthropic.com` for Anthropic or `https://api.deepseek.com/anthropic` for DeepSeek's compatible API.
- Claude disables its internal sandbox. The Docker task uses `bypassPermissions` and retains its configured user, mounts, and network. A local Linux run as root uses `dontAsk`. In local runs, native file tools such as Read, Write, and Edit are limited to the task workspace, including when resolving symlinks. Explicit tool exclusions apply in both modes. Bash runs with the permissions of the host or container process. On Windows, install Git for Windows and set `CLAUDE_CODE_GIT_BASH_PATH` to its `bash.exe` if Claude Code cannot find it.
- On Linux, the runtime sends model requests through an attempt-local relay and clears its temporary credentials from Bash's environment.
- For images and PDF pages, declare `image` in the service's `inputModalities`. For native PDFs, declare `pdf` and use a Messages endpoint that accepts document content blocks. See [image and PDF evaluations](multimodal.md).
- `maxTokens` sets the CLI output budget and the Messages API `max_tokens`. Set `contextWindow` between 100,000 and 1,000,000 tokens according to the model service's capacity. At 1,000,000, Evaluator selects Claude Code's `[1m]` mode, and the CLI strips the suffix from the model ID it sends to the service. The solver rejects `retry`. Each attempt saves events, the trajectory, and stderr under `agent/`.

## ZCode

If LiteLLM rejects ZCode’s `thinking` parameter on the Chat Completions route, check whether the model and proxy support the Responses API. When both support it, set `api: openai-responses` on the service and keep the `/v1` suffix in `base_url`. Evaluator preserves the native request parameters.

ZCode supplies search on the custom model route through a supplementary MCP server. `webSearch: enabled` conflicts with `mcp: disabled`. The native `WebFetch` tool can still run with MCP disabled.

Evaluator builds ZCode CLI from the resolved Git commit during runtime preparation. The first run or `warmup` needs access to GitHub and the npm registry. Later runs reuse the build. Warmup requires no model credentials. See [network configuration](network.md) for mirror settings.

```yaml
services:
  zcode:
    model: ${ZCODE_MODEL}
    base_url: ${ZCODE_ENDPOINT}
    api: openai-completions
    api_key: ${ZCODE_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
  preparation:
    environmentTimeoutSeconds: 1800
    roundTimeoutSeconds: 1800
output:
  directory: ./results/zcode
evaluation:
  solver:
    name: zcode
    service: zcode
```

The preparation timeouts allow up to 30 minutes for the initial build and can be adjusted for your network.

Use the API base URL. Chat Completions and Responses usually use a URL ending in `/v1`. The solver also accepts `api: openai-responses` and `api: anthropic-messages`. Omit `retry`.

The service’s `reasoningEffort` sets `reasoningLevel` in ZCode’s native model selection. ZCode resolves the level against the model’s capabilities and chooses the effort for WebFetch, WebSearch, and background requests.

ZCode enables Bash in local and Docker runs. Use local mode for trusted tasks since Bash runs with the host process's permissions. Install Git Bash for Bash tools on Windows. Use Docker for tasks that need container isolation.

For images and PDF pages, declare `image` in the service's `inputModalities`. For native PDFs, declare `pdf` and use an endpoint that accepts PDF input. Each attempt saves redacted session events, the Evaluator trajectory, and stderr under `agent/`. See [image and PDF evaluations](multimodal.md).

## TRAE CLI

This TRAE version sends its native `model_reasoning_effort` setting over Chat Completions. To set the service’s `reasoningEffort` explicitly, use `api: openai-completions`. For Responses and Messages, omit the field.

TRAE's native WebFetch works independently of MCP. Native search needs working credentials. Setting `mcp: disabled` removes the evaluator's supplementary search service.

Evaluator downloads and caches the selected official `traecli` release on x64 Windows, WSL, and Linux Docker. Before installation, Evaluator checks the target platform, file size and SHA-256 against the release manifest. It supports older standalone binaries and newer Linux `.tar.gz` and Windows `.zip` bundles. Extraction uses `tar` on Linux or the system `tar.exe` on Windows and keeps the executable and required helpers. The first run or `warmup` needs access to the TRAE release CDN. Warmup requires no model key. Download proxies use the [network configuration](network.md).

Set `TRAE_MODEL`, `TRAE_ENDPOINT`, and `TRAE_API_KEY` before running this experiment.

```yaml
services:
  trae:
    model: ${TRAE_MODEL}
    base_url: ${TRAE_ENDPOINT}
    api: openai-responses
    api_key: ${TRAE_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
  preparation:
    environmentTimeoutSeconds: 900
    roundTimeoutSeconds: 900
output:
  directory: ./results/trae
evaluation:
  solver:
    name: trae
    service: trae
```

- The selected service's `api` controls the request path. TRAE appends `/chat/completions` for `openai-completions`, `/responses` for `openai-responses`, or `/messages` for `anthropic-messages` to `base_url`. Include any API prefix required by the service (for example, `/v1` for LiteLLM). Omit the service fields `maxTokens` and `retry`.
- WSL uses Bash and native Windows uses PowerShell. Both use `danger-full-access` with approval set to `never`.
- Set `inputModalities: [text, image]` for images and PDF `pages` attachments. Use pages mode for PDFs. Each attempt saves redacted session events, the Evaluator trajectory, and stderr under `agent/`. See [image and PDF evaluations](multimodal.md).

## CodeBuddy Code

An explicit service `reasoningEffort` sets the main agent’s effort through the native `--effort` flag. The CLI resolves the setting against the model’s supported levels and selects the effort for subagents and auxiliary requests.

Version 2.183.0 uses a pinned patch so `skills: disabled` disables project and plugin skills. The same plugin's MCP tools remain available when `mcp` is left at its default.

Evaluator installs and caches the selected `@tencent-ai/codebuddy-code` release on x64 Windows, WSL, and Linux Docker. The first `warmup` or run uses the configured npm registry. Warmup requires no model key. Set `CODEBUDDY_MODEL`, `CODEBUDDY_ENDPOINT`, and `CODEBUDDY_API_KEY` to run this example.

```yaml
services:
  codebuddy:
    model: ${CODEBUDDY_MODEL}
    base_url: ${CODEBUDDY_ENDPOINT}
    api: openai-completions
    api_key: ${CODEBUDDY_API_KEY}
    contextWindow: 200000 # Set to the selected service's context capacity.
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
  preparation:
    environmentTimeoutSeconds: 900
    roundTimeoutSeconds: 900
output:
  directory: ./results/codebuddy
evaluation:
  solver:
    name: codebuddy
    service: codebuddy
    config:
      maxTurns: 2000
```

- Set `base_url` to the API base, such as `https://api.openai.com/v1`. You can also select `api: openai-responses`. `services.<name>.contextWindow` sets the model's native `maxInputTokens`, which CodeBuddy uses to calculate when to compact. `maxTokens` sets the model output limit. Omit `retry`.
- `evaluation.solver.config.maxTurns` accepts a positive integer and maps to CodeBuddy's native `--max-turns`, limiting agentic turns per solve. When omitted, Evaluator leaves the CLI default unchanged. The turn limit and `evaluation.solveTimeoutSeconds` apply independently; whichever is reached first ends the solve.
- Native Windows exposes PowerShell. WSL and Docker expose Bash. Local commands run with the host process's permissions, so use local mode for trusted tasks. Docker commands run in the task container.
- A workspace `.codebuddy/models.json` can override the selected endpoint. The solver reports an error before starting CodeBuddy when the file is present. For images and PDF `pages` attachments, declare `inputModalities: [text, image]`. Declare `pdf` to send original PDF files. Each attempt saves redacted events, trajectory, and stderr under `agent/`. See [image and PDF evaluations](multimodal.md).

## Qwen Code, Kimi Code CLI, MiniMax Code and OpenCode

Evaluator verifies and applies version-specific patches to CodeBuddy 2.183.0, Kimi 2.7.0, and MiniMax 0.7.8 during installation. CodeBuddy can disable project and plugin skills. Kimi can disable skills and project MCP, and MiniMax can disable project MCP and enforce its main-agent turn limit before dispatch. Solver provenance records `capabilityPatchSha256`. The installation contains `capability-patch-receipt.json` with the upstream and patched SHA-256 of each file.

Select `qwencode`, `kimicode`, `minimaxcode`, or `opencode` in `evaluation.solver.name`. Evaluator defaults to the latest official CLI releases in an isolated runtime. Kimi Code reuses login state only in explicit native mode.

| Solver | Package | Tested reference version | `solver.config.maxTurns` |
| --- | --- | --- | --- |
| `qwencode` | `@qwen-code/qwen-code` | `0.28.0` | Native `--max-session-turns` / `model.maxSessionTurns`, plus a model-request ceiling because ACP can ignore the startup limit |
| `kimicode` | `@moonshot-ai/kimi-code` | `2.7.0` | Native `loop_control.max_steps_per_turn` |
| `minimaxcode` | `@minimax-ai/code` | `0.7.8` | Native `exec --max-steps` |
| `opencode` | `opencode-ai` | `1.19.6` | Native `agent.build.steps`, plus a model-request ceiling: the native setting only prompts the model to wrap up |

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
    api: openai-completions
    reasoningEffort: low
    maxTokens: 65536
    # Declare image only when the selected model supports it.
    inputModalities: [ text, image ]
benchmark:
  name: mmlu_pro
  config:
    solveNetwork: model-api
environment: docker
evaluation:
  solveTimeoutSeconds: 600
  solver:
    name: qwencode # kimicode, minimaxcode, or opencode
    config:
      tools: none
      mcp: disabled
      webSearch: disabled
      webFetch: disabled
      maxTurns: 2000
```

`maxTokens` sets the per-response output cap, `maxTurns` sets the native step limit, and `evaluation.solveTimeoutSeconds` sets the solve deadline. At limits of 1 and 2, Qwen, Kimi, MiniMax, and OpenCode issued 1 and 2 main-agent requests respectively. Omitted solver limits use the service settings and CLI defaults. MiniMax custom models default to 16,384 output tokens. Kimi omits its native output cap on Chat requests, so Evaluator applies an explicit `maxTokens` at the relay. Unknown custom models in Kimi and MiniMax default to a 200,000-token window. Set `contextWindow` for the actual service capacity.

For direct and gateway services all four select Chat Completions, Responses, or Messages from the selected service's `api`. An explicit service `reasoningEffort` selects a native session effort in Qwen Code, Kimi Code and OpenCode. MiniMax Code receives it through its native `--effort` flag. The CLI decides how the selected effort is encoded and whether secondary requests inherit it. Qwen Code's native selector starts at `low`. Real model credentials remain in the relay process; child CLIs receive a temporary local token. Qwen, Kimi, and OpenCode receive initial images over native ACP; MiniMax uses native `exec --file`. OpenCode transmits original PDFs over all three APIs. Qwen supports original PDFs on Chat Completions and Messages, and requires pages on Responses. Kimi drops binary ACP resources. MiniMax sends a file reference without the PDF bytes. Use pages mode for these two CLIs. Task skill directories and MCP servers are passed to the selected CLI when enabled.

When built-in tools are disabled, CLI model requests retain only registered MCP tool declarations. Evaluator also skips its automatic search fallback. Search tools provided by a task’s MCP servers follow the MCP setting and the task’s network policy.

OpenCode's native `websearch` uses Exa and can run with MCP disabled. For Qwen, Kimi and MiniMax, disabling MCP removes the supplementary search server. Whether native search can return sources depends on the model route and credentials. Check the actual tool result in the attempt.

MiniMax installation verifies its native SQLite module; if its prebuilt binary cannot be downloaded, the native installer may require Python, make and a C++ compiler. Node 24 is required; OpenCode installs the official platform binary. Use [network configuration](network.md) for registry and Docker sources. If a registry mirror has not synchronized MiniMax `0.7.8`, set `sources.npm.registry` to `https://registry.npmjs.org`. Run `warmup` before `run`; four [MMLU-Pro examples](../../playbook/mmlu-pro/) are provided.

Artifacts retain native JSONL/ACP events, final text and usage. ACP `usage_update` is context occupancy, not cumulative usage. Evaluator uses native final usage when available and otherwise complete model-response usage; unreported usage remains missing.

## Native Harness resources

Choose a Harness by `evaluation.solver.name`. Use `skills/` or `plugins/` for DSH and Hermes, `extensions/` for Pi, `config/` for JiuwenSwarm, `langgraph.json` for DeepAgents and `workflow.yaml` for Dify.

| Harness | Conditions |
| --- | --- |
| DSH | The six switches target the pinned 0.2.2-rc.1 runtime. Explicit search or fetch requires the selected profile and model service to expose `web_search` or `web_fetch`. The search plugin can fall back to supplementary search. |
| Pi | With `webFetch: enabled`, Pi prefers the Evaluator’s direct HTTP `web_fetch` tool, which works with `mcp: disabled`. It replaces common fetch-only tool names and tools named in `pi.webFetchTools`. Leaving `webFetch` at `default` keeps the project's tools. `pi.webSearchTools` names search tools, and assigning a tool to opposing policies is a configuration error. The same rules apply to aliases in `simpleagent.resources`. |
| JiuwenSwarm | Fetch defaults to the project configuration. Explicit fetch can activate the native fetch tool. With `mcp: disabled`, supplementary search is removed. Explicit search then requires a native search tool visible to the main session. A tool name in the config alone is insufficient. |
| DeepAgents | The graph returned by `build_agent_for_run` controls built-ins, fetch, delegation, MCP and skills. The maintained example provides fetch. When explicitly enabled, Evaluator also provides a supplementary fetch tool to the graph. The evaluator's search and fetch tools can still run with MCP disabled. |

JiuwenSwarm disables its inner sandbox and approval prompts. The main agent and the three default children (`statusline-setup`, `explore_agent`, and `plan_agent`) can load task and project skills through their own native `skill_tool`. The optional `code_agent` and `browser_agent` also get their own readers when enabled. Setting `skills: disabled` removes skill discovery and the reader from these sessions. File tools retain their configured access. By default, the project selects the available web tools. Set `webFetch: enabled` to enable the native `fetch_webpage` tool or `webFetch: disabled` to remove it from the model's tool list while keeping other tools available. Hermes uses a local terminal with approvals off. DeepAgents graphs and remote Dify workflows control their own execution backends. Adapters reject restrictions they cannot enforce.

### Verify a Skill on Ray

The [Pi baseline](../../playbook/gsm8k/gsm8k-pi-ray.yaml) runs two GSM8K questions with native settings. [Pi with a Skill](../../playbook/gsm8k/gsm8k-pi-with-skill-ray.yaml) adds only the [check-units Skill](../../playbook/resources/arithmetic/skills/check-units/SKILL.md). Set `MODEL_NAME`, `MODEL_ENDPOINT` and `MODEL_API_KEY`, prepare [Ray and Docker](usage.md), then run `arsi-evaluator run playbook/gsm8k/gsm8k-pi-with-skill-ray.yaml` from the checkout. Resource paths resolve relative to the YAML file.

Omit `resources` to exercise the default program. Select individual files or directories to evaluate a change. An ARSI export uses the same Solver configuration and can be run directly with Evaluator. Check the worker's input digest and look for a `read` of `check-units/SKILL.md` and its returned text in the trajectory. The model may answer correctly without opening the Skill.

### Choose a runtime and optional resources

Choose `evaluation.solver.name` first. Omit `resources` to run DSH with its native profile, Hermes without additional plugins, Pi with default settings or JiuwenSwarm with its native configuration. DeepAgents defaults to `create_deep_agent` with an OpenAI-compatible model. For source customization, select a supported checkout or package with `runtime.path` and supply `resources.path` independently.

| Solver | Native files under `resources.path` |
| --- | --- |
| Codex, Claude Code, Qwen Code, Kimi Code, MiniMax Code, OpenCode, ZCode, TRAE, CodeBuddy | `skills/<name>/SKILL.md` in an isolated home. Duplicate names fail staging. |
| DSH, Hermes | `skills/<name>/` for standalone skills, `plugins/<name>/` with the native `package.json` or `plugin.yaml` respectively |
| Pi | `skills/`, `extensions/`, `settings.json` or `AGENTS.md`. Skills alone are sufficient. |
| JiuwenSwarm | `skills/`, `config/`, `templates/`, `packages/`, `agent/`, `plugins/` and optional `initial-memory/`. Staging the candidate updates skill and package catalogs in the private home. |
| DeepAgents | `langgraph.json`, `pyproject.toml` and the Python module defining `build_agent_for_run` |
| Dify | `workflow.yaml`. For an existing text workflow, omit resources and set `config.dify.baseUrl`, `config.dify.appId` and `DIFY_APP_API_KEY` on the execution node. This mode calls the published workflow without Console writes. |

The following example adds plugins to DSH.

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 2
  timeoutSeconds: 900
output:
  directory: ./results/gsm8k-dsh
evaluation:
  solver:
    name: dsh
    config:
      resources:
        path: ${DSH_RESOURCES}
```

Point `DSH_RESOURCES` at the directory containing `plugins/`. Start a new run after modifying resources.

| Harness declaration | Behavior |
| --- | --- |
| `dsh` | Prepare and run through DSH; see [DSH output](usage.md#dsh-tool-output) |
| `deepagents` **Beta** | Set `graphs.agent` in `langgraph.json` to `./agent.py:build_agent_for_run`. The evaluator passes the run policy, task MCP servers, skill directories and middleware to the factory before it builds the main graph and its children. Preparation rejects the old `:agent` reference. |
| `hermes` **Beta** | Hermes adapter |
| `jiuwenswarm` **Beta** | Jiuwenswarm adapter |
| `pi` **Beta** | pi with release artifact and settings digest validation |
| `dify` **Beta** | Install a remote application with the SDK, then execute its Workflow; see below |

Some harnesses require preinstalled local runtimes or dependency installation during Docker preparation. Local directories do not automatically become container/remote paths. Check resource and harness deployment requirements before choosing a [Playbook](../../playbook/README.md) environment.

Specify existing installations with Solver settings such as `dshhome`, `dshprofile`, `hermeshome`, or `jiuwenswarmhome`. `jiuwenswarmTimeoutSeconds` applies only to that harness. Additional pi settings use `evaluation.solver.config.pi.settings`, unsupported by other harnesses.

Local Pi, DSH, Hermes and JiuwenSwarm create a separate writable directory per attempt and clean it up afterwards. Installations remain cached. Explicit `dshhome`, `hermeshome` and `jiuwenswarmhome` directories persist. Their existing skills, plugins, settings and history can affect later attempts. Use a dedicated persistent home only when cross-task state is intentional.

For local DSH, the CLI can run text tasks without a separate image SDK. To run image tasks, the selected CLI must resolve both `@deepseek-ai/dsh-sdk-client` and `@deepseek-ai/dsh-llm/assistant-stream` from matching releases. Use the validated CLI version 0.2.2-rc.1. Inspect reports missing or mismatched packages without importing them. The evaluator leaves the selected installation untouched. Explicit `runtime.source: local` records the CLI and installed dependencies separately, including the optional SDK. This mode remains limited to a single local experiment.

DSH resolves npm `latest` by default and checks the plugin’s `peerDependencies["@deepseek-ai/dsh"]` range when present. Select `runtime: { source: local }` to reuse a local CLI.

Runtime identity and resource digest are recorded separately.

For DSH, `services.<name>.contextWindow` sets the selected model's native context capacity for compaction. On the built-in DeepSeek API-key route, an explicit context size supplies a local catalog entry for the selected model. Leave room for the output cap and the profile's compaction headroom (65,536 tokens by default). DSH's ordinary task loop has no native `maxTurns` setting. Use `evaluation.solveTimeoutSeconds` to set a solve deadline.

## Docker Preparation and Networking

The solver selects agent behavior; the task environment selects an existing image or a Dockerfile build. Choosing `simpleagent` or `dsh` does not directly select an image download method. `warmup` makes no model calls, but prepares task images, Evaluator's shared Node runtime and installation dependencies required by the selected harness. Available caches are reused.

A single warmup may include both Dockerfile `FROM` pulls and explicit acquisition of existing images such as Node. The former uses Docker daemon/BuildKit networking; the latter uses the network file's `docker.mirrors` and `docker.pull`. Even with `docker.pull.method: docker`, Evaluator rewrites the image reference before asking Docker to download it. See [warmup downloads](deployment/network.md#image-and-dependency-downloads-during-warmup) for configuration boundaries across image acquisition, build-time dependency installation and runtime installation.

## Dify

For Dify, point the resource directory at the folder containing `workflow.yaml`.

```yaml
services:
  default:
    model: dify-internal-binding
    base_url: http://127.0.0.1:9/v1
    api_key: ${MODEL_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 2
  timeoutSeconds: 900
output:
  directory: ./results/gsm8k-dify
evaluation:
  solver:
    name: dify
    config:
      resources:
        path: ${DIFY_RESOURCES}
      dify:
        baseUrl: ${DIFY_BASE_URL}
        registryPath: ${DIFY_REGISTRY_PATH} # optional
```

`resources.path` selects the Dify workflow. `dify.baseUrl` is the service address, such as `https://dify.example`, without `/v1`, `/workflows/run`, credentials, query parameters, or fragments. Installation and execution both use this address, overriding the SDK's `DIFY_BASE`. The Workflow accepts text input `task` and returns text `report` or `answer`; other output objects are saved as JSON text.

Set `DIFY_ADMIN_API_KEY` or both `DIFY_EMAIL` and `DIFY_PASSWORD` on each installation node. The installer reads Console credentials from environment variables and fails immediately if they are missing. It creates a Service API key after publishing the workflow. Configure installation credentials separately on each Ray node.

For an existing app, `DIFY_APP_API_KEY` selects the service route. The supplied `dify.appId` appears as `declaredAppId` with identity status `unverified`. For imported workflows, `appId` comes from the installation receipt. When available, `workflowId` identifies the workflow in a service event. Remote workflows can change. Both modes report `workflowRevision: unverified` and `runtimeReproducibility: limited`.

services retains required framework metadata. In this example `MODEL_API_KEY` only satisfies service binding and no request goes to the placeholder address; model binding belongs to the Dify application. Service or Solver `maxTokens` does not change Workflow model parameters.

`dify.registryPath` selects the installation record file, relative to the YAML directory. By default it uses `dify/<service-address-digest>/installations.json` below the SDK's default registry directory. Concurrent attempts sharing a file on one machine use a file lock and create one application. Remote nodes have separate records; installation is not deduplicated across nodes. An explicit registry containing the same workflow for another service is rejected; choose another file. Registry files contain Service API keys and must not be committed. Run artifacts only contain credential-free installation evidence. Applications remain installed in persistent mode after evaluation.

Import mode records workflow content and runner version. The evaluator cannot verify the remote platform version or detect external changes to a published workflow.

**The Dify harness does not sync generated files back to task environments.** Office and repository-editing tasks need SimpleAgent or another Harness that writes through EnvironmentSession. The [Office Dify YAML](../../playbook/workbuddy/workbuddy-office-dify.yaml) only demonstrates configuration.

## AgentX Service Performance

AgentX uses `infer-engine`. Selecting `benchmark: agentx` routes load through the `agentx-replay` driver. Set `evaluation.target` and `evaluation.workload`. The driver does not belong in `evaluation.solver`. For a finite replay, set `evaluation.workload.traces`. Check measurement conditions and request coverage before reporting a comparable result.

[Quick start](quick-start/agentx.md) · [AgentX guide](benchmarks/agentx.md) · [AISBench](benchmarks/aisbench.md)

[User guide](README.md) · [Daily operations](usage.md) · [Configuration reference](config.md)
