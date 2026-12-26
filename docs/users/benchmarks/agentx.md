# AgentX Performance Evaluation

Use AgentX to measure the throughput and latency of an inference service as the number of concurrent sessions changes.

> Global service profiling requires `evaluation.profiling.exclusive: true`. Reserve the profiling window for this run and use the same trace directory for all controllers. See [ownership and recovery](../../development/resource-lifecycle.en.md).
>
> English | [中文](./agentx.zh-CN.md)

Use `evaluation.target`, `evaluation.workload`, `evaluation.concurrency` and `evaluation.collect` to select a load and measurement mode. [Inference workload configuration](./inference-workloads.md)

AgentX replays redacted traces, preserving request lengths, prefix reuse, wait times, and subagent dependencies. The replay uses the `agentx` scenario from [agentx-harness 1.0.7](https://inferencex.semianalysis.com/agentx/quickstart).

With `evaluation.concurrency: [1, 8]`, Evaluator first measures one active session tree, then eight in parallel. Subagents can issue additional simultaneous requests. Each point gets a separate result. Check `assessment.status` for measurement validity. There is no reference answer, so results omit `assessment.passed` and `assessment.score`.

![AgentX replay with one and eight concurrent sessions](../imgs/09-flowchart-agentx-performance-v2.png)

## Hardware Selection

Top-level `hardware: npu` (the default) selects existing NPU behavior. With `hardware: gpu`, API replay and `telemetry.vllm` remain available without a GPU on the replay host. `telemetry.ascend` conflicts with GPU selection and is rejected before sampling by `doctor`, dry runs, and execution. GPU hardware metrics are not supported. See [configuration](../config.md#npu-and-gpu-selection) for defaults and resume behavior.

The [GPU service API example](../../../playbook/agentx/agentx-gpu-api.yaml) replays requests without collecting device metrics.

## Preparation and Execution

Prefer `environment: local`. Replay calls APIs from Evaluator's environment without executing real trace tools or creating task images/containers. Run inside toolbox or directly on the host. Users start inference services manually; Evaluator neither starts nor stops them.

Management images include Python/venv/compiler dependencies; first use creates an isolated cached AgentX venv for reuse. Direct local use needs Python 3.11–3.13/venv, selectable via `pythonExecutable` or PYTHON_BIN. Only the venv receives harness installation; no global Python/system packages change. Explicit `environment: docker` prepares independent task containers if required.

Services need streaming OpenAI Chat Completions, `ignore_eos`, and trace output lengths. Default official 062126 256k corpus requires at least 256k context plus headroom. `full` targets approximately1M context. Traces are not truncated for smaller contexts.

Follow [quick start](../quick-start/agentx.md) for installation, model variables, tokenizer, and doctor/dry-run/run commands. This guide defines loads, metrics, and telemetry. `doctor` performs download probes without inference; dry-run may download and lists points.

Choose a configuration for your goal; running all in sequence is unnecessary:

| Goal | Configuration |
| --- | --- |
| Standard windows/concurrency sweep | [agentx-standard.yaml](../../../playbook/agentx/agentx-standard.yaml) |
| Online API, request/replay metrics only | [agentx-model-api.yaml](../../../playbook/agentx/agentx-model-api.yaml), no telemetry |
| Docker standard with automatic host NPU sampling | [agentx-npu-docker.yaml](../../../playbook/agentx/agentx-npu-docker.yaml) |
| Full first 50 traces, potentially long | [agentx-replay.yaml](../../../playbook/agentx/agentx-replay.yaml) |
| Two traces plus vLLM/NPU4 metrics | [agentx-npu-replay.yaml](../../../playbook/agentx/agentx-npu-replay.yaml), two endpoints required |
| local standard with selected host NPUs | [agentx-npu-local.yaml](../../../playbook/agentx/agentx-npu-local.yaml), toolbox/direct host, explicitly list each card |

### Model Variables for Local Services and Online APIs

| Variable | Self-hosted inference | Online API |
| --- | --- | --- |
| `MODEL_NAME` | `/v1/models` ID, including startup aliases | Provider model ID |
| `MODEL_ENDPOINT` | OpenAI-compatible base such as `http://127.0.0.1:8000/v1` | Provider base such as `https://api.example.com/v1`, not web chat |
| `MODEL_API_KEY` | Service key; `EMPTY` if unauthenticated | Valid provider key |

See [quick-start configurations](../quick-start/agentx.md#2-configure-yaml-and-model-variables) for exports. Start self-hosted inference manually; enable telemetry only with monitoring access. NPU sampling reads specified hardware on Evaluator's host, not remote model machines.

Use [online YAML](../../../playbook/agentx/agentx-model-api.yaml) without telemetry. It measures client request/replay behavior, **not server engine or GPU/NPU metrics**, and substitutes no local hardware data. OpenAI compatibility alone does not establish streaming/ignore_eos/context/output compatibility.

`MODEL_ENDPOINT` accepts an origin, `/v1` base, or full `/chat/completions` URL. Model aliases/provider IDs may differ from `tokenizer` repositories. Specify a matching HF `org/repo` or tokenizer-only directory; Docker uploads it. Old `AGENTX_TOKENIZER` is simply variable interpolation for that field. Omitted `tokenizer` or `${MODEL_NAME}` uses model ID, valid only when it also names a `tokenizer` repository.

Initial downloads include traces, tokenizers, and Python dependencies, adding wall time beyond measurement. `HF_ENDPOINT` follows [data settings](../config.md); `HF_TOKEN` supports restricted tokenizers; `PIP_INDEX_URL` selects Python mirrors.

Traces are public; existing examples need no extra HF_TOKEN. For explicit data credentials set `benchmark.config.hfToken: ${HF_TOKEN}`, including SDK `env`; omission uses process HF_TOKEN. Old hfTokenEnv is rejected. Prepare tokenizers with inference services and supply existing local-directory fields, without extra tokenizer authentication options.

## Concurrency and Configuration

```yaml
protocol: infer-engine
benchmark:
  name: agentx
  config:
    variant: 256k
evaluation:
  target:
    service:
      model: ${MODEL_NAME}
      base_url: ${MODEL_ENDPOINT}
      api_key: ${MODEL_API_KEY}
    load:
      tokenizer: ${MODEL_NAME}
      agentx:
        trustRemoteCode: false
  workload:
    type: time-window
  concurrency:
    - 1
    - 4
    - 8
```

Each concurrency point runs separately. `evaluation.concurrency` controls parallel session trees. `evaluation.workload.traces` selects the number of complete replay sessions.

For a local `traces.jsonl`, Evaluator scopes the replay cache by the SHA-256 of the file contents. Replacing the file at the same path makes Harness prepare the new data. Identical contents and Harness preprocessing settings can reuse the cache without editing the YAML or clearing the cache.

With `evaluation.workload.type: time-window`, each point runs for 3,600 seconds by default. Set `evaluation.workload.durationSeconds` to a positive integer to change it. The example below measures each point for 60 seconds and uses the `vllm-tp2` target defined in [targets.yaml](./inference-workloads.md).

```yaml
protocol: infer-engine
benchmark:
  name: agentx
evaluation:
  target: vllm-tp2
  workload:
    type: time-window
    durationSeconds: 60
  concurrency:
    - 1
    - 4
    - 8
```

Seed remains 42 with the 0.25–0.75 starting window, official warmup, and original waits. Non3600 durations pass `--unsafe-override`, preserve upstream validity, and locally mark `comparable: false` with custom_duration. They are not comparable formal one-hour scores.

The 60-second window set by `durationSeconds` covers only the measurement period. It excludes preparation, warmup, and teardown. Default task budget is 10800 seconds and need not change for 60. Total must be at least `durationSeconds + 3900`; increase `run.timeoutSeconds` for longer windows. Insufficient budgets fail before execution.

`replay` completes the first N traces, requiring explicit evaluation.workload.traces. The example uses first 50 sessions, tree concurrency 8, and starts at request0, finishing all main/subagent requests. It retains official reconstruction/dependencies/waits, disables extra single-token warmup, and profiles every request. Startup/drain make it incomparable to one-hour standard. `durationSeconds` defaults 86400 as a safety cap; task budget 172800. Early caps, missing/duplicate/cancelled requests fail points with partial artifacts; a new run remeasures the point. Concurrency cannot exceed selected sessions.

Replay safety caps permit early completion of finite requests. Source-request coordinate coverage replaces standard fixed-window duration coverage. Harness still exports actual windows/metrics. Replay remains incomparable; standard retains official time-window checks.

Few traces may still take hours due to dozens of main requests, branches, and original waits. Harness1.0.7 skips some waits only during global idleness, not per-request delays. Two traces with600-second caps can fail despite successful requests if source dispatch is incomplete. Inspect `harness.log` `timeout_triggered`, branch counts, replay-coverage.json. Distinguish safety deadlines from request/branch bugs; increase budgets while retaining original loads rather than deleting waits/branches.

Set `tokenizerRevision`, `requestTimeoutSeconds`, `trustRemoteCode` and `networkLatency` under `evaluation.target.load.agentx`. Evaluator records the resolved tokenizer revision and digest. `trustRemoteCode` defaults to `false`. Traces determine output lengths. AgentX runs one measurement per point with local scheduling and a local or Docker environment. No solver or verifier is needed.

### Network Latency Calibration

Add `networkLatency` under `evaluation.target.load.agentx` for official harness RTT calibration. Omission disables it without changing raw metrics/load. local/Docker support probes from the harness environment to the actual endpoint. doctor/dry-run never probe.

Automatic TCP handshake RTT:

```yaml
protocol: infer-engine
benchmark:
  name: agentx
evaluation:
  target:
    service:
      model: "${MODEL_NAME}"
      base_url: "${MODEL_ENDPOINT}"
      api_key: "${MODEL_API_KEY}"
    load:
      agentx:
        networkLatency:
          mode: automatic
          pingIntervalSeconds: 1
  workload:
    type: time-window
```

For known mean RTT, use manual milliseconds:

```yaml
networkLatency: # Under evaluation.target.load.agentx
  mode: manual
  meanMs: 5
```

`meanMs` must be finite/nonnegative. Manual mode performs no TCP probes and disallows `pingIntervalSeconds`; automatic disallows meanMs. Unknown or mixed-mode fields fail before execution.

For runs without service collections, results appear in `metrics/service/requests.json` and the point’s `performance/agentx-summary.json`. Reports show mode, deducted mean RTT, total/success/failed probes, and raw/adjusted TTFT, TTFO, request latency (mean/P50/P95/P99). Adjusted distributions come directly from official `network_adjusted_*` exports, without recomputation. ITL/throughput/existing comparisons retain raw metrics.

`complete` means usable RTT and adjusted metrics. Failed/missing probes or missing adjusted metrics yield `partial` with data/warnings retained; no usable RTT/adjusted values yields unavailable. Missing values show `—`, never0. Calibration absence does not replace request success/failure. Pinned harness manual `meanMs: 0` may export no adjusted metrics; report `unavailable` while retaining raw values.

Automatic mode saves individual probes in `performance/outputs/profile_export_network_latency.jsonl`. Manual mode uses the configured RTT. Offline reports read the saved calibration.

Mean TCP RTT estimates network round trips only, not every proxy/transport/client overhead, nor actual throughput/session impacts. See [official calibration definitions](https://github.com/SemiAnalysisAI/agentx-harness/blob/master/docs/metrics-reference.md#network-latency-calibration-metrics).

## Reading and rebuilding results

Open `<run_id>/report.md` to compare concurrency points. Scripts can read `metrics/index.json` for overall coverage and category paths relative to the index. Measurement files record per-point coverage in `data.points`. Its evidence paths are relative to the run root. A requested metric with no samples records a reason. Disabled metrics have an index entry only.

| Metric directory | Files |
| --- | --- |
| `metrics/service/` | `requests.json` for formal request latency percentiles, throughput, counts and warmup statistics |
| `metrics/engine/` | `engine.json` for KV cache, running and waiting requests |
| `metrics/resource/` | `host.json`, `npu.json` for service-node and device resources |
| `metrics/execution/` | `operators.json`, `runtime.json` for operators, shapes, dispatch and memory copies |
| `metrics/hardware/` | `hbm.json`, `pmu.json`, `cache.json` for bandwidth, pipeline and cache counters |
| `metrics/parallelism/` | `communication.json`, `timeline.json` for inter-rank communication and compute overlap |

Each measurement point has its own directory, for example `measurements/c1/attempts/<attemptId>/`. Open `result.json` for execution (`executionStatus`), validity (`assessment.status`), cleanup (`cleanupStatus`) and measurements (`result.payload.measurement`). Open `files.json` for checksums and missing files. Read Harness exports and coverage under `performance/outputs/` or `profiling/outputs/`. Diagnostic warmup is in `profiling/outputs/warmup/`. Each pass has an `agent/` directory for its session and trajectory.

The Harness exports separate warmup and measurement windows. Percentiles apply to one concurrency point, throughput uses the Harness measurement time, and token usage sums the fields available in both windows.

Run the YAML again to repeat the measurement. AgentX connects to a live service and does not support `--resume` or `retry`. To rebuild the report and category files offline, keep the complete [run directory](../reference/results.md) in the current format and run `arsi-evaluator report <run-dir>`.

## vLLM and Ascend NPU Metrics

`evaluation.target.service.telemetry` separately enables vLLM/Ascend. Omission measures sessions only without monitoring probes/device tools. Harness collects Prometheus and aggregates profiling/warmup; Evaluator saves/displays each source.

Monitoring applies to self-hosted services with access. Online APIs omit telemetry and cannot provide server engine/hardware metrics; model responses are not Prometheus endpoints.

On the same NPU server with `environment: local`, automatic host sampling needs no prestarted ascend_metrics.py. Toolbox uses its host channel; direct hosts start Python children without toolbox. Configure `evaluation.target.service`:

```yaml
telemetry:
  vllm:
    endpoint: http://127.0.0.1:8000/metrics
  ascend:
    mode: local
    devices:
      - deviceId: 0
      - deviceId: 1
```

Use actual inference `npu-smi` IDs, not other devices. Without `chipId`, `npu-smi info -m` discovers compute chips excluding MCU. To select chip 0 on device 0, set both `deviceId` and `chipId` to `0` in the same list entry. Lists must be nonempty/unique. Physical IDs may differ from logical model IDs.

Each point creates an ephemeral loopback endpoint before harness startup, covering warmup/profiling, and closes sampling/ports on completion/failure/timeout/cancellation. Host needs Python 3.9+ and `npu-smi` in PATH. Chip queries are separate, bounded, read-only. Card failures preserve other cards/session data with per-card diagnostics, not zero substitution.

toolbox/run.sh prepares token-authenticated host control, querying only when `run` selects cards. local/Docker prefer it; without one only direct-host standard-library Python children are allowed. Missing container channels fail `doctor` and mark sampling unavailable at runtime rather than querying inside. `doctor` checks channels/programs without devices; dry-run starts no sampling. Toolbox maps no NPU and needs no npu-smi installation.

With `environment: docker`, the harness uses task containers while sampling remains on Docker hosts. Explicit host networking reaches model/loopback metrics. Task containers also map no NPUs. Samplers expose no model startup/arbitrary shell interface.

Host sampling allows only `npu-smi info -m` and selected device/chip info -t usages|memory|power|temp. It never runs set, changes device-share, installs packages, edits system files, or maps devices. Control/diagnostics stay in the workspace. See [Docker example](../../../playbook/agentx/agentx-npu-docker.yaml); no manual sampler, extra container, or SSH worker is needed.

Use [local Ascend standard](../../../playbook/agentx/agentx-npu-local.yaml). Start vLLM, set model variables, matching tokenizer, vllm.endpoint/device IDs, then doctor/dry-run/run. First two start no device sampling. InfraAgent can `run` the same CLI through existing SSH workers, adding sampling YAML without separate services/ports.

Existing external samplers retain `endpoint` configuration, mutually exclusive with mode:local/devices. Evaluator scrapes without starting/stopping them:

```yaml
protocol: infer-engine
benchmark:
  name: agentx
evaluation:
  target:
    service:
      model: ${MODEL_NAME}
      base_url: ${MODEL_ENDPOINT}
      api_key: ${MODEL_API_KEY}
      telemetry:
        vllm:
          endpoint: http://127.0.0.1:18094/metrics
        ascend:
          endpoint: http://127.0.0.1:18095/metrics
          deviceId: 4
          chipId: 0
    load:
      tokenizer: ${AGENTX_TOKENIZER}
      agentx:
        requestTimeoutSeconds: 1800
  workload:
    type: replay
    traces: 2
  concurrency: [ 1 ]
```

Use [two Ascend traces](../../../playbook/agentx/agentx-npu-replay.yaml) with `VLLM_METRICS_ENDPOINT` and ASCEND_METRICS_ENDPOINT. Both must be full reachable HTTP(S) metrics URLs without username/password/query/authentication values. Docker localhost is container-local; arrange access explicitly.

Harness strips trailing slashes and appends `/metrics` when absent. Both sources may share an address while filtering metric/model/device labels separately.

vLLM uses `/metrics` for KV cache, running/waiting requests, preemptions, prefix queries/hits, and input/output tokens, matched explicitly by version. Counters show window deltas/rates rather than lifetime totals. Adjacent deltas accumulate in sample order, retaining restart resets. Model labels/endpoints/profiling/warmup are separate; the first in-window sample uses the previous sample as baseline.

Raw upstream JSON/JSONL remains intact. Reports use ordered counters; rates divide by last in-window timestamp minus baseline, blank if nonpositive. Excluded boundary samples can make counter totals differ from request tokens; counts lost between scrapes cannot be restored. Request counts never substitute for device counters.

Host samplers use existing Python 3/driver `npu-smi` without extra packages.

Optional SSH/remote Python workers may start host samplers, inject dynamic `ascend.endpoint`, and stop after CLI completion/failure/cancellation. Only standard-library Python/read-only npu-smi is needed, without installs/set. Management containers dispatch; task containers run AgentX. Neither maps NPUs; only inference containers do.

This older deployment is optional and unnecessary for ordinary CLI use. Endpoints must be task-reachable: host networking reaches host loopback; others need explicit addresses. To manage sampling independently, start:

```bash
python3 dist/runtimes/agentx/assets/ascend_metrics.py \
  --device-id 4 --chip-id 0 --host 127.0.0.1 --port 18095
```

The script queries usages/memory/power/temp with fixed -i4 -c0. Target interval 1 second runs four queries serially, so actual cadence depends on duration; command timeout 2 seconds by default. Adjust --interval/--command-timeout. To keep snapshots valid during queries, the script sets `TTL = max(3 × interval, 4 × timeout + interval)`. The default is 9 seconds. Failures/expired snapshots return 503 and recover after successful sampling without zeros. SIGTERM/SIGINT stops HTTP/sampling threads; active queries wait at most their timeout.

Hardware reports show NPU/AI Core utilization, HBM use/capacity/bandwidth, power/temperature per device/chip, without merging chip utilization into card utilization. HBM keeps npu-smi MB; exact used memory is not inferred from rounded percentages. Only manually started inference containers map cards. Use physical host IDs, not assumed container logical IDs.

Bind remote samplers to loopback and access through SSH forwarding, for example:

```bash
ssh -N -L 18094:127.0.0.1:18094 -L 18095:127.0.0.1:18095 user@server
```

SSH authentication belongs to deployment, not YAML. Models need full trace context/output; even small262144-context models require real single-card validation. Service startup, model install, and preflight are excluded from request metrics.

`agentx-summary.json` stores source status, labeled series, missing metrics, profiling/warmup windows, and sample counts. Counts mean distinct in-window upstream JSONL snapshots, not HTTP scrapes. Aggregation may extend to final sampling; reports show actual bounds. Raw server_metrics_export.json/.jsonl is saved with the corresponding pass. Temporary scrape failures wait for the next harness cycle without aborting requests or discarding monitoring. Missing data/required metrics remain explicit. Offline reports access no devices/endpoints.

Results require telemetry v2 with multiple devices/chips and empty endpoints after discovery failure. `local-telemetry.json` saves devices/chips/dynamic endpoints/errors. `complete` means required statistics exist, not every scrape succeeded; `partial` means missing data/metrics; `unavailable` means no usable statistics. Available-source diagnostics appear in optional warnings/reports. Monitoring status does not change `submission_valid` or request comparability.

Adapters store cumulative upstream collection errors as `evaluator_collection_error_count` in raw exports and optional `telemetry.collectionErrors` in summaries. This endpoint-total count appears once, is not assigned per source, and does not automatically mark all sources partial. An omitted count is unknown.

## Switching between performance and service diagnostics

Set `evaluation.collect` in the [tuning playbook](../../../playbook/agentx/agentx-service-profiling.yaml). Once the service, tokenizer and shared directory are configured, this field selects the run.

| Mode | Work at each concurrency | Results |
| --- | --- | --- |
| `performance` | Run the formal load with the service profiler idle | Request and token throughput, TTFT, per-request TPOT, ITL, latency, KV cache and queue samples |
| `profiling` | Warm up with one tree, then profile one bounded replay | Diagnostic evidence and paths to raw exports |
| `all` | Run the formal pass and then the diagnostic pass for each concurrency point. | One report pairs both passes. Successful formal results survive diagnostic failures. |

```bash
arsi-evaluator run playbook/agentx/agentx-service-profiling.yaml
```

The example replays the same eight trees at concurrency 1 and 8 in both passes. Omitting `evaluation.profiling.traces` selects one complete tree per lane for diagnostics. A tree can send multiple requests. Standard workloads keep native warmup and timing for the formal pass. TPOT uses (request latency − TTFT) / (output tokens − 1) for successful formal requests with at least two output tokens.

The formal pass scrapes the service's `/metrics` every second. Raw JSONL preserves the native measurement window. The default vLLM samples cover KV cache occupancy and running and waiting requests. Override the names with `engineMetrics`. Each label set has gauge mean, peak and sample count, or a counter delta. Missing samples and counter resets yield partial evidence. Existing experiments without the selector retain their original pass selection and sampling.

| `evaluation.profiling.preset` | Setup and evidence |
| --- | --- |
| `full` (default with an explicit collect) | Collect all available categories during one diagnostic replay. On the inference node, configure the loopback service endpoint and physical `devices` to collect node resources and msprof HBM and L2 alongside the service profiler. |
| `timeline` | Enable the vLLM Ascend torch profiler. Set `torch_profiler_dir` in the service's `--profiler-config` and YAML `traceDirectory` to the same shared path. Evaluator calls `/start_profile` and `/stop_profile` and reads newly created ranks. With `engine: sglang` the service receives a per-window output directory. |
| `compute` | Run on the serving host with a loopback inference endpoint, CANN's `msprof` and `npu-smi` on PATH, and explicit physical `devices`. PipeUtilization reports available Cube, Vector and MTE counters. |
| `bandwidth`, `cache` | The same setup captures on-chip memory bandwidth or L2 Cache statistics. Available fields depend on the device and CANN. Each diagnostic selects one preset. If CANN only exports hits and reallocations on misses, the report preserves those counts and labels the derived fraction as hits / (hits + miss allocations). |

Full diagnostics use the same service profiler configuration as timeline. Enable `torch_profiler_record_shapes` and `torch_profiler_with_memory` on vLLM Ascend to capture shapes and framework allocation records. A sharded service exercising collectives can also export HCCL evidence. The report and metrics JSON record coverage, sources and missing evidence by category.

| Optimization question | Evidence |
| --- | --- |
| Is the host keeping up? | CPU busy and I/O wait, total and available RAM, per-block-device I/O counts, bytes and busy time, and network interface counters. The sampler sees its own namespaces. Disks and partitions are listed individually. |
| How much NPU memory does the workload use? | Physical chip utilization, HBM capacity and occupancy, plus framework allocated, reserved and active memory by rank and component. |
| Where does execution time go? | Operators and shapes, Runtime, copies, device intervals and per-kernel Cube, Vector and MTE statistics in native column units. |
| Is memory traffic limiting execution? | Read and write bandwidth per HBM channel from the rank database (B/s converted to decimal MB/s) or the msprof export, plus available L2 events. |
| How much communication is exposed? | HCCL times, compute overlap and per-link transport, transferred size, duration and bandwidth by rank. |

Each point's `profiling/trace/` retains new API process traces and each rank's native exports, profiler databases, metadata and raw inputs for offline reanalysis. Each `evaluator-artifacts.json` lists paths and sizes relative to its rank. Inspect `ASCEND_PROFILER_OUTPUT/communication.json` for individual HCCL calls and `communication_matrix.json` for links. Storage grows with the number of ranks and profile duration. PMU windows include replay-client setup and drain.

Set the template's `devices: [0, 1]` to the physical devices used by the local service. For a remote inference endpoint, omit local devices and configure the shared trace directory and serving node's `nodeMetrics` exporter. Disk and network counters include the delta and the rate over their observed sample interval.

Timeline evidence includes per-rank operators and input shapes when exported, runtime APIs, copies, and HCCL durations. Compute/communication overlap is the intersection of merged device intervals in the same clock domain. Missing intervals remain unavailable. The report identifies the rank with the largest exposed communication duration when both types of events exist. Host-only exports are marked `host-only`. The coordinator requires Python 3.11–3.13. For raw ranks requiring offline analysis, `evaluation.target.service.analysisPython` may select an interpreter with matching torch_npu.

With a local loopback service endpoint, setting `evaluation.target.service.devices: [1]` also records CPU busy percentage, available host memory, interface byte counters, and utilization and HBM occupancy for the selected physical NPU during diagnostics. Network counters are scoped to the sampler's network namespace. For a containerized service, `evaluation.target.service.samplerPython` may point to a Python launcher inside its container. Forward stdin and mount both the AgentX scripts and result directories at identical paths.

For the diagnostic pass, merge the following fields into the serving node's settings. These are example node_exporter names. For NPU memory and utilization, choose names actually exposed by the device exporter. Evidence retains labels, source URL and timestamps.

```yaml
evaluation:
  target:
    service:
      traceDirectory: /data/shared/agentx-traces
      nodeMetrics:
        endpoint: http://inference-node:9100/metrics
        names: [node_cpu_seconds_total, node_memory_MemAvailable_bytes, node_network_receive_bytes_total]
```

With `concurrency: [1, 8]` and `collect: all`, each point runs its formal pass followed by its diagnostic pass. Inspect `measurements/c1/attempts/<attemptId>/performance/` and `measurements/c8/attempts/<attemptId>/performance/` for formal evidence and the corresponding `profiling/trace/` directories for native rank exports. A failed diagnostic retains the verified formal measurement for comparison. Single-pass runs create only the selected pass. Each point's `run.timeoutSeconds` covers measurement and trace export. The shared mount retains the original service traces.

With `collect: all`, both passes must finish and pass their checks for the point to be valid. Missing mandatory files, an unfinished trajectory or a failed archive during the performance pass prevent profiling from starting. See [result files](../reference/results.md#interpret-an-attempt) to distinguish the overall assessment from the data saved for each pass.

[User guide](../README.md) · [Quick start](../quick-start.md)

[Artifact specification](../reference/artifacts.md)
