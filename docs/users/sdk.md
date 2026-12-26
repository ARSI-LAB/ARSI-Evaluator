# Node.js SDK

> English | [中文](./sdk.zh-CN.md)

`Evaluator` provides a CLI and ESM SDK, requiring Node.js 24.22.1 or later 24.x. Import `Evaluator` from the package root and create an instance to call `inspect()`, `run()`, `report()`, `doctor()`, or `cleanup()`. Low-level APIs such as `loadConfig`, `bootstrap`, and `runEngine` remain available.

[User documentation](README.md) · [Installation](installation.md) · [Plugin development](../development/plugins.en.md)

## Install in Your Application

Follow [source installation](installation.md#install-from-source) to install and build Evaluator. Use ESM and pnpm in the application, then run these commands from its directory. Here, `pnpm` reads the application’s own `packageManager` configuration rather than Evaluator’s:

```bash
pnpm add 'arsi-evaluator@link:../arsi-evaluator'
```

Adjust the path for your layout. `link:` does not compile source automatically; rebuild after updating Evaluator. Keep the Evaluator directory and its installed dependencies accessible.

To install a fixed build, package from the Evaluator root and install it in the application:

```bash
pnpm pack --pack-destination .scratch/packages
```

```bash
pnpm add '/path/to/arsi-evaluator-0.1.0.tgz'
```

Evaluator uses `private: true` in its package manifest. The commands above install the SDK from a local link or tarball.

## Run a YAML Experiment

Set `"type": "module"` in the application's `package.json`. For example, create `evaluate.mjs`:

```js
import { Evaluator, EvaluatorRunError } from "arsi-evaluator";

const evaluator = new Evaluator();
const controller = new AbortController();

try {
  const result = await evaluator.run({
    configPath: "/path/to/config.yaml",
    // Call controller.abort() to cancel, then wait for run() to finish cleanup.
    signal: controller.signal,
    // Progress events arrive while run() is still pending.
    onProgress(event) {
      console.log(event.phase, event.message);
    },
  });
  console.log(result.runId, result.exitCode, result.reportPath);
  if (result.kind === "local") {
    console.log(result.snapshot.run.status);
  } else {
    console.log(result.jobId, result.collectionError, result.reportError);
  }
} catch (error) {
  if (!(error instanceof EvaluatorRunError)) throw error;
  // A failed run may still have saved results for inspection.
  console.error(error.phase, error.message);
  console.error("Partial results: ", error.result?.runDirectory);
}
```

The built-in domains share `run({ configPath })`. Choose YAML for [agent tasks](quick-start.md), [inference](benchmarks/inference-workloads.md) or [kernels](benchmarks/kernel-npu.md). Provide the variables, data and runtime required by the file. Kernel evaluation requires no model key.

For a [domain provided by an external plugin](../development/add-domain.en.md), use `run({ configPath, patchPath })`. Set `patchPath` to the same plugin patch file you would pass to `--patch` on the CLI.

### Read each task's outcome

Place this import and function at module scope and call `listOutcomes(result)` inside the `try` block above. Each `directory` is relative to `result.runDirectory`.

```js
import { resultDirectory } from "arsi-evaluator";

function listOutcomes(result) {
  if (result.kind !== "local") return [];
  const { run, records } = result.snapshot;
  return records.map(record => ({
    unitId: record.key.unitId,
    attemptId: record.key.attemptId,
    execution: record.executionStatus,
    assessment: record.assessment,
    cleanup: record.cleanupStatus,
    directory: resultDirectory(run, record.key),
  }));
}
```

`snapshot.records` contains current records, with outstanding tasks listed in `pendingUnitIds`. Use `attemptHistory` for earlier attempts. Check `assessment.status` before reading optional `passed` or `score`. The package exports `harnessResult`, `inferenceResult` and `operatorResult`. Each accepts a single record and validates the matching payload. Missing or unrelated results return `undefined`. An unsupported version of a matching schema throws. See [result fields and directories](reference/results.md).

## Read Harness evidence by unit

Open a local run or a downloaded Ray run with `openHarnessEvidence` from the package root. The reader uses the run directory containing `manifest.json` without taking a writer lock, loading experiment plugins, starting the Solver or calling a model. The trusted host must supply the allowed `unitIds` and mediate access for an optimizer that cannot read the underlying files. An empty array grants access to zero units.

```ts
import { openHarnessEvidence } from "arsi-evaluator";

async function inspect(directory: string, unitIds: string[], signal: AbortSignal) {
  const view = await openHarnessEvidence({ directory, unitIds, signal });
  const page = await view.listCases({ limit: 20 });
  for (const item of page.items) {
    const history = await view.listAttempts(item.unitId);
    if (!item.selected) continue;
    const key = item.selected.key;
    const detail = await view.getAttempt(key, ["task", "verification", "resources", "trajectory"]);
    const primary = detail.trajectories?.find(file => file.primary);
    const steps = primary && await view.readSteps(key, { ref: primary.ref, limit: 5, maxBytes: 8192 });
    console.log(item.unitId, item.outcome, history.total, detail.task?.status, steps?.total);
  }
  return page.nextOffset;
}
```

Cases follow manifest order. Pass `nextOffset` as the next `offset` until it returns `null`. A page holds up to 100 items. Each allocation has a full `runId + unitId + attemptId` key. Inspect `ordinal`, `committed`, `selected` and `remote` for history, official selection and outstanding remote work. Only valid binary assessments produce `passed` or `failed`. Other outcomes are `score_only`, `unavailable` and `pending`. An agent timeout with a valid failing score retains both `timeout` and `failed`.

| Field grants | Data available |
| --- | --- |
| Default `task`, `configuration`, `verification`, `resources` | Public input for executed benchmark steps, configuration summary, approved checks or rewards, resource origins and observed events. Reference answers and private verifier logs are excluded |
| Default `performance`, `deliverables`, `trajectory`, `behavior` | Request percentiles and coverage, registered output and trajectory references, tool behavior, context events and attributable child sessions. Listing units skips ATIF bodies. Requesting behavior parses the primary trajectory |
| Explicit `finalAnswer`, `patch`, `legacyPrompt` | Solver response, registered text patch, or the prompt from an older single-step result without independent observations. Request these with `finalAnswer`, `deliverables` or `task` respectively |
| Explicit `messages`, `toolArguments`, `toolOutputs` | Also grant `trajectory` and set the matching flags on `readSteps`. User messages are labeled `observed_input` because they may wrap the original prompt. Agent messages also require `finalAnswer`. System messages and reasoning are omitted |

Supplying `fields` replaces the default grants. Narrow a single query with `getAttempt(key, fields)`. Filter `readSteps` by `fromStep`, `throughStep`, `callId` and trajectory reference. `readEvidence(ref, options)` accepts references issued by the same view. Text clips are limited by UTF-8 bytes. Use the returned offset to continue. The cap is 256 KiB per structured evidence page and 64 KiB per text clip. Paging limits the response, while reading a page requires parsing its target JSON. ATIF files over 32 MiB and patches over 8 MiB are rejected.

Check `issues` or a field's `status` when optional evidence is unavailable. Direct reads throw `EvidenceReadError` with a `code` of `denied`, `missing`, `unsupported`, `integrity_failure`, `too_large` or `invalid_query`. On `snapshot_changed`, discard old pages and references and reopen the view. The supplied `AbortSignal` applies to all reads.

### Compare independent runs and resource usage

Call `compareHarnessRuns(before, after, ["resources"])` to allow an intentional change in resources. Both views need `configuration`, `task`, `resources` and `verification`. Protocol, source, input, step scope and scoring must be known and match. Other controllable conditions are `model`, `runtime`, `environment` and `budget`. Missing conditions yield `unverified`. Uncontrolled changes yield `incompatible`. Only comparable pairs contribute to passing both, improving, regressing or failing both. A single transition cannot establish causation.

Use `compareHarnessCases` for individual pairs and `summarizeHarnessSamples` for binary denominators by run. Start independent runs with `run.unitIds` for targeted repetition. Retries and manual follow-ups belong to the original run. `summarizeHarnessResource({ type: "skill", name, scope: "user" }, details)` takes results from `getAttempt` and deduplicates by attempt. Read and load rates require known availability and a decidable state. Unknown, unavailable and inapplicable cases are counted separately. Call success requires a unique match between invocation and result.

To investigate cases that still fail after a Skill change, open two views with the default fields. Check comparability first, then fetch checks, Skill evidence, tests after edits and artifact digests for persistent failures. This can reveal additional passing checks at the same overall score. Without reliable evidence of testing, `testAfterModification` stays `unknown`.

```ts
import { compareHarnessRuns, type HarnessEvidence } from "arsi-evaluator";

async function inspectPersistentFailures(before: HarnessEvidence, after: HarnessEvidence) {
  const pairs = await compareHarnessRuns(before, after, ["resources"]);
  for (const row of pairs.items) {
    if (row.transition !== "failed_both" || !row.before || !row.after) continue;
    const fields = ["verification", "resources", "behavior", "deliverables"] as const;
    const left = await before.getAttempt(row.before, fields);
    const right = await after.getAttempt(row.after, fields);
    for (const item of [left, right]) {
      console.log(item.key, item.assessment?.score, item.verification?.overall.checks,
        item.behavior?.data?.testAfterModification, item.deliverables?.items);
      if (item.resources && "items" in item.resources) {
        for (const resource of item.resources.items) {
          if (resource.type === "skill") console.log(resource.scope, resource.name,
            resource.version, resource.facts.read, resource.facts.loaded);
        }
      }
    }
  }
  return pairs.totals;
}
```

See [artifact integrity](reference/artifacts.md) and [trajectory analysis](tracer.md#analyze-trajectories).

## Options and Paths

`EvaluatorRunOptions`, `ProgressEvent`, and `ProgressListener` are exported from the package root.

| Option | Meaning |
| --- | --- |
| `configPath` | Experiment YAML; relative to the working directory at call time |
| `networkConfigPath` | Network YAML, relative to the working directory; defaults to `EVALUATOR_NETWORK_CONFIG`, then `~/.arsi-evaluator/network.yaml` |
| `patchPath` | Adds plugins alongside bundled defaults. The path is relative to the current directory |
| `overrides` | For a bound service, use `model`, `endpoint`, `apiKey` or `apiKeyEnv`. The credential options are mutually exclusive. `plugins` enables installed extensions such as [Tracer](tracer.md) |
| `env` | YAML variable expansion and model authentication; defaults to `process.env`; an explicit object replaces it without merging |
| `signal` | Caller-provided `AbortSignal` |
| `resume` | `true` selects the sole existing run in the output directory; a string selects a run ID; omitted or `false` starts a new run |
| `onProgress` | Synchronous callback; task phases include task/attempt IDs; Ray Jobs logs use phase `deployment` |

Resource and output paths in YAML remain relative to the YAML directory; patch module paths are relative to the patch file. The SDK does not call `process.chdir()` or modify `process.env`. One instance supports concurrent calls, each with separate registry/resources. Choose appropriate output paths and avoid concurrent resume calls on the same run.

`env` supplies variables for both experiment and network YAML without automatically merging process.env. Docker daemon and Ray gateway variables still come from the actual process or execution node. Ray Jobs tokens, for example, continue to use `tokenEnv` or secure files without changing process globals through `env`.

## Networks and Local Datasets

```js
const result = await evaluator.run({
  configPath: "/path/to/experiment.yaml",
  networkConfigPath: "/path/to/network.yaml",
  env: { ...process.env, DOWNLOAD_PROXY: "http://proxy.example:8080" },
});
```

In the network YAML, set `proxy.https` to `"${DOWNLOAD_PROXY}"` to read the proxy URL from the environment. When `networkConfigPath` is omitted, Evaluator checks `EVALUATOR_NETWORK_CONFIG` before using the default file in the user directory. An empty file uses built-in values, with supported environment overrides still applied. See [network configuration fields](reference/network.md).

For record datasets, set `benchmark.config.localPath` in the experiment YAML. For Harbor tasks, set `benchmark.config.source.kind` to `local` and `benchmark.config.source.path` to the dataset directory, such as `./dataset`. Paths are relative to the experiment YAML for both SDK and CLI. See [local datasets](local-datasets.md).

## Diagnostics and Image Cleanup

```js
const configPath = "/path/to/experiment.yaml";
const inspection = await evaluator.inspect({ configPath });
console.log(inspection.protocol);
const { checks, network } = await evaluator.doctor({ configPath });
const preview = await evaluator.cleanup({ configPath });
```

`inspect()` returns resolved settings and their origins without download probes. `doctor()` runs dependency and network checks. `cleanup()` previews the images owned by the configuration by default. Explicit `{ configPath, execute: true }` performs cleanup. Check `nodes` for the results.

## Keep a Harness fixed across experiments

Use the registered Solver to inspect the program, lock it once, and export a replay. The example assumes `agent/main.py` and a new destination outside the project. It runs no user code.

```ts
import {
  inspectHarnessRuntime, lockHarnessRuntime, exportHarnessRuntime,
  type HarnessRuntimeRequest,
} from "arsi-evaluator";
import { resolve } from "node:path";

const request: HarnessRuntimeRequest = {
  solver: { name: "custom", config: {
    runtime: { path: "./agent", entry: { executable: "python3", args: ["main.py"] } },
  } },
  directory: process.cwd(),
  environment: "local",
  signal: new AbortController().signal,
};
const preview = await inspectHarnessRuntime(request);
const destination = resolve("experiment");
const lock = await lockHarnessRuntime({ ...request, destination });
const restored = await lockHarnessRuntime({ ...request, previous: lock, destination });
const replay = await exportHarnessRuntime({
  ...request, previous: restored, destination: resolve("replay"),
  solver: { ...request.solver, config: { ...request.solver.config, runtime: restored.config } },
});
```

Pass the same `environment` and `platform` as the evaluation. When YAML omits the environment, pass `benchmark` with its `name` and optional `version` and `scenario`. The SDK reads the evaluation profile defaults. For example, GPQA defaults to Docker and MMLU to local execution. A standalone request without either selector uses the local host.

1. `inspectHarnessRuntime` checks the selected program and target without looking up releases, installing dependencies or running a build. Resolve an explicit Git project with `resolveRuntimeProject` first. `preview.requested` retains the original selection with absolute paths. `preview.config` describes the resolved input. Only an explicit `preview.source` identifies a project that the application may authorize for edits.
2. Persist the complete lock as private experiment data. Set only `solver.config.runtime` from `lock.config`. Omit that field for an empty config, as with Dify and choice-logprobs. A moving release is resolved once. Pass the original selection and `previous` on retry. Missing files, changed digests or a changed selection fail verification. For older runs, pass the saved program record as `previous` or a previously pinned release as `previousConfig`. Old JiuwenSwarm program records retain the local default used at capture. New experiments default to the latest stable release.
3. Use `replay.runtime` in the exported YAML when present. Keep `files` relative to the export root and share `requirements` with the receiving host. A local JiuwenSwarm installation exports `source: local` and the required distribution version. Keep its original interpreter and process launcher together for retries.
4. When the application captures authorized candidate source separately, lock with `candidateSource: true`. Use `bindHarnessSource` with each candidate directory and pass `sourceDirectory` to export. Include `entry` and `build` throughout. `fixedHarnessRuntimeIdentity` preserves platform, dependency and build differences when comparing candidates.

When the Application owns the source, Custom and the native CLI Solvers accept `entry` and optional `build` before a path is available. The SDK checks command syntax first and checks the actual entry against the bound project. A build may create its declared output.

For a Git checkout the first snapshot includes tracked and non-ignored working files, subject to the Solver's exclusions. Explicit prebuilt `portable.files` can include ignored outputs. For a native binary directory the Solver selects its executable and required companions. Keep the lock directory outside the source. A failed copy removes only its own partial snapshot. Retry with the same destination and use `previous` for an existing lock. The stored path may use the long Windows name even if the input used a short alias.

For TRAE and ZCode versions without a bundled mapping, call `lockHarnessRuntime` first. Export rejects a version alone and never queries the release channel.

An exported TRAE or ZCode configuration can include a generated `runtime.releaseLock`. It identifies the release files by checksum or pins their source commit. Keep it intact so preparation and replay can find the same files after the upstream channel moves. For a new configuration, select a version and let the SDK generate a fresh lock. For versions outside the bundled mappings, the first lock needs network access to the versioned TRAE manifest or ZCode's published release list and CLI sources. The ZCode lookup checks the 100 most recent releases. Preserve the exported lock for older versions.

This lock covers a series of Evaluator runs. A single run still uses its own manifest, transport and [resume rules](solvers.md). In particular, a runtime marked `limited` can prevent direct resume. `resolveSolverRuntime` and `resolveSolverRuntimeFile` remain available for version and path lookups.

## Cancellation, Resume, and Reports

Call `controller.abort()` to cancel. The SDK registers no SIGINT/SIGTERM listeners; servers should convert HTTP disconnects, cancellation, or process signals into AbortSignal. Cleanup and partial evidence storage take time. Wait for `run()` before exiting; do not abandon a running evaluation after a `Promise.race` timeout.

```js
const result = await evaluator.run({
  configPath: "/path/to/config.yaml",
  resume: "saved-run-id",
});

const reportPath = await evaluator.report("/path/to/results/saved-run-id");
```

Check `protocol.recovery` in `manifest.json`. Only `resume` allows recovery. For `single-run` start a fresh run. `report()` can still rebuild the saved report. Keep the configuration, source, protocol identity and external plugins consistent. See [resume requirements](usage.md#resume-and-rebuild-reports). Offline reports need matching result readers, metrics and reporters and no model credentials. `run()` releases resources before returning or throwing.

Progress callbacks should return quickly; applications may queue asynchronous messages. A synchronous callback exception aborts the run, releases resources, and throws `EvaluatorRunError` while retaining saved partial results.

## Results and Errors

Check `kind` before accessing results. `local` covers runs coordinated by the current process, including Docker and direct Ray. For `ray-jobs` check the remote receipt and collection status.

| Field | Meaning |
| --- | --- |
| `exitCode` | `0` completed, `1` runtime failure, `2` configuration/preparation entry error, `130` cancelled; wrong answers may still return `0` |
| `runId` | Local run ID or remote receipt ID; may be `null` before the remote receipt provides one |
| `runDirectory` / `reportPath` | Saved results/report paths; may be `null` before creation or after collection failure |
| `snapshot` for `kind: "local"` | Results coordinated by the current process, including task/run status; also applies to Docker and direct Ray Client scheduling |
| `jobId` for `kind: "ray-jobs"` | Ray Jobs ID; follows CLI receipt, follow, and cancellation behavior |
| `collectionError` / `reportError` | Redacted Ray Jobs download/report failures; missing results are not treated as success |

Wrong answers and Engine-saved task failures appear in returned results; inspect `exitCode`, snapshots, and reports. Configuration, assembly, entry execution, report, or disposal exceptions throw `EvaluatorRunError` with `phase`, `exitCode`, `result`, and a redacted `cause` chain. `result` may be `null`. Redacted diagnostics do not imply redacted task contents; inspect files before sharing trajectories.

## Ray Jobs and Package Requirements

SDK and CLI select the same `deployment` paths, including explicit Ray Jobs and managed local clusters triggered by Ray configuration. See [Ray and execution nodes](config.md#ray-and-execution-nodes). Remote text logs use `onProgress` phase `deployment`. A separate progress channel supplies transient task/attempt activity rather than reconstructing events from text.

`ProgressEvent.transient` marks presentation events that need not be saved. Optional `live` includes operation/parent IDs, sequence, start/update/completed/failed/cancelled states, elapsed and idle times, and up to 10 redacted preview lines. `live.preparation` marks steps that make environments ready. Optional `summary` reports task totals, prepared and completed counts; `connection` reports disconnected, recovered, or unsupported remote progress. Repeated snapshots are not new work: deduplicate by operation ID and sequence, and reject late updates to finished operations. The SDK draws no terminal UI and saves none of these events to stores or trajectories. See [live execution previews](usage.md#live-execution-previews).

Source resolution, enumeration, and batch planning also emit `live` operations. Built-in sources report download bytes, file verification, and processing counts; planning updates the current task and index. `message` may change with activity; `elapsedMs` accumulates from the start of a `live.id`. Planning counts do not increase `summary.prepared`.

Managed local clusters require repository `scripts/ray-smoke/`, Docker, and local deployment resources, fitting source `link:` installations. A `.tgz` alone excludes management scripts. Standalone packages connecting to deployed Ray Jobs must provide endpoint, CA, gateway authentication, and `managedLocal: false`. Node packages, plugins, and authentication requirements remain unchanged. An SDK installation alone does not supply Docker or Ray execution capability.
