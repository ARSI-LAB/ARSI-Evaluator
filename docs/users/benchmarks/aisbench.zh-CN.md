# AISBench SSH 插件

> 调用全局采集接口前，请先为本轮评测独占采集窗口，再设置 `evaluation.profiling.exclusive: true`。所有控制端须共用同一个采集根目录。详见[独占控制与异常恢复](../../development/resource-lifecycle.md)。
>
> [English](./aisbench.md) | 中文

日常实验可以通过 `evaluation.target`、`evaluation.workload`、`evaluation.concurrency` 和 `evaluation.collect` 选择负载和采集模式。[推理引擎压测配置](./inference-workloads.zh-CN.md)

AISBench 随 Evaluator 发布，无需额外加载插件。一般选 `benchmark.name: aisbench`，可使用数据集、合成请求和原生命令。原生参数和配置文件统一使用 `evaluation.workload.type: native`。连接服务的压测每次都要新建运行，不能续跑或补测。单独准备或校验图文数据可以续跑。详见[运行结果](../reference/results.zh-CN.md)。

Evaluator 始终使用 `evaluation.target.load.aisbench.pythonExecutable` 指向的环境，并通过该解释器加载 AISBench 包声明的 console entry point，不直接执行同目录的 `ais_bench` 包装脚本。这样包装脚本的 shebang 指向其他镜像中的 Python 时，不会导致远端执行报 `No such file or directory`。用户无需执行 `activate`、导出 PATH 或手工补充 AISBench 模块路径，也不会误用 PATH 中另一套环境。该环境仍需已安装配置声明的 AISBench 版本及其运行依赖。

安装、配置、执行、离线报告与限制统一见 [AISBench 插件说明](../../../plugins/aisbench/README.md)。

## 固定长度合成工作负载

使用 `evaluation.workload.type: dataset` 和 `dataset: gsm8k_gen` 时，省略 `inputTokens` 会按原生 GSM8K 模板逐题发请求，长度随题目变化。要测固定输入长度，在同一层填写 `inputTokens`、`outputTokens` 和 `requests`。Evaluator 从该数据集名称确定 GSM8K 语料。生成器按随机种子确定的顺序拼接题目正文，截到指定的 token 数。流式和非流式均向 `/v1/completions` 发送纯文本 `prompt`。AISBench 官方生成器用发压机上的 tokenizer 对整条 prompt 重新编码。`inputTokens` 指定正文长度，`outputTokens` 设置每条请求的 `max_tokens`。请求携带 `ignore_eos: true` 和 `add_special_tokens: false`。发压机与服务端应使用相同的 tokenizer，实测长度以服务返回的 token 用量为准。[4096/512、并发 1 和 8 示例](../../../plugins/aisbench/playbook/08-gsm8k-completions.yaml)

定长 GSM8K 可在 `evaluation.workload` 中设置 `warmups: 8`，每档正式测量前额外发送 8 条预热请求。`requests` 只统计正式请求。省略 `warmups` 或设为 `0` 即直接开始正式测量。诊断轮仍使用独立的单请求预热。也可在同一层设置 `requestRate` 控制每秒发起的请求数；`requestRate: 0` 表示不限速，正数表示按该速率提交。

在发压机的 AISBench Python 环境中，从 AISBench 源码根目录执行 `pip install -e ./plugins/prefix_cache` 安装官方生成器。`evaluation.target.load.aisbench.aisbenchWorkPath` 指向该源码目录，`evaluation.target.load.tokenizer` 指向模型的 tokenizer。固定长度 GSM8K 要求该源码目录下存在 `plugins/prefix_cache/ais_bench_prefix_cache/generation.py`，并把该目录加入作业模块路径，因此即使当前解释器没有加载环境的 editable-install 文件，也会使用同一份 AISBench 源码中的生成器；缺少文件会在测量前直接失败。需要控制共享前缀时，使用 `type: synthetic-text` 和 `workload.prefixCache`。已有共享前缀实验会自动选用 GSM8K。同时省略语料和共享前缀时，使用 AISBench 原生合成字符串数据集，可通过 `warmups` 设置预热次数。

定长 GSM8K 每次制数都会记录发压机实际导入的生成器。可在每档并发的 `performance/generator-provenance.json` 或诊断轮的 `profiling/generator-provenance.json` 查看模块名、安装包版本（如有）以及包内 Python 源文件的 SHA-256 摘要。即使版本号相同，也可以用摘要判断生成器源码是否变化。

## 用 YAML 运行原生压测

使用 `evaluation.workload.type: dataset` 或 `native` 运行原生 AISBench 时，设置 `benchmark.config.pressureSeconds: 30` 可做 30 秒压力测试。执行 `arsi-evaluator inspect <实验.yaml>`，在 `invocation.plannedCommands` 中查看每档并发的命令。`collect: all` 时，正式轮（`performance`）显示 `--pressure --pressure-time=30`，诊断轮（`profiling`）显示限定的请求数。`stream` 等依赖发压机 AISBench 版本解析的选项列在 `parserOptions`，运行时的最终参数记录在 `native-plan.json`。

### 在发压机上准备 MMMU 图片

同时跑单图 1080p 和五图 720p 时，只需从 MMMU 官方数据集下载两个测试分片，合计约 193 MB。Sociology 分片含 1920×1080 原图，Literature 分片含 1280×720 原图。在运行 AISBench 的 Linux 发压机上，用 Hugging Face CLI 执行以下命令。[MMMU 官方数据集](https://huggingface.co/datasets/MMMU/MMMU) · [Hugging Face CLI 安装说明](https://huggingface.co/docs/huggingface_hub/guides/cli)

```bash
hf download MMMU/MMMU \
  Sociology/test-00000-of-00001.parquet \
  Literature/test-00000-of-00001.parquet \
  --repo-type dataset \
  --local-dir /data/MMMU
```

在 YAML 中填写 `evaluation.target.load.data.mmmuParquetDir: /data/MMMU`。AISBench 会递归读取该目录下的 Parquet 文件。如果下载到其他位置，将这个字段改为发压机上的实际绝对路径。

### 按图片规格生成数据

在发压机上激活 AISBench 的 Python 环境，进入对应版本的 AISBench 源码根目录，执行 `python -m pip install -e ./plugins/prefix_cache`。已验证 AISBench 3.1.0 与官方插件 0.5.0。若宿主 wheel 缺少 `ais_bench.benchmark.datasets.utils`，在同一源码根目录执行 `python -m pip install -e .` 以使用完整源码。准备含目标尺寸原图的 MMMU Parquet 目录和模型 tokenizer。复制[完整制数与压测 YAML](../../../plugins/aisbench/playbook/03-generated-multimodal.yaml)，填写模型服务、SSH 和远端路径。下面的配置示例展示了生成模式所需的核心字段。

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

`single_1080p` 每条请求带一张 1920×1080 原图。`multi_720p_5` 每条带五份相同的 1280×720 原图。生成器按 `evaluation.target.load.tokenizer` 将每条请求的文本调整为指定 token 数；图像和对话模板占用的 token 另计。默认文本语料使用随 Evaluator 分发的 GSM8K。可用 `evaluation.target.load.data.corpusPath` 指向发压机上的兼容 JSONL，其中需有足够多的不同问题。`evaluation.workload.outputTokens` 为输出上限，生成模式默认 256。

上述实验产生四组结果。每种图片规格在每档并发各发 16 条正式请求，共 64 条。各组使用相同文本，报告按规格和并发展示吞吐与时延。流式请求可测首 token 时延（TTFT）、每个输出 token 耗时（TPOT）及相邻 token 时延（ITL）。`images` 也接受单值，省略时使用单图 1080p。`requests: [4, 16]` 表示每种规格准备 16 条，并发 1 使用前 4 条，并发 8 使用全部 16 条。制数摘要保存在每档的 `performance/native-plan.json` 的 `multimodalGeneration.datasets`。[官方生成器说明](https://github.com/AISBench/benchmark/blob/7ace6948a3a2726578aed869db0d5885ace11d55/plugins/prefix_cache/MULTIMODAL.md)

**只制数或校验**时仅需发压机，在 `evaluation.workload` 写 `action: prepare`，省略 `concurrency` 和 `collect`。Evaluator 分配生成路径；也可用 `evaluation.target.load.data.outputDirectory` 指定持久化根目录。报告给出 manifest 的绝对路径。要校验已有清单，把下面这段放到 `evaluation` 下，与 `target` 并列。

```yaml
workload:
  type: synthetic-multimodal
  action: validate
  manifest: /data/prepared/manifest.json
```

将 `action` 改为 `run`、配置服务即可用相同数据压测。可用 `sampleOutputTokens` 单独覆盖生成样本的输出长度。

### 使用现有图片、视频和音频数据集

原生压测也接受 `evaluation.workload.dataset: videomme_gen`（视频）或 `evaluation.workload.dataset: vocalsound_gen_base64`（音频）。自备数据使用 `mm_custom_gen`，可配置 `mm_type: path` 或 `base64`，视频还可设置 `num_frames`。选择支持该媒体类型的服务后端，媒体文件按相应加载器要求部署。自动合成图片规格只用于上面的图文生成器。[上游多模态输入指南](https://github.com/AISBench/benchmark/blob/7ace6948a3a2726578aed869db0d5885ace11d55/docs/source_zh_cn/advanced_tutorials/multimodal_benchmark.md)

使用[完整 TextVQA 示例](../../../plugins/aisbench/playbook/02-native-textvqa.yaml)。在 `evaluation.target.service` 指定已经启动的模型服务，在 `evaluation.target.load` 指定安装 AISBench 的 Linux 发压机和 Python 环境。该环境需要有数据、tokenizer 和相应多模态依赖。公开数据集按其上游说明部署。[TextVQA 部署说明](https://github.com/AISBench/benchmark/blob/master/ais_bench/benchmark/configs/datasets/textvqa/README.md)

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

这个实验由 AISBench 读取图片和问题，分别以 1 和 8 并发向服务发送真实请求，每档最多取 100 条数据。预热另算。换题库只需改 `evaluation.workload.dataset`。例如自有图文数据可以这样写，绝对路径从发压机解释，样本格式和媒体的可访问性遵循上游数据集要求。[原生自定义多模态数据集](https://github.com/AISBench/benchmark/tree/master/ais_bench/benchmark/configs/datasets/mm_custom)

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

这个例子用于 JPEG。原生 `mm_custom_gen` 的默认模板使用 `file://`。`mm_type` 控制加载器怎样读取媒体，`prompt_mm` 控制服务收到的内容格式，二者需要匹配。路径模式要求服务能读到媒体路径。音频可以使用上游的 `vocalsound_gen_base64` 模板；自定义视频的 Base64 模式按 `num_frames` 抽取 PNG 帧，服务后端需接受对应表示。

| YAML 字段 | 对应 AISBench 参数 | 用法 |
| --- | --- | --- |
| `evaluation.workload.backend`、`evaluation.workload.dataset` | `--models`、`--datasets` | 任务名由远端安装解析。多个服务后端共用所绑定的服务。 |
| `evaluation.concurrency`、`evaluation.workload.requests` | `--batch-size`、`--num-prompts` | 并发填写正整数列表。条数填单值时每档相同，填列表时与并发逐项对应。 |
| `evaluation.workload.requestRate`、`benchmark.config.warmups` | `--request-rate`、`--num-warmups` | 原生数据集的请求速率和预热次数都可以填 0。用 `inputTokens` 制作定长 GSM8K 输入时，把预热次数写到 `evaluation.workload.warmups`。 |
| `evaluation.workload.stream`、`evaluation.workload.outputTokens` | `--stream` / `--no-stream`、`--max-out-len` | 首 token 等流式时延需要开启流式，输出上限以 token 计。 |
| `benchmark.config.pressureSeconds` | `--pressure --pressure-time` | 正整数秒，启用持续施压。例如 `60` 表示持续 60 秒。 |
| `benchmark.config.speculativeDecoding` | `--spec-decode` | 启用上游投机解码指标采集，需要服务提供相应指标。 |
| `benchmark.config.generationParams` | `--generation-kwargs` | 参数作为 JSON 对象传入，例如将 `temperature` 设为 `0.2`。 |
| `benchmark.config.summarizer` | `--summarizer` | 命名任务默认 `default_perf`。 |
| `benchmark.config.options` | 远端版本的其他性能参数 | 例如将 `cooldown` 设为 `0`。布尔、列表、对象按原生参数定义编码。服务、输出目录和已映射字段有冲突会报错。 |

Evaluator 自动选择 `aisbench-ssh`。其中 `evaluation.target.load.tokenizer` 映射到 `--path`。省略时使用原生模型配置的 tokenizer 设置。`evaluation.target.load.aisbench.workingDirectory` 可指定上游执行时的当前目录，复用旧 SSH 配置时也可沿用 `evaluation.target.load.aisbench.aisbenchWorkPath`。数据集覆盖作用于本次进程加载的原生配置，字典按键合并，数组整体替换。一个任务名包含多项时用 `datasets[].abbr` 选择需要修改的那项，其他项照常运行。`evaluation.target.load.ssh.knownHostsFile` 和 `evaluation.target.load.ssh.sshConfigFile` 可指定调用方托管的本地 SSH trust 文件，设置后仍保持严格主机校验。

已有完整原生配置时，设置 `evaluation.workload.type: native`。可用 `evaluation.workload.file: ./bench/run.py` 及可选 `files: [./bench/helper.py]`，或用 `evaluation.workload.remoteFile: /bench/run.py` 替代 `backend` 和 `dataset`。配置文件自行定义模型和服务，可读环境变量 `EVALUATOR_AISBENCH_MODEL`、`EVALUATOR_AISBENCH_BASE_URL`、`EVALUATOR_AISBENCH_API_KEY`。本地 Python 文件按摘要核对并上传，数据与模型在远端准备。

`run --dry-run` 在本地校验并列出任务。正式运行时检查远端版本，原生参数和数据集须由该版本支持。脱敏调用见 `measurements/cN/attempts/<attemptId>/performance/native-plan.json`。并发由原生配置决定时，产物放在 `measurements/configured/attempts/<attemptId>/` 下。仅制数或校验数据时按单元标识分配独立的尝试目录。对压测作业，文本产物在同目录的 `outputs/`，跳过的私有配置或不支持格式见 `collection.json`。报告按原生模型和数据集分组，保留请求数、吞吐和已有时延分位数的单位。缺组、请求失败或无法识别的结果在报告中单独标出。

## 一次运行采集推理性能和 Ascend profiling

[服务端采集示例](../../../plugins/aisbench/playbook/04-service-profiling.yaml)用同一个 SGLang 服务跑 TextVQA，并发 1 和 8 各执行正式轮和诊断轮。将服务地址、发压机、推理节点和 trace 路径改为实际部署值后运行：

~~~bash
arsi-evaluator run plugins/aisbench/playbook/04-service-profiling.yaml
~~~

AISBench 和 AgentX 使用同一个服务 profiler。日常实验用 `evaluation.collect: all` 或 `profiling` 选轮次，用 `evaluation.target.service.engine` 选 `vllm` 或 `sglang`。用 `evaluation.profiling.requests` 覆盖每档诊断请求数。正式轮的时延与吞吐来自 AISBench。诊断轮先单独预热一个请求，再用同一模型服务采集有界负载，证据位于每档的 `profiling/trace/`。[统一配置与产物目录树](./inference-workloads.zh-CN.md#产物目录树)

## 部分测量与指标来源

正式轮已有请求失败时，评测可能跳过诊断并将整档标为无效。已通过校验和归档的正式轮请求分组与引擎数据仍按各自的覆盖情况发布。读取时先看分组状态。纯性能评测没有对错判分，即使有待执行档位，手动启用的正确率也显示为不适用。

在 `metrics/service/requests.json` 中，定长和合成负载的归一化指标以当前 `data.points[i]` 为起点解析 `source`。例如 `/performance/values/groups/1/statistics/2/qps` 指向第二组第三行的原始吞吐值。原始列缺失或数值无效时，`value` 和 `source` 均为 `null`。
