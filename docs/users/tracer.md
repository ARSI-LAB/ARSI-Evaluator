# Tracer

Run an experiment with `--tracer` to follow model calls and tool activity in a browser. Use the same dashboard to review metrics and feedback for each attempt.

> English | [中文](./tracer.zh-CN.md)

[User guide](README.md) · [Tracer CLI reference](reference/cli.md#tracer)

## View an Evaluation

Tracer ships with ARSI-Evaluator. It mirrors attempt evidence to a Collector that runs as a Node.js process and stores the data in SQLite. The configured Store remains the source of record for evaluation results. Collector connection and delivery failures produce warnings while the evaluation continues.

From the repository root, set the model variables from the [GSM8K quick start](quick-start.md#3-set-model-variables), then run:

```bash
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml --tracer
```

By default, Tracer starts the local Collector on demand or reuses a healthy instance with the same database. On the machine running the Collector, enter `http://127.0.0.1:8787` in your browser's address bar. Use **Trajectory** to inspect model calls and tool events, **Metrics** to view profiling data, and **Feedback** to see rule-based feedback and any configured LLM analysis. Feedback can also be exported for RSI.

Pass a URL after `--tracer` to override the Collector address for that run. To start the Collector independently, check its status, view logs, or stop it, see the [CLI reference](reference/cli.md#tracer).

### Inspect live and saved metrics

The execution node collects available request, tool and stage metrics by default. Without `--tracer`, evaluation starts no Collector and sends it no data. Use `--tracer` to follow the run in **Metrics**. Provisional rows are reconciled with committed evidence.

To inspect a saved run, start `arsi-evaluator tracer serve`. Choose **Open Directory** for a run directory containing `manifest.json` on the Collector host. Choose **Upload results** for a directory on the browser host. Uploads include attempt results, inventory metadata and registered trajectories, request observations and AgentX summaries. Trajectories can contain task content. Only upload to a trusted Collector. Repeated imports of the same run and attempt preserve request counts. No model access is needed.

**Open Directory** creates or updates signals, conclusions and `feedback.json` in the selected directory. English exports go to `analysis/` and Chinese exports to `analysis/zh/`. Open a copy if you need to keep the original directory unchanged.

| Question | Where to look |
| --- | --- |
| Which units took the longest? | In **Overview**, inspect completions, grading coverage, failures and slow attempts. Expand a unit in **Execution & tools** to see queue, phase and stage durations. Phases and stages can overlap. |
| Was the first output slow, or did text appear late? | In **Requests**, compare TTFT and first text P50, P95 and P99 with sample counts by collection layer. Filter by input size, status, estimated concurrency or unit. Expand a row for first reasoning, tool arguments, longest pause and usage. |
| What did tools and retries cost? | Only measured tool intervals contribute to duration. Repeats and recovery are diagnostic clues. Pass rate uses selected units with a boolean verdict. Spend includes every committed attempt, including retries. |
| What changed during an inference workload? | **Inference & devices** keeps AgentX workload groups and device and chip samples separate. Warmup and measured samples are distinct. AISBench retains P90. Non-streaming recommendation requests only contribute end-to-end latency. |
| Are two runs comparable? | **Compare** shows model, benchmark, scheduler, timeout, retries and coverage. Changes are current minus reference on units graded in both runs. Each metric excludes pairs with missing values. |

**Model request performance** shows the collection layer in the upper right. At the **SDK layer**, timing starts when the streaming interface is called. At the **HTTP layer**, timing starts when the HTTP request is sent. If both occur in one run, each has its own panel, percentiles and coverage.

**TTFT measures the wait for the first output.** The first non-empty reasoning, text or tool argument delta ends the wait. Headers, empty role frames, heartbeats, usage and page refreshes never trigger TTFT. A later failure preserves a measured TTFT. TTFT shows a dash until the first effective delta. The “Waited” timer in the status column starts when the Collector first sees the request. It never enters the percentiles. A refresh delay can make the last visible wait longer than the measured TTFT.

During continuous output the client sends cumulative chunk counts and the latest output offset about every five seconds. **Since output update** measures time since the Collector received a progress update, including delivery delays. **Longest pause** measures gaps between consecutive output chunks. **Last output to end** measures the remaining time until termination. It can include protocol and error handling.

For a single SDK session with reliable turn numbers and monotonic offsets, Tracer uses the offsets for ordering and estimated concurrency. The details retain original start timestamps. Cross-process alignment, restarts and missing offsets may introduce wall-clock skew. The ATIF waterfall uses the trajectory's own timestamps.

**Agent · first final text** measures how long it takes to see the final answer after any tool calls. See the distribution in the run overview and individual attempts under execution and tools. Timing starts at the first SDK invocation and continues to the first non-empty text delta in the final answer, including tool execution and retry waits. Request-level first text starts at that request and may include explanations preceding tool calls.

Confirming the final turn requires a committed, completed attempt with a complete, sealed sequence of SDK calls. A truncated answer with text counts towards percentiles and carries a truncation flag. Confirmed answers without text are counted separately. Missing turns, omitted requests and legacy timing records leave the final turn unconfirmed. Coverage counts attempts with a measured first final text out of all committed attempts with requests recorded at the SDK layer.

HTTP timing reuses the gateway's decoded events and usage counters. Prefix-only observation stops at the first effective delta or 64 KiB, whichever comes first. Later first-text timing and usage may be unavailable. The gateway does not report a second timing record for requests timed by the SDK. Request details cover observed calls only. Use the evaluation result for total token usage across the solve.

Successful, fully observed streams with more than one output token support estimated TPOT, `(E2E − TTFT) / (output tokens − 1)`. Output rate divides output tokens by total request seconds. Fixed gap buckets give approximate percentile bounds for chunks. Individual token timing cannot be recovered.

**A dash means unavailable.** Historical ATIF alone, missing usage, non-streaming calls or unconfigured device sampling leave some metrics unknown. Remote execution may only supply observations on final result transfer. After a disconnect, reimport [saved evidence](reference/artifacts.md#request-observations). Single-file snapshots include aggregates and up to 200 request and 200 attempt details. Use the Collector for filtering and paging through all records.

### Analyze trajectories

A `unitId` can have multiple attempts within a run. Match `attemptId` to the saved `result.json`. Tracer reads valid outcomes from `assessment`. Missing pass/fail values and scores remain unset. For timing or throughput, see [measurements and files](reference/results.md).

Tracer follows the live trajectory declared by the protocol. Directory imports use purposes and formats in `files.json` to locate ATIF-v1.7 traces and AgentX summaries. Merged trajectories take precedence over individual steps. Find tool calls in `steps[].tool_calls` and results in `observation.results`. A performance pass may store its trace under `performance/driver/trajectory.json`.

During ordinary attempts, Hermes and DeepAgents graphs that use Evaluator's middleware publish trajectory updates as they run. A tool call can appear in **Trajectory** before its result arrives. The waterfall uses captured tool times when both endpoints came from the runtime. Otherwise it uses the existing timing for the step. DeepAgents graphs that omit the middleware publish their trajectory from the final graph messages.

**Feedback** shows rule-based diagnostics and suggested actions. When LLM analysis identifies a specific step, select **Locate step** to open it in the trajectory waterfall.

![Tracer Feedback showing suggested actions, rule diagnostics, and an LLM finding linked to a failed tool call](imgs/tracer-trajectory-analysis.png)

### Inspect evaluation evidence for an attempt

In **Trajectory**, combine unit ID, Skill name and outcome or current phase. Matching a Skill name only means a resource record exists. For a retried unit, check which attempt contributed to the score. You can open matching attempts outside the recent list on demand. Filters leave aggregate denominators unchanged.

With `--tracer`, workers that support live evidence send approved public input when preparing the current step. **Evaluation evidence** can show a task description, run labels and phase before the first ATIF step. Expand long prompts in place. Preparation order, disclosure restrictions and older records can leave fields unavailable. Multi-step tasks keep future inputs undisclosed.

**Preparing → Solving → Awaiting verification → Verifying → Finalizing** describes progress. Some attempts skip phases. Committed results distinguish passed, failed, score only and no valid judgment. A scored agent timeout shows both the assessment and the timeout.

- Expand a failed check to inspect its public identifier, benchmark step and reason code. Only a complete list of binary checks yields a pass count and denominator. Harbor shows the primary reward, component values and threshold separately.
- Expand a resource to see its origin, version granularity and observations. A step link opens the matching tool call when the association is unique. Discovery, reads, loads and invocations are separate facts. A successful read shows that the agent read a file. A discovery count cannot establish individual use.
- Context events distinguish generation limits, truncated tool content, clipped previews and compaction. When a turn can be identified, select **◆ Compaction** on the waterfall to see the trigger, duration, previous context and native summary calls and usage. The estimate after compaction and the next actual input are distinct. Summary calls are excluded from ordinary response TTFT. Avoid adding their usage again to official totals.

Use **Metrics → Overview** to compare provisional usage from open attempts with committed totals. Each attempt uses one source. The SDK estimate covers ordinary replies. A completed trajectory summary or committed result supersedes the estimate. Finished requests without usage remain in the request coverage denominator. Cache hit rate divides summed cache reads by total input for exactly the same samples. A zero denominator or missing pairs yield a dash.

An attempt can have a token total even when a request did not report usage. The overview counts attempts with totals and flags those with partial or unknown usage. **Model request performance** shows TTFT coverage, the fraction of ended requests with both input and output counts, and request retries. Retrying a model request stays within the same task attempt.

Bounded asynchronous previews can skip or combine updates. Judgments and verification details come from committed results. Collection of authorized lightweight evidence also works with `--tracer` off. Import the saved run or use the [read-only SDK](sdk.md#read-harness-evidence-by-unit).

### Export an offline snapshot

Select a run, choose the content next to **Export Snapshot**, then download the single HTML file. Open it offline in a browser. Both modes retain public task descriptions, scores, approved verification and resource evidence, step links and timing. Feedback uses rules. Export makes no model call.

| Mode | Trajectory content | Filename suffix |
| --- | --- | --- |
| **Full trajectory** (default) | Includes recorded messages, reasoning, tool arguments and results for local review | `-full.html` |
| **Redacted for sharing** | Removes that content from the file and keeps tool names, call relationships and execution status | `-redacted.html` |

Both modes mask recognized API keys, authentication headers, passwords and tokens. Restrict access to full snapshots. They can still contain code, file paths and unrecognized sensitive text. Before sharing, choose **Redacted for sharing** and check dataset permissions and public prompts. Export cannot restore missing or truncated data. To replace an older redacted snapshot, export again from the original run directory or a Collector that still holds the trajectory.

For HTTP clients, `GET /v1/export?epoch=<run-id>` defaults to a full trajectory. Append `&redact=1` for a redacted snapshot or `&traces=0` to omit all trajectories. Set `redact=1` explicitly in automated sharing scripts.

### Compare two runs

Open the current run in **Feedback**, choose **Link parent**, select the earlier run and click **Confirm**. The page lists recorded configuration changes. For example, it shows a Harness switch from MiniMax Code to OpenCode even when the model stays the same. A change of evaluation protocol or benchmark scope makes the verdict inconclusive. If the fingerprints differ but the summaries cannot locate the change, compare the configurations used for both runs.

Start with **Judgment coverage**, the share of recorded tasks with a pass/fail result. **Overall success rate** shows the share of those tasks that passed. **Matched success rate** compares both runs on the same tasks with pass/fail results in both.

Suppose the parent passed 20 of 40 tasks. The current run passes the same 20 and verification times out on the others.

| Metric | Parent | Current |
| --- | --- | --- |
| Judgment coverage | 40/40 (100%) | 20/40 (50%) |
| Overall success rate | 20/40 (50%) | 20/20 (100%) |
| Matched success rate | 20/20 (100%) | 20/20 (100%) |

All 20 matched results stayed the same, so the verdict is **Inconclusive**. Check why verification timed out and obtain the missing judgments before comparing again. Even equal coverage can hide differences in which tasks were judged.

Tracer marks an overall success-rate change as significant only when the same set of at least 20 tasks has pass/fail results in both runs, the difference is at least 2 percentage points and its 95% confidence interval excludes zero. Tracer reports changes from failure to success and from success to failure separately.

Execution errors and failed answers can overlap in the task summary. A solver timeout judged as a failure counts as an error and contributes to the success-rate denominator. A verifier timeout without a judgment counts only as an error. A score without a pass/fail result still contributes to the mean score.

## Collector Configuration

Set these environment variables in the shell where you launch the evaluation or Collector. Default data paths are under the current working directory. If you change the database path, use the same path when you run the evaluation and manage the Collector.

| Variable | Default | What it controls |
| --- | --- | --- |
| `TRACER_URL` | `http://127.0.0.1:8787` | Collector address. A URL passed to `run --tracer` or `tracer serve --url` takes precedence. |
| `TRACER_DB` | `.cache/tracer/trace.db` | Use a new SQLite database or an existing database with `user_version = 2`. Keep an older database with its original Tracer. |
| `TRACER_SPOOL` | `.cache/tracer/spool` | Directory for queued attempt data. |
| `TRACER_LOG` | `collector.log` next to the database | Overrides the log path for a Collector started with `arsi-evaluator tracer serve`. Automatic startup through `run --tracer` writes beside the database. |
| `TRACER_COLLECTOR` | Bundled Collector entry point | Path to a different Collector entry point. |
| `TRACER_TOKEN` | Unset | Optional bearer token for the Collector's write APIs. |

The Collector inherits environment variables when it starts. After changing its settings, stop the existing process with its current database settings, then start it with the new settings. The CLI records the managed process in `tracer.pid` next to the database.

## Optional LLM Feedback

Rule-based feedback is available by default. For LLM analysis, the Collector needs an OpenAI-compatible Chat Completions endpoint and a model. Set these in the Collector's launch environment:

| Variable | Fallback or default |
| --- | --- |
| `TRACER_LLM_BASE_URL` | `MODEL_ENDPOINT` |
| `TRACER_LLM_MODEL` | `MODEL_NAME` |
| `TRACER_LLM_API_KEY` | `MODEL_API_KEY` |
| `TRACER_LLM_TIMEOUT` | 120 seconds |
| `TRACER_LLM_MAX_TOKENS` | 8000 |

For example, to use a separate model for feedback, set the variables and start a new Collector from Bash:

```bash
export TRACER_LLM_BASE_URL="https://your-model-service.example/v1"
export TRACER_LLM_MODEL="your-model-id"
read -rsp 'Tracer LLM API key: ' TRACER_LLM_API_KEY
printf '\n'
export TRACER_LLM_API_KEY
arsi-evaluator tracer serve
```

If a Collector is already running, stop it before restarting with the new variables. If no endpoint or model is available after applying the fallbacks, the Feedback tab shows LLM analysis as unconfigured.

## Troubleshooting

- Run `arsi-evaluator tracer status` to check the URL, database path, and health. If the database differs from the one used by the evaluation, set `TRACER_DB` to the same path or stop the old Collector before starting another on that address.
- Run `arsi-evaluator tracer logs --lines 50` to inspect startup errors. If the Collector entry point is missing in a source installation, run `pnpm build` and retry.

[Artifact specification](reference/artifacts.md)

## Final trajectories and budget changes

Live traces show progress. After commit, Tracer replays the primary ATIF trajectory from the published file inventory. The Collector deduplicates revisions. For multi-step runs the combined trajectory takes priority.

For Harness comparisons, inspect `solveTimeoutSeconds`, `verifyTimeoutSeconds` and `scoreAfterSolveTimeout` under `configSummary.evaluation`. Null indicates no explicit override. The comparison lists old and new values when a time limit or scoring rule changes. Keep those settings constant when attributing gains to the agent.
