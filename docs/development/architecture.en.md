# Source Architecture and Execution Flow

> English | [中文](./architecture.md)

Trace an evaluation from configuration and plugin registration through execution, cleanup and reporting. Use the module boundaries and ownership rules below to decide where to implement a change and which component must release each resource.

## How domains and the framework work together

**Each domain defines its workflow and metrics.** An agent can answer a question and have it graded, with success rate calculated across valid binary assessments. A service test can measure latency and throughput at each concurrency level and optionally run a separate profiling pass. A kernel evaluation can check accuracy, measure execution time, and compute speedup.

**The framework manages the run.** The five verbs in the [architecture diagram](../../imgs/01-flowchart-evaluation-architecture.png) describe the workflow. A plugin can contribute at several points. For example, a benchmark can prepare inputs and supply report sections.

| Step | Framework responsibilities | Domain and plugin contributions |
| --- | --- | --- |
| Prepare | Select units by ID and coordinate preparation and warmup | A `UnitSource` lists units and prepares questions, workloads, or kernel inputs |
| Schedule | Assign execution locations and attempt IDs, manage concurrency and retries | Define what can be scheduled independently, shared resource needs, and recovery constraints |
| Run | Manage deadlines, cancellation, scoped resources, and cleanup | `EvaluationProtocol.execute` organizes stages and `assess` determines validity and any score |
| Save | Commit attempts, check files, and index results by unit | Validate domain data with `results.codec` and declare which evidence to keep and why |
| Report | Build a snapshot from saved records and publish categorized metrics and reports | Metric components define populations and calculations. `reporting.sections` supplies domain content |

A wrong answer can be a valid zero. A successful service measurement can have latency and throughput without a score. When [adding a domain](add-domain.en.md), start by deciding what counts as one unit and which results qualify for each metric.

[Repository rules](../../AGENTS.md) · [Plugin development](plugins.en.md) · [Integrating a benchmark](benchmarks.en.md) · [Extending diagnostics and inspection](plugins.en.md#extend-doctor-and-inspect)

Solvers can register offline runtime inspection and an inventory of files to transfer with Ray. Runtime adapters identify the selected source and produce a `RuntimeInstallation`. Environments install it and run probes for the task platform. Ray distributes source files by content digest and resolves the input on each worker before creating the Solver.

### Native Solvers and optimization

The [Solver registry](../../src/domains/harness/solvers/index.ts) obtains the source adapter from the selected Solver. [Extension declarations](../../src/domains/harness/solvers/extensions) define its resource types, validation and tool policies. Adapters that install native resources own their inspection and setup entry points under `src/runtimes/<name>/assets/`. Workers receive only the files needed by that run. Shared modules handle safe traversal, digests, file copying and processes. Implement a new resource layout in its adapter to keep other Solvers independent.

Evaluator can run directly from YAML. For ARSI experiments, the Application owns candidates, edit permissions, delivery, write-back and rollback. The Evaluator Binding renders public configuration, schedules evaluations and reads results. The selected Solver resolves the program, builds it when needed, loads native resources and records evidence. A digest verifies the transferred content and a receipt documents setup. To confirm actual use, check the tool call and its result in the trace.

## Directory Responsibilities

| Location | Behavior and entry points |
| --- | --- |
| [src/index.ts](../../src/index.ts) | Explicit public API and type exports; internal modules import their implementations directly |
| [src/cli.ts](../../src/cli.ts), [cli/](../../src/cli) | Process signals, command definitions and dispatch, terminal progress, and exit codes |
| [application/](../../src/application) | Run, report, warmup, retry, and diagnostic operations; component creation and disposal; local execution or Ray Jobs deployment |
| [config/](../../src/config) | YAML loading, environment and Profile expansion, validation, and redaction; no Cordis Context or runtime component creation |
| [core/](../../src/core) | Component contracts, source locking, task selection, preparation, scheduling, attempts, recovery, results, and artifacts |
| [domains/](../../src/domains) | Protocols, benchmarks, executors and domain reporting, with shared execution stages in `shared/` |
| [plugins/](../../src/plugins) | Composition, generic environment, scheduling, storage, metrics and reporting |
| [runtimes/](../../src/runtimes) | Installation recipes, bridges, protocols, and assets for specific programs such as Pi, DSH, Hermes, and AgentX |
| [infrastructure/](../../src/infrastructure) | Process, shell, container, network, download, installation lock, IPC, transfer, and provenance I/O |

Within core, `contracts/` defines interfaces, `execution/` runs evaluations, `preparation/` prepares tasks, `recovery/` handles resume and retry eligibility, `selection/` selects tasks, `results/` owns result/source rules, and `artifacts/` handles file manifests and trajectories. See the [repository directory tree](../../AGENTS.md#仓库目录结构).

Model runtimes may publish ATIF trajectories. Core verifies artifact identity and builds the file inventory. Harness aggregates usage across steps. Tracer reads current results and ATIF documents. Raw `session.jsonl` files provide diagnostics only.

Pi and Model Relay measure latency at the source and report state changes and rate-limited progress through [ModelObserver](../../src/core/contracts/observations.ts). [RequestRecorder](../../src/core/artifacts/request-observations.ts) maintains bounded per-attempt summaries and seals optional evidence after ordinary evidence publication and before Store commit. Stores that support inline summaries can keep small records in the file inventory. Larger summaries use separate JSONL files. Collection works independently of Tracer. With `--tracer`, the [Store decorator](../../plugins/tracer/store.ts) coalesces live updates and asynchronously mirrors committed evidence. The Collector updates SQLite by request ID and revision. Sealing removes obsolete previews and corrects changed rows in one transaction. Pi final-answer timing uses the complete sealed request sequence and the committed attempt. Metrics uses SSE notifications and retrieves aggregates and paginated details through `GET /v1/observations`. [Offline imports](../../plugins/tracer/collector/importer.ts) use the same outcome mapping and aggregation.

Config reads and parses configuration without loading plugin modules. [plugin-patch.ts](../../src/config/plugin-patch.ts) reads and validates patches and computes their digests; [load-module.ts](../../src/application/plugins/load-module.ts) resolves modules relative to the patch directory, reads package versions or hashes local files, and performs dynamic imports. Configuration file reads still involve I/O, so config is not entirely pure. Core also performs file I/O and invokes component I/O through contracts; its boundary excludes application assembly and concrete component dependencies. Infrastructure can use Evaluator contracts but does not decide scores, retry eligibility, or scheduling policy.

## Allowed Source Dependencies

This table covers repository source dependencies, not Node built-ins or third-party packages.

| Importing layer | Allowed directories |
| --- | --- |
| core | core |
| config | config, core |
| infrastructure | infrastructure, core, allowlisted config modules |
| runtimes | runtimes, infrastructure, core, allowlisted config modules, and type-only Harness contracts |
| domains | The same domain, domains/shared, core, allowlisted config modules, plugins, runtimes, infrastructure |
| plugins | plugins, runtimes, infrastructure, core, allowlisted config modules. Only registration and reporting composition modules may import domains |
| application | application, config, core, plugins, runtimes, infrastructure. Network planning and recommendation comparison may import the corresponding domains |
| cli | cli, application, core |

`src/index.ts` and `src/cli.ts` are the public exports and process entry points. Other internal modules must not import the package root or self-reference `arsi-evaluator`. Config, infrastructure and runtimes may not import `core/execution/`. `domains/harness/contracts/` may only import types from core, its own contract directory and `domains/shared/verdict.ts`.

Run `pnpm check:dependencies`. Rules and the config allowlist live in [check-dependencies.mjs](../../scripts/check-dependencies.mjs); [dependency-baseline.json](../../scripts/dependency-baseline.json) must remain empty. Adding a config file does not automatically permit other layers to import it.

The checker covers static/type imports, re-exports, string-literal dynamic imports, resolvable require calls, missing relative modules, and executable import cycles. Type-only edges obey directory rules but do not form initialization cycles. Additional review is required because:

- Cross-role imports within plugins are allowed; the checker cannot establish whether they serve a valid purpose.
- The config allowlist does not prove freedom from side effects.
- Computed module addresses, code under `assets/`, Python dependencies, and resource URLs are not fully covered.
- Asset copying, process startup, cancellation, and cleanup require build, integration, and distribution checks; zero dependency violations do not establish those behaviors.

## Execution and Resource Ownership

CLI `run` and SDK `Evaluator.run()` use `executeExperiment` in [application/run.ts](../../src/application/run.ts). The ordinary execution path is:

1. [plugins/open-registry.ts](../../src/application/plugins/open-registry.ts) creates a Cordis Context and registers built-in components, bundled repository plugins, and any plugins from an explicit patch.
2. [application/config.ts](../../src/application/config.ts) supplies that registry's Profiles and validators to config. [plugins/create-components.ts](../../src/application/plugins/create-components.ts) calls `createRunComponents(registry, config, directory)` using the same registry.
3. [run-engine.ts](../../src/application/run-engine.ts) supplies retry controls and run identity loading, then calls [core/execution/engine.ts](../../src/core/execution/engine.ts).
4. Core handles sources, selection, recovery, and preparation, schedules through Scheduler, and executes attempts through [run-task.ts](../../src/core/execution/run-task.ts).
5. Application saves metrics/reports and closes the registry on exit, releasing component resources through Cordis effects, including after failure or cancellation.

### Which components a benchmark factory can use

A benchmark prepares inputs and arranges verification. In Harness it can use a Verifier to check the answer. The selected Solver calls the model and receives the native login binding. A reference to an authenticated Solver would grant indirect access even if the factory received no login parameters. Review the capabilities of every object passed to a factory.

The protocol marks its execution component with `runtime: true`. The [registry](../../src/application/plugins/registry.ts) checks that the configured `runtimeSlot` matches the selection. The [assembly code](../../src/application/plugins/create-components.ts) passes the benchmark factory a separate component map with that slot removed and omits the native login binding. The protocol can still obtain the runtime through `context.component`. Creating just the benchmark skips runtime construction. The same rule applies to any slot name a new domain chooses.

This limits the references the framework supplies. Plugins run in the host process, so load only trusted code.

### From a run to an attempt

```mermaid
flowchart TD
    R["One run"] --> S["Task source lists available units"]
    S --> U["Each selected EvaluationUnit"]
    U --> A["Assign an attemptId"]
    A --> D["Run domain steps and assess the outcome"]
    D --> F["Save execution, assessment, cleanup and files"]
    F --> M["Select saved results for metrics and reporting"]
    F -. "Eligible for resume or retry" .-> A
```

Suppose the first of two questions completes immediately and the second needs one retry after a network failure. The run still contains two questions. It keeps all three attempts and selects results by question, so the retry does not inflate the count.

A `Run` records configuration, plugin versions, protocol identity, sources and the selected units. An `EvaluationUnit` is the smallest schedulable item. It has a stable `id`, a `recordKey` and optional `dimensions`. The CLI and worker messages use `unitId` for its ID. Each execution creates an `Attempt` with a distinct `attemptId`. The protocol decides whether recovery is allowed and organizes the internal steps. The scheduler dispatches the whole unit.

[UnitSource](../../src/core/contracts/protocol.ts) enumerates units. Implement `planRun` for batch preparation or pipelined preparation with a supporting local scheduler. Other sources prepare units on demand at the executing node. The optional `validatePrerequisites` hook can consult committed results, for example before admitting diagnostics that rely on prior measurements.

[executeAttempt](../../src/core/execution/attempt.ts) creates the same context for every protocol. The host owns cancellation, deadlines, cleanup, timing, redaction, evidence collection and commit. The protocol checks prepared input with `parseTask`, arranges its own steps in `execute`, validates the payload through `codec.parse` and returns an assessment through `assess`. Protocols submit their output only. Pass the active `AbortSignal` to setup, requests and subprocesses.

| Domain | Execution and access to private data | Fields in `result.payload` |
| --- | --- | --- |
| [Harness](../../src/domains/harness/benchmarks/protocol.ts) | Solvers see only public input. A benchmark or a separate verifier uses private checks and may control multiple steps | `solve`, `verdict`, optional `steps` |
| [Inference](../../src/domains/inference-engine/benchmarks/protocol.ts) | A WorkloadDriver issues load and the benchmark checks evidence. A service binding on the driver selects `single-run`. Without that binding the protocol allows resume | `measurement`, `verdict` and optional measurement steps |
| [Operator](../../src/domains/operator/benchmarks/protocol.ts) | Call `OperatorBenchmark.evaluate` for each candidate in its prepared environment, record its digest and verify correctness and timing evidence | Domain verdict and `details` |
| [External memory example](../../tests/fixtures/memory/plugin.mjs) | Write history and query a loopback service with a custom backend, configuration and metrics | `recalled` |

### What the framework guarantees

Consider a load test. The benchmark decides whether a performance measurement warrants a profiling pass. The inference protocol and driver know how to resume the container, call `stop_profile` and confirm that a remote job has stopped. The framework tracks outstanding work, decides when dispatch can continue and commits the available evidence. These responsibilities stay the same when a new domain joins the scheduler.

| Point in the run | Domain | Framework |
| --- | --- | --- |
| Planning | Identify a problem with a particular input, such as a missing replay adapter for one kernel | Separate failed units from ready ones and apply `run.onError`. Source changes, invalid run configuration and cancellation still interrupt planning |
| Environment preparation | Describe the installation and environment and observe the supplied cancellation signal | Start timing after admission. Waiting for a shared runtime description counts against each environment’s budget. One waiter timing out leaves the description available to its peers |
| Execution and assessment | Define steps, handoffs, required evidence and the criteria for a usable outcome | Record execution status and timing. Stop the unit clock when execution returns and give final disposal its own deadlines |
| Interruption and cleanup | Stop requests and file writes, confirm remote termination and report observed usage | Follow stop, confirmation, collection and release dependencies under one deadline. A cleanup timeout or unconfirmed stop sets `unconfirmed` and halts further dispatch |
| Persistence and replay | Define the meaning of results, validation and aggregation | Fix the layout and identifiers, save the assessment, cleanup state, usage and file manifest, then use these records for offline reporting |

Handing a workspace to a verifier is part of execution. Deleting the container after verification is final cleanup. If deletion fails, the verified score still stands and safe reuse needs separate attention. If cancellation interrupts a model response, the usage already recorded is useful even when the answer cannot be scored and the final cost is unknown.

See [unit planning](../../src/core/preparation/plan-units.ts), [environment preparation](../../src/core/preparation/materialize-task.ts) and [attempt execution and cleanup](../../src/core/execution/attempt.ts). When adding a domain, check how one bad input, a cancellation and a cleanup failure affect the remaining units.

The domain decides when a multi-step evaluation can end. With `collect: all`, a successful performance pass permits the diagnostic pass to start. The inference protocol keeps individual results if archiving fails. Only a terminal benchmark decision can supply the overall verdict. The component making a service request identifies authentication failures. The host uses the error code to control dispatch, so a file or monitoring error during the same `execute` phase can follow a different policy.

### Preserving evidence after a deadline

Suppose step one earns 0.8 and the unit runs out of time while the agent is solving step two of three. A reader needs both the score for the entire task and a record of how far the agent got. Read the score from `assessment` and the available observations from `result.payload`.

1. The host records the phase in which the unit deadline expired and signals execution to stop. The protocol's `deadline` rule determines how that phase affects the assessment. Harness assigns a valid zero when the unit runs out of time during solving.
2. The protocol returns partial observations through `evidence.retain` during cleanup. Harness keeps the score on step one and attaches the host's timeout error to step two. Step three never ran, so the record contains two steps.
3. The host waits for cleanup within a separate budget. The protocol can use `withEvidence` to select observations to add to a timeout result. The host checks the format, scans for credentials and applies the protocol's consistency checks against the original assessment without rescoring. Rejected additions leave the timeout assessment intact and produce a collection error.

In this example the first answer belongs to step one. The task's `solve` and `verdict` stay null. In a load test, individual measurements can likewise remain useful while the inference protocol decides whether they support an overall conclusion. When adding a domain, define both what an interruption establishes and which observations to keep. The shared engine needs no knowledge of steps, prompts or measurement fields.

### Who checks whether artifacts were saved

In the three-step example, suppose the first archive was saved and the second export failed after the timeout. The task has `executionStatus` set to `timed-out`, a valid zero in `assessment`, and `partial` in `collection.groups["work-products"].status`. These fields describe how execution ended, how the task scored and what remains available for review.

1. **The benchmark defines what to keep.** A Harbor task can list files in the workspace. The archive can still be created if an optional source is absent. The verifier decides whether the submission satisfies the task.
2. **The protocol declares and collects artifacts.** [Harness](../../src/domains/harness/execution/run-attempt-step.ts) identifies artifact directories with `evidence.artifacts` and registers expected files at their final paths with `evidence.require`. On interruption, the protocol gets a separate cleanup budget to try the export. Existing requirements still apply.
3. **The host checks the files on disk.** After cleanup, [evidence collection](../../src/core/execution/evidence.ts) builds `files.json`, checks the registered paths and records missing files and collection status. The host needs no knowledge of archive formats. An export error alone cannot establish that a file is missing because recovery may have succeeded.
4. **The reporter reads the saved outcome.** The [Markdown report](../../src/plugins/reporters/markdown.ts) counts tasks with `partial` or `missing` artifacts once each, even when several files are missing.

[Harness step handoff](../../src/domains/harness/execution/execute.ts) determines when to register each archive. Once the environment is ready, a single-step task or the first step of a longer task registers its archive before solver setup. Multiple steps reuse the workspace and keep their own archives in `steps/<name>/artifacts/`. The next step takes ownership only after the previous step's temporary files have been cleared. Cancelling before that handoff leaves the files with their original step. For directory outputs, Harness registers the required files under `<name>/outputs/` when solving begins.

When adding a domain, define when each file becomes required and where it should be after cleanup. The protocol defines any scoring conditions that depend on the evidence. The shared inventory describes which files were saved.

### Resource ownership and recovery

`resources.acquire` defaults to the enclosing stage or attempt. Specify ownership explicitly. Use `resources.plan` to declare cleanup dependencies. Declare shared keys, scopes, access and state in advance. See [resource ownership, cleanup and recovery](resource-lifecycle.en.md).

The [pool](../../src/core/execution/resource-pool.ts) coalesces allocations. Obtain exclusive leases in declaration order. Waiters can cancel. Independent cleanup branches run concurrently. Operations close before their target lease returns. Unconfirmed cleanup blocks reuse while preserving an existing valid assessment. The owner closes shared resources in reverse creation order. Stateful resources imply `single-run` and disable automatic retries, manual retries and resume. A protocol can restrict recovery further. The host checks cancellation, cleanup, recovery and retry limits before applying the protocol's network retry policy.

All remaining actions share one cleanup deadline after cancellation. The framework still attempts to release late allocations. When the deadline expires, dispatch stops and files with unconfirmed writers are quarantined. Late releases cannot change a sealed record.

### Results and offline reads

`manifest.json` and attempt `result.json` require `schemaVersion: 4`. Protocol identity locks the name, version, subject, payload schema and version, directory root, layout version, recovery policy and digest of shared resource declarations. Start a new run if identity changes. Read old runs with the release that wrote them. The current Store checks the version before acquiring a writer lock and never upgrades a directory.

[AttemptRecord](../../src/core/contracts/result.ts) separates execution, cleanup, timing, usage and failures from `assessment.status`. A `valid` assessment may include a boolean `passed` or a finite `score`. Omit either if unmeasured. An `invalid` or `unavailable` assessment must explain why. Inference can produce a valid measurement without a score. User acceptance thresholds leave these observations intact. Domain data lives in `result: { schema, version, payload }`.

The coordinator locks the ordered inventory in `manifest.units`, resolves conflicts in public `evidenceName` values and supplies each worker with its assigned entry. The store allocates only the attempt root and `allocation.json`. Domains declare output locations and use `evidence.register`, `trajectory`, `require` and `write` to describe and save evidence. Verifier data and runtime credentials keep separate access controls.

Tracer uses the protocol’s declared live path and looks up archived traces and summaries by purpose in `files.json`. A merged trajectory takes precedence. Current records, metrics and reports share one snapshot. The store verifies its digest under the writer lock and publishes `publication.json` last. Naming, metric categories, unit reports and recovery are independent choices.

### Writing and reading Harness evidence

The [Harness recorder](../../src/domains/harness/evidence/recorder.ts) projects prompts, attachment digests and scalar constraints under the Benchmark's `publicEvidence` declaration when each step is handed to the Solver. Runtimes use `observeRuntime` for bounded events. Activation, verified delivery receipts, discovery and invocation remain separate. Unknown plugins disclose no prompts by default. Verification breakdowns require an explicit public mapping.

The optional `ProtocolContext.observeEvidence` and `RunStore.observeEvidence` hooks pass only approved inputs for the current step, phase changes and bounded events to the [live projection](../../src/domains/harness/evidence/live.ts). Tracer reuses [asynchronous batches](../../plugins/tracer/live-requests.ts) keyed by run, unit, attempt and sequence. The Collector retains bounded previews separately and notifies the page over SSE. Commit replaces previews in one transaction. Late arrivals cannot overwrite judgments. Without Tracer no live copy is needed. In Docker, SimpleAgent changes ownership of the newly created private ATIF file before atomic publication so the host can follow it read-only.

[Attempt finalization](../../src/core/execution/attempt.ts) freezes observations and checks credentials when producers stop. After stable files are published, the [generic diagnostic writer](../../src/core/artifacts/diagnostic.ts) publishes optional evidence exclusively. Each document is limited to 256 KiB. Late staging can only clean up a private temporary file. Successful publication appends an inventory entry outside mandatory collection groups. The Store verifies registered files on remote transfer.

The package root exposes a [Harness query](../../src/domains/harness/evidence/query.ts) combining the [read-only store reader](../../src/plugins/stores/evidence-reader.ts), official attempt selection and the Harness codec. A view binds a snapshot, authorized units and field grants. It parses each unit on demand without writer locks or experiment plugins. Live and imported Tracer results share the [public projection](../../src/domains/harness/evidence/projection.ts) and [tool analysis](../../src/domains/harness/evidence/tools.ts). The existing database stores one optional detail record per attempt. Metric refreshes skip prompts and event arrays.

### Who decides whether two runs are comparable?

The domain protocol decides what a result establishes. Harness counts a solver deadline as a failed answer. A verifier outage may leave the outcome unknown. Some tasks supply only a continuous score. The core records these facts, task identities and run settings. Tracer selects the available evidence for each question and leaves unmeasured results unset.

| Question | Evidence Tracer uses |
| --- | --- |
| How much work ran and what did it cost per task? | All recorded tasks. Total cost is divided by the task count |
| Which executions had errors? | Count failures and timeouts by execution status. A solver timeout can count as both an error and a failed answer. A verifier timeout without a judgment counts only as an error |
| What is judgment coverage? | Divide the number of tasks with a pass/fail result by the number of tasks recorded in that run |
| What is the overall success rate and its interval? | Divide passes by tasks with a pass/fail result. Use the same two counts to compute the interval |
| Which judgments can be compared? | Match task IDs with pass/fail results in both runs. Compute both rates on those tasks and count judgments present in just one run on each side |
| Which tasks changed? | Count changes from failure to success, changes from success to failure and unchanged results. Check drops in continuous scores separately on tasks scored in both runs |
| Did latency change? | Tasks with measured latency. A latency change cannot establish a change in success rate |

[Aggregation](../../plugins/tracer/collector/aggregate.ts) reads the parent outcomes once and [matches tasks by ID](../../plugins/tracer/collector/task-comparison.ts). The [metric comparison](../../plugins/tracer/collector/delta.ts) and the [verdict](../../plugins/tracer/collector/conclusion.ts) use the same pairs. The dashboard and exported reports show counts, rates and selected examples.

Suppose the parent passed 20 of 40 tasks. The current run passes the same 20 and verification times out on the rest. Overall success rises from 50% to 100% as judgment coverage falls from 100% to 50%. Both runs pass 100% of the 20 tasks judged in both. Reaching the 20-task minimum still leaves no evidence of improvement.

When any task has a pass/fail result in just one run, the overall rate difference and its interval describe only the separate observations. Equal numbers of judgments can still cover different task IDs. If all matched answers are unchanged, a speedup from verification ending early cannot justify acceptance either. Measured performance regressions can still be reported separately.

A verdict based on observed task changes requires at least three comparable tasks, with confidence tied to the number of pairs. A verdict of no regression requires at least 20 comparable tasks and no unmatched pass/fail results. For tasks with only continuous scores, the relevant count is the number scored in both runs. Optional model analysis can challenge a verdict. When no model is configured, a rule shown in the analysis panel counts only once.

The [run summary](../../src/core/execution/engine.ts) records `protocol` and, when selected, `executor`. Harness uses a Solver and inference uses a Driver. The current operator protocol needs no executor. [Configuration comparison](../../plugins/tracer/collector/attribution.ts) checks every field present in either summary. A protocol or benchmark scope change prevents a direct verdict. Tracer can still identify an executor change for a new protocol without a specialized display label.

Summaries locate specific differences. The [resume fingerprint](../../src/core/results/run-manifest.ts) can reveal changes outside the summary, excluding the output directory and network settings. If fingerprints differ but summaries agree, Tracer reports an unlocated change. Incomplete evidence cannot confirm identical settings. Even when both match, external services or the runtime environment can vary. Configuration alone cannot establish the cause of a score change.

### Registry ownership

`createRunComponents` and `createBenchmark` require an existing registry and never open or close it. The former returns `RunComponents` without `dispose()`; the latter returns a Benchmark directly. The registry owns factory resources, including resources allocated before an assembly failure, and its owner closes it in `finally`.

Public [bootstrap](../../src/application/plugins/bootstrap.ts) opens its own registry, closes it on failure, and returns `BootstrappedComponents` (component fields plus `dispose()`) on success. Its signature is `bootstrap(config, directory, patchPath?, onWarning?, imageConfigFingerprint?)`. The caller invokes the returned `dispose()` in `finally`; the registry handles repeated disposal.

`executeExperiment` closes its registry, including one transferred through the internal `execution` option. `executeWarmup` closes registries it opens; the Jobs entry closes a registry lent through `execution`. Preview, diagnosis, and Ray worker entries close their registries on exit. The worker execution function requires a registry and does not perform a no-op component disposal before uploading results. Public `runEngine` closes only the retry controls it creates; it does not open a registry, replace components, or close caller resources.

[Offline reporting](../../src/application/report/index.ts) loads the locked providers for the codec, metrics and reporter. Commit, remote import, resume and offline aggregation use the [same checks](../../src/core/results/codec.ts). Reports use stored assessments and evidence without models, dataset downloads, device probing or scoring. A missing provider, a mismatched version or malformed content prevents aggregation.

### Solver runtime inputs

Cordis Solver factories inject runtime providers. Each CLI declares its source, entry and probes in `adapter.ts` and owns its builder under `assets`. Shared code collects Git or directory inputs and prepares locks. Installation and provenance share a single resolution. The plugin lifecycle releases staging resources. SimpleAgent and the Pi solver share Pi SDK selection while Resource identity stays separate.

The submitter stages inputs through `solverRuntimeInput`. For managed releases, omitted selections and `latest` resolve once and archive the exact version alongside installation locks or source commits. Inspection reports the selector offline. Workers, resume and retry reuse the archived choice. Portable configuration preserves the selection. The `solverRuntime` field carries the archive digest and relative entry. Coordinators and workers receive an explicit `solverRuntimeBinding`. Generic `resolvePath` handles experiment paths only. Run storage keeps private archives for retries and Jobs excludes them from report downloads. Workers compare complete provenance. Resume allows launcher updates when source and dependencies match.

### Harness model usage

A runtime observes model streams, callbacks or relayed responses for one solve, including subagents on the same route. `SolveResult.usage` holds a consistent set of counters. `observations.tokenAccounting` records their source and coverage. The relay counts eligible calls in `requests`, confirmed usage in `reported` and calls with only intermediate usage in the optional `provisional` field. Each cumulative frame replaces one request’s contribution. Final usage moves the call from provisional to reported.

The relay registers calls at dispatch, skips token-count endpoints and checks error responses for usage before excluding explicit rejections. Normal shutdown calls `finish()` and waits up to five seconds. Forced shutdown calls `close()` to abort pending requests. Both the relay and DSH atomically replace `agent/model-usage.json`. DSH saves usage before yielding each usage event. DeepAgents updates cumulative usage by model run ID. Hermes and JiuwenSwarm parse control lines from the full stderr stream independently of the diagnostic log limit.

JiuwenSwarm 0.2.11 accepts a 0.1 request on stdin. The adapter checks request and session identity, sequence numbers and a single terminal JSONL result. It binds SDK log files to private storage before entering the task workspace. Only JiuwenSwarm opts into draining dispatched non-streaming responses after client disconnect for up to five seconds, subject to the overall shutdown deadline. Streaming requests still cancel on disconnect.

Recovery covers missing results and the placeholder used when scoring a timed-out workspace. On failure, Claude Code prefers cumulative `modelUsage` and falls back to one snapshot per message ID. ATIF v1.7 marks reconciled totals with `final_metrics.extra.authoritative`. Recovery uses these totals directly so repeated assistant steps cannot inflate them. Multi-step tasks reconcile and check coverage in each step before summing. A final step’s checkpoint cannot replace the combined total.

`collectAttemptAccounting` preserves these totals even if ATIF steps repeat a message. Multi-step tasks aggregate distinct steps. Keep known counts when evidence is incomplete. See the [results guide](../users/reference/results.md) for selected results and retries.

## Retry, Ray, and Docker

Within Engine, `admitRetryRequests` reads results, checks eligibility, reserves queue slots, and fills request bindings. `prepareRetryTask` replans and prepares dependencies for a new attempt. The internal queue carries the job and its preparation result together. The executor uses the attempt ID to retrieve that result and distinguish on-demand preparation, a task description, ready dependencies, or failed preparation. Pipeline readiness times belong to the corresponding attempt. [Preparation state types](../../src/core/preparation/task-preparation.ts)

The public Scheduler still receives `UnitJob`. Ray workers retain their preparation receipts and validate them before handing a job with ready dependencies to the executor.

[application/retry-control/mailbox.ts](../../src/application/retry-control/mailbox.ts) owns request files, locks, transactions, and IPC; core owns eligibility and queue reservations. The handoff contract is [core/contracts/retry-control.ts](../../src/core/contracts/retry-control.ts). Online retry requests reserve tasks, persist request state and attempt bindings, then `commit` admission only after persistence succeeds. `finally release` releases reservations. Failed persistence must not leave tasks queued; repeated requests must not schedule duplicates. Shutdown stops accepting requests and waits for in-flight transactions before closing the channel.

| Operation | Implementation |
| --- | --- |
| Submit/follow Ray Jobs and download remote results | `application/ray/`, using `infrastructure/ray/` clients |
| Dispatch attempts to Ray nodes | `plugins/schedulers/ray/`, using Ray protocols and the Python driver |
| Load node plugins and execute tasks | `application/ray/node-worker.ts`, using application assembly and core execution |
| Prepare Docker images, runtimes, and sessions | `plugins/environments/docker/environment.ts` |
| Execute, transfer, switch phases, and close a session | `plugins/environments/docker/session.ts` |
| Shared Docker commands, image operations, and build tools | `infrastructure/containers/` |

Ray Jobs deployment and RayScheduler task dispatch operate at different levels. Jobs entries call application operations directly rather than going through CLI argument parsing. Docker preparation still contains several image strategies; they are not each implemented as separate modules.

Docker's `materialize()` and on-demand `prepare()` share `prepareDependencies()` to resolve images and runtimes for the main container, gateway, and Compose services. With a receipt, `prepare()` checks the local images before passing the resolved images to `startSession()`. Main and gateway containers start with `--pull never`. Compose also uses `--no-build`. On startup failure, the startup code cleans up containers, the Compose project, and the gateway before the image lease is released. On success, `DockerSession.dispose()` owns that cleanup and lease release.

Docker reads the build directory's files and permissions to compute the image cache key. On a cache miss, `taskImage()` copies the directory to a snapshot and verifies its contents and permissions before building. AgentX uses the packaged bridge directory, which includes the shared `reasoning_effort.py` module.

When `taskImage()` builds a local task snapshot, it starts a [package relay](../../src/infrastructure/containers/build-package-relay.ts) and supplies build arguments for recognized public PyPI or npm mirrors. The relay retries and falls back by request. `taskImage()` closes it on completion or cancellation. A cached or downloaded image skips this step.

## Benchmarks and Plugin Registration

The [composition entry](../../src/plugins/index.ts) combines built-ins. Six host roles cover `benchmark`, `environment`, `scheduler`, `store`, `metrics` and `reporter`. Use `registerDomain` to declare execution semantics and `registerComponent` to provide a domain component identified by contract and name. Each protocol defines the slots it needs. New backends and drivers require no changes to the host role list.

Select a benchmark, version, scenario and source in `benchmark`. Configure protocol behavior in `evaluation`. Resolution selects the profile default or an allowed override before reading named targets. The protocol resolves domain fields and references. Registration and validation must allocate no execution resources. See [Plugin Development](plugins.en.md).

Recommendation measurements can use `measurements/L<length>-c<concurrency>/`. Native concurrency uses `measurements/configured/`. Recommendation, AgentX and AISBench drivers share `runtimes/agentx/service-profile.ts`.

A feature can span roles. AgentX input/evidence lives in `domains/inference-engine/benchmarks/agentx/`, execution calls in `domains/inference-engine/drivers/agentx-replay.ts`, installation/bridging in `runtimes/agentx/`, and metrics/reporting in their respective roles. `evidence/` parses saved results directly without importing registration entries, installers, or samplers; shared versions come from the I/O-free `runtimes/agentx/versions.ts`.

### How repository plugins extend the CLI

The host defines built-in commands in `src/` and provides shared interfaces for plugin discovery, registration, and dispatch. Keep a new repository plugin's manifest, component registration, configuration validation, command declarations and handlers, runtime scripts, and tests in `plugins/<id>/`. The existing interfaces let a plugin add capabilities without importing it, listing its commands, or branching on its name in `src/`. Extend the host interface when plugins need a new shared capability.

1. **Discover plugins.** The build scans `plugins/*/arsi-evaluator-plugin.json`, installs each plugin under `dist/plugins/<id>/`, and writes both `dist/bundled-plugins.patch.yaml` for component registration and `dist/plugins/index.json` for CLI discovery. At runtime the host reads the index first. In a source checkout without the index, it scans the plugin manifests at the repository root. [Build script](../../scripts/build-plugins.mjs) · [Plugin discovery](../../src/application/plugins/catalog.ts)
2. **Load commands.** Before parsing the full argument list, the CLI loads plugin declarations and any explicit `--patch`. A manifest can declare `flags` to add options to `run`, or specify a `cli` module that exports `registerCli()`. A plugin calls `addCommand()` to register a top-level command. The host checks for command and option conflicts and invokes the plugin's handler when the user selects its command. For example, Tracer supplies both `arsi-evaluator tracer` and `run --tracer`. [CLI extension loader](../../src/application/plugins/cli-extensions.ts) · [Tracer manifest](../../plugins/tracer/arsi-evaluator-plugin.json) · [Tracer command registration](../../plugins/tracer/cli-register.ts)
3. **Extend existing commands.** The host owns `doctor` and `inspect`. Plugins can supply callbacks when registering a component. The host invokes the callbacks for the components selected by the experiment and collects their results. For example, the AISBench plugin defines its load-node dependency checks and its `ais_bench` command preview. [Component callback contract](plugins.en.md#extend-doctor-and-inspect) · [AISBench registration](../../plugins/aisbench/index.ts)

## Build, Distribution, and Maintenance

After compilation [package-runtime.mjs](../../scripts/package-runtime.mjs) copies profiles, Python code and runtime assets and generates integrity manifests. Use `dist/application/ray/` for worker and Jobs entries, `dist/infrastructure/ray/python/` for the Python driver and `dist/runtimes/` for Pi and AgentX bridges. Run [verify-distribution.mjs](../../scripts/verify-distribution.mjs) against an extracted package with production dependencies only.

For cross-module changes, run dependency checks, type checks, and relevant tests. Build/runtime asset changes also require a build and actual installed-package validation. See [plugin development](plugins.en.md), [runtime validation](runtime-validation.en.md), and [repository development rules](../../AGENTS.md#开发流程) for component and real-environment checks.

Update both language versions when responsibilities, calls, or ownership change. Component details belong in plugin/Benchmark guides; user operations belong in user guides. Dated design/task records retain decisions and validation evidence, but must not be the only architecture reference.

## Multimodal input

In `harness`, the benchmark declares public files through `PublicTask.attachments`. The source lock records digests and the execution environment stages files. Harness [checks attachments against the source](../../src/domains/harness/execution/attachments.ts) and [checks input support before solving](../../src/domains/harness/execution/attempt-resources.ts). `runtimes/multimodal` reads the actual files, verifies digests and renders requested PDF pages. Adapters build messages for each solver. See [multimodal development](multimodal.en.md). For images in load tests, see [inference workloads](../users/benchmarks/inference-workloads.md).

[Artifact specification](../users/reference/artifacts.md)

[Resource lifecycle and extension points](resource-lifecycle.en.md)
