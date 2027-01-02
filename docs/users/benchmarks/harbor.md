# Integrating Harbor Datasets Through Configuration

> English | [中文](./harbor.zh-CN.md)

Harbor evaluates task directories containing instructions, environment declarations, and verification entry points. This guide covers custom sources, image selection, networking, and file delivery. See [WorkBuddy](workbuddy.md) for scenarios and judge requirements.

## Task Hardware Requirements

Top-level `hardware` selects `npu` (default) or `gpu`. Task declarations `gpu`, `gpus`, and `gpu_types` are preserved: GPU tasks report a hardware mismatch under NPU selection, or GPU execution not implemented under GPU selection. Diagnostics identify the task and declaration, use `BENCHMARK_UNSUPPORTED`, and follow `run.onError`.

Checks cover solve environments, separate verifiers, multi-step tasks, and recognized Compose GPU declarations before image builds or task container creation. Tasks without GPU requirements retain existing behavior. NPU selection neither mounts devices nor ports CUDA code.

## Add a Dataset with YAML Only

A dataset with `task.toml`, `instruction.md`, `environment/` and `tests/` for each task can use `harness` directly. This one-task example uses the Terminal-Bench 4.0 archive to show where the source and scoring rules belong.

```yaml
protocol: harness
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
benchmark:
  name: harbor
  config:
    dataset: terminal-bench@4.0.0
    source:
      kind: archive
      url: https://github.com/harbor-framework/terminal-bench/releases/download/v4.0.0/terminal-bench-prebuilt-v4.0.0.tar.gz
      sha256: 6d2c57cbcb1a75b5cdc0b0f989747fa68cdc65df8ff0a6893045a70ced7e668e
      root: tasks
    tasks:
      root: .
      id: task.name
      expectedCount: 66
    taskProfiles:
      terminal-bench/vpp-loss-divergence:
        workdir: /app
    scoring:
      primary: reward
      passThreshold: 1
evaluation:
  solver:
    name: simpleagent
    service: default
  verifier:
    name: harbor-shell
environment:
  name: docker
  config:
    platform: linux/amd64
run:
  maxUnits: 1
  timeoutSeconds: 86400
```

Use the [built-in experiment](../../../playbook/terminalbench/terminalbench-4.0.yaml) to run Terminal-Bench directly. For your own dataset, replace the archive URL, SHA-256, paths, expected count, task overrides and scoring rules. Select the agent in `evaluation.solver` and grading in `evaluation.verifier`.

Omit `source` to fetch tasks from Harbor by `dataset`. Alternatively use a fragment below under `benchmark.config`. The first uses the pinned [DeepSWE](../../../playbook/deepswe/deepswe-simpleagent.yaml) commit. Adjust `dataset`, task selection and scoring when switching sources.

```yaml
source:
  kind: github
  repository: datacurve-ai/deep-swe
  revision: 0b9fabbb63b9104d678fe965e1632f2dd9eaa2ea
  path: tasks
  exclude: [tasks/README.md]
tasks:
  root: .
  id: metadata.task_id
```

```yaml
# Local directories are single-machine only; paths are relative to experiment YAML
source:
  kind: local
  path: ./dataset
```

`tasks.id` supports `directory`, `task.name`, and `metadata.task_id`. `tasks.requireTestScript: true` excludes directories without `tests/test.sh`, recording exclusions/reasons in the source lock. Declare descriptive extensions with `tasks.metadataFields: [field-name]`, such as WorkBuddy Code `v2_1_changes`. This does not bypass execution checks such as multi-step support.

GitHub `source.exclude` matches exact repository-relative paths and their descendants and participates in source identity digests. DeepSWE excludes upstream `tasks/README.md` documentation links. Non-excluded symlinks/submodules remain errors; regular files still undergo Git blob verification.

On native Linux/WSL filesystems, Git materialization restores regular files to `644`, executables to `755`, and internal directories to `755`, independent of restrictive launch `umask`. Archives retain declared permissions; local sources retain existing permissions. Old remote snapshots have permissions repaired only after content validation; outer caches remain private. Docker build copies preserve permissions, and file/directory permission changes create new task image cache identities without changing content source locks. Task Dockerfiles still control `USER`, `chmod`, and `chown`. No per-benchmark permission setting is needed; do not bypass access errors with recursive `chmod 777`.

## Execution and Verification Boundaries

Supports legacy Harbor `version = "1.0"` or omitted version, and Linux tasks with nonempty `schema_version`. Shell verifier ordered `[[steps]]` use per-step instructions, public workdir, tests, deadlines, reward thresholds, and `mean`/`final` aggregation. Shared tests upload first, then step tests overwrite them; workspaces persist while private verification materials are removed between steps. Unsupported fields such as Python multi-step verifiers and step healthchecks are rejected. Version markers remain metadata; capabilities are checked individually. TOML supplies resources, variables, and deadlines; YAML `defaults` fills omissions. Set `defaults.workdir` when the directory cannot be determined statically.

All `harbor` benchmarks share image selection without separate pull implementations:

| Environment | Selection order |
| --- | --- |
| Solve main container | `environment.docker_image` → Compose `main.image` → Compose `main.build` → `environment/Dockerfile` |
| Separate verification main container | `verifier.environment.docker_image` → private Compose `main.image` → private Compose `main.build` → `tests/Dockerfile`; reuse solve definitions if no private environment exists |
| Compose sidecar | Service `image` → service `build` |

When Compose declares both image and build, only image is selected; unused build directories need not exist. An explicit main image replaces only the main container, preserving sidecars, dependencies, and healthchecks. Docker reuses platform-compatible local images before pulling. Pull/authentication/platform failures remain errors rather than silently falling back to Dockerfiles. Prebuilt base images may still need Evaluator/Solver runtime layers.

Image pulls, Docker builds, and runtime installs have separate budgets for each task's solve and separate verification environments. Each uses `build_timeout_sec`, falling back to `defaults.buildTimeoutSeconds`, multiplied by `min(effective node preparation concurrency, 10)`. Verifier runtime and separate image preparation share the verification preparation budget. Queueing is excluded; no overall round limit applies unless configured. See [preparation timeouts](../config.md#environment-preparation-timeouts) for precedence, concurrency, and old fields. Timeouts save `ENV_PREPARATION_TIMEOUT`; `onError: continue` allows other tasks. Early preparation does not consume execution budgets. Solving/scoring use run overrides or task declarations, bounded by `run.timeoutSeconds`.

Point profiles at official task data with image declarations, using archive, github, or local sources. Pin release archives with URL, SHA-256, and root. Standard image fields require no extra code; absent declarations use builds. The framework does not guess Docker Hub tags from benchmark names or treat download failure as a missing image. Upstream formats keeping images only in separate manifests require explicit data-adapter mappings first.

Without a separate verification declaration, shared mode retains the filesystem. `verifier.environment` or `environment_mode = "separate"` creates a separate environment using the selection table; separate alone also discovers private definitions. Verification inherits CPU, memory, storage, and platform unless overridden in `verifier.environment`. Private build contexts are verification-only. Dedicated shell images must contain `/tests/test.sh`, which is not overwritten; shared/fallback environments still receive tests during verification. After solving, `verifier.collect` runs and both modes archive declared `artifacts`; separate mode restores them. Artifacts currently require nonoverlapping absolute file/directory paths. Harbor allows missing declared `artifacts`: record them in the manifest, warn `ARTIFACT_COLLECTION_INCOMPLETE`, and continue the official verifier to determine reward without fabricating files/scores. Restore skips missing items and preserves image files. Permission, transfer, digest, and path-safety errors still abort. Docker shared verification keeps the same container and running services on a normal transition. Private tests are uploaded after solve. Privileged processes in that container can then access the tests and logs. Strong isolation requires separate verification.

Collect only explicitly declared deliverables; `/logs/artifacts` is not appended automatically. Without top-level task `artifacts` or integration collection paths, no deliverables are collected or warnings issued for guessed directories. `artifacts = []` disables collection explicitly. Shared graders can still read generated files; separate verification can start without transfers. Logs, trajectories, and scores remain saved; no collection declaration does not imply no generated files.

Use `benchmark.config.defaults.artifactPaths` only when the protocol explicitly defines a delivery directory. Task `artifacts` takes precedence; an empty array disables defaults and explicitly configured `taskProfiles.extraPaths`. These settings do not change solver workdir or verification rules. Declare accurate paths when retaining deliverables. Missing declared paths still produce `ARTIFACT_COLLECTION_INCOMPLETE`; the official verifier determines reward.

After a solve timeout, the verifier grades the remaining workspace by default if the task still has time. The attempt saves the actual reward and the timeout diagnostic. Set `evaluation.scoreAfterSolveTimeout: false` to count solve timeouts as valid zeros for this run. Other solve errors end the attempt and preserve the error and available artifacts. [Run configuration](../config.md#whole-task-and-phase-timeouts)

`defaults.timeoutMultiplier` scales task solve and verify limits. Explicit run phase limits take precedence. `defaults.agentUser` and `defaults.verifierUser` fill missing users. Before multi-container collection, the Evaluator restarts a stopped main through its maintenance entry without replaying task startup. Sidecars stay running for `verifier.collect` and snapshots. The evaluator records collection command failures and exports existing files where possible after writers stop. Failure to stop writers or export remains a collection failure.

For multi-container tasks, each `artifacts` entry comes only from its declared `service`, which defaults to `main`. For example, if `{ source = "/app/result.json", service = "api" }` is missing on `api`, the archive marks that entry absent and the warning identifies the path and service. A file at the same path on `main` stays untouched and cannot substitute for it. The verifier grades the available outputs even when all optional files or directories are absent. Evaluator skips a path only when its absence is confirmed. Missing containers, Docker outages, permission errors and other copy failures still surface as errors.

`no-network` solving permits only the model gateway; fully offline verification uses none. Docker supports declared Compose groups, healthchecks, dependency conditions, and `network_mode: service:<name>`. Solvers run in `main` without Docker socket access. Compose v2 is required. Main-only configurations support allowlist, model gateway, or offline networking while retaining task `command`/`entrypoint`. Additional task services require bridge networking; incompatible allowlist/isolation combinations are rejected without public-network fallback. SimpleAgent supports public `skills_dir` and HTTP/SSE MCP. GPUs, Windows containers, and unimplemented Compose/step fields remain unsupported.

Workdirs may include runtime-containing parents such as `/opt`; they are not rewritten to `/workspace`. Transfers still cannot include/overwrite runtime directories, so archiving all of `/opt` is prohibited. Declare specific paths such as `/opt/task/output`. `/`, runtime directories themselves, and `/proc`, `/sys`, `/dev` are invalid workdirs.

Docker runs each phase as the user declared by the task, the configured phase default, or the image's `USER`, in that order. All phase users can create entries directly under `/workspace`. Files already in the workspace retain their permissions, and uploads created by Evaluator belong to their intended phase user. Shared verification uses the same filesystem and respects permissions on existing files. Separate verification receives the declared output copies under its own user.

### Network Policies

![Local and Docker capabilities, with shared and separate verification after solving stops](../imgs/06-framework-environment-isolation.png)

Shared and separate are alternative modes. Shared retains files and running services in the original container; separate exports declared state, confirms solve cleanup, then creates verification. Model gateways follow the selected policy. Local does not provide Docker isolation.

Policies come from `[environment]` baseline, `[agent]` override, and `[verifier]` override. Separate verification prefers `[verifier.environment]` baseline, otherwise inherits `[environment]`, excluding agent overrides. Supports `public`, `no-network`, and domain allowlists:

```toml
[agent]
network_mode = "allowlist"
allowed_hosts = ["pypi.org", "files.pythonhosted.org", "*.pypi.org"]

[verifier]
network_mode = "no-network"
```

`allowed_hosts` is valid only alongside explicit `allowlist` in the same section; absent/empty lists block external task access. Exact domains exclude subdomains; `*.example.org` includes subdomains only, so list the root separately. HTTP/HTTPS use a controlled proxy from isolated containers; model API access has a separate origin/path-limited route. Removing proxy variables does not enable direct internet; programs ignoring proxies cannot access allowed hosts either. Other TCP/UDP protocols, IP/CIDR, URL, port, and path rules are unsupported; invalid rules fail explicitly. Image builds/runtime installs use their independent preparation networking.

Shared transitions close managed solver handles and check visible processes for inherited private variables before switching allowlists/disconnecting egress. Changes terminate old connections. Controlled sessions may switch to Docker bridge for `public` verification. A shared session without a gateway cannot add an allowlist later; use separate verification. Local rejects allowlists because it cannot enforce them. Ray nodes use the same Docker capability; rules travel with tasks rather than coordinator-local addresses.

Plugin authors set `EnvironmentSpec.network` to `{ kind: "allowlist", allowedHosts: ["example.org"] }`; verification uses `PreparedTask.verificationNetwork`. This is an environment contract, requiring no benchmark-name branches or component type. [Harbor task documentation](https://docs.harborframework.com/tasks/configuration) defines phase networking, and [Terminal-Bench Science contributing rules](https://github.com/harbor-framework/terminal-bench-science/blob/main/CONTRIBUTING.md) permit verifier allowlists. Supported protocol/rule scope is as described above, not every upstream backend capability.

### Verification and File Delivery

Shell verifiers execute dataset `tests/test.sh`, preferring `reward.json` over `reward.txt`. Reward map values must be finite. A nonzero exit with valid reward preserves both exit code and reward. Missing/malformed rewards and configured error sentinels are verification failures rather than ordinary zeros.

Before the test starts, the shell verifier checks access to absolute local paths in `PIP_CONFIG_FILE` and `PIP_FIND_LINKS` as the verifier user. An inaccessible path produces `ENV_RUNTIME_ASSET_MISSING`. Remote indexes and individual package availability are not probed.

For a zero score, inspect `assessment.status` and `result.payload.verdict` in the [attempt record](../reference/results.md). Then check the logs and reward files under `verifier/`. Some scripts write zero even when dependency installation fails. Verify that the tests actually ran.

Remote solvers must deliver files into the environment. Dify Harness currently returns text without syncing workflow files to EnvironmentSession. Dify Office YAML demonstrates configuration only; full Office file evaluation requires simpleagent or file-capable DSH.

## Ray, Metrics, and Extensions

Ray nodes rematerialize the same pinned source, without coordinator absolute paths. `source.kind: local` is currently unsupported on Ray. Nodes receive selected service credentials separately; public task payloads contain verifier selection and service names only. Custom plugins use Cordis patches and existing version/package digest checks.

`harbor-score` aggregates the main score; `config.dimensions: [f2p, p2p, partial]` aggregates saved reward dimensions with the same valid-task denominator. Missing dimensions in verified results are `null`. Metrics/Markdown support offline rebuilding without judge credentials or reruns. Resume requires matching sources, configuration, and plugin versions.

If only the dataset changes, edit the YAML. For custom grading, [register a verifier](../../development/plugins.en.md) with `registerComponent(verifierContract, …)` and select it in `evaluation.verifier`. Consider [adding an evaluation domain](../../development/add-domain.en.md) when the evaluation workflow itself changes.

## Progressive Profile Configuration

Use `benchmark.name: deepswe` or `benchmark.name: workbuddy` to load the corresponding source and scoring rules. WorkBuddy Web uses the default service as its judge. Office disables model judging by default. See [WorkBuddy](workbuddy.md) for a separate judge and [configuration](../config.md) for common options.

[User guide](../README.md) · [Quick start](../quick-start.md)
