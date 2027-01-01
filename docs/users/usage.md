# Daily Operations

> English | [中文](./usage.zh-CN.md)

Task and model examples use `first-run.yaml` from the [two-question quick start](quick-start.md). Merge fragments into existing fields. For services, see [workloads and concurrency](benchmarks/inference-workloads.md). For kernels, see [manifests and operations](benchmarks/kernel-npu.md). All three share the [result guide](reference/results.md).

## Task Selection and Concurrency

### Select a Small Sequential Sample

```yaml
run:
  maxUnits: 2
  timeoutSeconds: 300
```

Omitting `maxUnits` runs all selected tasks. Confirm counts/budgets before removing sample limits for large runs.

Add `run.offset` to start partway through; see [offset/count](config.md#task-offset-and-count).

### Deterministic Random Sampling

```yaml
run:
  maxUnits: 2
  sampling:
    strategy: random
    seed: 42
```

Identical source/seed repeats selection. After source changes, seed alone cannot preserve tasks; Evaluator also saves versions/digests.

### Preview and Save Actual Task IDs

```bash
arsi-evaluator run first-run.yaml --dry-run > unit-ids.json
```

dry-run locks sources, checks caches, downloads as needed, and enumerates without Solver execution. Output uses this JSON format; example GSM8K IDs differ from other benchmarks:

```json
{"unitIds":["test:0","test:1"]}
```

Select those IDs explicitly later:

```bash
arsi-evaluator run first-run.yaml --unit-ids-file unit-ids.json
```

CLI ID files replace YAML IDs and clear offset/maxUnits/sampling. YAML `run.unitIds` still undergoes those later filters; omit all three to fix only the listed tasks.

### Warm Images Without Evaluation

Use independent `warmup` with production YAML:

```bash
arsi-evaluator warmup first-run.yaml
# Use plain-text progress output:
arsi-evaluator warmup first-run.yaml --progress plain
```

Selection follows unitIds/sampling/offset/maxUnits. It prepares solve/separate-verification/sidecar images, Evaluator runtimes, and Solver layers, using production pulls/builds/layer composition/network YAML/concurrency/budgets. Temporary build containers may install dependencies. Warmup calls no models, starts no solve/scoring sessions, and creates no evaluation results/metrics/reports.

Final output contains one ready/failed count line followed by each failed task's ID, error code, and reason. Successful task details and the full JSON are omitted. An entirely successful warmup prints only the count line; failures return exit code `1`.

Set `EVALUATOR_DEBUG=1` to print each failed unit’s preparation step and available causes to stderr. Each additional diagnostic is redacted and limited to 8,192 characters. The summary and exit code stay the same.

For fixed IDs/external plugins:

```bash
arsi-evaluator warmup first-run.yaml --unit-ids-file unit-ids.json --patch cordis.patch.yaml
arsi-evaluator run first-run.yaml --unit-ids-file unit-ids.json --patch cordis.patch.yaml
```

task-ids-file overrides selection exactly as run. Matching configuration, task versions, platform, and daemon reuse ready image IDs during later evaluations. Each attempt still starts its own container. If cleanup removes a prepared image, resuming triggers a new preparation round. Model keys are unnecessary, but model names/endpoints/resource paths must be valid. Unlike dry-run's data download/enumeration, warmup accepts neither dry-run nor resume.

Local Docker, Ray Client, and Ray Jobs use the same command. Ray allocates by node slots before image work; each task/node prepares only assigned tasks/dependencies. Unassigned nodes get no request. Coordinator prepares no task images. Jobs returns progress/cancellation/summaries through authenticated TLS gateways.

Update gateway/coordinator/workers and plugins together. Old gateways lack warmup; mismatched nodes reject preparation.

Identical sources/order/nodes/slots produce matching warmup/run placements and reusable node caches. Runs still check fresh receipts and bind prepared nodes. Changes recompute placements; new nodes prepare as needed without cross-node cache moves. Shared bases/install layers may cache independently on multiple nodes. See [Ray preparation](concurrency.md#ray-node-preparation-and-execution).

External plugins require benchmark.planRun()/scheduler.prepareUnits(); local environments require materialize(), remote schedulers setupPreparation(). Progress uses stderr; stdout JSON lists `unitIds`, `readyUnitIds`, `failures`, `preparationRounds`, `placements` (empty locally). All ready exits0, `failures` nonzero, cancellation130. Jobs saves warmup control/summary only, without evaluation runs/scores/reports.

### Delete Evaluation Images

`cleanup images` previews image references by default. You can run `cleanup images --all --yes` directly without a prior preview or an interactive prompt. This also removes eligible historical Solver images. Before running it, save any versions needed to resume or replay an RSI experiment, especially those you can no longer download or rebuild.

```bash
# Preview task images and dependencies prepared by this configuration
arsi-evaluator cleanup images first-run.yaml
arsi-evaluator cleanup images first-run.yaml --yes

# All recognized evaluation images in the current Docker daemon
arsi-evaluator cleanup images --all
arsi-evaluator cleanup images --all --yes

# Connect to Ray using YAML and clean evaluation images on all target nodes
arsi-evaluator cleanup images first-run.yaml --all --yes
```

Supports local Docker/Ray Client/Jobs. Add --patch for external YAML plugins. Cleanup calls no models/downloads/tasks and does not start/rebuild clusters. Jobs still requires gateway authentication/TLS; update all deployment roles together.

Evaluation/warmup save records on Docker nodes. YAML cleanup matches Benchmark/Environment/Solver/Verifier/selection, excluding output/authentication/scheduling concurrency. Changed selection/images/installation leave records under old config; use original YAML or --all. Shared images remain until their last configuration association is removed.

Tasks with identical Docker build inputs reuse the final image. The inventory records each experiment configuration once per reference and removes duplicate associations when it next writes an older inventory.

Cleanup covers managed solve bases, final images, separate verification images, Node, and sidecars. Solver installation stages are kept in BuildKit's cache. Recorded sources actually downloaded by Evaluator may be removed; preexisting references remain. `--all` handles historical arsi-evaluator images; external history without download proof stays. Unrecorded third-party images are not guessed from YAML.

Skip images referenced by running/stopped containers, occupied by preparation/evaluation, or with uncertain occupancy. Recheck IDs before deleting selected references only; no force/prune. Ray nodes sharing one daemon must share EVALUATOR_CACHE_DIR/records to combine deletion; mismatched records conflict/skip.

stdout JSON lists candidate/deleted/retained/skipped/failed by node, each with reasons. Exit0 success,`1` delete/unreachable-node failure,`2` arguments,`130` cancellation. Repeated cleanup tolerates already-missing images.

Records default to `EVALUATOR_CACHE_DIR/docker-images`, otherwise system cache locally or node `outputRoot/cache/docker-images` for Ray. Persist this directory to retain source download provenance after node replacement.

This command leaves build caches, datasets, archives, results, and persistent Ray clusters. Removing references may free less disk than image size because layers remain shared.

Cleanup checks references against Docker first. Missing tags are omitted from the results and no longer protect other references to the same image. Executing cleanup removes those stale records from the daemon's inventory. A preview leaves the inventory intact.

### Increase Execution Concurrency

```yaml
scheduler:
  name: local
  concurrency: 2
```

This runs at most two tasks simultaneously without changing total count. Higher concurrency adds rate-limit/memory/CPU/preparation pressure. Start at1; see [concurrency](concurrency.md) for batch/pipelines/slots.

In `infer-engine` mode, select load points with `evaluation.concurrency`. AgentX uses `evaluation.workload.traces` for complete sessions. AISBench uses `evaluation.workload.requests` to limit inputs per point.

## Budgets and Failure Handling

```yaml
run:
  timeoutSeconds: 900
  onError: continue
```

- `timeoutSeconds` is total per task. Harbor may also declare solve/verify/build limits; changing this alone does not override all upstream deadlines.
- `onError: continue` continues ordinary failures; `abort` stops. Authentication/quota/resource/unconfirmed-cleanup faults may still end runs.
- Network retries usually repeat the request. For confirmed truncated model responses with successful cleanup and other checks, Harness can restart a whole task up to twice. Supported adapters use `services.<name>.retry.maxAttempts` for request retries. See [network retries](network-retry.md).

Wrong answers, ordinary timeouts, and preparation failures are not all retried. Do not overwrite historical attempts to improve scores. See [errors/recovery](reference/errors.md).

Preparation/cleanup budgets are separate from run.timeoutSeconds. `run.preparation` configures local pipelines; Ray pipelines are unsupported. See [preparation](concurrency.md).

## Inspect Configuration

```bash
arsi-evaluator inspect first-run.yaml
```

`inspect` prints JSON with effective experiment and network settings, preserving credential references. Its output is for inspection, not a standalone experiment YAML. Result `config.yaml` remains an internal execution record.

The `run` command can override the Solver-bound model service:

```bash
arsi-evaluator run first-run.yaml --model your-other-model --api-key-env OTHER_MODEL_API_KEY
```

Supports --model/--endpoint/--api-key-env or literal --api-key. Last two are mutually exclusive; prefer variables. Independent judges remain unchanged.

`warmup`, `doctor`, and `inspect` read model settings from YAML and do not accept these overrides. Edit the YAML or its referenced environment variables before checking or preparing a different configuration.

## Resume and Rebuild Reports

With `runtimeReproducibility: limited`, a local `--resume` can reuse results only if the data source is locked, all units have valid results and cleanup is confirmed. Evaluator checks the candidate and runtime identities before reusing those results. Starting another attempt, retrying a unit or recovering resources still requires locked dependencies. Use `report` to rebuild an existing report.

Only runs using `schemaVersion: 4` and `protocol.recovery: resume` can resume. Use the release that created older runs to inspect or report them. Start a fresh run when switching to this format. A single-run protocol still supports offline reporting.

```bash
arsi-evaluator run first-run.yaml --resume
arsi-evaluator run first-run.yaml --resume <RUN_ID>
arsi-evaluator report results/first-run/<RUN_ID>
```

`--resume` takes a run ID. `report` takes the directory containing `manifest.json`. Omit the ID only when there is exactly one run in the output directory. Configuration, protocol identity, data source and external plugins must match. Start a new run after changing the model, selection, concurrency or preparation mode.

When running from a source checkout, run `pnpm build` from the repository root after changing Evaluator code, then run the resume command. The CLI uses the build output in `dist/`; without rebuilding, it still runs the old code:

```bash
pnpm build
arsi-evaluator run first-run.yaml --resume <RUN_ID>
```

Resume handles unconfirmed cleanup first, then restarts units without a complete evaluation from the beginning. Graded wrong answers and valid zeros from agent timeouts are skipped. Ray clients, coordinators and workers must have matching packages and plugins. Start a fresh experiment to repeat a service-bound load test.

`report` loads the protocol codec, metrics and reporter recorded for this run. Keep providers and versions available, preserve the full directory, and leave all evidence intact. Offline reporting does not call a model or rerun grading.

Error classification/handling separates abnormal task and error-record counts and main/collection/cleanup failures. Multiple records can involve one task; row counts are not additive task totals. After solve timeout, complete required files with unfinished trajectories yield evidence warnings; missing/export-failed files remain collection errors.

Tasks shows saved solve/verify actual seconds with two decimals. Solve includes pre-timeout execution, excluding preparation/verification/cleanup; performance displays measurement time. Missing/unexecuted phases show —. Error cells deduplicate codes per task; full text remains JSON. Evidence links point to results/manifests/recorded trajectories.

![The report command reads saved results and recomputes metrics without calling the model](imgs/08-flowchart-results-reporting.png)

The run root contains `results.jsonl`, `metrics/index.json` and `report.md`. The first explicit resume preserves `reports/initial/`. Resumed editions use `reports/resume-N/` with `reports/current.json` pointing to the current edition. Automatic retries, targeted retries and offline rebuilds update it.

Service-bound tests use single-run recovery. Follow the metric index to category files and inspect `data.points` for per-point status.

## Read Results

Open `report.md` in the run directory. If a score is missing, check selection and failures in `manifest.json` first. Find the relevant `result.json` and read `executionStatus`, `assessment` and `errors`. Each unit contributes at most one current result. Earlier attempts remain available. See [reading an evaluation](reference/results.md) for paths and fields.

| Question | Where to look |
| --- | --- |
| What was the answer and how was it graded? | Under `tasks/`, check `result.payload.solve`, `result.payload.verdict` and any `agent/`, `verifier/` and `artifacts/` files. See [scoring](reference/scoring.md) |
| Is the load test complete and how fast is the service? | Under `measurements/`, inspect `result.payload.measurement`. Check coverage, errors and timing with [AgentX](benchmarks/agentx.md) or [AISBench](benchmarks/aisbench.md) |
| Is the kernel correct and was it timed? | Under `kernels/`, interpret `assessment` and `result.payload.details` for the [selected operation](benchmarks/kernel-npu.md#choosing-an-operation) |
| Were resources released and files collected? | `cleanupStatus`, `collection` and the adjacent `files.json` |

Harness omits full prompts and reference answers from the result summary by default. To retain them, set `evaluation.includeTaskAnswer: true` and inspect `result.payload.task`. The `answer` field is only present if the benchmark discloses it. Multi-step tasks retain the last step. Check sessions, trajectories and files for task content before sharing.

SimpleAgent records reported model calls, compaction, auxiliary calls and cache reads and writes. `usage` aggregates `accounting.observations` for currently selected records. With attempt history, `attempt-accounting` includes all attempts, including usage saved before failure, timeout or cancellation. `covered` counts records with a known value. `partialAttempts` counts attempts with incomplete accounting. Trajectory checkpoints are cumulative. Adding them double-counts usage. Preserve unknowns and verify billing with the provider.

### DSH Tool Output

Large DSH results save full files plus preview events without new YAML. Small outputs remain session.jsonl/trajectory.json; results>8 KiB or JSON>32 KiB go under attempt agent/tool-outputs/.

Events retain callId/status/result. Large results add:

- `truncated: true` means preview truncation, not failure; previews retain start/end.
- `resultRef` is the full file path relative to attempt root, e.g. `agent/tool-outputs/<unique-id>.txt`, with generated names independent of callId.
- `originalBytes` is pre-redaction UTF-8 size.
- `storedBytes` is actual file size.
- `sha256` is actual file digest, checked with size on receipt; missing/corrupt files fail explicitly.

Files/previews redact current model keys; digests cover redacted files. Full means tool text available before DSH export, not bypassing tool limits. Model context is unaffected.

`files.json` records paths/sizes/hashes through existing Local/Ray evidence transfer. Already-written outputs survive interruption where collectable. Upgrades cannot restore lost historical output.

This adapts pinned DSH 0.1.6-alpha.2 headless JSON exporters at process load without global changes. Other implementations may need adapters; do not guess call IDs/status to repair incomplete events.

## Local, Docker, and Ray

| Mode | Configuration | Use |
| --- | --- | --- |
| Current machine | `environment: local`, local scheduler | Record tasks, AgentX, debugging; no container isolation |
| Local Docker | `environment: docker`, local scheduler | Code/files/terminal/Harbor; Linux container engine |
| Managed local Ray | `scheduler.name: ray`, optional concurrency | Actual runs prepare local Ray Jobs |
| Current-process Ray coordination | `scheduler.name: ray` plus config.endpoint, no deployment | Existing clusters with collector/TLS/node setup |
| Whole-experiment Ray Jobs | `deployment.kind: ray-jobs` with Ray scheduler | Remote coordinator; submitter creates no solve components |

General default is Docker; profiles may override, e.g. AgentX local. Environment and scheduler are independent; local schedulers also dispatch Docker tasks.

Selecting Ray alone requires no `deployment` block. Configuration inspection leaves the cluster stopped. Managed local runs generate a Jobs token automatically and read it from `.scratch/ray-smoke/security/jobs-token` by default. On Linux, a non-root submitter owns this file with mode `0600`. Subsequent runs reuse the token. Keep the file private and retain its permissions.

Use the following advanced configuration to connect to an existing remote Ray Jobs cluster.

```yaml
deployment:
  kind: ray-jobs
  endpoint: https://your-head.example:9443
  caFile: ./cluster-ca.pem
  tokenEnv: EVALUATOR_JOBS_TOKEN
  managedLocal: false
scheduler:
  name: ray
  concurrency: 4
  nodes: 2
```

Prepare CA/variables/gateway/nodes, then run normal YAML commands. `nodes` selects existing capacity without scaling. Explicit deployment defaults managedLocal:false, while shorthand without deployment/Client endpoint selects managed local clusters. Jobs receipts support follow/cancel/download/resume. Do not substitute HTTPS scheduler endpoints for deployment.

See [Ray config](config.md#ray-and-execution-nodes), [cluster examples](../../playbook/README.md), [toolbox](deployment/container-toolbox.md), and [platforms](deployment/docker-platform.md).

## Load External Plugins

```bash
arsi-evaluator benchmark list --patch experiments/plugins/cordis.patch.yaml
arsi-evaluator doctor experiment.yaml --patch experiments/plugins/cordis.patch.yaml
arsi-evaluator run experiment.yaml --patch experiments/plugins/cordis.patch.yaml
```

Replace paths with actual files. Omitted `--patch` scans nothing. Discovery/init/config/doctor/run must share the patch. Patch paths use current directory; modules use patch directory; business paths use YAML directory.

See [plugin loading](../development/plugins.en.md), [benchmark development](../development/benchmarks.en.md), and [requirements/acceptance](../development/benchmark-evaluation-requirements.en.md). Ray nodes need matching installed plugins/local patches; coordinator paths alone are insufficient.

## Common Issues and Exit Codes

| Symptom | First checks |
| --- | --- |
| Model401/403 | Key/endpoint/permissions; `doctor` does not call models to verify keys |
| GPQA/tokenizer401/403 | Approval/HF_TOKEN, separate from model keys; [authentication](config.md#gated-hugging-face-authentication) |
| Data download failure | HF_ENDPOINT/proxy/access; switch mirrors to official if needed |
| Long prepare | Identify pulls/builds/runtime installs, disk/network/budgets |
| Docker unavailable/architecture mismatch | Daemon/platform/emulation |
| Truncated model output | Actual stop reason; adjust explicit `maxTokens` or server limits |
| Resume is rejected | Check `protocol.recovery`, run ID, configuration, source, protocol identity and external plugin versions. Start a new run for older formats or `single-run` |
| `cleanupStatus: unconfirmed` | Recover resources before global cleanup around other evaluations |

Bash debug: EVALUATOR_DEBUG=1 arsi-evaluator run first-run.yaml. PowerShell sets `$env:EVALUATOR_DEBUG="1"` first. Progress/errors use stderr; final paths stdout.

### Live Execution Previews

Framework terminal prompts/progress/warnings/actions use English. Task/tool/third-party raw output retains its language. Generated Markdown reports remain Chinese.

run/retry default `--progress auto`: interactive terminals show task steps/elapsed time/up to 10 recent lines. Panels use at most half terminal height and20 lines, prioritizing statuses; small windows/high concurrency reduce previews. Success clears previews/leaves completion; failure retains up to 5 redacted lines. plain disables panels; tty requests them but noninteractive/TERM=dumb uses logs. CI disables panels; `NO_COLOR` only disables colors.

```bash
arsi-evaluator run first-run.yaml --progress auto
arsi-evaluator retry --run <run-id> --progress plain
```

Docker uses actual pull/build output. Pi/DSH/DeepAgents show existing model activity/tools/output; Dify workflow/nodes; AgentX harness activity. Hermes/JiuwenSwarm lack live tool details and state this. Reply/reasoning bodies/private verification are excluded. Incomplete lines report activity before displaying complete text to avoid secret leakage across chunks.

Source preparation shows cache validation/bytes/repository/file counts; local scans/hashes; archives checks/extractions. Percentages require reliable uncompressed totals, otherwise bytes only. Planning shows task index/ID/file activity/failures; enumeration shows read/selected counts. Counts reflect actual processing, not image readiness or prepared totals.

After60 seconds without activity, prompts suggest inspection without cancellation/retry/deadline changes. UI refreshes/heartbeats/repeated snapshots are not activity. Unknown totals show no percentages. Status rows come first; excess tasks show hidden counts, expandable by resizing.

Local/direct Ray/Jobs share panels. Jobs needs cluster-reachable `EVALUATOR_JOBS_PROGRESS_ORIGIN` (default `https://gateway:9443`), matching CA/credentials, provided by bundled scripts. Refollow retrieves memory snapshots. Disconnection>10 seconds warns; heartbeat/collection/plain logs remain independent. Expose `/jobs/{id}/progress` through both the gateway and the reverse proxy. The client retries HTTP 404 responses and resumes previews when the endpoint recovers.

Previews create no files/results/trajectories/Ray logs. Each step stores up to 10 lines,2 KiB each; remote per-run bodies cap2 MiB, dropping previews while retaining status. Gateways keep memory progress until60 seconds after completion; restarts recover from later snapshots. Inactive previews alone do not establish hangs.

| Exit code | Meaning |
| --- | --- |
|`0`|Completed, including wrong answers/protocol-handled agent timeouts|
|`1`|Runtime/system failure, or doctor check failure|
|`2`|Configuration/arguments|
|`130`|User cancellation|

See [error codes](reference/errors.md) for full recovery/retry rules. `arsi-evaluator --help` lists current arguments.

[User guide](README.md) · [Quick start](quick-start.md) · [Configuration](config.md)

## Discover Benchmarks

`arsi-evaluator benchmark list` displays a table of names, versions (equivalent definitions grouped in parentheses), default versions, scenarios, default scenarios, and implementations. Plugins without version metadata show `undeclared`. Metadata comes from registered plugins and profiles; listing does not check dataset or image availability.

```bash
arsi-evaluator benchmark list
arsi-evaluator benchmark list --json
arsi-evaluator benchmark info terminalbench
arsi-evaluator benchmark list --patch ./patch.yaml
```

`list --json` preserves all version names and alias groups. `info` prints JSON including resolved settings per version. External plugins require an explicit `--patch`. Running `benchmark` without a subcommand shows group help.

[Artifact specification](reference/artifacts.md)

## Cleanup after cancellation

Set `run.cleanupTimeoutSeconds` to change the single cleanup budget per attempt (default 120 seconds). Unconfirmed cleanup stops dispatch. Inspect `result.json` and follow the [node recovery procedure](../development/resource-lifecycle.en.md) before resuming.
