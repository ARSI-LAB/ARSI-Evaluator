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

### Analyze trajectories

A `unitId` can have multiple attempts within a run. Match `attemptId` to the saved `result.json`. Tracer reads valid outcomes from `assessment`. Missing pass/fail values and scores remain unset. For timing or throughput, see [measurements and files](reference/results.md).

Tracer follows the live trajectory declared by the protocol. Directory imports use purposes and formats in `files.json` to locate ATIF-v1.7 traces and AgentX summaries. Merged trajectories take precedence over individual steps. Find tool calls in `steps[].tool_calls` and results in `observation.results`. A performance pass may store its trace under `performance/driver/trajectory.json`.

During ordinary attempts, Hermes and DeepAgents graphs that use Evaluator's middleware publish trajectory updates as they run. A tool call can appear in **Trajectory** before its result arrives. The waterfall uses captured tool times when both endpoints came from the runtime. Otherwise it uses the existing timing for the step. DeepAgents graphs that omit the middleware publish their trajectory from the final graph messages.

**Feedback** shows rule-based diagnostics and suggested actions. When LLM analysis identifies a specific step, select **Locate step** to open it in the trajectory waterfall.

![Tracer Feedback showing suggested actions, rule diagnostics, and an LLM finding linked to a failed tool call](imgs/tracer-trajectory-analysis.png)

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
