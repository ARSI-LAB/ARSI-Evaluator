# Concurrency and Environment Preparation

> English | [中文](./concurrency.zh-CN.md)

Separate two limits. `scheduler.concurrency` caps tasks executing at once. `run.preparation.concurrency` caps tasks preparing dependencies at once. To control concurrent requests or sessions at an inference service, see [workload concurrency](benchmarks/inference-workloads.md). Built-in operator evaluation runs serially on the local machine.

| Preparation mode | When execution starts |
| --- | --- |
| Local pipeline, typical for planned agent tasks | A ready task can start in a free slot. Preparation concurrency follows execution concurrency by default |
| Local batch or Ray batch | Dispatch waits for the preparation round |
| No preparation plan | Prepare on demand at the execution node. No advance pipeline is available |

The scheduler dispatches whole units. A multi-turn conversation, for instance, occupies one slot and its protocol controls the steps. Completion, failure and cancellation all trigger cleanup and evidence collection. Shared resources can impose additional limits.

![The scheduler dispatches a whole unit. Each attempt prepares inputs, runs the domain steps, cleans up and saves evidence](imgs/03-flowchart-attempt-execution-v2.png)

## Task Limits and Rolling Dispatch

`scheduler.concurrency: 20` (full form `scheduler.config.concurrency: 20`) allows up to 20 unfinished tasks. Once one finishes verification, cleanup, and persistence, another starts without waiting for the other 19. Tasks waiting on models still occupy slots.

Local checks `run.onError` before returning failures to the scheduler. Default is `continue`. Explicit abort stops replenishment; `continue` allows ordinary task failures. Lost prepared images are infrastructure errors and stop current dispatch even with continue.

## Preparation and Explicit Batch Mode

Built-in Harbor, DeepSWE, WorkBuddy, and Hugging Face benchmarks plan selected tasks, then prepare solve/verify resources and Solver runtimes: image pulls/builds, runtime checks, dependency installation, and readiness checks. Local starts each ready task; explicit `run.preparation.mode: batch` or Ray waits for all environments. Docker preparation creates no task containers. Task startup uses confirmed image identities with automatic pull disabled; unavailable images require a new preparation round.

HumanEval Python and `harbor-python` helper images count toward preparation budgets, avoiding model calls before failed verification setup. Local pipelines and Ray wait for these dependencies. Helper containers are created per attempt and cleaned on success, failure, and cancellation. `result.json` `environments.verificationRuntime` stores image/container identities. Unconfirmed deletion records cleanup failure and stops dispatch while retaining valid scores.

Each task's solve and verify environments are timed separately: base limit × min(effective preparation concurrency, 10). Queueing and ready-slot waits are excluded; no round limit applies by default. Harbor uses each environment's `build_timeout_sec`, then `defaults.buildTimeoutSeconds` (600 seconds for generic Harbor and 1800 seconds for DeepSWE). Record benchmarks default to 600 seconds. OfficeQA Pro V2 and AgentX use 3600 seconds. See [preparation timeouts](config.md#environment-preparation-timeouts) for overrides/round caps.

Batch waits for the round; pipelines dispatch by readiness. Individual preparation failures save infrastructure errors without scores. `run.onError: continue` allows other successful tasks; `abort` stops them. Cancellation, unconfirmed cleanup, storage, or other stop-dispatch faults still terminate work.

Effective concurrency is fixed after round allocation: Local takes the smaller of configured concurrency and pending count; Ray also caps by node slots, not cluster-wide slots. Tail tasks retain established deadlines. With base 600 seconds, concurrency 1/4/32 gives 600/2400/6000 seconds per environment. This extends allowed time, not preparation speed. Execution concurrency and solve/score limits remain independent.

Both local modes use `run.preparation.concurrency`, defaulting to `scheduler.concurrency`; if execution concurrency is also omitted, both default to 1. Profiles with explicit concurrency (such as AgentX serial preparation) keep their declared values. Ray allocates by node slots; the field caps per-node preparation, otherwise using Scheduler limits/discovered slots. Shared Docker runtime, images, and verifier dependencies count toward their environment budgets. `manifest.json` `preparationRounds` saves policy, optional round cap, per-task/environment base, concurrency, multiplier, effective limit, and timestamps; Ray also saves `nodeConcurrency`. Resume creates a new round and retains history. Duration/report metrics read offline; missing historical environment budgets remain unknown rather than inferred from batch budgets.

Resume requires matching configuration, sources, external plugins, and solver identity; updated and rebuilt Evaluator code is allowed. Start a new run after changing preparation modes. Current-format runs support offline reports; see [resume](usage.md#resume-and-rebuild-reports).

Network retries occur within requests/downloads/pulls and are bounded. Exhaustion records failure without a new attempt. See [operation retries and manual recovery](network-retry.md) for explicit commands during/after runs.

### Timeouts and Scores

For quality benchmarks, an Agent solve timeout stops solving and grades the work already produced if the task still has time. Successful verification saves the actual verdict and the solve timeout diagnostic. Failure to prepare the work for grading or to run the verifier makes the attempt invalid.

Set `evaluation.scoreAfterSolveTimeout: false` to skip the verifier after a solve timeout and count the whole task as a valid zero. Exhausting `run.timeoutSeconds` while solving also skips the verifier for that step. A valid timeout zero is recorded as `executionStatus: timed-out`, `assessment.status: valid` and `result.payload.verdict: null`. Dispatch continues after cleanup and persistence, and resume skips the task. For the settings that control these limits, see [Run configuration](config.md#whole-task-and-phase-timeouts).

After Harness finishes verification, final environment disposal has a separate deadline. A score already obtained survives cleanup that finishes past `run.timeoutSeconds`. Observed usage survives interruption as described in [result files](reference/results.md).

An AgentX timeout leaves an incomplete measurement with no accuracy or zero score. Ordinary deadlines are ineligible for network retries. With `evaluation.collect: all`, each concurrency point runs the formal pass, resumes the same environment and starts diagnostics. Evidence goes to `performance/` and `profiling/` separately. On interruption the driver waits for the profiler to stop or the remote job to exit. If termination cannot be confirmed, the framework records `cleanupStatus: unconfirmed` and halts dispatch even under `run.onError: continue`. Check the service before starting a new measurement.

For a recoverable transport timeout, the model SDK retries only the affected request in the same session. When the solve budget runs out, the SDK stops retrying. Evaluator can still grade the existing work if the task has time left and grading after timeout is enabled. Exceeding a verification or framework budget also does not trigger a rerun. Evaluator uses the task’s phase limits unless you override them in YAML.

Invalid tasks retain the reason they could not be scored. If a task later receives a valid zero, its earlier network errors drop out of the latest report. Wrong answers do not trigger retries.

```yaml
run:
  onError: continue
```

Unconfirmed cleanup or remote process exit stops dispatch, retaining evidence and preventing overlapping manual reruns.

Planned local agent tasks normally use `pipeline`. Set `run.preparation.mode: batch` to prepare the entire batch first. Multiple preparations can run in parallel, but execution waits for all of them. Ray defaults to batch preparation. The scheduler also arranges preparation for manual retries.

Use `inspect` to check the resolved settings. AgentX, AISBench, and recommendation workloads use `batch` with a preparation concurrency of 1. To change the load on the service, set `evaluation.concurrency`. Evaluator prepares solve and private grading environments only for benchmarks that require them.

## Local Parallel Batch Preparation

```yaml
scheduler:
  name: local
  config:
    concurrency: 4       # Execution concurrency
run:
  preparation:
    mode: batch          # Explicitly select local batch mode
    concurrency: 2       # Preparation concurrency; omitted means execution concurrency, 4 here
```

This example prepares up to two tasks, then executes up to four, without overlap. batch does not use `lookahead`. Per-environment budgets scale by effective concurrency up to 10; explicit round caps do not scale. Cancellation/stop faults halt further preparation and wait for active work to exit.

## Local Readiness Pipeline

Set execution concurrency alone to overlap preparation/execution with equal limits. With `scheduler.name` set to `local` and `scheduler.concurrency` set to `4`, the scheduler can prepare up to four tasks and execute up to four at once. To cap preparation or the ready queue separately:

```yaml
scheduler:
  name: local
  config:
    concurrency: 4
run:
  preparation:
    mode: pipeline
    concurrency: 2
    lookahead: 6
  onError: continue
```

Here preparation is limited to two and execution to four. Tasks enter readiness only after both solve/verify environments are prepared, then take free slots immediately. `lookahead` caps preparing plus ready-but-unexecuted tasks, defaults to `max(10, preparation.concurrency)`, and cannot be smaller than preparation concurrency. Full execution queues pause new preparation to avoid unlimited image backlog. Benchmarks still determine budgets; concurrency does not extend deadlines. Queueing/preparation do not consume task execution budgets.

Explicit network preparation failures may receive bounded recovery; other failures return directly. Failed prepared tasks retain diagnostics and become `invalid`; untouched tasks remain pending. `onError: abort` stops preparation/dispatch and cancels active work. Default `continue` runs others; preparation timeout permits ready/running tasks to finish but final run remains error. Network retries create new rounds/full attempts. Mode/concurrency changes require a new run. Same-configuration resume prepares only unfinished/invalid tasks and skips agent timeouts.

`preparationRounds[].units` records queueing, environment preparation, separate solve/verify durations, and Docker task-image/runtime/Solver durations and cache sources. Attempt `readiness` records waits for execution slots. Reports/duration metrics read offline; missing fields remain unknown. Preparation/execution overlap, so their times cannot simply be added as wall-clock duration.

The cache source tells you how Evaluator prepared the resource. It does not measure the BuildKit layer hit rate.

| Source | Meaning |
| --- | --- |
| `memory` | The process reused a completed preparation. |
| `shared` | The process joined a matching preparation already in progress. |
| `image` | Docker already had the image. |
| `built` | Docker built a new image. |
| `reference` | The experiment supplied the image reference directly. |

Tasks can reuse a Solver installation while keeping separate workspaces and containers. Ray uses batch preparation and rejects an explicit `pipeline` setting.

Tasks with the same build inputs reuse Docker image tags in the same phase and service. Batch, pipeline, and Ray use the same naming rules. Each Docker daemon has its own cache. See [Docker FAQ](faq/docker.md#identify-and-inspect-task-images) for inspection, reuse, and upgrades.

Local batch/pipeline emit `[prepare]` by default without `EVALUATOR_DEBUG`. Task image readiness prints index, ID, purpose, elapsed time, and source, e.g. `Task 1/50 task=workbuddy/xxx Task image build completed; purpose=solve; elapsed 120.0s; source=new build`. Reused/explicit images say `Task image ready`, without claiming rebuilds. Runtime/Solver work may remain; pipeline `Environment ready` means full task readiness. Ray returns preparation/execution activity too. See [live previews](usage.md#live-execution-previews) for interactive multi-task display.

## Solve and Verify Resource Lifecycle

This section describes Harness tasks with separate solver and verification containers. Load tests and kernel evaluations define their own execution steps.

Before export, Docker sessions stop the entire container process space, then start only a fixed Evaluator idle entry for controlled exports. Quiesced sessions reject task processes/writes. Verification containers start only after confirmed solve cleanup; cleanup failure prevents verification.

Docker `cpus` caps container use rather than reserving cores. Waiting on models does not release process memory. Ordinary local environments stop tracked processes only, without Docker process namespace isolation.

### Docker Cleanup Timeouts

Cleanup has a separate budget; increasing `run.timeoutSeconds` does not extend it. `cleanupStatus: unconfirmed` stops dispatch while retaining valid scores; resume first recovers cleanup. See [Docker FAQ](faq/docker.md#do-cleanup-or-collection-failures-mean-wrong-answers).

## Ray Node Preparation and Execution

![Ray dispatches to Node workers and returns node-local evidence over HTTPS](imgs/07-flowchart-ray-execution-v2.png)

The upper path dispatches work; the lower returns evidence. The receiver verifies manifests, imports into coordinator Store, and returns receipts. Node completion alone does not confirm collection.

Preparation runs on execution nodes; the coordinator needs no Docker. Nodes independently verify locked sources and plugin/package versions, saving receipts. Attempts dispatch only after batch READY. `preparationRounds.placements` records nodes/receipt digests. Execution must match the full receipt on that node; missing/mismatched receipts stop dispatch without rebuilding. Failed preparation never runs agents; coordinator saves invalid diagnostics without scores.

Before preparation, Scheduler chooses the smallest allocated-task/node-slot ratio, breaking ties by node ID. Each task is assigned once; only its node pulls/builds task, verification, and sidecar dependencies. Tasks are not broadcast to all nodes. Progress shows counts per node. Preparation control sends model metadata without API keys; execution gets credentials through authenticated control channels.

Independent warmup uses the same placement/preparation code for direct Ray Client and Ray Jobs:

```bash
arsi-evaluator warmup ray-experiment.yaml
arsi-evaluator run ray-experiment.yaml
```

Warmup starts neither Solver nor scoring; `placements` lists task nodes. Identical selection order, nodes, and slots yield identical allocation. Node/capacity changes recompute it, and new nodes prepare their own images. Warmup does not replace run receipt checks or add cache copying, failover, or Ray pipelines.

Each task currently has one fixed preparation node. Preparation-node reassignment and balancing among ready nodes are unimplemented. Failure terminates the batch; resume prepares again. Coordinator/workers must deploy matching packages/plugins.

## Capacity and Limitations

`concurrency` is a user task cap, not an automatic safe limit based on CPU/memory. Docker limits do not reserve host resources. Check peaks with small samples before increasing concurrency.

Ray binds tasks to prepared nodes without moving failed preparation elsewhere. `scheduler.nodes` selects deployed nodes only; insufficient capacity for requested concurrency fails. See [Ray configuration](config.md#ray-and-execution-nodes).

[User documentation](README.md) · [Quick start](quick-start.md)
