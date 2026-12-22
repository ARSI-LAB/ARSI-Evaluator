# SWE-bench Pro Public V2

English | [简体中文](swebench-pro.zh-CN.md)

Select `swebench-pro` version `"2.0"` for the [642 public tasks](https://github.com/scaleapi/SWE-bench_Pro-os/tree/66f92766bba642462d4bbe5479e83f91f9211862/v2). The profile pins the archive revision and SHA-256. Directory names are unit IDs. Use `swebench` for Verified.

## Run a sample

Use Docker with Linux containers, GHCR pull access and room for per-task images. Set `MODEL_NAME`, `MODEL_ENDPOINT` and `MODEL_API_KEY` in the environment. The model endpoint must be reachable from Docker.

For the [DSH example](../../../playbook/swebench-pro/dsh.yaml), set `DSH_RESOURCES` to the absolute path of your resource directory containing `plugins/`. Choose a workflow that leaves changes uncommitted. The [DeepSWE example plugin](../../../playbook/resources/dsh-deepswe/README.md) asks the agent to commit, which can leave an empty patch here.

```bash
arsi-evaluator run playbook/swebench-pro/simpleagent.yaml --dry-run
arsi-evaluator warmup playbook/swebench-pro/simpleagent.yaml
arsi-evaluator run playbook/swebench-pro/simpleagent.yaml
```

Both [SimpleAgent](../../../playbook/swebench-pro/simpleagent.yaml) and DSH examples set `run.maxUnits` to one. Remove the limit for larger runs. Add `--unit-ids-file ids.json` to select specific IDs. Without either restriction a normal run selects all 642 tasks.

```json
{"unitIds":["instance_navidrome__navidrome-56303cde23a4122d2447cbb266f942601a78d7e4"]}
```

For proxied downloads append `--network network.yaml` to warmup and run. Configure `docker.pull.method: registry-client` with the `nodejs` backend and a host proxy as described in [image downloads](../image-downloads.md). Native pulls use the Docker daemon proxy. During solving, only model API traffic is allowed. Web search, web fetch and external Git downloads are disabled. Restricted Hermes runs require the pinned runtime and metadata-only plugins with terminal and file tools.

## Read the scores

The agent gets 3000 seconds. After the agent stops, including on a solve timeout, Evaluator captures a diff against the current HEAD before uploading tests. It includes unignored new files. Changes already committed to HEAD alone produce an empty patch.

Leave intended changes in the working tree. If the agent commits or switches branches, `PATCH_HEAD_CHANGED` flags the attempt. Compare `heads.beforeSolve` with `heads.atCapture` in `verifier/replay.json`. The report marks empty patches after a HEAD change separately. If the agent commits part of the solution, only the remaining diff reaches clean verification. Older runs may lack these diagnostics.

`PATCH_BINARY_DIFF` means Git recorded a binary change without its contents. Clean replay cannot reconstruct those bytes. Scoring is unchanged. Check `application`, `applyCode` and the replay score together.

The first verifier runs in the original container and saves diagnostics in `initial/`. A fresh task container then receives only `artifacts/model.patch`. The [upstream replay order](https://github.com/scaleapi/SWE-bench_Pro-os/blob/66f92766bba642462d4bbe5479e83f91f9211862/v2/tooling/patch_replay.py) is normal Git apply, three-way apply, then fuzzy patching. Empty patches test the base code. Tests also run after an apply failure. Inspect `verifier/replay.json` and `verifier/apply.log`. Only the fresh binary reward determines the outcome. A missing replay reward leaves the trial ungraded.

For SDK and ARSI integrations, optimize **`patch-score.replayScore`**. In `metrics/quality/patch-score.json` the field is `data.replayScore`. Both this mean and the diagnostic `initialScore` use attempted units as the denominator. Missing grades contribute zero. Pending units are excluded. With 100 selected, 90 attempted, 80 graded and 40 passing, the official mean is 40/90 (44.44%). The generic `success-rate` can differ because it excludes invalid evaluations and counts pending units in the denominator.

Compare identical selections and check coverage first. A fully graded run has `verified == selected`, `pending == 0` and `ungraded == 0`. Inspect `initialCount`, `differences`, `applyFailures`, `changedHeads` and `emptyAfterHeadChange` for causes of disagreement. A one-task sample cannot establish the full Public V2 score.

## Replay saved patches

Keep the source publication unchanged while a replay may need to resume. Rebuilding an older report writes a new `results.jsonl` with evidence digests. An existing replay pins the earlier index digest and will stop with `SOURCE_CHANGED`. Rebuild on a copy if the original replay must remain resumable.

Set `SOURCE_RUN` to a published normal run with its manifest, publication, results index and task evidence. Relative paths resolve from the YAML directory. Use the local scheduler and Docker. No service, credential or solver is needed.

```bash
arsi-evaluator run playbook/swebench-pro/replay.yaml
arsi-evaluator run playbook/swebench-pro/replay.yaml --unit-ids-file ids.json
```

The [replay example](../../../playbook/swebench-pro/replay.yaml) sets `protocol: patch-replay` and `evaluation.sourceRun`. It selects the current published attempt for each source unit or a specified subset. A separate run records the source identity, patch digest and new grade. The initial grade comes from the source run. Keep the original directory intact. Missing evidence, digest mismatches and incompatible datasets are errors. See [results](../reference/results.md) for offline reports.

Copy an entire run together. Each newly published attempt in `results.jsonl` has an `evidenceSha256` for the validated `result.json` and `files.json` pair. Replay checks the original verdict against the patch and any initial score evidence. Older publications can be replayed when the original verdict identifies the patch. An interrupted attempt without a verdict requires the published evidence digest and a single intact patch. If these checks fail, restore the original files from the same attempt.
