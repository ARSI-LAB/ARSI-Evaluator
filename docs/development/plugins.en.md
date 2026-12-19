# Plugin Development and Loading

> English | [中文](./plugins.md)

This guide covers host components, domain protocols, explicit patches and Ray deployment. Paths are relative to the Evaluator repository root.

[Project home](../../README.md) · [User guide](../users/README.md)

## Adding a domain protocol

A domain protocol runs and assesses one unit. Metric components compute statistics from saved results. A single plugin can register both. See the [custom domain example](add-domain.en.md) and [metric development guide](built-in-role-development.en.md).

### Protocols, components and configuration

1. Publish the default `protocol` and optional `protocols` allowlist with `registerProfile`. Declaring only a default limits selection to that protocol. If no default is declared or inherited, the experiment must name a protocol. User YAML selects the source, version and scenario under `benchmark` and configures the domain under `evaluation`. Profiles place component defaults in `defaults.components`.
2. Use `register("benchmark", …)` for a [UnitSource](../../src/core/contracts/protocol.ts). Enumerate independently scheduled `EvaluationUnit` objects. Return a domain task with the same `id` from `prepare`. Implement `planRun` when needed. Each domain chooses its execution steps.
3. Use `registerComponent(contract, name, validate, factory, transport?, extensions?)` for a domain capability. Supply a versioned contract ID such as `memory.backend@1` and a runtime type guard. Names must be unique within the contract. Validate settings before instantiation. Import public types from the package root.
4. Call `registerDomain(definition)` with component slots in `components`, configuration rules in `configuration`, a codec in `results.codec`, and a protocol factory in `execution.create(config, source)`. Each slot specifies a contract, requirement, service policy and optional default. At most one may use `runtime: true` to install a runtime. Declare benchmark service references in `benchmarkServiceFields`. Return `components` and optional `protocolOptions` from `normalize` with disjoint field names. Use `validateOptions` to check portable settings on the host and Ray workers, `resolveReferences` to resolve configuration references, and `validateProfile` and `validateResolved` to validate domain settings. Do not start evaluation during registration, preview or validation.
5. In `execute`, obtain components with `context.component(slot, contract)`. Use `runStage` for a scoped stage and `activity` for timing and pass its signal to long operations. `resources.acquire` requires an explicit ownership declaration. Register other cleanup with `resources.plan`. Declare shared keys, scopes, access and state in advance. See [resource ownership](architecture.en.md#resource-ownership-and-recovery).
6. Write unique relative paths with `evidence.write`. Use `evidence.retain` to preserve partial data on interruption. Use `codec.parse` for validation only. Return an assessment from `assess` and check its consistency offline with `codec.validateAssessment` when needed. Use the same codec during execution and reporting.

The [domain registration interface](../../src/application/plugins/domain.ts) combines [configuration rules](../../src/config/profile-schema.ts) and the [execution protocol](../../src/core/contracts/protocol.ts). Load only trusted modules in the host process.

### Optional components and execution deadlines

`runtime: true` identifies the component that can supply runtime dependencies. If its slot has `required: false` and neither a default nor an explicit implementation is selected, the resolved configuration omits `runtimeSlot`. Ray also leaves it out. Check whether the slot is configured before calling `context.component`. Selected components undergo contract and runtime checks both locally and on the worker. Protocols with no model dependencies may send an empty service table to Ray. The worker still validates every service referenced by a component or benchmark.

Benchmark factories read dependencies such as verifiers from `runtime.components`. This map excludes the selected `runtimeSlot`. The factory also receives no `runtime.nativeSolver`. Access the runtime through `context.component` inside the protocol's `execute` method.

When the unit deadline aborts `context.signal`, copy `context.deadlineFailure` to the interrupted step. The host already records the error, so avoid a second call to `context.failure`. If `deadline(phase)` returns a `result`, the host assesses it first. To add observations, provide `withEvidence(retained)` on the same object. Select fields from the partial result validated by `codec.parse` and return a complete domain result. Omitting this method preserves the original timeout result. See [preserving evidence after a deadline](architecture.en.md#preserving-evidence-after-a-deadline).

In `materialize`, wait for the runtime description and prepare the environment inside the same `prepareEnvironment` callback. The host applies the environment deadline, concurrency multiplier and round cancellation there. This example prepares only a verification environment.

```ts
return prepareEnvironment("verify", async signal => {
  if (!environment.materialize) throw new TypeError("Environment cannot prepare this task");
  return { ...task, environment: await environment.materialize(task.environment, signal) };
});
```

Return the promise for the actual work from each stage. On cancellation, confirm remote termination or report `CLEANUP_FAILED` or `CLEANUP_TIMEOUT`. Register final disposal with `resources.plan` and use the fresh signal passed to the callback. Declare ordering with `after` and safety conditions with `requires`. Use `evidence.account` to report observed usage before the host seals the record. See [what the framework guarantees](architecture.en.md#what-the-framework-guarantees).

## Extend doctor and inspect

Pass optional `doctor` and `inspect` callbacks as the sixth argument to `ctx.evaluator.register(role, name, validate, factory, transport, commands)`. Pass `undefined` for an unused transport. The existing catalog and patch registration determine which components are available. The host invokes callbacks for selected component implementations with their validated configuration, including selections made through inherited profiles.

In `doctor(config, context)`, await `context.check(name, async () => ...)` for each check and pass `context.signal` to probes. The host redacts errors and continues with the other checks. Ray Jobs retains its remote node diagnostics. In `inspect(config, context)`, return an offline `CommandPreview` or `undefined`. The host publishes a single preview as `invocation`, or multiple previews with their component names and roles as `invocations`. CLI and SDK callers use the same handlers through `evaluator.doctor()` and `evaluator.inspect()`. The package exports `ExperimentCommands<T>`, `DoctorContext`, `ExperimentCommandContext`, and `CommandPreview`.

Metrics and reporter `doctor` callbacks receive their own validated configuration. Their context contains only `directory`, `signal`, and `check`. Use `ExperimentCommands<T, "metrics">` or `ExperimentCommands<T, "reporter">` for separately typed callbacks. Benchmark and solver probes use the solver's bound service credential. Verifier probes use the verifier's own binding. The host supplies `context.serviceKey` only when the corresponding credential has been resolved.

## Register an inference driver target

Register a `driverContract` implementation with an optional `binding` in the sixth argument. This snippet assumes the validator and factory are already defined.

```ts
import { driverContract, type InferenceTargetAdapter } from "arsi-evaluator";

const binding: InferenceTargetAdapter = {
  loadKey: "foo",
  bind({ settings, load }) {
    return { driverConfig: { ...settings, tokenizerPath: load.tokenizer } };
  },
};
ctx.evaluator.registerComponent(driverContract, "foo", validateFoo, createFoo, undefined, { binding });
```

The `loadKey` identifies `evaluation.target.load.foo`. Pure `bind` returns `driverConfig` and optionally `driverName`, `benchmarkDefaults` or `performanceDefaults`. A target may include several driver sections. Drivers needing only a model service can omit the binding. Pass `ctx.evaluator.configCatalog()` to synchronous SDK `resolveConfig`. Inference profiles declare presets under `evaluation.workloads` and may specify `dataOnlyActions`. Check reserved native arguments with `nativeArguments(args, reserved)`.

## Component Types

Components may report live activity. Solvers use `AttemptContext.activity?.({ message, lines, activity })`; Environment `materialize` argument4, `prepare` argument5, `installRuntime` argument4 accept the same callback. `onImageReady` retains position/meaning. Plugins without callbacks still work. ActivityListener/ComponentActivity are root exports.

The fifth argument to `materialize` optionally takes `EnvironmentPreparationContext` (`{ unitId, phase: "solve" | "verify" }`), exported from the package root. Batch, pipeline, and Ray supply it. Docker uses the task ID to select task-specific build settings and the phase to name images. Direct `prepare` obtains both from the attempt. External environments may ignore the context. Wrappers should forward all arguments. See [Docker image naming and reuse](../users/faq/docker.md#identify-and-inspect-task-images).

With context, Docker migrates digest-pinned external images to stable Evaluator tags, validates/saves provenance, then removes official local references. Use returned receipts rather than assuming official references persist. Declarations/results retain sources. Fixed Node/mutable tags/context-free calls skip migration; see FAQ.

Benchmark resolveSource/enumerate argument3 and prepare/planRun argument4 optionally accept ActivityListener. Adapters report real bytes/cache/file counts; planning reports indices. Exclude private paths/content. Existing plugins may omit callbacks. Report real work, not simulated heartbeat progress; callers maintain timing/end states.

Standalone plugins reuse root DatasetCache/GitBlobCache/parseGitTree/writeGitFile/checkedPath/planBenchmarkRun. `GitLfsCache` handles pointer/batch; `GitHubLfsSource` fetches repository/revision/path archives with pointer Git-SHA verification. `DockerImageArchiveLoader` manages shared requests/cancellation/loading/renaming. Plugins supply source parameters/image mappings; see [DocOps](../../plugins/docops/README.md).

For external build bases, pass `prepareBuild(spec, signal, activity?)` to DockerEnvironment. It runs after a task image cache miss and successful snapshot validation. `spec.build.context` points to a temporary snapshot; callbacks must only read it and must not modify task files. Build follows a successful callback; failure/abort stops it and the environment cleans snapshots. This is plugin code, not YAML. Subclasses retain materialize/installRuntime/prepare/recoverAttempts. Receipt-based attempts do not repeat callbacks.

`lines` contains public commands/output only, excluding reasoning/answers/hidden tests/secrets. Redact within components; receivers also bound/redact. Report activity only on actual executor/model/tool events; capability notices use activity:false. Activity affects neither scores nor saved evidence. Schedulers send structured progress through onProgress, never serializing whole contexts.

Substeps may supply unique operationId/status started/updated/completed/failed/cancelled. Reuse IDs within a step only; never after completion. Core nests under caller operations and closes unfinished children. Shared builds publish identical component IDs to waiters; core adds each task/attempt identity.

One Cordis module can provide multiple implementations. `register` accepts six shared roles. `registerComponent` binds solvers, verifiers and drivers to versioned contracts. `registerDomain` specifies which components to use and how. Some protocols, including `operator`, require no additional components.

Record definitions live in `src/domains/harness/benchmarks/definitions/`: task files convert/select scoring; `records.ts` validates/builds; `prompts.ts` stores prompts. `scoring/` groups matching/generative-choice/probability/model-judge/code execution; complex DROP algorithms may be separate. Reuse scoring rather than requiring a new `*-score.ts` per dataset. Scoring remains benchmark business logic, not automatically a Verifier because of filenames.

| Type | Responsibility/interface | Built-ins |
| ------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `registerDomain` | [Execution protocol](../../src/core/contracts/protocol.ts), codec, evidence and recovery | harness, infer-engine, operator |
| `benchmark` | [UnitSource](../../src/core/contracts/protocol.ts) resolves sources, enumerates units and prepares tasks | GSM8K, Harbor, kernel candidates |
| `verifierContract` | Private checks and raw reward evidence via [Verifier](../../src/domains/harness/contracts/verifier.ts) | harbor-shell, harbor-python |
| `environment` | Processes/transfers/lifetimes; [Environment](../../src/core/contracts/environment.ts) | `local`,`docker` |
| `solverContract` | [Solver](../../src/domains/harness/contracts/solver.ts) executes Harness model or agent requests | simpleagent, agentbundle, choice-logprobs |
| `driverContract` | [WorkloadDriver](../../src/domains/inference-engine/workload.ts) issues load and produces measurements | agentx-replay, aisbench-ssh |
| `metrics` | Snapshot `metrics`; [Metrics](../../src/core/contracts/metrics.ts) | `success-rate`,`duration`,`usage`,`harbor-score`,`quality-score`,`agentx-performance` |
| `reporter` | Report rendering; [Reporter](../../src/core/contracts/reporter.ts) | `markdown` |
| `store` | Runs/attempts/manifests/snapshots; [RunStore](../../src/core/contracts/run-store.ts) | `local` |
| `scheduler` | Preparation/readiness/execution; [UnitScheduler](../../src/core/contracts/scheduler.ts) | `local`,`ray` |

### Reports and persistence

`Reporter.render` receives the snapshot and metrics. For ordinary runs, optional `unitReports(snapshot, metrics)` returns `{ id, unitId, title }` for each separate report. The host filters records, attempt history and preparation details, then recomputes metrics. The root report should list these reports. Child reports use `ReportContext.evidenceRoot` to locate evidence.

`Metrics.compute(snapshot)` returns `{ value, files }`. Reporters use `value`. Each file declares a category, group, version, definitions, scope, status and data. The store receives `saveReportBundle(bundle)` and publishes the index, category files, report and optional `points/<id>/` reports. Each unit report recomputes its own metrics.

Stores that support Ray may implement `remoteUnitResult(unitId)` to return the selected `record` and the matching attempt's `remote` diagnostics, or `null` if either is missing. Ray checks the run, task, attempt and upload receipt. It falls back to `snapshot()` when the method is absent. The local store verifies evidence for the current task during import and confirmation. Both `listAttempts()` and `snapshot()` still verify the entire run.

In `harness`, `runtime.protocolOptions` carries optional YAML solve/verify overrides without defaults. Validate declarations first, then compute `PreparedTask.phaseTimeoutSeconds`; internal verifier timers must use identical final values. Omitted `VerificationTask.timeoutSeconds` creates no phase timer and follows caller signal; whole-task caps remain. Harbor/Ray preparation/execution follow this rule.

Optional `Environment.cleanupImages(request, signal)` returns daemon results; remote Scheduler `cleanupImages(request, environment, pluginVersions, signal)` invokes node capabilities. `ImageCleanupRequest`, `ImageCleanupNode`, and `ImageCleanupSummary` are root exports. `execute: false` previews without deletion/association changes. `acquireImageLease(signal)` returns an async release function; preparation/runs hold leases against cleanup. Unsupported components report unsupported; core never invokes Solver or guesses by names.

Docker records associations by runtime.imageConfigFingerprint/task/phase. Fingerprints exclude auth/output/scheduling/node-local declared fields, retaining selection. Third-party image acquisition must register ownership; preexisting sources cannot become deletable by assumption. Persist Ray EVALUATOR_CACHE_DIR.

With Benchmark.planRun, Scheduler implements prepareUnits(jobs,plan,context,signal). Local chooses batch/bounded pipeline; invoke `context.prepareUnit(task, signal, { roundId, timing })` and let the protocol's `materialize` hook handle runtime installation and task dependencies. Return `{ units }` or `{ pipeline }`; pipelines need cancellable sources/completion/cancel(), waiting for active preparation on early close. All schedulers implement `executeReady(jobs, executor, signal)` for slots/dynamic retries over cancellable async streams, including batch tasks.

Preparation starts with an `EvaluationUnit`. The protocol defines the contents of the `PreparedUnit` returned by `prepare`. A run plan carries these objects in `plan.units`. Batch preparation returns `{ units }`. Read `{ unit, timing, failure? }` from `pipeline.units` in pipeline mode. The manifest stores preparation timings under `preparationRounds[].units`.

PreparationContext/ScheduledPreparation/createPreparationRound/runPreparationRound are root exports. Creation validates budgets/records; execution wraps batch work with absolute budgets/persistence. Omitted `context.settings` lets schedulers default: Local pipeline/equal concurrency, Ray batch. Explicit preparation is completed during config parsing; external defaults remain batch. Old array execute/prepareRun contracts are removed. No-plan benchmarks retain attempt preparation. Ray workers call common preparation; coordinators assign/check receipts without local environment callbacks.

Remote `warmup` requires setupPreparation(context,signal). `SchedulerPreparationContext` supplies sources/digests/plugin versions/protocol identity/runtime provenance/progress, without Store. Initialize connections/preparation channels only, not Runs/Attempts/result uploads. Formal runs use setup(SchedulerContext,signal). Share connection/placement code. prepareUnits may return `placements: { unitId, nodeId }[]`, including assigned failures. Execute on prepared nodes. Plugin lifecycle releases resources; cancellation waits for node work.

Stores and schedulers commit [AttemptRecord](../../src/core/contracts/result.ts) with `schemaVersion: 4`. Inspect `executionStatus`, `cleanupStatus` and `assessment` independently. Read payloads with `harnessResult(record)`, `inferenceResult(record)` or `operatorResult(record)`. Use `attemptStatus()` and `attemptTimeoutKind()` only for display. Read older runs with the release that produced them. See [result files](../users/reference/results.md) and [errors](../users/reference/errors.md).

A custom Store should declare `supportsInlineObservations = true` only if it preserves and verifies `FileManifest.inlineObservations` during commit, import and reopen. Wrappers should forward the underlying Store's capability. Without it, the host registers a separate JSONL file. Ray jobs require support from both the worker and the receiving Store. Every Store must still support that fallback for large summaries. See [request observations](../users/reference/artifacts.md#request-observations).

## Write a Plugin

### Add a built-in implementation for an existing role

Implement the contract in the [appropriate directory](add-built-in-plugin.en.md) and register it at the role entry point. Put shared behavior in `src/plugins/` and calculations specific to responses, measurements or kernels under the corresponding directory in `src/domains/`. Follow the [worked metric example](built-in-role-development.en.md). Separately distributed plugins can use `--patch` as shown below.

When a runtime component's `runtimeInstallation()` returns `RuntimeInstallation`, it may set `cacheName`, e.g. agentx-1.0.7-py3.12. Local paths are `<root>/<cacheName>/<12-char-hash>`; the default name is runtime. Names accept 1–48 lowercase ASCII letters/digits/dots/hyphens, with alphanumeric ends, excluding Windows reserved devices. Names affect local paths only; the digest still covers id/platform/files/commands, leaving Docker identity unchanged. Install directly in final directories so commands may persist absolute {root}. See [runtime caches](../users/installation.md#local-runtime-cache-and-windows-path-length).

See [benchmark development](benchmarks.en.md) for interfaces/responsibilities/lifecycles/examples and [requirements/acceptance](benchmark-evaluation-requirements.en.md) for official images/platforms/resources/timeouts/real runs.

Example completed-task metric: create `experiments/plugins/completed-count.mjs`:

```js
export const inject = ["evaluator"];

export function apply(ctx) {
  ctx.evaluator.register(
    "metrics",
    "completed-count",
    (config) => {
      if (
        config === null || typeof config !== "object" ||
        Array.isArray(config) || Object.keys(config).length > 0
      ) {
        throw new TypeError("completed-count accepts no configuration options");
      }
      return {};
    },
    () => ({
      name: "completed-count",
      async compute(snapshot) {
        const value = {
          completed: snapshot.records.filter(
            (record) => record.executionStatus === "completed",
          ).length,
        };
        return { value, files: [{ category: "quality", group: "completed-count",
          version: 1, status: "complete", scope: "selected-results",
          definitions: [{ id: "completed-count", version: 1, unit: "count", population: "selected-units",
            aggregation: "count", samples: snapshot.run.units.length }], data: value }] };
      },
    }),
  );
}
```

`register(role, name, validate, factory)` takes component role/name/validator/factory. Factories may receive config/runtime with model settings/auth/resolvePath; use authentication only for model calls, never logs/results.

Bootstrap and Ray workers pass the selected `npu` or `gpu` through `runtime.hardware`. Components requiring devices must reject unsupported hardware before allocation. Metrics and reporters receive a reporting context and do not probe hardware offline.

TypeScript plugins import HardwareKind/Metrics/Benchmark/Solver/PluginFactoryContext from `arsi-evaluator` roots and implement contracts. Released packages only load compiled JavaScript; `pnpm dev` started from source falls back to the matching `.ts` file declared by the manifest.

## Building and extending repository plugins

`pnpm build` scans `plugins/*/arsi-evaluator-plugin.json`, validates each manifest, builds it, and installs the declared files into `dist/plugins/<id>/`; it also writes `dist/bundled-plugins.patch.yaml` and the `dist/plugins/index.json` catalog. Directories without a manifest are not compiled or copied and can only be imported from source.

```json
{
  "id": "example",
  "entry": "./dist/index.js",
  "cli": "./dist/cli-register.js",
  "flags": [
    { "command": "run", "flag": "--example [url]", "description": "Enable example", "config": "url" }
  ],
  "build": {
    "tsconfig": "./tsconfig.json",
    "install": ["dist", { "from": "assets", "to": "dist/assets" }]
  }
}
```

ID must match the directory name. Version defaults to the host version. entry is the Cordis entry; optional cli loads CLI registrations. Both build.tsconfig and build.script are optional: install precompiled JavaScript by declaring only build.install, and a declared tsconfig runs `tsc` during the build. Required build.install accepts relative paths or from/to resource copies; `dist` contents are flattened into `dist/plugins/<id>/` while other paths keep their relative location. Manifest paths remain valid after installation; escaping paths and symlinks are rejected.

Build output:

```text
dist/plugins/
├── <id>/
│   ├── arsi-evaluator-plugin.json  # copied verbatim for runtime provenance
│   ├── cordis.patch.yaml  # only when the manifest declares patch
│   └── index.js
```

The manifest entry is the compiled path relative to the plugin directory (for example `./dist/index.js`) and lands under `dist/plugins/<id>/`. When started directly from TypeScript sources (`pnpm dev`), a missing declared artifact falls back to the matching `.ts` file; released packages only load compiled JavaScript.

When a plugin only adds options to an existing command, declare `flags` instead of shipping a CLI module: the host registers them from the manifest, `command` currently supports `run`, flags use `--name`, `--name <value>` or `--name [value]`, and `config` names the activation key written when the flag carries a value. `flags` and `cli` may be combined; conflict checks cover both. Use a `cli` module for dedicated subcommands or dynamic logic.

Plugins that need esbuild or other custom output may declare `build.script`, executed with the plugin directory as cwd; the script owns the `dist` output. When `build.tsconfig` is also declared, `tsc` runs before the script. Plugins loaded only through `--patch` declare `patch`, and the build copies `cordis.patch.yaml` into the installed directory and rewrites its `./dist/` prefix to `./`.

The CLI module exports `registerCli(cli: PluginCliRegistrar)`, importing types from `arsi-evaluator`:

```ts
export function registerCli(cli: PluginCliRegistrar): void {
  cli.addCommand({ name: "example", description: "Example tools", async run(argv, io, signal) {
    const { run } = await import("./command.js");
    return run(argv, io, signal);
  } });
  cli.extendCommand("run", {
    flags: "--example [url]", description: "Enable example",
    configure(value, activation) { activation.enable(typeof value === "string" ? { url: value } : {}); },
  });
}
```

The host discovers the catalog and explicit --patch, loads registrations, then strictly parses all arguments. Duplicate commands, flags and aliases fail instead of overriding builtins. Registration cannot start processes, access the network or open databases. Patch plugins may export registerCli from their Cordis entry without a manifest. Installed and patch plugin IDs must not collide.

`ctx.evaluator.registerStoreDecorator(name, validate, factory)` registers a factory returning a Store wrapper. Ownership is recorded by plugin ID; names may differ. Only activated plugins create wrappers. Validation precedes component factories. Use Cordis effects for cleanup, runtime.signal for cancellation, and preserve optional Store capabilities and return values.

SDK callers activate extensions with `overrides.plugins: [{ id, config }]`. Persistable JSON options must use environment references for credentials. manifest.json records pluginRuntime.plugins; resume/retry restore options and reject conflicting explicit options.

The tracer plugin owns `--tracer [url]` and `tracer serve/stop/status/logs`. SDK options accept tokenEnv instead of literal token credentials. Default data lives in .cache/tracer under the working directory. Ray Jobs sends portable options to the coordinator; workers register preinstalled modules for version checks without activating coordinator Store wrappers. Tracer mirrors imported remote evidence on the coordinator, not a live worker stream.

The checkout fingerprint includes manifested plugin sources and assets, excluding generated output, dependencies and caches. Tests under each manifested plugin's tests/**/*.test.ts are discovered automatically. Adding plugins requires no host source changes or per-plugin TypeScript/test include entries.

## Reference External Plugins with `--patch`

Create `cordis.patch.yaml` in a separate directory:

```yaml
- insert:
    - id: custom-metrics                    # Unique module ID for provenance and version records
      name: ./completed-count.mjs            # Module path relative to this patch directory
      # name may also be an installed npm package, resolved from the patch directory.
      # Patches currently support insert only; entries accept id and name.
```

Layout:

```text
experiments/
├── gsm8k.yaml
└── plugins/
    ├── cordis.patch.yaml
    └── completed-count.mjs
```

Change `gsm8k.yaml` `metrics` to:

```yaml
metrics:                       # Explicit lists replace defaults; include built-in metrics you want to retain
  - name: success-rate
  - name: duration
  - name: usage
  - name: completed-count      # Component name from register(), not the patch ID or module path
    # config: {}               # Component options go here; this example rejects nonempty options
```

Pass patches explicitly; omission loads built-ins only:

```bash
arsi-evaluator run experiments/gsm8k.yaml --patch experiments/plugins/cordis.patch.yaml
```

dry-run accepts identical --patch. Patch paths use current directory; local modules/npm resolve from patch directory. cacheDir/output/business paths remain YAML-relative.

See [DocOps README](../../plugins/docops/README.md) for additional installation/build details.

Ray nodes receive no coordinator patch paths/source. Install patches/modules on every node, then set pluginPatchPath in EVALUATOR_NODE_CONFIG JSON, relative to node config. All patch contents must match; workers validate patch/plugin digests before execution.

Jobs coordinators also set EVALUATOR_PLUGIN_PATCH_PATH to installed matching patches inside containers. Relative paths use Jobs working directories; prefer absolute. Workers still use node pluginPatchPath. Submission --patch, coordinator, and workers must load matching versions.

Ray accepts safe relative paths under `agent/`, `verifier/`, `artifacts/` and `logs/artifacts/` when uploading attempt files. For custom evidence, use a path such as `context.evidence.write("artifacts/answer.json", data)`. Files written at the attempt root or in a custom top-level directory can work locally and still fail upload with `TRANSFER_UNSAFE`. See [transfer path validation](../../src/infrastructure/transfer/protocol.ts).

### Transfer Component Configuration to Ray Nodes

`register(role, name, validate, factory, transport?)` argument5 declares `PluginConfigTransport`, exported at root. No Ray component-name list edits are needed. Example:

```ts
ctx.evaluator.register("benchmark", "my-records", validateConfig, createBenchmark, {
  nodeLocal: { cacheDir: "cache", dockerExecutable: "docker" },
  containerPaths: [["defaults", "workdir"], ["taskProfiles", "*", "extraPaths", "*"]],
  validate(config) {
    // Validate only; no downloads, containers, or model requests.
    if (config.sourceKind === "local") throw new TypeError("Local input cannot be distributed");
  },
});
```

- `nodeLocal` declares top-level fields removed by senders. Receivers map `cache` to `<outputRoot>/cache/<role>/<name>`, `docker` to configured `dockerExecutable`, omitting absent Docker settings for validators to default.
- `secretFields` declares forbidden top-level credentials, e.g. hfToken. Dispatch/Jobs retries strip them; receivers reject incoming fields; components read node-local credentials. Saved/exported `${NAME}` references remain unexpanded.
- `containerPaths` declares exact absolute-container positions; `*` matches one object key/array index. Paths require canonical POSIX absolute syntax, excluding Windows/double slashes/..; adjacent/deeper fields are not implicitly allowed.
- Optional `validate` purely checks configuration after node-local removal, on both endpoints. Harbor rejects local sources/declares workdirs here.
- Installed plugins supply declarations; requests cannot. Undeclared absolute paths/cacheDir/dockerExecutable/auth fields/authenticated URLs remain rejected. Relative preinstalled resources use receiver experiment directories without automatic upload.
- Direct Ray/submission/Jobs coordinator/workers share rules; Local skips conversion. Transport declarations do not establish remote capability; sources/private data/runtimes still follow contracts.

## Verification Runtimes

This section applies to `harness`. Inference checks its measurements within its protocol. Operator evaluations use `evaluate`.

Benchmarks needing helper Python processes or containers may implement `verificationRuntime: VerificationRuntime`, with the type exported from the package root. This is separate from solveEnv/verifyEnv. WorkBuddy helpers inspect task containers through RPC rather than replacing them. Pure scoring/task-local shell verification needs none.

- `materialize(task, signal, activity?)` prepares shared dependencies and JSON receipts without attempt containers. Batch/pipeline/Ray call before ready; no-plan calls before solving. `PreparedTask.verificationRuntime` stores receipts inaccessible to Solver. Progress excludes private tests.
- `prepare(task, receipt, { key, paths, signal, activity? })` creates attempt resources/VerificationRuntimeSession without rebuilding/downloading images. Release partial resources on failure; uncertain release throws CLEANUP_FAILED.
- Session `verify(result, environment, signal)` returns `VerifyResult`; `harness` uses it when present and calls `Benchmark.verify` otherwise. `environment` follows shared/separate rules and may be null. Persistent `metadata` goes into `result.json` at `environments.verificationRuntime` and must contain only serializable runtime information.
- Framework `dispose` runs on success/failure/cancellation/late handles with independent cleanup signals. Cleanup errors are recorded, never swallowed as success. `recoverAttempts(keys, signal)` reclaims only specified resources on resume.
- Ray sends the worker only prior attempts of this unit that lack a final record or have unconfirmed cleanup. A private verifier may omit `recoverAttempts` on the first run or when all prior cleanup is confirmed. When recovery is required and the method is absent, the worker returns `CLEANUP_FAILED` before starting new work.

Composable Verifiers use `runtime: VerificationRuntime<JsonValue, VerificationEvidence>` with private descriptions. Harbor integrates lifecycle and retains reward configuration. harbor-python/HumanEval already use attempt-labeled immutable-ID containers with execution auto-pull disabled.

When a component needs its configured service, use `bindComponentService(runtime)`. It resolves `runtime.serviceName` in `runtime.services`. Use `bindService(runtime, name)` for an explicitly named service. Both helpers are package exports. Verifiers only bind a model when configured. Ray workers accept `{ services }` and Ray Jobs accept `serviceAuth`.

[Artifact specification](../users/reference/artifacts.md)

[Resource lifecycle and extension points](resource-lifecycle.en.md)
