# Network Operation Retries and Manual Recovery

> English | [中文](./network-retry.zh-CN.md)

Check `protocol.recovery` in `manifest.json` first. For `single-run`, as in service-bound load tests, start a new run. Where recovery is supported, `arsi-evaluator retry` re-executes tasks with confirmed network failures within the original run and preserves earlier records. Valid zeros, wrong answers and valid agent timeouts are ineligible.

![Three recovery paths show request retry within the same attempt, automatic reruns after stream truncation and confirmed cleanup, and manual recovery into a new attempt in the same run](imgs/10-flowchart-network-retry.png)

## Automatic Network Retries

Network operations have their own request-level retries:

| Operation | Retry location |
| --- | --- |
| Model calls | SDK/adapter retries current request in the same session without replaying completed tools |
| APT downloads | APT retries failed downloads, up to three retries by default |
| Data file downloads | Downloader retries current file, retaining completed files |
| Metadata/registry requests | Retry request/response reads without re-preparing sources or downloading whole images |
| Docker pulls | Bounded retries reuse downloaded content |
| Artifact transfers | Retry requests under the original upload ID without solving/verifying/collecting again |

Framework network operations default to three attempts including the first. Model retry support and configuration depend on the Harness; `services.<name>.retry.maxAttempts` only affects adapters that consume it. Cancellation or the current phase deadline stops further request-level retries.

Evaluator also provides whole-task recovery for explicit model response truncation. When a Harness reports a solve failure containing evidence such as `Response payload is not completed`, insufficient transfer length, or `incomplete chunked read`, Evaluator saves the failed attempt, confirms cleanup, and creates a new attempt. Each task permits at most two automatic reruns. Resume counts saved truncation failures toward this budget instead of resetting it. After exhaustion, `run.onError` controls whether other tasks continue; the failed task remains unscored.

Each new attempt starts with a fresh workspace and a full task deadline. Earlier model requests and tools run again, adding time and cost; external tool side effects are not undone. Normal model output remains streamed without buffering the entire SSE response or patching the Harness. This fallback cannot detect truncation that the Harness swallows as success or reports without specific truncation evidence.

A bare `APIConnectionError`, ordinary SSE error, HTTP 400, authentication or quota failure, valid zero, cancellation, or collection/cleanup failure does not trigger this automatic recovery. Model request timeouts are also outside this rule. Image builds use `ENV_IMAGE_BUILD_FAILED` and do not automatically rerun the task. Third-party plugins and task scripts control their own retries.

Remove `run.taskRetry` from old YAML. Configure model request limits as above and recover failed tasks manually with the commands below. See [resume requirements](usage.md#resume-and-rebuild-reports).

## Commands

```bash
arsi-evaluator retry --run <run-id>
arsi-evaluator retry --run <run-directory> --unit-id terminal-bench/example --request-id network-fix-1 --reason "registry network restored"
```

Repeat `--unit-id` to select multiple tasks, or omit it to select all eligible network failures. With no eligible tasks, the command returns normally without starting new attempts. When recovering an ended evaluation, add `--network network.yaml` to change download sources or proxies. A running evaluation keeps its startup network settings.

Select the original evaluation by Run ID or result directory. The ID index defaults to `~/.arsi-evaluator/runs/`, configurable with `EVALUATOR_RUN_INDEX_DIR`. After copying results to another machine, pass the directory directly. Ray Jobs still needs the original gateway and its authentication to operate on the remote run; a downloaded result copy cannot replace it.

While the evaluation is running, the command submits recovery to the original process and other tasks continue. After it ends, recovery continues in the same run. `retry` selects eligible network failures; `--resume` handles unfinished tasks according to resume rules.

Requests during data or environment preparation may show `pending` until scheduling is ready. `accepted` means the request was accepted; `rejected` requires following the reported cause.

For an unconfirmed request, resend the original `requestId` from the error with `--request-id` to avoid duplicate submissions. If the original process is exiting, wait for it to exit, then resend the same ID.

Before recovery, restore model and service authentication variables referenced by the original configuration in the command's launch environment. Saved results do not contain recoverable keys. If original credentials used literal values without variable references, follow the error to supply the required configuration. See [resume requirements](usage.md#resume-and-rebuild-reports) for configuration, source, and plugin rules.

## Manual Recovery and Execution Location

Each manual request adds one attempt per eligible task. If that attempt reports explicit model truncation and the task still has automatic recovery budget, the fallback above also applies. Resending the same `requestId` does not create duplicates; tasks already preparing or running are not queued again.

Recovery is blocked while a task is still running or resource release is unconfirmed, to prevent overlapping execution. Local and Ray support recovery; Ray Jobs still operates through the original gateway and writes new results into the original run.

## Eligible Failures

For a named `--unit-id`, one failed attempt with only a solve-stage `SOLVER_PROCESS_CRASHED` or verify-stage `ENV_RUNTIME_ASSET_MISSING` also qualifies after cleanup. Fix the cause before requesting a retry. Neither automatic retries nor unfiltered requests include these failures.

For a stopped local run, use `arsi-evaluator retry --run <directory> --error-code VERIFIER_DATASET_UNAVAILABLE`. The command takes the run lock to select eligible current attempts, intersects the selection with any `--unit-id` filters and submits the resulting IDs. No matches means no request. For Ray Jobs or an active run, use explicit IDs from `data.verification.retryByCause` in `metrics/quality/harbor-score.json`. Eligibility and cleanup checks still apply. The four additional codes are `ENV_SERVICE_STATE_LOST`, `VERIFIER_DEPENDENCY_FAILED`, `VERIFIER_DATASET_UNAVAILABLE` and `VERIFIER_RESULT_INCOMPLETE`. They require explicit selection. A review flag alone never authorizes retrying a valid zero. Each retry creates a separate attempt. See [verifier setup](benchmarks/terminalbench.md#shell-verifier-readiness-and-scores).

First confirm `protocol.recovery` is `resume` in `manifest.json`. The current attempt must have no valid assessment, no cancellation and confirmed cleanup. For network recovery, all errors must have code `NETWORK_FAILURE`, with recognizable network evidence in at least one. A task that was graded successfully after a network error is ineligible.

| Operation | Eligible evidence | Ineligible evidence |
| --- | --- | --- |
| Docker Pull | DNS, disconnects, transfer timeouts, temporary 5xx | Missing images, authentication, incompatible platforms |
| Runtime installation | Explicit download diagnostics outside image builds | Image build failure, dependency conflict, ordinary deadline |
| Model API | APIConnectionError, read timeout, temporary 5xx, recoverable throttling | Exhausted quota, refusal, invalid parameters, context/output limits, agent deadline |
| Data sources | Explicit GitHub/HF/HTTP connection/download failures | Version, format, digest, permanent authentication errors |
| Verifier | No reward and explicit dependency-download network failure | Official zero, verifier logic error, ordinary total verification timeout |

Image build download failures retain `ENV_IMAGE_BUILD_FAILED` and trigger neither automatic nor manual task retries. APT retries downloads inside its command; exhaustion fails the build without replaying the attempt.

Network errors inside model tools do not qualify a task that ultimately completes with a score. Unresolved collection/storage/cleanup errors also block reruns despite other network evidence.

## Latest Results and History

Each task uses one valid result, never the highest score. If an initial pull fails and recovery receives official zero, the latest report shows normal completion/zero and omits the old network error. Once all tasks have valid results and no unresolved cleanup/run faults remain, run status changes from `error` to completed.

- `<protocol.root>/<unit>/attempts/` keeps the original failure and later attempts with their records, trajectories and logs. Harness uses `tasks` as its root. See [result files](reference/results.md).
- `manifest.json` retains initialization failures and preparation history.
- `retry` updates root reports and, after prior resume, the report referenced by `reports/current.json`, without a new directory.
- Explicit resume creates `reports/resume-N/`, preserving initial reports under `reports/initial/` and previous resume reports. If report generation was interrupted, rebuild it with the command below.

```bash
arsi-evaluator report <run-directory>
```

The latest report counts current results and unresolved run failures. Historical failures remain in attempt directories. `attempt-accounting` totals known tokens, time, and cost across attempts; missing usage is marked separately, so known costs are not a complete bill.

A Run ID is retained even when the first data download fails. Task counts remain undetermined until recovery succeeds and the actual task set is available.

[Artifact specification](reference/artifacts.md)
