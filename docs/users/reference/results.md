# Reading an evaluation

> English | [中文](./results.zh-CN.md)

Open `report.md` in the run directory printed by the CLI. To investigate one question, load point or kernel, start with `manifest.json` and open the corresponding `result.json`. **Execution, validity and correctness answer three separate questions.**

| Symptom | Next step |
| --- | --- |
| Zero or missing score | [Check the attempt](#interpret-an-attempt), starting with `assessment.status` before scores and errors |
| Totals differ from step usage | [Check token accounting](#harness-token-usage) for final attempts, retries and requests attributable to steps |
| Missing report or interrupted run | [Rebuild or resume](#rebuild-a-report-or-continue-a-run) depending on whether more execution is needed |

## Find the files

```mermaid
flowchart TD
    R["Run directory"] --> M["manifest.json<br/>Selection and recovery"]
    R --> P["report.md<br/>Run summary"]
    M --> J["results.jsonl"]
    R --> I["metrics/index.json"]
    M --> D["Find the attempt by protocol and unit"]
    D --> A["result.json<br/>Execution, assessment and cleanup"]
    D --> F["files.json<br/>Collected and missing files"]
```

The manifest identifies a run by `runId`. Each entry in `units` uses `id` to match the `unitId` in its result. Retries create new attempts. Steps within one question share the same attempt.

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
  results.jsonl
  publication.json
  metrics/index.json
  metrics/<category>/<group>.json
  <protocol.root>/<directory>/attempts/<attemptId>/
    allocation.json
    result.json
    files.json
```

- `results.jsonl` has one row per unit. `attemptCount` counts attempts. The selected attempt supplies `attemptId` and `path`. Without a selected record, both fields are `null` and the execution status is `pending`.
- For the full history, find the entry in `manifest.json` under `units` whose `id` matches the `unitId`. Use its `directory` and the manifest’s `protocol.root` to open `<protocol.root>/<directory>/attempts/` under the run directory.
  Look for `result.json` in each attempt directory. An allocation alone tells you neither the verdict nor how many tokens were used.
- A published row with a selected attempt can include `evidenceSha256`. This is the SHA-256 of the canonical JSON object `{record, files}` built from the validated `result.json` and `files.json`. Individual files have separate digests in the inventory. Older indexes may omit the field. Preserve the original publication when resuming a [patch replay](../benchmarks/swebench-pro.md).
- Look up paths and statuses in `files` in `metrics/index.json` and read `data` in the category file. A null path means no file is available.
- `files.json` lists files, checksums and missing items. `config.yaml` is the saved, redacted configuration. Edit the original experiment YAML to change a run.

[SWE-bench Pro Public V2](../benchmarks/swebench-pro.md) uses the fresh replay reward. See `metrics/quality/patch-score.json` for both scores, ungraded trials and pending units.

## Interpret an attempt

In `result.json`, confirm `key.unitId` and `key.attemptId`, then check the following in order.

1. **Did execution finish?** `executionStatus` is `completed`, `failed`, `timed-out` or `cancelled`. For errors, inspect `phase`, `code` and `message` in `errors`. Check `warnings` for nonfatal issues.
2. **Is there a usable outcome?** `assessment.status` is `valid` for a usable conclusion. For `invalid` or `unavailable`, read `assessment.reason`. A complete evaluation requires a valid assessment and execution that completed or timed out.
3. **What was the outcome?** Read `assessment.passed` and `assessment.score` only when present. A wrong answer can be a valid zero. Some tasks provide a continuous score only. A valid load test can omit both fields. Read its throughput and latency instead.
4. **Is the evidence complete?** Check `collection.status` and enumerate `collection.groups`. Harness may include `execution-trace` and `work-products`. An unregistered group can be absent. Read `cleanupStatus` separately for resource release. Check `accounting.complete` when present and preserve unknown usage as unknown.

| `collection.status` | What was saved |
| --- | --- |
| `not-produced` | No artifacts were saved and none were flagged as missing |
| `complete` | Artifacts were saved and none were flagged as missing |
| `partial` | Some artifacts were saved and others are missing |
| `missing` | Artifacts are missing and none were saved |

The report counts both `partial` and `missing` as incomplete. For example, if a Harbor archive export fails after a timeout or cancellation, look for `artifacts/artifacts.tar` in the `missing` list in `files.json`. For a multi-step task, check `steps/<name>/artifacts/artifacts.tar` for each step that ran. Archive completeness describes file collection. Check the assessment for correctness.

With `evaluation.collect: all`, check `assessment.status` for the whole point, then inspect each pass in `result.payload.steps`. If the performance measurement succeeds but downloading its required files fails, the diagnostic pass is skipped. The point has `executionStatus: failed` and `assessment.status: invalid`. The performance pass keeps its own verdict and the overall `result.payload.verdict` is `null`.

If `run.timeoutSeconds` expires during solving, Harness assigns a valid zero to the whole task. Both `result.payload.solve` and `result.payload.verdict` are `null`. For multi-step tasks, look in `result.payload.steps` for the steps that ran and `SOLVER_AGENT_TIMEOUT` on the interrupted step. Each step also has its own `steps/<name>/result.json`. If only the solve phase expires and the unit still has time, `evaluation.scoreAfterSolveTimeout` controls whether verification continues.

With `evaluation.includeTaskAnswer` enabled, `result.payload.task` contains the current prompt and any reference answer the benchmark permits it to disclose. Input attachment metadata is recorded separately in `result.payload.inputAttachments` regardless of that setting.

### Harness token usage

A solve includes the main agent, parallel and nested subagents, and model calls for retries or compaction that report usage. Verifier and LLM judge calls are separate. Count each request once, even when streamed frames, tool results and session summaries repeat its usage. OpenAI input includes cached tokens and output includes reasoning tokens. Anthropic input also counts cache reads and writes.

| Question | Evidence |
| --- | --- |
| How much did the selected results use? | The final results row and `metrics/efficiency/tokens.json` |
| How much did all attempts use, including retries? | The cumulative row and the `attempt-accounting` metric |
| Which source supplied a solve's usage? | `result.payload.solve.observations.tokenAccounting`, when present |
| Is an attempt complete? | `accounting.complete` and each `accounting.observations[].complete` |

`covered` counts records with numeric values. `partialAttempts` counts those with incomplete accounting. For example, ten numeric totals with missing request usage in two attempts give ten covered and two partial records. Known values remain visible. Unknown fields stay `null`. Rebuilding old reports cannot recover missing calls.

#### Selected results and all attempts

The report compares one selected result per unit with all attempts, including earlier retries. SDK retries within one solve already contribute to that attempt. Inspect `data` in `metrics/efficiency/tokens.json` and `data.usage` in `metrics/execution/accounting.json` for the two columns.

| Field in `result.payload.solve.usage` | Meaning |
| --- | --- |
| `inputTokens`, `outputTokens`, `totalTokens` | Input including cache, output including reasoning, and their sum. Input and output stay unknown when only a total is available. |
| `cacheReadTokens`, `cacheWriteTokens` | Cached reads and writes within input. Uncached input includes new cache writes. |
| `reasoningTokens` | Reasoning within output. Never add these subsets to the total again. |
| `costUsd` | A reported USD charge with a reliable basis. No prices are inferred from model names. |
| `modelUsage` | Counts by known model identifier. Calls without a model name still contribute to overall usage, so the breakdown may cover fewer calls. |

An absent or null detail is unknown. Explicit zero counts are retained. When some requests lack a detail, the known subset cannot establish a solve-wide total for it. Across attempts, the report sums known values and shows partial coverage in parentheses. A dash means unknown.

The report counts each task with an agent timeout once. A task graded after a timeout also contributes to the pass or fail count. The execution overview counts attempts that ended in a timeout separately. With `evaluation.scoreAfterSolveTimeout: false`, a solve timeout receives a valid zero without verification.

If JiuwenSwarm fails or reaches either the evaluator or native deadline, compare `result.payload.solve.usage`, ATIF `final_metrics` and the summary at the end of `agent/session.jsonl`. The evaluator preserves verified events and known usage, including the relay's model breakdown when available. The solve remains incomplete and provides no candidate answer. A cumulative `result.output` does not add another reply after a tool call.

If the relay summary is missing, the evaluator checks the numeric checkpoint and native usage. A checkpoint alone cannot recover model names. Interrupted attempts remain incomplete even if the workspace is graded. If the process stops before evidence can be saved, check top-level `accounting` for recovered counts.

- In both columns, `unattributedTokens` is the known total less the sum of known per-model totals. The report shows a separate row for any gap. This field is `null` when the total is unknown. Requests without usage contribute no estimate.
- `uncachedInputTokens` subtracts cache reads from input. `cacheHitRate` divides summed reads by summed input. Both require matching record coverage. The rate is unknown for zero input.
- `tokenAccountingCompleteness` counts records with complete input, output and total counts, divided by selected units or by all attempts including uncollected ones. Optional details do not affect this ratio. For example, 49 complete attempts out of 50 yield 98%.

**Which source wins?** The local relay takes precedence when every observed request has final counts. If a request lacks usage, the evaluator compares the known relay total with the native total, keeps the larger available total with its own breakdown and marks coverage incomplete. For example, 120 tokens at the relay and 150 in the native session yield 150, never 270. A solver with no relay coverage can supply native evidence. Optional details missing from the selected source stay unknown.

Choice Logprobs counts each HTTP attempt with usage. Only the successful answer response contributes to its ATIF step. Pi ignores repeated response IDs and unconfirmed placeholder zeros for reasoning. A partial sum of step prices cannot establish the cost of the whole solve. `incompleteRecords` includes missing results. With selected units and no counts, completeness is 0% and token totals remain unknown.

With a configured model service, built-in CLIs and Pi can meter requests routed through the evaluator relay. Hermes custom Chat Completions models and the JiuwenSwarm OpenAI route also use this relay. The default DeepAgents graph uses the relay for the main agent and delegates. It counts SDK retries that report usage, even when LangChain exposes a single model call. Relay totals and LangChain callback totals overlap, so only one is used. Custom graphs that bind their own models rely on callback coverage. DSH uses the relay for explicit Chat Completions, Responses and Messages endpoints without query strings or fragments. Its native provider routes use DSH model stream events. These events can omit reasoning tokens, zero cache counts or model names. Claude Code can fall back to cumulative `modelUsage` across models. Extensions, separate credentials and subscription clients that bypass the endpoint fall outside relay coverage. Reconcile incomplete runs with native usage and provider records. Dify and custom solvers depend on evidence supplied by the external runtime.

For OpenAI-compatible Chat Completions and Responses, an explicit total and one base count in the same response can determine the other by nonnegative integer subtraction. A total alone or an absent usage object leaves coverage incomplete. This subtraction does not apply to Anthropic’s separately counted cache inputs. JiuwenSwarm also records available `tokenAccounting` in the native session and closing ATIF native event. A finished solve can have partial usage.

Hermes also checks the native API call count. More native calls than observed relay requests indicate incomplete coverage. For native fallback, `cache_read_tokens` is already part of input. Only reconciled auxiliary counts enter the total. When Claude Code reports `costBasis: unknown`, the model’s cumulative dollar estimate is omitted.

The relay registers requests at dispatch and waits up to five seconds on normal exit. ACP clients such as Qwen Code can return the final answer before auxiliary requests report usage. The relay keeps reading dispatched requests within this window. It never replays them or extends the solve timeout. It includes usage from failed responses and counts subsequent retries separately. Explicit rejections without usage can be excluded. Uncertain outcomes such as gateway timeouts leave coverage partial. If Chat Completions or Messages ends with only intermediate counts, the report retains those values and `provisional` counts the affected requests. A step with missing usage makes the combined accounting partial. Custom JSON programs can [report an inclusive total](../solvers.md).

JiuwenSwarm 0.2.11 may report only its main session in the terminal result. The relay counts individual requests including subagents, capability probes and background suggestions. When the CLI disconnects, the relay can wait up to 30 seconds within the solve budget for already dispatched non-streaming responses. It stops as soon as they finish and never replays a request. Missing usage at the deadline leaves accounting incomplete. ATIF steps show only attributable calls, so their sum can be smaller than the final total.

After timeout or cancellation, Harness recovers one set of counters from `agent/model-usage.json` or saved trajectory metrics, even when grading continues. For example, if 12 input tokens, 20 output tokens and USD 0.01 were recorded, the report retains these values and sets `accounting.complete` to `false`. Usage that arrives after process exit may be unavailable. Check provider records for charges and `assessment` for scoring.

When a CLI fails to deliver an answer and valid counters are available before the trajectory is sealed, `final_metrics` preserves the same usage and sets `extra.recovered: true`. A numeric checkpoint alone cannot identify the model. The attempt keeps its failure status. Do not add this total to `accounting` again.

#### Inspecting usage for a model call

In `agent/trajectory.json`, inspect steps with `source: "agent"`. Under `steps[].metrics`, `prompt_tokens` includes cached input, `completion_tokens` counts output and `cached_tokens` identifies cache reads already included in the input. Steps can also include `cache_write_tokens` and `reasoning_tokens`. An absent field means the value or its owner is unknown. For repeated snapshots of one response, each field keeps its latest valid value. Parallel tool calls and transcript replay do not add another copy of the same usage.

`final_metrics.total_cached_tokens` uses the solve's cache reads, including those of unexpanded children. When that counter is unavailable, the deduplicated step cache reads provide a partial sum. Do not add it to input or total tokens.

| Evidence | Step attribution |
| --- | --- |
| Assistant messages from Pi, SimpleAgent, Claude Code, CodeBuddy and Hermes | Use message-level usage when supplied. Snapshots with the same message ID contribute once. For Claude Code with a relay, only the final provider usage matched by message ID counts. CodeBuddy's zero placeholder for unreported cache writes is omitted. |
| DSH, DeepAgents, Qwen Code and JiuwenSwarm | Use a live message or a model call with a unique step owner. Omit ambiguous interleaved calls. DSH multimodal traces attach the last assistant message's usage only when its text matches the final answer. |
| Choice Logprobs | Attribute the single request to its answer step. |
| ZCode | Record usage only when request and stream boundaries uniquely identify an assistant message in the same session and turn. Repeated summaries add no usage. A tool error closes the matching call. |
| Codex, TRAE, MiniMax Code, OpenCode, Kimi Code, Custom and Dify | Keep turn, session, workflow and program totals off the final answer step. A message may carry its own usage when available. |

Use `final_metrics` and attempt `accounting` for the whole solve. Delegates, retries and compaction may only appear in the total. For example, two parent steps using 110 and 330 tokens and an unexpanded delegate using 220 yield a step sum of 440 and a solve total of 660. Never add the two totals together.

Here is an excerpt from a graded response.

```json
{
  "schemaVersion": 4,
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

The manifest and attempt records use version 4. Harness and inference payloads use version 1 and operator payloads use version 2. Open older runs with their original release.

[Daily operations](../usage.md) · [Scoring](scoring.md) · [Errors](errors.md) · [CLI](cli.md)

[Artifact specification](artifacts.md)
