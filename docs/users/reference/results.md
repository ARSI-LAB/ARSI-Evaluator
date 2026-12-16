# Reading an evaluation

> English | [中文](./results.zh-CN.md)

Open `report.md` in the run directory printed by the CLI. To investigate one question, load point or kernel, start with `manifest.json` and open the corresponding `result.json`. **Execution, validity and correctness answer three separate questions.**

## Find the files

```mermaid
flowchart TD
    R["Run directory"] --> M["manifest.json<br/>Selection and recovery"]
    R --> P["report.md<br/>Run summary"]
    M --> D["Find the attempt by protocol and unit"]
    D --> A["result.json<br/>Execution, assessment and cleanup"]
    D --> F["files.json<br/>Collected and missing files"]
```

In `manifest.json`, `runId` identifies the run and `taskIds` lists the selected units. Each unit has a `taskId`. Each attempt has an `attemptId`. Retrying a question creates another attempt. Steps within a question stay together in one attempt.

| `protocol.name` | `protocol.root` | `result.schema` | What to read in `result.payload` |
| --- | --- | --- | --- |
| `harness` | `tasks` | `harness.result` | `solve` for the response, `verdict` for the judgement and optional `steps` for multi-step work |
| `infer-engine` | `measurements` | `inference.measurement` | `measurement` for the observation, `verdict` for its checks and optional `steps` |
| `operator` | `kernels` | `operator.evaluation` | `details` for correctness checks and measurements |

A run using the built-in local store has the following layout. Some files are only present when the corresponding data was produced.

```text
<run-dir>/
  manifest.json
  config.yaml
  report.md
  metrics.json                 or metrics/index.json and category files
  <protocol.root>/<directory>/attempts/<attemptId>/
    result.json
    files.json
```

- When `manifest.resultLayout` exists, use `resultLayout.directories[taskId]` for the directory name. For example, concurrency 8 may map to `c8`. Look up each metric's status and relative path in `files` in `metrics/index.json`. A `null` path means no file is available for that category.
- Other runs use the SHA-256 digest of the task ID as the directory name and write aggregate metrics to `metrics.json`. Code can call `resultDirectory(manifest, record.key)` to get the attempt path relative to the run directory.
- `files.json` lists files, checksums and missing items. `config.yaml` is the saved, redacted configuration. Edit the original experiment YAML to change a run.

## Interpret an attempt

In `result.json`, confirm `key.taskId` and `key.attemptId`, then check the following in order.

1. **Did execution finish?** `executionStatus` is `completed`, `failed`, `timed-out` or `cancelled`. For errors, inspect `phase`, `code` and `message` in `errors`. Check `warnings` for nonfatal issues.
2. **Is there a usable outcome?** `assessment.status` is `valid` for a usable conclusion. For `invalid` or `unavailable`, read `assessment.reason`. A complete evaluation requires a valid assessment and execution that completed or timed out.
3. **What was the outcome?** Read `assessment.passed` and `assessment.score` only when present. A wrong answer can be a valid zero. Some tasks provide a continuous score only. A valid load test can omit both fields. Read its throughput and latency instead.
4. **Is the evidence complete?** Check `cleanupStatus` for confirmed cleanup and `collection.trajectory` and `collection.artifacts` for collection status. When `accounting` exists, check `complete` and preserve unknown usage as unknown.

| `collection.artifacts` | What was saved |
| --- | --- |
| `not-produced` | No artifacts were saved and none were flagged as missing |
| `complete` | Artifacts were saved and none were flagged as missing |
| `partial` | Some artifacts were saved and others are missing |
| `missing` | Artifacts are missing and none were saved |

The report counts both `partial` and `missing` as incomplete. For example, if a Harbor archive export fails after a timeout or cancellation, look for `artifacts/artifacts.tar` in the `missing` list in `files.json`. For a multi-step task, check `steps/<name>/artifacts/artifacts.tar` for each step that ran. Archive completeness describes file collection. Check the assessment for correctness.

With `evaluation.collect: all`, check `assessment.status` for the whole point, then inspect each pass in `result.payload.steps`. If the performance measurement succeeds but downloading its required files fails, the diagnostic pass is skipped. The point has `executionStatus: failed` and `assessment.status: invalid`. The performance pass keeps its own verdict and the overall `result.payload.verdict` is `null`.

If `run.timeoutSeconds` expires during solving, Harness assigns a valid zero to the whole task. Both `result.payload.solve` and `result.payload.verdict` are `null`. For multi-step tasks, look in `result.payload.steps` for the steps that ran and `SOLVER_AGENT_TIMEOUT` on the interrupted step. Each step also has its own `steps/<name>/result.json`. If only the solve phase expires and the unit still has time, `evaluation.scoreAfterSolveTimeout` controls whether verification continues.

With `evaluation.includeTaskAnswer` enabled, `result.payload.task` contains the current prompt and any reference answer the benchmark permits it to disclose. Input attachment metadata is recorded separately in `result.payload.inputAttachments` regardless of that setting.

After a unit timeout or cancellation, Harness reads any saved trajectory. For example, if it already reports 12 input tokens, 20 output tokens and USD 0.01, the record keeps these values and sets `accounting.complete` to `false`. Use the figures to reconcile observed usage. The provider’s records determine final charges. Check `assessment` separately for scoring.

Here is an excerpt from a graded response.

```json
{
  "schemaVersion": 2,
  "executionStatus": "completed",
  "assessment": { "status": "valid", "passed": false, "score": 0 }
}
```

Grading finished and the answer failed. An agent that runs out of time without a verdict can also receive a valid zero for `SOLVER_AGENT_TIMEOUT`. Investigate environment timeouts and missing verification separately. If a task's grading script can emit zero on script failure, check the test log and native scoring files too.

`result` can be absent. Responses, measurements and verdicts may be null. Check the schema and version before using `harnessResult(record)`, `inferenceResult(record)` or `operatorResult(record)`. Aggregate the selected attempts to avoid counting retries as additional questions.

## Rebuild a report or continue a run

```bash
arsi-evaluator report <run-dir>
```

`report` uses saved evidence and the reporting plugins without calling the model. It cannot recover missing measurements. Before continuing, check `protocol.recovery` in `manifest.json`.

- `resume` allows `arsi-evaluator run <experiment.yaml> --resume <run-id>` with the original experiment. The evaluator checks configuration, source and version consistency. Only eligible failures qualify for [targeted retries](../network-retry.md).
- `single-run` applies to a service-bound load test. Start a new run to repeat the test. Each run keeps its own set of measurements.

The current `schemaVersion` for `manifest.json` and `result.json` is `2`. The three payloads above have `result.version` equal to `1`. Protocol versions are recorded separately. Use the originating release to view older formats. Start a fresh run to evaluate with this version.

[Daily operations](../usage.md) · [Scoring](scoring.md) · [Errors](errors.md) · [CLI](cli.md)
