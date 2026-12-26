# AISBench SSH Plugin

Run AISBench over SSH to measure throughput and latency on a model service. Compare concurrency levels with the same dataset or synthetic inputs, then inspect the profiling results for each level.

> Global service profiling requires `evaluation.profiling.exclusive: true`. Reserve the profiling window for this run and use the same trace directory for all controllers. See [ownership and recovery](../../development/resource-lifecycle.en.md).
>
> English | [中文](./aisbench.zh-CN.md)

Use `evaluation.target`, `evaluation.workload`, `evaluation.concurrency` and `evaluation.collect` to select a load and measurement mode. [Inference workload configuration](./inference-workloads.md)

AISBench ships with Evaluator and loads automatically. Set `benchmark.name: aisbench` to use the plugin. Use `evaluation.workload.type: native` for native arguments or configuration files. Start a new run for each service measurement. You can resume a run only when preparing or validating multimodal data separately. See [run results](../reference/results.md).

Evaluator always uses the environment selected by `evaluation.target.load.aisbench.pythonExecutable`. It loads the AISBench package console entry point through that interpreter instead of executing the generated `ais_bench` wrapper, so a wrapper whose shebang names a Python from another image cannot break remote execution. Users do not need to activate the environment, export PATH or configure AISBench module paths, and an unrelated AISBench installation on PATH is not selected. The environment must still contain the declared AISBench version and its runtime dependencies.

See the [AISBench plugin guide](../../../plugins/aisbench/README.md) for installation, configuration, execution, offline reports, and limitations.

## Synthetic fixed-length workloads

With `evaluation.workload.type: dataset` and `dataset: gsm8k_gen`, omitting `inputTokens` sends each question with its native GSM8K template and variable prompt length. To send fixed-length prompts, set `inputTokens`, `outputTokens`, and `requests` directly under `workload`. Evaluator selects the GSM8K corpus from the dataset name. The generator cycles through GSM8K question texts in a seeded order and truncates to the requested number of tokens. Both streaming and non-streaming runs send the resulting text as `prompt` to `/v1/completions`. The official AISBench generator re-encodes each complete prompt with the load node's tokenizer. Set `inputTokens` to the desired prompt length and `outputTokens` to the per-request `max_tokens`. The service receives `ignore_eos: true` and `add_special_tokens: false`. Use a tokenizer matching the served model and check returned usage for the measured lengths. [4096/512 example at concurrency 1 and 8](../../../plugins/aisbench/playbook/08-gsm8k-completions.yaml)

For fixed-length GSM8K, set `evaluation.workload.warmups: 8` to send eight extra requests before each measured performance pass. `requests` counts the measured requests. Omitting `warmups` or setting it to zero starts the performance pass immediately. Profiling uses its own single warmup request. Set `requestRate` in the same workload block to limit request arrivals per second. A value of zero is unlimited; a positive value is the requested arrival rate.

Install the official generator with `pip install -e ./plugins/prefix_cache` from the AISBench checkout in the load node's AISBench Python environment. Set `evaluation.target.load.aisbench.aisbenchWorkPath` to the checkout and `evaluation.target.load.tokenizer` to the model tokenizer. Fixed-length GSM8K requires the checkout's `plugins/prefix_cache/ais_bench_prefix_cache/generation.py` and adds that directory to the job's module path, so the generator code is selected from the same checkout even when the environment's editable-install file is not loaded; a missing file fails the task before measurement. Use `type: synthetic-text` and `workload.prefixCache` to configure shared prefixes. Existing shared-prefix experiments select GSM8K automatically. Omitting both the corpus and shared prefixes selects the native synthetic string dataset, which also accepts `warmups`.

Each fixed-length GSM8K run records the generator imported on the load node. Open `performance/generator-provenance.json` or `profiling/generator-provenance.json` under the concurrency point to find the module, available distribution versions, and a SHA-256 digest covering the package’s Python source files. Compare the digest to detect source changes between runs with the same version number.

## Configure native performance runs in YAML

For native AISBench runs using `evaluation.workload.type: dataset` or `native`, set `benchmark.config.pressureSeconds: 30` for a 30-second pressure test. Run `arsi-evaluator inspect <experiment.yaml>` and check `invocation.plannedCommands` for each concurrency. With `collect: all`, the `performance` command includes `--pressure --pressure-time=30`. The `profiling` command uses a bounded request count. Options whose syntax depends on the installed AISBench parser, including `stream`, appear under `parserOptions`. The run records the final arguments in `native-plan.json`.

### Download the MMMU images on the benchmark host

Two test shards from the official MMMU dataset cover both image presets and total about 193 MB. The Sociology shard contains a native 1920×1080 image, and the Literature shard contains a native 1280×720 image. Run the following command with the Hugging Face CLI on the Linux host that runs AISBench. [Official MMMU dataset](https://huggingface.co/datasets/MMMU/MMMU) · [Hugging Face CLI installation](https://huggingface.co/docs/huggingface_hub/guides/cli)

```bash
hf download MMMU/MMMU \
  Sociology/test-00000-of-00001.parquet \
  Literature/test-00000-of-00001.parquet \
  --repo-type dataset \
  --local-dir /data/MMMU
```

Set `evaluation.target.load.data.mmmuParquetDir` to `/data/MMMU` in the YAML. AISBench searches its subdirectories for Parquet files. If you download the shards elsewhere, use that directory's absolute path on the benchmark host.

### Generate multimodal requests

Install the matching upstream generator in the load node's AISBench Python environment with `python -m pip install -e ./plugins/prefix_cache` from the AISBench source tree. AISBench 3.1.0 and plugin 0.5.0 have been verified together. If the host wheel omits `ais_bench.benchmark.datasets.utils`, run `python -m pip install -e .` from the same source tree. Prepare the MMMU Parquet files and the model tokenizer there. The [generated multimodal playbook](../../../plugins/aisbench/playbook/03-generated-multimodal.yaml) selects `evaluation.workload.type: synthetic-multimodal`. Set `images` to `single_1080p` for one native 1920×1080 image or `multi_720p_5` for five copies of a native 1280×720 image. Set `mmmuParquetDir` to the remote directory containing the matching image.

For example, the following experiment sends 16 requests per image preset at each of two concurrency points. Replace the service settings, SSH alias, interpreter, installed version and paths with your own.

```yaml
protocol: infer-engine
benchmark:
  name: aisbench
  config:
    warmups: 0
evaluation:
  target:
    service:
      model: "${MODEL_NAME}"
      base_url: "${MODEL_ENDPOINT}"
      api_key: "${MODEL_API_KEY}"
    load:
      ssh: load-host
      tokenizer: /models/vision-model
      aisbench:
        version: "3.1.0"
        pythonExecutable: /opt/aisbench/bin/python
      data:
        mmmuParquetDir: /data/MMMU
  workload:
    type: synthetic-multimodal
    images:
      - single_1080p
      - multi_720p_5
    textTokens: 32
    requests: 16
    outputTokens: 32
    backend: vllm_api_general_chat
    stream: true
  concurrency:
    - 1
    - 8
```

`images: [single_1080p, multi_720p_5]` selects both presets. Omit it for a single 1080p image. `textTokens` counts the text using the SSH driver's `evaluation.target.load.tokenizer`. The generator uses the bundled GSM8K corpus or a remote `corpusPath` with enough distinct questions. With both presets, `concurrency: [1, 8]` and `requests: 16` produce four groups of 16 requests each. Use `requests: [4, 16]` for the first four and all sixteen requests respectively. The report includes per-group throughput and latency. Generated workloads default to streaming and a 256-token output limit. The summary in the point’s `performance/native-plan.json` records counts, dimensions and digests per preset. [Upstream generator](https://github.com/AISBench/benchmark/blob/7ace6948a3a2726578aed869db0d5885ace11d55/plugins/prefix_cache/MULTIMODAL.md)

For data preparation use `evaluation.workload.action: prepare`. Omit concurrency and collect. Only the load node is required. Evaluator allocates a persistent path or uses `evaluation.target.load.data.outputDirectory`. The report gives the manifest path. To validate an existing manifest, put this workload under `evaluation` alongside `target`.

```yaml
workload:
  type: synthetic-multimodal
  action: validate
  manifest: /data/prepared/manifest.json
```

Set `action` to `run` and configure the service to replay those inputs. Use `sampleOutputTokens` to override the output length recorded in generated samples.

### Use an existing dataset

Select an installed upstream dataset using `evaluation.workload.dataset`, for example `[videomme_gen]` for video or `[vocalsound_gen_base64]` for audio. For your own media, `mm_custom_gen` accepts `mm_type: path` or `base64` and the video frame count `num_frames`. The selected service backend must accept that media type. [Upstream multimodal guide](https://github.com/AISBench/benchmark/blob/7ace6948a3a2726578aed869db0d5885ace11d55/docs/source_en/advanced_tutorials/multimodal_benchmark.md)

Start with the [TextVQA playbook](../../../plugins/aisbench/playbook/02-native-textvqa.yaml). Put the running model endpoint in `evaluation.target.service` and the load node's SSH connection and Python environment in `evaluation.target.load`. Install the requested AISBench version and prepare its dataset, tokenizer and multimodal dependencies on that Linux host. [TextVQA setup](https://github.com/AISBench/benchmark/blob/master/ais_bench/benchmark/configs/datasets/textvqa/README_en.md)

```yaml
protocol: infer-engine
benchmark:
  name: aisbench
evaluation:
  target: vllm-tp2
  workload:
    type: dataset
    dataset: textvqa_gen_base64
    backend: vllm_api_general_chat
    stream: true
    requests: 100
  concurrency:
    - 1
    - 8
```

AISBench sends live requests containing the images and questions at concurrency 1 and 8, taking up to 100 samples per setting. Warmups are separate. For a custom JSONL dataset with service-readable media paths, put this workload under `evaluation` alongside `target`.

```yaml
workload:
  type: dataset
  dataset:
    - name: mm_custom_gen
      config:
        path: /data/receipts/requests.jsonl
        mm_type: path
```

Use this example for a JPEG dataset encoded as Base64. The default custom template uses `file://` paths. Change both `mm_type` and the service's prompt template. The path belongs to the load node. Define `vllm-tp2` as shown in [inference workloads](inference-workloads.md).

```yaml
protocol: infer-engine
benchmark:
  name: aisbench
evaluation:
  target: vllm-tp2
  workload:
    type: dataset
    dataset:
      - name: mm_custom_gen
        config:
          path: /data/receipts/requests.jsonl
          mm_type: base64
          infer_cfg:
            prompt_template:
              template:
                round:
                  - role: HUMAN
                    prompt_mm:
                      text:
                        type: text
                        text: "{question}"
                      image:
                        type: image_url
                        image_url:
                          url: "data:image/jpeg;base64,{image}"
```

Audio has a native `vocalsound_gen_base64` template. The custom Base64 video loader samples PNG frames according to `num_frames`. [Custom multimodal dataset](https://github.com/AISBench/benchmark/tree/7ace6948a3a2726578aed869db0d5885ace11d55/ais_bench/benchmark/configs/datasets/mm_custom)

| YAML field | Native parameter | Meaning |
| --- | --- | --- |
| `evaluation.workload.backend`, `evaluation.workload.dataset` | `--models`, `--datasets` | Names from the remote installation. All selected service backends use the bound service. |
| `evaluation.concurrency`, `evaluation.workload.requests` | `--batch-size`, `--num-prompts` | Supply a list of concurrency points. A scalar count applies to every setting. A list pairs by position. |
| `evaluation.workload.requestRate`, `benchmark.config.warmups` | `--request-rate`, `--num-warmups` | Native dataset request rate and warmups can both be zero. For fixed-length GSM8K with `inputTokens`, set warmups in `evaluation.workload.warmups`. |
| `evaluation.workload.stream`, `evaluation.workload.outputTokens` | `--stream` / `--no-stream`, `--max-out-len` | Streaming and output token cap. First-token latency requires streaming. |
| `benchmark.config.pressureSeconds` | `--pressure --pressure-time` | Enable sustained load for this many seconds. |
| `benchmark.config.speculativeDecoding` | `--spec-decode` | Collect speculative decoding counters exposed by the service. |
| `benchmark.config.generationParams` | `--generation-kwargs` | Pass a JSON object, for example with `temperature` set to `0.2`. |
| `benchmark.config.summarizer` | `--summarizer` | Defaults to `default_perf` for named tasks. |
| `benchmark.config.options` | Additional performance options | For example, set `cooldown` to `0`. Booleans, lists and objects use the installed CLI's argument definitions. Managed routing or duplicate settings cause a configuration error. |

The `aisbench-ssh` driver maps `evaluation.target.load.tokenizer` to `--path`. Omit it to keep the native tokenizer setting. Set `evaluation.target.load.aisbench.workingDirectory` when upstream expects a particular current directory. Existing SSH configurations can also supply `evaluation.target.load.aisbench.aisbenchWorkPath` as the fallback. Dataset overrides apply to the upstream configuration loaded in the job process. Mappings merge by key and arrays replace existing arrays. If a task expands to multiple datasets, use `datasets[].abbr` to identify the member to modify. `evaluation.target.load.ssh.knownHostsFile` and `evaluation.target.load.ssh.sshConfigFile` accept local paths when the caller manages SSH trust explicitly; host checking remains strict.

For an existing native configuration, set `evaluation.workload.type: native`. Select the file with `evaluation.workload.file: ./bench/run.py` and optional sibling `files: [./bench/helper.py]`, or with `evaluation.workload.remoteFile: /bench/run.py`. Omit `backend` and `dataset` in that case. The file owns model routing and can read `EVALUATOR_AISBENCH_MODEL`, `EVALUATOR_AISBENCH_BASE_URL` and `EVALUATOR_AISBENCH_API_KEY`. Local Python files are hashed and transferred. Data and weights stay on the load node.

Evaluator's dry run validates the local configuration and lists tasks. During execution, the selected remote version must support the requested options and datasets. For a measurement, the redacted command is saved under `measurements/cN/attempts/<attemptId>/performance/native-plan.json`. A native configuration that selects its own concurrency uses `measurements/configured/attempts/<attemptId>/`. Standalone dataset preparation and validation keep their task and attempt directories. Native text artifacts live in the adjacent `outputs/` directory, and `collection.json` lists omitted private configs and unsupported file formats. Reports preserve per-group request counts, throughput and available latency percentiles with their upstream units. Missing groups, failed requests and unrecognized output are identified in the report.

## Collect serving performance and Ascend profiles in one run

The [service profiling playbook](../../../plugins/aisbench/playbook/04-service-profiling.yaml) runs formal and diagnostic TextVQA passes against one SGLang service at concurrency 1 and 8. Set the endpoint, load node, serving node and trace path for your deployment.

~~~bash
arsi-evaluator run plugins/aisbench/playbook/04-service-profiling.yaml
~~~

AISBench and AgentX use the same service profiler. Set `evaluation.collect` to `all` or `profiling` and select `vllm` or `sglang` with `evaluation.target.service.engine`. Set `evaluation.profiling.requests` to override the diagnostic request count. AISBench provides formal latency and throughput. Each diagnostic pass warms up with one request and sends bounded load to the same model service. Find the evidence under the point’s `profiling/trace/` directory. [Unified configuration and result directory tree](./inference-workloads.md#result-directory-tree)

## Partial measurements and metric sources

A failed request in the formal window can skip profiling and invalidate the overall point. Validated and archived request groups and engine observations retain their own coverage. Check each group's status before using it. Performance runs have no binary pass rate, including when points remain pending.

In `metrics/service/requests.json`, resolve the `source` of a normalized fixed-length or synthetic metric relative to its `data.points[i]`. For example, `/performance/values/groups/1/statistics/2/qps` points to the raw throughput in the third row of the second group. A missing column or invalid value yields `null` for both `value` and `source`.
