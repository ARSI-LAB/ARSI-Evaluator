# Load testing an inference service

[中文](./inference-workloads.zh-CN.md)

AgentX, AISBench and recommendation workloads share the `infer-engine` protocol. Define the service and load host in `targets.yaml` as shown below. In the experiment, select the target with `evaluation.target`, requests with `evaluation.workload` and concurrency points with `evaluation.concurrency`. Use `evaluation.collect` to select what to measure at each point.

Omit top-level `services`, `benchmark.scenario` and scheduler concurrency. Control the size with `requests` or `traces`. Task selection fields such as `run.maxUnits`, `run.unitIds`, `run.offset` and `run.sampling` are rejected.

This example sends the first 100 TextVQA inputs at concurrency 1 and again at 8. AISBench measures throughput and latency at each point.

~~~yaml
protocol: infer-engine
benchmark:
  name: aisbench
evaluation:
  target: vllm-tp2
  workload:
    type: dataset
    dataset: textvqa_gen_base64
    requests: 100
  concurrency:
  - 1
  - 8
  collect: all
~~~

For AgentX, use the following experiment with the same `vllm-tp2` target. The target below includes both `load.agentx` and `load.aisbench`.

~~~yaml
benchmark:
  name: agentx
evaluation:
  target: vllm-tp2
  workload:
    type: replay
    traces: 8
  concurrency: [1, 8]
  collect: all
~~~

Each point replays the first eight complete sessions. A session can produce multiple model requests.

## Configure the machines

Place `targets.yaml` beside the experiment, or point `EVALUATOR_TARGETS` at a shared file. Relative paths resolve against the experiment directory. Service credentials come from environment variables. For an inline target, put `service` and `load` under `evaluation.target` in the experiment.

~~~yaml
targets:
  vllm-tp2:
    service:
      model: my-vision-model
      base_url: http://model-server:8000/v1
      api_key: ${MODEL_API_KEY}
      ssh: inference-host
      engine: vllm
      traceDirectory: /data/vllm-traces
      devices:
      - 0
      - 1
    load:
      ssh: load-host
      tokenizer: /models/my-vision-model
      agentx:
        pythonExecutable: /opt/python/bin/python3.12
      aisbench:
        pythonExecutable: /opt/aisbench/bin/python
        workingDirectory: /opt/benchmark
        version: 3.1.0
      data:
        mmmuParquetDir: /data/MMMU
~~~

Install the specified AISBench version in the selected load-host Python environment. AgentX uses the evaluator environment by default. Its optional `evaluation.target.load.ssh` selects an SSH host with Python 3.11–3.13 on which evaluator caches the pinned Harness. SSH aliases must support non-interactive login, verified host keys and file transfer.

Dataset and tokenizer paths refer to the load host. AgentX’s optional Harness telemetry endpoints belong in `evaluation.target.service.telemetry`. For a co-located local sampler, set `evaluation.target.service.telemetry.ascend.mode` to `local` and list physical IDs once in `evaluation.target.service.devices`. `evaluation.target.service.ssh` selects the inference host over SSH. Enable the vLLM torch profiler on startup and make its output visible there at `traceDirectory`. For SGLang, use `engine: sglang`. `devices` lists physical NPU IDs used by the service. When Evaluator runs on the inference host, omit `evaluation.target.service.ssh` and select a loopback model URL and physical devices for local sampling. Driver and CANN tool availability determine hardware counter coverage. If only the serving container has `msprof`, set `service.samplerPython` to an interpreter or wrapper that runs Python in that container. For the interpreter to find the sampling script and write the results, mount the script and output directory at the same absolute paths inside and outside the container. `doctor` uses that interpreter to check the devices and `msprof`.

## Select the workload

| Tool | evaluation.workload.type | Fields |
| --- | --- | --- |
| AgentX | time-window | `durationSeconds`, standard window 3,600 seconds |
| AgentX | replay | `traces`, number of complete sessions |
| AISBench | dataset | Select an installed `dataset` such as `gsm8k_gen` or `textvqa_gen_base64`. Use `requests` to limit the number of requests and `outputTokens` to cap output length. The optional `backend` selects the model template described below |
| AISBench | synthetic-text | `inputTokens`, `outputTokens`, `requests`, optional `corpus: gsm8k` for GSM8K Completions and `prefixCache` for shared prefixes |
| AISBench | synthetic-multimodal | `images`, `textTokens`, `outputTokens`, `requests`, or `manifest` for previously prepared inputs |
| Both | native | `args` as individual CLI tokens. AISBench also accepts `file` and `files` to upload Python configs and companion modules relative to the experiment |
| [Recommendation](./recommendation.md) | north-star, custom | `north-star` uses fixed points. With `custom`, select inputs, concurrency, `requests` and `warmup` |

For native datasets, `evaluation.workload.backend` accepts one AISBench model template name or a list of names available on the load host. The default is `vllm_api_stream_chat` for streaming requests and `vllm_api_general_chat` when `stream: false`. For fixed-length GSM8K prompts, set `dataset: gsm8k_gen` and `inputTokens`. Omit `backend` in this case because Evaluator selects the Completions backend automatically.

To generate 100 image and text requests, use this workload under `evaluation`.

~~~yaml
workload:
  type: synthetic-multimodal
  images: single_1080p
  textTokens: 256
  outputTokens: 32
  requests: 100
~~~

`images` also accepts `multi_720p_5` or a list of both presets. Use `action: prepare` to produce a manifest, or `action: validate` with `manifest` to check one. Omit concurrency and collection for data-only runs. For GSM8K Completions, set `evaluation.target.load.aisbench.aisbenchWorkPath` and install the official text generator. [GSM8K setup](aisbench.md#synthetic-fixed-length-workloads)

To pass native AISBench flags, use this workload under `evaluation`.

~~~yaml
workload:
  type: native
  args: [--models, vllm_api_stream_chat, --datasets, textvqa_gen_base64, --debug]
~~~

A switch occupies one list element. Order and repeated flags are preserved for the installed CLI. AISBench 3.1 selects streaming through the model template, as in the `vllm_api_stream_chat` example above. For other releases, check `ais_bench --help` in the Python environment on the load host. Pass `--stream` only if the installed CLI lists it. Omit `concurrency` for native defaults and results under `measurements/configured/attempts/<attemptId>/`. Explicit points verify the tool's concurrency. Python configs can select their own service and support `collect: performance`. Per-question GSM8K evaluation keeps its existing configuration and task directories.

## Run and read results

To run a performance test with an existing AISBench Python configuration, specify its file in the experiment.

~~~yaml
protocol: infer-engine
benchmark:
  name: aisbench
evaluation:
  target: vllm-tp2
  workload:
    type: native
    file: ./perf.py
  collect: performance
~~~

The uploaded file can read `EVALUATOR_AISBENCH_MODEL`, `EVALUATOR_AISBENCH_BASE_URL`, and `EVALUATOR_AISBENCH_API_KEY` on the load host. Omit `concurrency` to use the file's `batch_size`. For the actual command, open AISBench's `native-plan.json` or AgentX's `native-command.json`.

~~~bash
arsi-evaluator inspect experiment.yaml
arsi-evaluator doctor experiment.yaml
arsi-evaluator run experiment.yaml
arsi-evaluator report <run-dir>
~~~

`inspect` shows the expanded configuration and native argument sources. The tool invocation is recorded with each point. `doctor` probes the model, paths on the load host, and profiling prerequisites on the inference host.

| collect | Operations at each point | Results |
| --- | --- | --- |
| performance (default) | Formal load | Latency, throughput and available KV cache and queue metrics |
| profiling | Warm up, start profiler, run bounded load, stop and export | Diagnostic evidence and categorized metrics |
| all | Run performance, then profiling after a successful formal load | Separate sources for both rounds |

When measuring a live service, `manifest.json` records `protocol.recovery: single-run`. Start a fresh run to repeat the measurement. Neither `--resume` nor `retry` is available. The `report` command reads [saved results](../reference/results.md) without sending requests.

For AISBench image and text data preparation or validation, only `evaluation.target.load` is needed. Use `synthetic-multimodal` with `action: prepare` or `action: validate` and omit `evaluation.concurrency` and `evaluation.collect`. These runs support resume, use separate unit directories and write the metric index to `metrics/index.json`.

## Result directory tree

For `concurrency: [1, 8]`, `collect: all` and the `full` preset, start with `report.md` to compare the points. Follow a category under `metrics/` to the raw evidence for a particular point and pass. The tree expands concurrency 1. Concurrency 8 has the same structure.

~~~text
<output.directory>/<run_id>/
├── config.yaml                  # Redacted experiment configuration saved by evaluator
├── manifest.json                # Run status, workload provenance and concurrency points
├── results.jsonl
├── publication.json
├── report.md                    # Report generated from the saved measurements
├── metrics/
│   ├── index.json               # Category paths and overall collection status
│   ├── service/requests.json    # Client measurements from the performance pass
│   ├── engine/engine.json       # Engine measurements from the performance pass
│   ├── resource/
│   │   ├── host.json
│   │   └── npu.json
│   ├── execution/
│   │   ├── accounting.json
│   │   ├── operators.json
│   │   └── runtime.json
│   ├── hardware/
│   │   ├── hbm.json
│   │   ├── pmu.json
│   │   └── cache.json
│   └── parallelism/
│       ├── communication.json
│       └── timeline.json
└── measurements/
    ├── c1/attempts/<attemptId>/
    │   ├── allocation.json
    │   ├── result.json
    │   ├── files.json
    │   ├── performance/
    │   │   ├── driver/
    │   │   └── outputs/
    │   └── profiling/
    │       ├── driver/
    │       ├── outputs/
    │       └── trace/
    └── c8/attempts/<attemptId>/
~~~

Measurement files group values by concurrency in `data.points`. Evidence paths are relative to the run directory. Use `metrics/index.json` to find the files produced by a particular run. Selecting only `performance` or `profiling` creates just that pass directory. A native workload that selects its own concurrency uses `measurements/configured/attempts/<attemptId>/`. A diagnostic failure preserves completed formal results. An unconfirmed profiler stop blocks subsequent points.

| Category | Source and measurements |
| --- | --- |
| `service/` | `requests.json` uses the formal AgentX Harness or AISBench request statistics. It contains request counts, throughput, time to first token (TTFT), time per output token after the first (TPOT), and the percentiles exported by the client. |
| `engine/` | `engine.json` uses the service metrics endpoint for KV cache utilization and running and waiting requests. Window means, peaks or counter deltas appear when available. |
| `resource/` | `host.json` aggregates CPU, available memory, disk I/O and network samples from the serving node. `npu.json` includes device utilization, device memory usage and allocator statistics when available. Sources include the node sampler, configured exporters and service traces. |
| `execution/` | `operators.json` uses per-rank operator and kernel tables for counts, cumulative time, top operators and available shapes. `runtime.json` ranks Runtime calls and memory copies by time using timeline events. |
| `hardware/` | `hbm.json` records HBM bandwidth, `pmu.json` records available pipeline counters such as Cube, Vector and MTE, and `cache.json` records L2 Cache events and derived hit ratios when available. Sources include service profiler databases, kernel tables and msprof exports. |
| `parallelism/` | `communication.json` uses HCCL exports and timeline events for communication time and available inter-rank link data. `timeline.json` reports per-rank compute time, communication time, overlap and communication time exposed outside compute. |

**Finding raw evidence by tool.** AgentX writes Harness logs and per-request exports to `performance/outputs/` and diagnostic warmup output to `profiling/outputs/warmup/`. Native AISBench dataset runs save the redacted command to `performance/native-plan.json` and dataset reports to `performance/outputs/`. When engine sampling is enabled, `performance/engine-series.jsonl` contains the raw readings. AISBench keeps its separate warmup job under `profiling/warmup/`. Both tools collect the service evidence under `profiling/trace/`. Inspect each rank’s `ASCEND_PROFILER_OUTPUT/` for native analysis files and `trace/msprof/` for collected hardware counters. Category coverage records explain missing evidence.

[Artifact specification](../reference/artifacts.md)
