# AISBench SSH Plugin

> English | [中文](./aisbench.zh-CN.md)

Use `target`, `workload`, `concurrency` and `collect` to select a load and measurement mode. [Inference workload configuration](./inference-workloads.md)

AISBench ships with Evaluator. The CLI and SDK register it by default.

See the [AISBench plugin guide](../../../plugins/aisbench/README.md) for installation, configuration, execution, offline reports, and limitations.

## Synthetic fixed-length workloads

Select `workload.type: synthetic-text` and set `inputTokens`, `outputTokens`, `requests` and optionally `warmups` in the workload. For example, select 4096 input tokens, 2048 output tokens, 1320 requests and 8 warmups; `benchmark.concurrency: [330]` selects the load. Configure `workload.prefixCache` to generate shared prefixes. Actual cache hits depend on the service.

Direct plugin configurations may still use `benchmark.config.workload.dataset: synthetic` or `gsm8k`. `gsm8k` explicitly selects the bundled performance workload without adding accuracy scoring, and `warmups`, `testType`, and `prefixCache` remain independent fields.

The SSH solver validates successful requests, zero failures, exact input/output token totals, and millisecond latencies. A synthetic performance result is not an accuracy measurement. Remote failures attempt cancellation even without local abort; an unconfirmed cancellation leaves `cleanup-unconfirmed.json`, which callers must reconcile before restarting.

## Configure native performance runs in YAML

### Download the MMMU images on the benchmark host

Two test shards from the official MMMU dataset cover both image presets and total about 193 MB. The Sociology shard contains a native 1920×1080 image, and the Literature shard contains a native 1280×720 image. Run the following command with the Hugging Face CLI on the Linux host that runs AISBench. [Official MMMU dataset](https://huggingface.co/datasets/MMMU/MMMU) · [Hugging Face CLI installation](https://huggingface.co/docs/huggingface_hub/guides/cli)

```bash
hf download MMMU/MMMU \
  Sociology/test-00000-of-00001.parquet \
  Literature/test-00000-of-00001.parquet \
  --repo-type dataset \
  --local-dir /data/MMMU
```

Set `target.load.data.mmmuParquetDir` to `/data/MMMU` in the YAML. AISBench searches its subdirectories for Parquet files. If you download the shards elsewhere, use that directory's absolute path on the benchmark host.

### Generate multimodal requests

Install the matching upstream generator in the load generator's AISBench Python environment with `python -m pip install -e ./plugins/prefix_cache` from the AISBench source tree. AISBench 3.1.0 and plugin 0.5.0 have been verified together. If the host wheel omits `ais_bench.benchmark.datasets.utils`, run `python -m pip install -e .` from the same source tree. Prepare the MMMU Parquet files and the model tokenizer there. The [generated multimodal playbook](../../../plugins/aisbench/playbook/03-generated-multimodal.yaml) selects `workload.type: synthetic-multimodal`. Set `images` to `single_1080p` for one native 1920×1080 image or `multi_720p_5` for five copies of a native 1280×720 image. Set `mmmuParquetDir` to the remote directory containing the matching image.

`images: [single_1080p, multi_720p_5]` selects both presets. Omit it for a single 1080p image. `textTokens` counts the text using the SSH solver's `target.load.tokenizer`. The generator uses the bundled GSM8K corpus or a remote `corpusPath` with enough distinct questions. With both presets, `concurrency: [1, 8]` and `requests: 16` produce four groups of 16 requests each. Use `requests: [4, 16]` for the first four and all sixteen requests respectively. The report includes per-group throughput and latency. Generated workloads default to streaming and a 256-token output limit. The summary in the point’s `performance/native-plan.json` records counts, dimensions and digests per preset. [Upstream generator](https://github.com/AISBench/benchmark/blob/7ace6948a3a2726578aed869db0d5885ace11d55/plugins/prefix_cache/MULTIMODAL.md)

For data preparation use `workload.action: prepare`. Omit concurrency and collect. Only the load host is required. Evaluator allocates a persistent path or uses `target.load.data.outputDirectory`. The report gives the manifest path. To validate an existing manifest, use this workload under `benchmark`.

```yaml
workload:
  type: synthetic-multimodal
  action: validate
  manifest: /data/prepared/manifest.json
```

Set `action` to `run` and configure the service to replay those inputs. Use `sampleOutputTokens` to override the output length recorded in generated samples.

### Use an existing dataset

Select an installed upstream dataset using `workload.dataset`, for example `[videomme_gen]` for video or `[vocalsound_gen_base64]` for audio. For your own media, `mm_custom_gen` accepts `mm_type: path` or `base64` and the video frame count `num_frames`. The selected service backend must accept that media type. [Upstream multimodal guide](https://github.com/AISBench/benchmark/blob/7ace6948a3a2726578aed869db0d5885ace11d55/docs/source_en/advanced_tutorials/multimodal_benchmark.md)

Start with the [TextVQA playbook](../../../plugins/aisbench/playbook/02-native-textvqa.yaml). Put the running model endpoint in `target.service` and the load generator's SSH connection and Python environment in `target.load`. Install the requested AISBench version and prepare its dataset, tokenizer and multimodal dependencies on that Linux host. [TextVQA setup](https://github.com/AISBench/benchmark/blob/master/ais_bench/benchmark/configs/datasets/textvqa/README_en.md)

```yaml
mode: infer-engine
target: vllm-tp2
benchmark:
  name: aisbench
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

AISBench sends live requests containing the images and questions at concurrency 1 and 8, taking up to 100 samples per setting. Warmups are separate. For a custom JSONL dataset with service-readable media paths, use this workload under `benchmark`.

```yaml
workload:
  type: dataset
  dataset:
    - name: mm_custom_gen
      config:
        path: /data/receipts/requests.jsonl
        mm_type: path
```

For Base64, set both `mm_type: base64` and the prompt template for the service's media format. The stock custom template uses `file://`. For JPEG, set the image URL in the template to `data:image/jpeg;base64,{image}`. Audio has a native `vocalsound_gen_base64` template. The custom Base64 video loader samples PNG frames according to `num_frames`. [Complete JPEG YAML](./aisbench.zh-CN.md#使用现有图片视频和音频数据集) · [Custom multimodal dataset](https://github.com/AISBench/benchmark/tree/7ace6948a3a2726578aed869db0d5885ace11d55/ais_bench/benchmark/configs/datasets/mm_custom)

| YAML field | Native parameter | Meaning |
| --- | --- | --- |
| `workload.backend`, `workload.dataset` | `--models`, `--datasets` | Names from the remote installation. All selected service backends use the bound service. |
| `benchmark.concurrency`, `workload.requests` | `--batch-size`, `--num-prompts` | Supply a list of concurrency points. A scalar count applies to every setting. A list pairs by position. |
| `benchmark.config.requestRate`, `benchmark.config.warmups` | `--request-rate`, `--num-warmups` | Request rate and warmup count, including zero. |
| `workload.stream`, `workload.outputTokens` | `--stream` / `--no-stream`, `--max-out-len` | Streaming and output token cap. First-token latency requires streaming. |
| `benchmark.config.pressureSeconds` | `--pressure --pressure-time` | Enable sustained load for this many seconds. |
| `benchmark.config.speculativeDecoding` | `--spec-decode` | Collect speculative decoding counters exposed by the service. |
| `benchmark.config.generationParams` | `--generation-kwargs` | Pass a JSON object, for example with `temperature` set to `0.2`. |
| `benchmark.config.summarizer` | `--summarizer` | Defaults to `default_perf` for named tasks. |
| `benchmark.config.options` | Additional performance options | For example, set `cooldown` to `0`. Booleans, lists and objects use the installed CLI's argument definitions. Managed routing or duplicate settings cause a configuration error. |

The `aisbench-ssh` solver maps `target.load.tokenizer` to `--path`. Omit it to keep the native tokenizer setting. Set `target.load.aisbench.workingDirectory` when upstream expects a particular current directory. Existing SSH configurations can also supply `target.load.aisbench.aisbenchWorkPath` as the fallback. Dataset overrides apply to the upstream configuration loaded in the job process. Mappings merge by key and arrays replace existing arrays. If a task expands to multiple datasets, use `datasets[].abbr` to identify the member to modify.

You can also select an existing full native configuration with `workload.file: ./bench/run.py` and optional sibling `files: [./bench/helper.py]`, or with `workload.remoteFile: /bench/run.py`. Omit `backend` and `datasets` in that case. The file owns model routing and can read `EVALUATOR_AISBENCH_MODEL`, `EVALUATOR_AISBENCH_BASE_URL` and `EVALUATOR_AISBENCH_API_KEY`. Local Python files are hashed and transferred. Data and weights stay on the load generator.

Evaluator's dry run validates the local configuration and lists tasks. During execution, the selected remote version must support the requested options and datasets. For a measurement, the redacted command is saved under `cN/performance/native-plan.json`. A native configuration that selects its own concurrency uses `configured/`. Standalone dataset preparation and validation keep their task and attempt directories. Native text artifacts live in the adjacent `outputs/` directory, and `collection.json` lists omitted private configs and unsupported file formats. Reports preserve per-group request counts, throughput and available latency percentiles with their upstream units. Missing groups, failed requests and unrecognized output are identified in the report.

## Collect serving performance and Ascend profiles in one run

The [service profiling playbook](../../../plugins/aisbench/playbook/04-service-profiling.yaml) runs formal and diagnostic TextVQA passes against one SGLang service at concurrency 1 and 8. Set the endpoint, load host, serving node and trace path for your deployment.

~~~bash
arsi-evaluator run plugins/aisbench/playbook/04-service-profiling.yaml
~~~

AISBench and AgentX use the same service profiler. Set `benchmark.collect` to `all` or `profiling` and select `vllm` or `sglang` with `target.service.engine`. Set `benchmark.profiling.requests` to override the diagnostic request count. AISBench provides formal latency and throughput. Each diagnostic pass warms up with one request and sends bounded load to the same model service. Find the evidence under the point’s `profiling/trace/` directory. [Unified configuration and result directory tree](./inference-workloads.md#result-directory-tree)
