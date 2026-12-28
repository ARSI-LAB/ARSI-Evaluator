# Benchmark Development Guide

> English | [中文](./benchmarks.md)

For developers writing/modifying benchmark plugins: implementation locations, interfaces, registration, and validation. Deliverables are plugin code, profiles/patches, and regression tests.

Obtain [task specifications](benchmark-evaluation-requirements.en.md#2-complete-task-specifications-first) first, then perform [staged acceptance](benchmark-evaluation-requirements.en.md#11-staged-acceptance) after implementation. That guide owns official images/platforms/resources/timeouts/runtime acceptance; this guide describes code implementing them.

## Choose an Implementation Location

See [Source architecture and execution flow](architecture.en.md) for directory responsibilities, calls, and dependency limits. This guide owns the implementation locations for task conversion, scoring, Profiles, and protocols.

Identify the domain first. `src/domains/harness` owns responses and verification, `src/domains/inference-engine` owns load testing and `src/domains/operator` owns kernel evaluation. Each defines its own protocol, benchmarks and profiles. The table starts with common integration choices.

| Approach | Scope | Code changes |
| --- | --- | --- |
| `BenchmarkDefinition + DatasetRecordSource` | Record-readable sources with mostly text inputs/results | Definition handles public/private conversion/scoring; Source pins/reads data |
| Harbor Profile | Tasks expressible with Harbor/existing environments/verifiers | Add source/component defaults without copying execution |
| Custom domain | Distinct task, execution or assessment semantics | Implement `UnitSource` and a protocol, or reuse `HarnessBenchmark` for answer-based evaluation |

Avoid benchmark-name branches in Engine/Solver. New sources should not duplicate task conversion/scoring.

| Directory | Responsibility |
| --- | --- |
| `src/domains/harness/benchmarks/definitions/` | Evaluator-defined task conversion/private answers/scoring, e.g. GSM8K |
| `src/domains/harness/benchmarks/protocols/harbor/` | Harbor environments/artifacts/verifiers |
| `src/plugins/benchmarks/index.ts` | Composes the three category registration functions; not an evidence import entry |
| `src/domains/inference-engine/benchmarks/agentx/` | Workloads, saved results, telemetry and statistical evidence |
| `src/domains/operator/benchmarks/kernel/` | Precision, timing, profiling, scoring and Python assets |
| `src/domains/<domain>/benchmarks/profiles/` | Default combinations/sources/versions/scenarios |
| `src/infrastructure/datasets/sources/` | HF/GitHub downloads/caches/locks |
| `src/infrastructure/datasets/input-readers/` | JSONL/Parquet/CSV records; Harbor TOML and Compose semantics live in Harbor's readers directory |
| `src/infrastructure/datasets/cache.ts` | Shared content-addressed cache |

![Adapters own sources/cache; benchmarks create public tasks/private verification; solvers never read hidden answers](../users/imgs/04-framework-benchmark-boundary.png)

This illustration applies to Harness. Solvers receive public input. The Harness protocol passes the answer and allowed artifacts to `HarnessBenchmark.verify` or a private verification runtime. Other domains define their own steps.

## Where to Add New Behavior

| Requirement | Implementation and registration | What to verify |
| --- | --- | --- |
| Questions, choices, code tasks or custom scoring | Harness definitions, dataset source, profile and `harness/benchmarks/index.ts` | Public and private inputs, scoring and source recovery |
| Harbor task set | Harness profiles and, when behavior differs, `protocols/harbor` | Single and multiple steps, state transfer, verifier resources and cancellation |
| Independent agent benchmark | Implement `HarnessBenchmark` with solvers and verifiers as needed | Isolation of public inputs and private grading |
| Inference workload | Inference benchmark, `WorkloadDriver`, evidence and profile | Measurement conditions, evidence coverage and offline metrics |
| Operator evaluation | `OperatorBenchmark`, execution backend, precision and timing evidence, profile | Error classification, precision, timing and profiling |
| Agent framework | Runtime installation, bridge and solver | Process communication, credential redaction, cancellation and artifacts |
| New stages or cross-task state | Use `stage` and `resources` in the protocol. Specify the scope and whether state can be recreated | Isolation, cancellation, recovery and cleanup |

Register sources and profiles in the domain entry. Keep domain metrics and report sections alongside that domain. Share code across domains only where it is reused.

AgentX evidence processes saved output without loading installers, samplers or network probes. The WorkloadDriver connects runtime output to evidence parsing. Runtime modules do not import Benchmarks; shared version constants live in a runtime leaf module without I/O.

Put unit tests in tests/unit, component/registration/config/resume tests in tests/integration and reusable inputs in tests/fixtures. Cover success, failure, cancellation, cleanup and offline reporting. Record real Docker/Ray/NPU/model acceptance separately from controlled tests.

## Direct protocol for memory evaluation

The [memory example](add-domain.en.md) treats a conversation as a unit. Writing history and querying it happen in the same attempt. It illustrates when to add a protocol and how to reuse scheduling, persistence and reporting.

## Full Benchmark Interface

All three sources implement [UnitSource](../../src/core/contracts/protocol.ts). The first three methods are required.

| Method | Requirements |
| --- | --- |
| `resolveSource(previous, signal)` | Return locked sources; validate `previous` on resume, never treating changed content as original |
| `enumerate(source, signal)` | Unique/stable `EvaluationUnit` IDs and deterministic order |
| `prepare(ref, source, signal)` | Return a domain task with `id === ref.id`. Harness also requires `input.id === ref.id` |
| Optional `planRun(refs, source, signal)` | Plan selected units and the preparation budget in advance |

Domain methods come next. The [HarnessBenchmark](../../src/domains/harness/contracts/benchmark.ts) interface in `harness` also requires `verify(task, result, session, signal)`. Inference and operator benchmarks use `verifyMeasurement` and `evaluate` respectively, as described below.

Harness uses [PreparedTask](../../src/domains/harness/contracts/task.ts) to separate public input/private verification. solveEnv/verifyEnv/transfer declare environments/state. `shared` requires verifyEnv/transfer null. Separate environments/transfers must pair; never assume `shared` node filesystems.

Put platform/resources in [EnvironmentSpec](../../src/core/contracts/environment.ts). phaseTimeoutSeconds.solve/verify bounds execution; preparationTimeoutSeconds.solve/verify supplies bases. planRun returns tasks/preparation.defaultTimeoutSeconds. Scheduler provides effective node `concurrency`; common preparation multiplies by `min(C, 10)`, with no default round cap. External schedulers pass concurrency/defaultTimeoutSeconds/roundSignal/optional `environmentTimeoutSeconds` through UnitPreparationContext. Shared description work uses `roundSignal`; task phases use their own signals. See [preparation budgets](../users/config.md#environment-preparation-timeouts).

The optional `validateRun(config)` checks combinations of components without allocating resources. `validateSourceOnCompletedResume` requests source validation even on completed runs. Harness-specific `discloseAnswer` allows controlled retention of a reference answer without changing solver inputs.

## Evaluator-Defined Conversion and Scoring

`BenchmarkDefinition` in `definitions/benchmark-definition.ts` defines partitions, optional preprocessing/auxiliary data, prepare conversion, and verify scoring. input/verification separate public/private data; solvers receive no answers.

`DefinedBenchmark` in `definitions/defined-benchmark.ts` receives `DatasetRecordSource` with resolve(previous,signal)/rows(lock,selection,signal). Any compatible adapter works; benchmarks do not instantiate HF downloaders themselves.

`Definition.prepare` returns the input and verification data, and `DefinedBenchmark` supplies default environments. Because a definition cannot specify the full resource requirements or phase budgets, use Harbor or implement a full `Benchmark` for task containers, file transfers or separate verification. For private helper processes, see `verificationRuntime` below.

GSM8K example:

1. `definitions/gsm8k.ts` defines question/answer conversion, prompts, extraction/comparison.
2. `definitions/index.ts` associates it with `openai/gsm8k` file selection, owning download policy without I/O.
3. `domains/harness/benchmarks/index.ts` registers `gsm8k` through Cordis; factory injects `HuggingFaceFilesSource` into DefinedBenchmark.
4. `infrastructure/datasets/sources/huggingface/` owns networking/HF_TOKEN/mirrors/cache/locks.

Other-source adapters reuse definitions without scoring/Engine changes. Third-party plugins import DefinedBenchmark/BenchmarkDefinition/DatasetRecordSource from the package root, register through Cordis, and load explicit patches. Registration/validation starts no downloads/evaluations. Public contracts/reusable capabilities are root exports.

Selected components/profiles validate benchmark.name/cacheDir/hfToken/dockerExecutable. `hfToken` interpolates YAML/SDK env; hfTokenEnv is rejected. Credentials declare `secretFields: ["hfToken"]` for Ray stripping; nodes read own HF_TOKEN. HF fields belong to built-in source combinations, not all definitions.

For private verification processes, `verificationRuntime(context)` returns an implementation managed by DefinedBenchmark/framework. HumanEval Python resolves to local image IDs during preparation, then scores only inside created verification containers. See [verification runtimes](plugins.en.md#verification-runtimes).

## Harbor Benchmarks

`protocols/harbor/source.ts` owns source policy; `task.ts` parsing; `verify.ts` reward mapping; `compatibility.ts` constraints. `harbor-benchmark.ts` composes contracts; shell/Python execution stays in Verifier plugins.

For supported Harbor packages, add profiles extending `harbor` and reuse execution. Special behavior belongs in its adapter/Verifier rather than copied workflows. See [image requirements](benchmark-evaluation-requirements.en.md#4-prefer-official-images-to-dockerfiles) and [Harbor fields](../users/benchmarks/harbor.md).

## Source Adapters

sources/huggingface handles Hub/endpoints; github handles trees/blobs/materialization; local snapshots directories; http safely downloads/extracts digest-pinned archives. HTTP reuses `datasets/cache.ts`; directory materialization owns platforms/atomic publication, not tasks/scoring. local/http currently provide directories, not automatic record conversion for arbitrary inputs.

## Task Preparation Failures

With `planBenchmarkRun()`, prepare can throw `new EvaluatorError("TASK_DATA_INVALID", message)` or BENCHMARK_UNSUPPORTED. Planning records `preparationFailures` and checks remaining tasks; `run.onError` determines execution. Import `EvaluatorError` from package roots without Harbor-specific codes.

Only the top-level task errors listed above qualify. In contrast, source errors, configuration errors and unknown exceptions stop planning. A plain `Error`, a code in the message or cause, or an unregistered `UNSUPPORTED_*` code does not qualify. Explicit network failures while fetching task sources retain bounded recovery. Run-level errors never downgrade. Harbor uses the same codes without converting legacy codes.

Download changes require lock/offline-resume tests; Definition changes require public/private/scoring tests; defaults require parsing tests. Internal renames preserve task/source IDs, but source/package paths affect digests; retain version consistency checks.

## Lifecycle and Resource Ownership

| Method/phase | Responsibilities and allowed I/O |
| --- | --- |
| import/apply/validate/Profile | Declarations/checks only, no downloads/containers/models |
| resolveSource | Lock source/version/digests with cancellable source I/O |
| enumerate | List unique, stable `EvaluationUnit` values from the locked source |
| prepare / planRun | Prepare domain inputs. Optional `planRun` returns the batch plan and preparation budget. Leave actual evaluation to execution |
| Protocol execute | Acquire resources and produce evidence in one attempt. The protocol organizes answering, generating load or evaluating a kernel |
| Harness solver / verification | Give the solver only the public task and environment. The benchmark or verifier uses private materials and an optional separate verification environment |
| Protocol codec / assess | Validate results and derive the conclusion from execution facts and evidence. Offline readers use the same schema checks |
| Metrics/Reporter | Offline ResultSnapshot calculations; configDirectory/resolvePath only, no model auth |

One command owns one Registry shared explicitly across config/assembly; independent loadConfig/bootstrap calls own lifetimes. Validate all selected components before factories. Creators release resources through Cordis effects/Sessions/PreparedSolver on success/failure/cancellation.

All I/O/process/container work must propagate/respond to AbortSignal. Promise timeouts alone do not stop underlying work. Stop writes/release resources before handing directories to later tasks. Avoid long synchronous computation blocking cancellation.

## Scores and Diagnostic Evidence

Absent `VerifyResult.score` means unmeasured, not zero; `passed: null` means no binary judgment. Continuous-only scores need no invented thresholds. Confirm official rewards/thresholds/denominators through [scoring requirements](benchmark-evaluation-requirements.en.md#9-verify-official-scoring-and-result-definitions) before implementing.

Inference uses [WorkloadBenchmark and WorkloadDriver](../../src/domains/inference-engine/workload.ts). Drivers return a measurement. `verifyMeasurement` checks its identity, artifact format and completeness. A valid performance observation can omit both `assessment.passed` and `assessment.score`. Read the measurement from `inferenceResult(record)`.

An operator plugin implements [OperatorBenchmark](../../src/domains/operator/contracts.ts) and selects `protocol: operator`. Return a `PreparedOperatorTask` with a candidate digest, an environment and verification inputs. In `evaluate(task, session, signal)` use the provided session to evaluate the candidate and return a `VerifyResult`. The protocol saves the digest as `candidate/identity.json`. The [local addition example](../../tests/fixtures/operator/plugin.mjs) produces only a correctness judgment. Read its evidence with `operatorResult(record)`.

For incomplete Harness grading, throw `new VerificationError(message, jsonEvidence, { cause })`. The protocol may retain redacted diagnostics under `result.payload.verdict.details`. Check `assessment.status` before counting scores. Preserve cancellation and cleanup facts separately.

Framework owns `AttemptRecord.trajectory`, with or without verdict. `VerifyResult` accepts no `trajectory`; verifiers cannot redeclare evidence paths through legacy fields.

### Public evidence for Harness

Declare `publicEvidence` on a `HarnessBenchmark` or a `BenchmarkDefinition`. Authorize only fields the benchmark may share. Without a declaration the default view omits the prompt, structured payload and verification details. The Solver may receive input that is private to execution.

```ts
import type { HarnessDisclosure } from "arsi-evaluator";

const publicEvidence = {
  prompt: true,
  attachments: true,
  constraints: ["language", "limit"],
  verification: "checks",
  scoringId: "service-check.v1",
} satisfies HarnessDisclosure;
```

- `constraints` selects public scalars in `input.payload`. Attachments expose only their type, content digest and eligible file name. Prompt sharing is independent of `includeTaskAnswer`.
- For `checks`, provide `{ id, status, group?, reasonCode? }` entries under `verdict.details.checks` with stable public identifiers. Supported statuses are `passed`, `failed`, `skipped`, `error` and `unknown`. A rate requires an exhaustive list, explicit `details.coverage = "complete"` and a binary result on every check. A `failedChecks` list shares names and groups while keeping `detail` private.
- Use `scoringId` to identify equivalent grading rules. Change it when the rule, threshold or grader version changes. Omit it when equivalence is uncertain. Harbor uses its native rewards, primary component, threshold and step aggregation strategy.
- Check the [read-only SDK](../users/sdk.md) output with answer disclosure disabled, early termination and private verifier information. See [artifacts](../users/reference/artifacts.md) for the format and limits.

## Publish Default Profiles

Profiles are Cordis-registered configuration metadata; existing execution components still implement behavior:

```js
export const inject = ["evaluator"];
export function apply(ctx) {
  ctx.evaluator.registerProfile({
    id: "my-benchmark",
    role: "benchmark",
    extends: "harbor",
    plugin: { name: "harbor", config: { /* Pinned source, tasks, scoring */ } },
    defaults: { run: { timeoutSeconds: 3600 } },
  });
}
```

This example inherits `harness` from `harbor`. A standalone profile normally sets `protocol`. To allow alternatives, list the default and all supported overrides in `protocols`. If no default is declared or inherited, the experiment must specify one. `versions` and `scenarios` supply layers of settings, with `defaultVersion` and `defaultScenario` selecting defaults.

The profile's `plugin` points to the implementation. `defaults.components` can preselect components, as in WorkBuddy Web's `verifier.service: $default`. An experiment selects its service using `evaluation.verifier.service`. Keep plugin defaults separate from [public YAML](../users/reference/experiment-yaml.md). Import `ConfigProfile`, `UserConfig`, `ResolvedProfiles` and the pure `resolveConfig` function from the package root. Use asynchronous `loadConfig` for external target files.

Built-ins live in each category's profiles directory. Inheriting harbor YAML publishes compatible datasets without Loader/Engine edits. External plugins may read packaged YAML through readProfileDirectory/registerProfile. Duplicate IDs/cycles/missing parents fail. Ship files in packages/node digests; built-in YAML already ships.

## Three Runnable Integration Examples

All three use `harness`. `example-protocol` is a benchmark name. For a new `protocol`, see the [memory example](add-domain.en.md).

Complete two-task examples live in [fixtures](../../tests/fixtures/benchmark-examples). Plugins import roots only and share [patch.yaml](../../tests/fixtures/benchmark-examples/patch.yaml), without core/registry edits.

These validate discovery/config/execution during development. Real dataset images/platforms/resources/scoring require [staged acceptance](benchmark-evaluation-requirements.en.md#11-staged-acceptance), not fixture substitutes.

| Approach | Implementation/configuration | Scenario |
| --- | --- | --- |
| Definition+Source | [definition.mjs](../../tests/fixtures/benchmark-examples/definition.mjs), [source.mjs](../../tests/fixtures/benchmark-examples/source.mjs), [definition.yaml](../../tests/fixtures/benchmark-examples/definition.yaml) | Records→public questions/private scoring |
| Harbor Profile | [harbor-profile.mjs](../../tests/fixtures/benchmark-examples/harbor-profile.mjs), [tasks](../../tests/fixtures/benchmark-examples/harbor), [harbor.yaml](../../tests/fixtures/benchmark-examples/harbor.yaml) | Existing instruction/TOML/test files reuse Harbor |
| Custom Harness benchmark | [protocol.mjs](../../tests/fixtures/benchmark-examples/protocol.mjs), [protocol.yaml](../../tests/fixtures/benchmark-examples/protocol.yaml) | Own the source, task preparation and verification while retaining `harness` |

Follow [installation](../users/installation.md), build, set MODEL_NAME/MODEL_ENDPOINT/MODEL_API_KEY, then run from root in WSL/Bash:

```bash
arsi-evaluator benchmark list --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator benchmark info example-definition --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator doctor tests/fixtures/benchmark-examples/definition.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator run tests/fixtures/benchmark-examples/definition.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
```

Replace `definition.yaml` with `protocol.yaml` or harbor.yaml. Harbor needs Docker/pinned Node; models need tools/file writes. `doctor` runs download/build probes without calling models; execution may download runtimes. Results live under .scratch/benchmark-examples/. Pass output to arsi-evaluator report `<run-dir>` for offline rebuild without authentication. Saved report-plugin provenance loads Metrics/Reporter; no repeated patch argument is needed.

For init-generated configurations, copy example data beside output so profile-relative paths remain valid:

```bash
mkdir -p .scratch/benchmark-init
cp tests/fixtures/benchmark-examples/questions.json .scratch/benchmark-init/
arsi-evaluator init --benchmark example-protocol --output .scratch/benchmark-init/experiment.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator doctor .scratch/benchmark-init/experiment.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator run .scratch/benchmark-init/experiment.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
```

Choose a new output path because `init` never overwrites an existing file. For the Harbor example, also copy `harbor/` beside the generated YAML file. To use another data source, change `benchmark.config.path` for records or `benchmark.config.source` for Harbor. Resolve relative data paths from the directory containing the experiment YAML.

### Example Boundaries

Shared `source.mjs` checks cancellation/records/content on every read and rejects source changes; it serves this two-task example only. Full protocol validates EvaluationUnit and keeps answers in verification. Harbor injects hidden tests only during `verification`, never public images/inputs. To pin bytes, record SourceLock.files hashes like real adapters; example revision pins parsed content.

These examples create no extra background processes. Use Cordis effects, Session.dispose or PreparedSolver.dispose to release processes and temporary directories you create, including on failure or cancellation. Omit `planRun` to prepare on demand on the execution node.

For complex performance protocols, follow AgentX: Benchmark sources/points, adapter replay, saved observations for metrics/reports, no new component category.

## Plugin Regression Tests

After `pnpm build`, run `pnpm test --run tests/integration/benchmark-examples.test.ts` for locks/unique IDs/serialization/boundaries/source changes/cancellation. Two record examples also cover discovery/doctor/run/offline report/resume through controlled Solver. No models/Docker are used; Harbor Docker needs separate acceptance.

Reuse [registry lifecycle](../../tests/integration/registry-lifecycle.test.ts), [engine lifecycle](../../tests/integration/engine.test.ts), [AgentX completion/cancellation/resume](../../tests/integration/agentx.test.ts), and fixture memory sources/mock processes without a new test SDK.

See [development rules](../../AGENTS.md#代码开发规范) for checks/build/tests. Distinguish controlled regression from real runs; final delivery cites integration acceptance.

## Image and PDF tasks

In `harness`, use `PublicTask.attachments` to declare public files. See [multimodal development](multimodal.en.md) for an example, source locking, preparation paths and verification.

[Development documentation](README.en.md) · [Requirements/acceptance](benchmark-evaluation-requirements.en.md) · [Plugin development/loading](plugins.en.md)
