# Evaluation artifact specification

[中文](artifacts.zh-CN.md) · [Result fields and scoring](results.md)

Start with `publication.json`. Check that `complete` is true and verify the file hashes. Read `report.md` for an overview, stream `results.jsonl` for individual outcomes and follow `metrics/index.json` for measurements. For comparisons, match units by ID and check assessment coverage on both sides.

## Identity and layout

```mermaid
flowchart TD
    M["manifest.json · ordered units"] --> A["attempts/ per unit"]
    A --> R["allocation.json · order"]
    A --> E["result.json · outcome"]
    A --> F["files.json · evidence and checksums"]
    R --> S["Select current records"]
    E --> S
    S --> J["results.jsonl · one row per unit"]
    S --> I["metrics/index.json · categories"]
    S --> P["report.md · run and optional unit reports"]
    J --> V["publication.json · revision and digests"]
    I --> V
    P --> V
```

Each run has a `runId` and a redacted `config.yaml`. The manifest lists `units[].id`, public `dimensions` and `directory` in selection order. Each attempt has a unique `runId + unitId + attemptId` and lives under `<protocol.root>/<directory>/attempts/<attemptId>/`. The package exports `unitDirectory(manifest, unitId)` and `resultDirectory(manifest, key)`. Use the unit ID and source revision for comparisons across runs.

| Domain | Example | Common files inside each attempt |
| --- | --- | --- |
| Harness | `tasks/build-pov-ray/` | `agent/trajectory.json`, `agent/session.jsonl`, `agent/model-usage.json`, `verifier/`, `steps/` and requested `artifacts/artifacts.tar` |
| Inference | `measurements/c8/` | `performance/` and `profiling/` hold separate passes. Each can include `driver/` for trajectories and `outputs/` for native data |
| Operator | `kernels/add-relu/` | `candidate/identity.json`, `correctness/result.json`, `performance/result.json` and `profiling/{summary.json,raw.json,raw/}` |

The protocol can expose a public name through `evidenceName`. The framework handles unsafe characters, length limits, reserved names and case collisions. It adds a 12-character SHA-256 prefix of the ID when needed, extending it on collisions. Without a public name it uses the full digest. Keep secrets, answers, private paths and private input records out of names and dimensions. All nodes reuse the coordinator’s mapping.

For JSONL CLIs, `agent/session.jsonl` keeps redacted native events in order. ATIF steps in `agent/trajectory.json` represent conversation and tool activity. Claude Code thinking progress, Kimi Code tool progress and MiniMax Code streaming fragments no longer produce one step per update. Consult the session log for individual updates. Step counts cannot establish the number of model requests.

When a step has an earlier timestamp than the preceding step, Harness emits a `TRAJECTORY_TIMESTAMP_REGRESSION` warning. Replay in `step_id` order. The original timestamps remain intact. If the UTC interval differs substantially from the recorded duration, Markdown shows both. Use the recorded duration for timing analysis.

## Current results and original evidence

Manifest and attempt records use `schemaVersion` 4. Built-in layouts use version 2. Check the independent `result.schema` and `result.version` for payloads. Harness and inference use version 1 and operators use version 2. Open older results with their originating release.

- `allocation.json` records allocation order. The coordinator selects current records by completion and allocation order. Directory names and timestamps do not determine the winner.
- `result.json` separates execution, assessment, cleanup, collection and errors. Read `result.payload` according to its domain schema. Distinguish a valid zero, a valid measurement with no binary verdict and an unavailable assessment.
- `files.json` uses version 3. Each file has an attempt-relative path, size and SHA-256. Find artifacts by `kind`, `format` and `stage`. Look for `trajectory` with format `atif` and follow `sessionPath` to the raw session. Prefer a merged `primary` trajectory. The `missing` list retains reasons and registered requirements even on timeout or cancellation.
- `results.jsonl` uses version 2 per line. In selection order each row contains `unitId`, `dimensions`, `attemptId`, `attemptCount`, `executionStatus`, `assessment`, `durationMs`, `collection`, `errorCodes` and run-relative `path`. With no current record, status is `pending` and the attempt ID and path are null. Optional `remoteStatus` describes remote collection. The index is generated during finalization and offline rebuilds. Use progress events while a run is active.

### Request observations

Each attempt has at most one observation summary. Check `inlineObservations` in `files.json` first. If absent, look for a file with `kind=runtime-observations`, `format=jsonl`, `required=false`. These forms are mutually exclusive. The updated Collector imports both legacy files and inline summaries.

The local Store considers inlining only when the raw JSONL and the complete serialized inventory each fit in 4 KiB and the encoded data fits in 2,048 characters. For `format=jsonl+deflate-raw+base64`, Base64-decode `data`, check `size` and `sha256` against the compressed bytes and inflate raw DEFLATE with a 4 KiB output limit. The SDK provides `parseObservations(inlineObservationText(entry), key)` for verified access. Larger summaries and stores without inline support use separate files.

Both forms use the same JSONL. The first line contains `schemaVersion=1`, the run, unit and attempt `key`, omitted request count `dropped` and histogram removal count `reduced`. Each remaining line holds one request ID's final state. Timings, statuses, counters and available usage are saved without copying prompt or response text.

`source` identifies the collection layer. The value `pi` maps to **SDK layer** and `relay` maps to **HTTP layer**. `startedAt` is Unix time in milliseconds. Durations use a monotonic clock in the producing process. Stream mode `events` supports full event statistics, `prefix` observes only the response prefix, `none` represents non-streaming calls and `unknown` indicates unconfirmed mode. Missing fields stay absent. Unfinished requests become `interrupted` at sealing. The 12 non-overlapping buckets in `gaps` have inclusive upper bounds of 1, 2, 4, 8, 16, 32, 64, 128, 256, 512 and 1024 milliseconds, followed by an overflow bucket.

`piTurn` numbers ordinary SDK replies starting at one, including retries. Identified compaction calls are recorded separately. `agentOffsetMs` measures elapsed time from the first invocation on a monotonic clock. `answerCandidate` marks a normal or length-limited response without tool calls. After confirming the final turn from a complete sequence, the Collector adds its `agentOffsetMs` to its `firstTextMs` to compute attempt-level `finalTextMs`. This avoids comparing timestamps across processes.

Each attempt retains up to 4,096 requests in a file of up to 2 MiB. To fit the file, the recorder removes gap histograms first, then omits requests if necessary. Check both `reduced` and `dropped` when interpreting percentiles.

No file is created without observations. Insufficient free space, a staging timeout or a sealing failure adds a `RUNTIME_OBSERVATIONS_INCOMPLETE` warning to `result.json`. Grading and required evidence groups are unaffected. Registered files still undergo size and SHA-256 verification. See [Tracer](../tracer.md#inspect-live-and-saved-metrics).

### Optional Harness observations

Each committed attempt can register one `kind=harness-observations` file with `format=json` and `required=false`. Look it up in `files.json` and verify size, SHA-256 and attempt identity. Its own `schemaVersion` is 1. Fields include `key`, ordered `inputs`, `events`, `dropped` counts with affected benchmark steps, and optional scoring or verification declarations. The file contains no copy of the full ATIF, model request body, Skill text or verifier logs. Existing v4 manifests and attempts, v3 file inventories and v2 result indexes keep their formats.

A `context` event with `fact=compaction` can carry the trigger, status, start and duration, summary call count, previous token count, estimated remaining tokens and native session usage. One activity can cover multiple summary calls. The next assistant termination event after successful compaction may report actual input in `inputAfterCompaction`. Summary text is omitted. Preview phases and sequence numbers stay transient in the Collector.

The Benchmark authorizes public fields. A single-step prompt already in the result can be referenced by digest. `includeTaskAnswer` controls the existing result disclosure independently. No future step is published in advance. A failed optional seal produces `OPTIONAL_EVIDENCE_INCOMPLETE` without adding a mandatory collection group. Missing observations in older runs remain unknown. Use the [read-only SDK](../sdk.md#read-harness-evidence-by-unit) to query them without a Collector.

### Follow an index row to the evidence

This GSM8K example shortens the attempt ID and rounds the duration. Normalizing the colon in `test:0` adds a digest suffix to its directory. Use the supplied `path` directly.

```json
{
  "schemaVersion": 2,
  "unitId": "test:0",
  "dimensions": null,
  "attemptId": "a1",
  "attemptCount": 1,
  "executionStatus": "completed",
  "assessment": { "status": "valid", "passed": true, "score": 1 },
  "durationMs": 7289,
  "collection": { "status": "complete", "groups": {
    "execution-trace": { "status": "complete", "expected": 1, "collected": 1, "missing": 0, "incomplete": 0 }
  } },
  "errorCodes": [],
  "path": "tasks/test-0-d13a029069ef/attempts/a1/result.json"
}
```

The actual JSONL has one object per line. Open the sibling `files.json`, select entries with `kind` equal to `trajectory`, resolve their paths under `a1/` and verify their `sha256`. No work product was required, so this example has no `work-products` group.

## Metrics and publication

The metric index and category files use format version 1. Iterate `files` and resolve each `path` relative to the metrics directory. Status is `complete`, `partial`, `unavailable`, `disabled` or `not-applicable`. Skip null paths. Per-point states are preserved in `data`.

Each file includes `definitions`, `source` and `data`. Definitions carry an independent version, unit, population, aggregation, sample count and optional direction. Unknown counts are null. Preserve the original units and distributions. Measurement points, requests and device samples have different denominators. Use `efficiency/tokens.json` for selected results and `execution/accounting.json` for total consumption across attempts, including failed and repeated work. Check how many costs are unknown.

Verify `snapshotDigest`, `revision`, file hashes and row count. An interrupted publication leaves an incomplete marker. If metric computation or rendering fails, the index can still be inspected independently. Reopening detects inconsistent files and records diagnostics in `report-recovery.json`. Run `arsi-evaluator report <run-dir>` to rebuild from committed evidence without model access. Explicit resumes retain `reports/initial/` and `reports/resume-N/`, with a pointer in `reports/current.json`. Independent reports live under `points/<id>/`. Historical JSONL paths remain relative to the original run directory.

The [Python reader](../../../scripts/read-results.py) uses only the Python 3.10+ standard library.

```bash
python3 scripts/read-results.py <run-dir>
```

## Evidence and recovery

Read `collection.status` and enumerate `collection.groups`. A group records expected, collected, missing and incomplete counts. A missing group means no such evidence was registered. `cleanup.issues` describes failed or blocked actions. `cleanup.quarantine` locates node-local data outside this publication. Read `accounting.observations` by source, ID, unit and stage. The version 2 accounting metric aggregates all attempts into `data.meters`. See [lifecycle](../../development/resource-lifecycle.en.md).

## Locating failures

`phase` locates the failure in the common workflow. `stage` identifies the domain activity. A verification failure can have `phase: execute` and `stage: verify`. Look up the timings separately in `phaseDurationMs` and `stageDurationMs`, or in `phases` and `stages` under `efficiency/duration`. They overlap and must not be added to compute wall time. `manifest.executorRuntime` identifies the runtime. Private recovery receipts stay on the execution node.

## Step results and preparation time

Each started Harness step registers `steps/<name>/result.json`. Sealed steps remain available if final cleanup is unconfirmed. The attempt inventory lists missing step paths in `files.json.missing`.

On-demand preparation is timed once. Compare `phaseDurationMs.prepare` in `result.json` with `data.phases.prepare` in `metrics/efficiency/duration.json`. Batch preparation stays in the preparation round.
