# AgentX Performance Quick Start

> English | [中文](./agentx.zh-CN.md)

Start your inference service, then use `doctor → run --dry-run → run` to check and run the experiment. Put the endpoint under `evaluation.target.service` and replay settings under `evaluation.workload`. This guide uses local replay without a task container. When enabled, host hardware sampling runs for the duration of the measurement.

[Project home](../../../README.md) · [User documentation](../README.md) · [Full AgentX guide](../benchmarks/agentx.md)

## 1. Choose an Environment and Build

To use the optional management container (toolbox), run the following command from the Evaluator repository on a Linux Docker host. Skip this command if you plan to run directly on the host.

```bash
bash scripts/toolbox/run.sh
```

If you use the toolbox, run the remaining commands inside it. The toolbox sets `PNPM_HOME` and `PATH` and creates the required directories automatically.

To run directly on the host, install Node.js and pnpm and configure the global executable directory as described in [source installation](../installation.md#install-from-source). Install Python 3.11–3.13 with `venv` support. Evaluator installs the Harness in an isolated, cached virtual environment. This setup requires no Docker daemon or changes to the system Python environment.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm add --global .
arsi-evaluator --help
```

Toolbox shares the Evaluator repository and supplies Node/pnpm/Python/compilers. First AgentX run creates a cached venv and installs the harness, reused across concurrency points. No manual venv/task container/SSH worker is needed. Host installation of these container dependencies is unnecessary.

## 2. Configure YAML and Model Variables

Select YAML by service type. Standard defaults to one hour per point. `evaluation.workload.durationSeconds: 60` sets 60-second measurements plus preparation/warmup/teardown. Custom durations are not formally comparable one-hour scores; see [measurement windows](../benchmarks/agentx.md#concurrency-and-configuration).

| Setting | Self-hosted inference | Online model API |
| --- | --- | --- |
| `MODEL_NAME` | ID from `/v1/models`, or configured alias | Provider's documented/listed model ID |
| `MODEL_ENDPOINT` | OpenAI-compatible base, e.g. `http://127.0.0.1:8000/v1` | Provider base, e.g. `https://api.example.com/v1`; not web chat |
| `MODEL_API_KEY` | Configured key; nonempty `EMPTY` if unauthenticated | Valid provider-issued key |
| YAML | [agentx-npu-local.yaml](../../../playbook/agentx/agentx-npu-local.yaml) for host NPU/vLLM, [agentx-standard.yaml](../../../playbook/agentx/agentx-standard.yaml) for requests only | [agentx-model-api.yaml](../../../playbook/agentx/agentx-model-api.yaml), without `telemetry` |
| Available metrics | Requests/replay; engine metrics if endpoints accessible; selected host NPUs | Client latency/throughput/tokens/replay only; **no server engine or GPU/NPU metrics** |

### Self-Hosted Inference

Start inference first. For an unauthenticated service on local port 8000 whose `/v1/models` returns `my-qwen`:

```bash
export MODEL_NAME='my-qwen'
export MODEL_ENDPOINT='http://127.0.0.1:8000/v1'
export MODEL_API_KEY='EMPTY'
export EVALUATOR_CONFIG="$EVALUATOR_DIR/playbook/agentx/agentx-npu-local.yaml"
```

`127.0.0.1` applies only on the same host; replace for remote services. Automatic NPU sampling reads only Evaluator's host, not remote hardware through local card IDs. `vllm.endpoint` is a metrics URL such as `http://127.0.0.1:8000/metrics`, without /v1. Remove `telemetry.vllm` if unavailable.

Set `devices` to actual physical NPU IDs and `tokenizer` to a matching HF repository/directory. `my-qwen` is only an alias, not a `tokenizer` repository. Paths must be readable in Evaluator's environment, including toolbox mounts. No extra `tokenizer` variable is needed.

### Online Model APIs

Fill the three variables from provider documentation and choose the online example. Replace these placeholder model/URL values:

```bash
export MODEL_NAME='provider-model-id'
export MODEL_ENDPOINT='https://api.example.com/v1'
read -rsp 'Provider API key: ' MODEL_API_KEY
printf '\n'
export MODEL_API_KEY
export EVALUATOR_CONFIG="$EVALUATOR_DIR/playbook/agentx/agentx-model-api.yaml"
```

Online YAML omits `telemetry` entirely, starting no NPU sampling or local `/metrics` requests. Ordinary APIs expose no server engine/hardware monitoring, which cannot be inferred from Chat Completions. Reports contain only collected request/replay metrics. Do not attach unrelated local hardware/services.

An online model ID may differ from its tokenizer repository name. Set `tokenizer` to a matching repository or directory that Evaluator can read. For a standard run, also verify that the API supports `ignore_eos`, streaming, and the context and output lengths required by the traces.

### Interactive Input

Both modes can prompt for model variables, then set `EVALUATOR_CONFIG` as selected above:

```bash
read -rp 'Model ID: ' MODEL_NAME
read -rp 'Model base URL (e.g. http://service-host:8000/v1): ' MODEL_ENDPOINT
read -rsp 'Model API key: ' MODEL_API_KEY
printf '\n'
export MODEL_NAME MODEL_ENDPOINT MODEL_API_KEY
```

Unauthenticated services still need a nonempty key placeholder such as EMPTY. Models need streaming Chat Completions, `ignore_eos`, and trace output lengths. 256k data requires at least 256k context plus headroom. See [preparation](../benchmarks/agentx.md#preparation-and-execution).

Self-hosted collection example (omit `telemetry` for online APIs):

```yaml
protocol: infer-engine  # Measure the inference service with a replay workload.
benchmark:
  name: agentx
evaluation:
  target:
    service:
      model: ${MODEL_NAME}
      base_url: ${MODEL_ENDPOINT}
      api_key: ${MODEL_API_KEY}
      devices:
        - 4  # Replace with the physical NPU ID used by the service.
      telemetry:
        vllm:
          endpoint: http://127.0.0.1:8000/metrics
        ascend:
          mode: local  # Collect device metrics on the host.
    load:
      tokenizer: /path/to/tokenizer
  workload:
    type: time-window
  concurrency: [ 1, 4, 8 ]  # Run each session count separately.
```

To retain raw and network-adjusted latency, set `evaluation.target.load.agentx.networkLatency.mode` to `automatic`. It probes each second by default; reports include RTT, probe status, and both latency sets. Omission disables it. See [network calibration](../benchmarks/agentx.md#network-latency-calibration).

Local replay runs in Evaluator's environment without a separate AgentX image or task container. The toolbox needs neither NPU access nor privileged mode. The sampler runs on the host using the existing `npu-smi info` command, without installing software or changing drivers.

At startup, the toolbox opens an idle control channel. Sampling starts when `run` requests metrics for the selected cards. On a direct host, `run` starts the local sampler automatically. In both cases, the sampler stops when the run completes, fails, is canceled, or loses its connection.

Toolbox sampling requires host Python 3.9+/driver npu-smi; direct-host replay needs Python 3.11–3.13/venv/npu-smi. Inside containers without a host channel, `doctor` fails rather than sampling container devices. For separate task containers, use [Docker](../../../playbook/agentx/agentx-npu-docker.yaml), still sampling only on the host.

## 3. Check and Run

```bash
arsi-evaluator doctor "$EVALUATOR_CONFIG"
arsi-evaluator run "$EVALUATOR_CONFIG" --dry-run
arsi-evaluator run "$EVALUATOR_CONFIG"
```

Run in order and fix failures before proceeding. `doctor` performs network download probes without inference or device sampling. dry-run resolves/downloads sources and lists points without harness installation/sampling. `run` prepares venv/data, configured samplers, warmup, measurements, and reports. Initial installs/full corpus rebuilds may take time. Keep foreground terminals connected; use your existing job manager for background execution.

`[1, 4, 8]` measures one, four and eight concurrent session trees in sequence. Each tree can issue multiple requests. The default is one hour per point. Setting `evaluation.workload.durationSeconds` to `60` measures one minute per point, plus setup, warmup and shutdown.

## 4. Read and rebuild the report

Open `<RUN_ID>/report.md` under the YAML's `output.directory`. To compare TTFT P95 across points, open `metrics/service/requests.json`. Read `metrics/index.json` for category paths and coverage. Find raw evidence in `measurements/c1/attempts/`, `measurements/c4/attempts/` and `measurements/c8/attempts/`. Check Harness validity, request errors and collection coverage in the report.

```bash
arsi-evaluator report /path/to/results/RUN_ID
```

Keep the full [run directory](../reference/results.md) to rebuild the report offline. Run the YAML again to repeat the measurement. AgentX does not support `--resume` or `retry`. See the [AgentX guide](../benchmarks/agentx.md) for metric definitions.

[Artifact specification](../reference/artifacts.md)
