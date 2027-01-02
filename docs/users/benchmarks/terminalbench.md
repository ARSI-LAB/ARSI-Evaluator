# Terminal-Bench Evaluation

> English | [中文](./terminalbench.zh-CN.md)

Select the built-in profile with `benchmark.name: terminalbench`. The default version is `2.0`; choose `version: "4.0"` or `"4.0.0"` for the 4.0 package.

[Benchmarks](README.md) · [4.0 quick start](../quick-start/terminalbench.md)

## Versions and Configurations

| Version | Configuration and requirements |
| --- | --- |
| 2.0 | [SimpleAgent example](../../../playbook/terminalbench/terminalbench-simpleagent.yaml), Docker and task verifiers |
| 2.1 | [Docker example](../../../playbook/terminalbench/terminalbench-2.1-services.yaml), upstream revision `d49e28f`, 89 source tasks, solver and verifier time limits from each task's `task.toml` |
| 4.0 | [Full example](../../../playbook/terminalbench/terminalbench-4.0.yaml), official v4.0.0 prebuilt archive, pinned SHA-256, amd64 task images |

The 4.0 source contains 66 tasks at the pinned commit; this does not mean all have been executed or passed. Limit the first run to two tasks using the quick start. Default agent budget is 28800 seconds per task; the outer task budget is 86400 seconds. See the [profile](../../../src/domains/harness/benchmarks/profiles/terminalbench.yaml) for defaults.

## Environments and Support

Use task-declared images first; build Dockerfiles only when no image is declared. Compose service groups start as specified. Unimplemented capabilities such as GPUs are marked unsupported; insufficient resources produce `ENV_RESOURCE_REQUIREMENTS_UNMET`. Removing failing source tasks does not produce full-dataset results.

ARM64 nodes need QEMU/binfmt for amd64 images; see [Docker platforms](../deployment/docker-platform.md). See [Harbor](harbor.md#execution-and-verification-boundaries) for image selection, networking, and artifact delivery, and [preparation](../concurrency.md) for budgets/concurrency.

Terminal-Bench uses `harness`. Each task's tests produce its reward. In the [attempt result](../reference/results.md), check `assessment.status` before reading `assessment.score`. For a zero, inspect logs under `verifier/` to confirm the tests ran. Start a new run after changing version or source.

## Docker verification modes

The [2.1 example](../../../playbook/terminalbench/terminalbench-2.1-services.yaml) selects DSH. Substitute a configured solver as needed. Use the same experiment, unit selection and `--network` for `warmup` and `run`. The experiment controls the version, exclusions and repetitions.

The task's `[verifier].environment_mode` selects the lifecycle. Shared runs the verifier in the solver container, preserving background services, loopback ports, process visibility and workspace on a normal transition. Separate starts an independent verifier container and transfers declared files according to the task protocol. Remove `environment.config.serviceHandoff` from older experiments. Host mount and process projection settings are no longer needed.

Use Shared for trusted tasks. Managed solver handles and authentication leases close first. The evaluator checks visible processes for private variables and switches networks and users before uploading private tests and their dependencies. Process permissions limit inspection. Once uploaded, tests and logs are accessible to privileged processes in that container. Choose tasks supporting Separate when strong isolation is required. Token accounting and traces retain the solver's collection rules.

Solver timeout terminates the current process group. If a forced container stop is required, subsequent verification can recover only the workspace. Check `restartedAfterAbort` in the environment record. An unconfirmed transition reports `ENV_SERVICE_STATE_LOST`. Multi-step tasks still stop residual processes and clear private tests and step logs before returning to solve. Background services may not persist between steps.

## Shell verifier readiness and scores

The verifier clears old rewards and test reports before execution. Cleanup failure stops verification. It invokes the executable `/tests/test.sh` directly to preserve its interpreter and flags. JSON takes precedence when both reward formats exist. Check `verdict.details.evidence.report.phases` for CTRF failure counts by setup, call, teardown and unknown phase. The `reviewReasons` field explains review flags. Phase hints do not change native scores.

Use full unit IDs to declare verifier-owned assets in `evaluation.verifier`. Replace the illustrative values below.

```yaml
evaluation:
  verifier:
    name: harbor-shell
    config:
      plans:
        - unitIds: [example/service]
          requireCtrf: true
          assets:
            - name: wheels
              kind: dependency
              source: https://example.org/releases/wheels
              revision: release-1
              cache: ./private/wheels
              requiredFiles: [example-1.0-py3-none-any.whl]
              sha256: "<64 lowercase hex digits>"
          env:
            PIP_FIND_LINKS: wheels
```

For local directories, `requiredFiles` accepts 1 to 128 distinct relative file paths. Warmup checks that regular files exist. After staging, the verifier checks readability as the actual verification user. Exclude links, directories and absolute host paths. Omit this field for single-file downloads.

- `cache` points to a trusted worker file or tree relative to the configuration directory. A missing single file with `download: true` is fetched through the configured network during materialization and published after verification. Use HTTPS without credentials, a query or a fragment. Keep caches stable throughout the run. Start a new run when changing the source, revision or digest.
- Hash files directly with SHA-256. Walk trees depth-first using JavaScript's default sort per directory. Hash the concatenated UTF-8 lines, each a compact JSON array `[relative POSIX path, file SHA-256]` followed by LF. Empty trees, hard links, symbolic links and special files are rejected. The digest checks content. Operators verify publisher identity and prepare trees such as a pinned bare repository with gitconfig or a dataset cache for the exact library version and shard.
- Private delivery uses `/tests/.verifier-cache/<name>`. The supported path variables are `GIT_CONFIG_GLOBAL`, `PIP_FIND_LINKS`, `UV_CACHE_DIR` and `HF_HOME`. Start the path with an asset name. The flags `HF_HUB_OFFLINE` and `HF_DATASETS_OFFLINE` accept the string `"1"`. Task environment values take precedence. Warmup checks declared resources and images only. Check dynamic downloads, builds and fixture loading with the actual tools in an isolated task image.
- Enable `requireCtrf` only when the official contract requires CTRF. Missing, unreadable, oversized (over 1 MiB), empty, inconsistent or unexecuted reports preserve the raw reward and logs but leave the assessment unavailable. Without the requirement, missing reports flag the result for review. Log keywords alone never invalidate numeric rewards. Check `verdict.details.evidence.validity` and `assessment`. Failed assertions retain zero. Existing timeout policies still apply.
- See `data.verification` in `metrics/quality/harbor-score.json` for raw zeros, infrastructure failures, review IDs and eligible retry IDs by cause. Valid zeros and scored review cases count in the denominator. Existing rules exclude invalid evaluations and track pending units. Select IDs from `retryByCause` and repeat `--unit-id` in `retry --run <directory> --unit-id <ID>`. Cleanup must be confirmed. A new attempt preserves the first. Use `report <directory>` to rebuild from saved facts without inferring additional evidence for older runs.

Some tools index unpacked directories using links. For a single local tree, declare relative mappings such as `links: { "index/item": "objects/item" }`. Both `index` and `objects/item` must be existing directories. The entry `index/item` must be absent. Warmup checks the paths. Only the verifier creates links using `ln -sT`. The link layout is fingerprinted separately. Host links, absolute paths, parent traversal, link chains and replacing existing files are disallowed.
