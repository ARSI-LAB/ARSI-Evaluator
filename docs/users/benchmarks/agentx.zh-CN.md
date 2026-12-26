# AgentX 性能评测

> 调用全局采集接口前，请先为本轮评测独占采集窗口，再设置 `evaluation.profiling.exclusive: true`。所有控制端须共用同一个采集根目录。详见[独占控制与异常恢复](../../development/resource-lifecycle.md)。
>
> [English](./agentx.md) | 中文

日常实验可以通过 `evaluation.target`、`evaluation.workload`、`evaluation.concurrency` 和 `evaluation.collect` 选择负载和采集模式。[推理引擎压测配置](./inference-workloads.zh-CN.md)

AgentX 按脱敏记录重放一段对话中每次请求的长度、前缀复用、等待时间和子任务之间的依赖，用来测量模型服务的吞吐和延迟。AgentX 使用 [agentx-harness 1.0.7](https://inferencex.semianalysis.com/agentx/quickstart) 的 `agentx` 场景。

例如 `evaluation.concurrency: [1, 8]` 会先测 1 个会话，再测 8 个并行会话。一个会话中的子任务也可能同时发出请求，所以这里的 8 指会话数。每一档单独保存结果。用 `assessment.status` 看测量是否有效。这里没有标准答案，结果中省略 `assessment.passed` 和 `assessment.score`。

![AgentX 分别以 1 个和 8 个并发会话回放记录，逐档测量服务吞吐量与延迟](../imgs/09-flowchart-agentx-performance-v2.png)

## 硬件选择

实验顶层 `hardware: npu`（缺省值）使用现有 NPU 路径。设置 `hardware: gpu` 后，API 回放和 `telemetry.vllm` 仍可用；不要求回放机器安装 GPU。`telemetry.ascend` 与 GPU 选择冲突，`doctor`、`--dry-run` 和正式运行都会在启动采样前报错。GPU 硬件指标采集当前不支持。字段含义和续跑规则见[配置指南](../config.zh-CN.md#npu-与-gpu-选择)。

可使用 [GPU 服务 API 示例](../../../playbook/agentx/agentx-gpu-api.yaml)；该示例只回放请求，不采集设备指标。

## 准备与运行

推荐使用 `environment: local`。AgentX 在 Evaluator 所在环境通过模型 API 回放 Trace，不执行 Trace 中记录的真实工具操作，也不创建任务镜像或任务容器。可以在管理容器内运行，也可以直接在裸机运行；推理服务由用户提前手动启动，Evaluator 不启动或停止推理服务。

管理镜像已提供 Python、venv 和编译依赖，Evaluator 首次运行时在缓存目录自动安装独立的 AgentX venv，后续复用。直接在裸机使用 local 时，需已有 Python 3.11–3.13 和 venv 支持，可通过 `pythonExecutable` 或 `PYTHON_BIN` 指定解释器；只向独立 venv 安装 Harness，不自动安装裸机系统包或修改全局 Python。仍需独立任务容器时可显式使用 `environment: docker`，由 Evaluator 自动构建并准备任务环境。

模型服务需支持流式 OpenAI Chat Completions、`ignore_eos` 和 trace 指定的输出长度。默认使用官方 062126 256k 语料，服务应有至少 256k 上下文及足够余量；`full` 用于支持约 1M 上下文的服务。不会自动截断 trace 以适应较短的上下文。

第一次使用按 [AgentX 性能入门](../quick-start/agentx.zh-CN.md)完成安装、模型变量和 tokenizer 设置，再按 `doctor`、`run --dry-run`、`run` 的顺序执行配置检查和正式测评。该页提供完整命令；本文说明负载、测量口径和指标采集。`doctor` 执行下载探针，不推理；`--dry-run` 会按需下载数据并列出测量点。

按测评目标选择配置，不需要依次全部运行：

| 目标 | 配置 |
| --- | --- |
| 标准窗口与并发扫描 | [agentx-standard.yaml](../../../playbook/agentx/agentx-standard.yaml) |
| 在线模型 API，只统计请求与回放性能 | [agentx-model-api.yaml](../../../playbook/agentx/agentx-model-api.yaml)，不启用 telemetry |
| Docker 标准测评，裸机自动采集 NPU | [agentx-npu-docker.yaml](../../../playbook/agentx/agentx-npu-docker.yaml) |
| 前 50 条 Trace 完整回放，可能耗时较长 | [agentx-replay.yaml](../../../playbook/agentx/agentx-replay.yaml) |
| 两条 Trace，并采集 vLLM 与 NPU 4 指标 | [agentx-npu-replay.yaml](../../../playbook/agentx/agentx-npu-replay.yaml)，需先准备两个指标端点 |
| local 标准测评，裸机自动采集指定 NPU | [agentx-npu-local.yaml](../../../playbook/agentx/agentx-npu-local.yaml)，管理容器或直接裸机运行均可，多卡逐项填写 |
| 一次运行采集正式性能、引擎指标和 Ascend 算子 | [agentx-service-profiling.yaml](../../../playbook/agentx/agentx-service-profiling.yaml) |

### 本地部署与在线 API 的模型变量

| 变量 | 自建推理服务 | 在线模型 API |
| --- | --- | --- |
| `MODEL_NAME` | `/v1/models` 返回的模型 ID，包括启动时指定的别名 | 服务商公布的模型 ID |
| `MODEL_ENDPOINT` | 推理服务的 OpenAI 兼容 base URL，如 `http://127.0.0.1:8000/v1` | 服务商的 OpenAI 兼容 base URL，如 `https://api.example.com/v1`，不是网页聊天地址 |
| `MODEL_API_KEY` | 服务配置的密钥；无鉴权时填 `EMPTY` | 服务商签发的有效密钥 |

完整导出命令见[快速入门中的两种接入配置](../quick-start/agentx.zh-CN.md#2-填写-yaml-和模型变量)。自建服务由用户手动启动，只有具备监控访问条件时才启用 telemetry；NPU 自动采样读取 Evaluator 所在裸机指定设备，不会访问远端模型机器的硬件。

在线 API 使用 [agentx-model-api.yaml](../../../playbook/agentx/agentx-model-api.yaml)，省略整个 `telemetry`。只能测客户端观测的请求与回放性能，**不能采集服务端推理引擎或 GPU/NPU 硬件指标**，不会用本机指标代替。接口还需支持 AgentX 要求的流式 Chat Completions、`ignore_eos`、上下文和输出长度；提供 OpenAI 兼容地址不代表满足这些条件。

`MODEL_ENDPOINT` 可以是服务 origin、以 `/v1` 结尾的 base URL，或完整 `/chat/completions` 地址。模型别名、服务商模型 ID 与 tokenizer 仓库名称可不同；推荐直接在 YAML 中填写匹配模型的 Hugging Face `org/repo` 或本机 tokenizer 专用目录，Docker 会上传该目录。旧示例中的 `AGENTX_TOKENIZER` 只是该字段的环境变量写法。省略 `tokenizer` 或写 `${MODEL_NAME}` 时使用模型标识，只有模型标识同时是有效 tokenizer 仓库名时才能直接使用。

首次运行会下载 trace、tokenizer 和 Python 依赖，所需墙钟时间大于测量窗口。`HF_ENDPOINT` 遵循[现有数据接入设置](../config.zh-CN.md)，`HF_TOKEN` 用于受限 tokenizer；`PIP_INDEX_URL` 可以选择 Python 包镜像。

Trace 数据集公开，原有示例无需额外设置 HF_TOKEN。需要为数据下载提供显式凭据时，可设置 `benchmark.config.hfToken: ${HF_TOKEN}`，支持 SDK `env`，省略时使用执行进程的 HF_TOKEN；旧 hfTokenEnv 不再接受。tokenizer 由用户随推理服务准备并通过现有 tokenizer 字段提供本机目录，不增加 tokenizer 认证参数。

## 并发与配置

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

每个并发档独立测量，依次执行。`evaluation.concurrency` 控制会话树并发；`evaluation.workload.traces` 控制回放的完整会话数。

使用本地 `traces.jsonl` 时，Evaluator 按文件内容的 SHA-256 隔离回放缓存。在同一路径替换文件后，Harness 会按新内容准备数据。文件内容和 Harness 预处理参数都相同时，可以复用缓存，无需修改 YAML 或手动清缓存。

选择 `evaluation.workload.type: time-window` 时，每档默认测量 3600 秒。可以把 `evaluation.workload.durationSeconds` 改成任意正整数。下例每档测 60 秒，`vllm-tp2` 需要先在 [targets.yaml](./inference-workloads.zh-CN.md) 中登记。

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

seed 仍固定为 42，保留 0.25–0.75 起点窗口、官方预热及原始 Trace 等待处理。非 3600 秒时自动向 Harness 传入 `--unsafe-override`，保留上游有效性判断，并在本地标记 `comparable: false`、原因 `custom_duration`，不能作为正式一小时可比成绩。

`durationSeconds` 只控制测量窗口，不包含准备、预热和收尾，因此设置 60 秒不代表整个命令在 60 秒内结束。默认任务总预算 `run.timeoutSeconds` 为 10800 秒，无需为 60 秒测量修改。总预算须至少为 `durationSeconds + 3900` 秒；延长测量导致默认预算不足时，需同时增大 `run.timeoutSeconds`，运行前会拒绝不足的预算。

`replay` 用于完整执行文件前 N 个 trace，必须显式设置 `evaluation.workload.traces`。例如上面的 replay Playbook 选择前 50 个会话，使用 8 个会话树并发，从每个会话的第 0 条请求开始，主 Agent 和子 Agent 的所有请求都完成后结束。仍沿用官方重建、依赖和等待处理；关闭额外的单 token 预热，完整请求均进入 profiling。这个场景包含冷启动和会话排空，始终不可比正式一小时结果。`durationSeconds` 默认为 86400，是安全上限；默认任务预算 172800 秒。若上限先到、请求缺失、重复或被取消，测量点失败并保留部分产物，可新建运行重新测量。并发不能大于选定会话数。

replay 的时间参数是安全上限，完成有限请求后允许提前结束，因此使用源请求坐标覆盖率替代官方固定测量窗口的时长覆盖要求。实际测量窗口和指标仍由 Harness 导出，回放结果始终不可比正式场景；standard 保留官方时间窗口校验。

Trace 数量少并不意味着回放很快：单条来源可包含数十个主请求、后台分支及数小时的原始等待。Harness 1.0.7 的全局空闲压缩仅在整个系统空闲时跳过部分等待，不等同于逐请求删除延迟。给两条 Trace 设置 600 秒安全上限，可能在请求均成功时仍因未派发全部来源请求而失败。排查时同时检查 `harness.log` 的 `timeout_triggered`、分支统计和 `replay-coverage.json`；先区分安全截止与请求/分支缺陷，保留原始负载后增加预算，不通过忽略延迟或删减分支制造完整回放。

在 `evaluation.target.load.agentx` 下按需设置以下参数。

| 参数 | 类型 | 用途与默认行为 |
| --- | --- | --- |
| `tokenizerRevision` | 非空字符串 | 指定 Hugging Face 上 tokenizer 的分支、标签或提交。首次解析默认使用 `main`，Evaluator 记录解析出的版本和内容摘要。使用本地目录时必须省略此项 |
| `requestTimeoutSeconds` | 正数 | 单次请求的超时时间，单位为秒。省略时沿用 AgentX Harness 的默认设置 |
| `trustRemoteCode` | 布尔值 | 是否允许加载 tokenizer 仓库中的自定义代码，默认为 `false` |
| `networkLatency` | 对象 | 控制网络延时校准，详见下一节 |

回放记录决定每次请求的输出长度。AgentX 使用本地调度和 local 或 Docker 环境，每档测量一次。无需为它配置答题或判分工具。

### 网络延时校准

在 `evaluation.target.load.agentx` 中添加 `networkLatency`，使用官方 Harness 的 RTT 校准。省略整个对象时关闭，原始延迟和压测流程保持原有行为。local 和 Docker 均支持；探测由 Harness 在其执行环境中访问实际模型端点，`doctor` 与 `--dry-run` 不进行探测。

自动测量 TCP 握手 RTT：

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

已知平均往返时间时，可改用手动设置，单位为毫秒：

```yaml
networkLatency: # 放在 evaluation.target.load.agentx 下
  mode: manual
  meanMs: 5
```

`meanMs` 必须为非负有限数；手动模式不进行 TCP 探测，不能填写 `pingIntervalSeconds`。自动模式不能填写 `meanMs`。配置未知字段或混用两种模式的参数会在执行前报错。

常规压测的校准结果保存在 `metrics/service/requests.json` 和该档的 `performance/agentx-summary.json` 中。报告逐测量点显示校准模式、用于扣除的平均 RTT、探测总数/成功数/失败数，以及 TTFT、TTFO 和请求延迟的原始值与修正值（均值、P50、P95、P99）。修正分布直接读取官方 `network_adjusted_*` 导出，不在 Evaluator 中重算。ITL、吞吐和报告原有性能对比表继续使用原始指标。

`complete` 表示有可用 RTT 和对应修正指标；部分探测失败、探测记录缺失或部分修正指标缺失时记为 `partial`，保留已有数据和告警；没有可用 RTT 或修正指标时记为 `unavailable`。缺失值显示 `—`，不补成 0，也不让网络校准缺失替代请求测评的成功/失败判断。固定版本 Harness 对手动 `meanMs: 0` 可能不导出校准指标，此时明确显示不可用，原始指标仍保留。

自动模式的逐次探测保存在 `performance/outputs/profile_export_network_latency.jsonl`。手动模式使用配置的 RTT。离线报告从保存的测量结果读取校准数据。

平均 TCP RTT 校准只估算客户端到端点的网络往返，不能去掉所有代理、传输或客户端开销，也不会改变网络对实际吞吐和会话推进速度的影响。参数和指标定义见[官方网络延时校准说明](https://github.com/SemiAnalysisAI/agentx-harness/blob/master/docs/metrics-reference.md#network-latency-calibration-metrics)。

## 查看与重建结果

在 `<run_id>/report.md` 对比各档并发。脚本从 `metrics/index.json` 读取相对该索引的分类文件路径，以及各类指标的整体状态。各档位的采集状态见测量文件中的 `data.points`，证据路径相对运行根目录。已配置但没有样本的指标保留缺失原因；未启用项只有索引条目。

| 指标目录 | 分类文件 |
| --- | --- |
| `metrics/service/` | `requests.json`，正式轮的请求延迟分位数、吞吐、请求数和预热统计 |
| `metrics/engine/` | `engine.json`，KV Cache、运行与排队请求 |
| `metrics/resource/` | `host.json`、`npu.json`，服务节点与设备资源 |
| `metrics/execution/` | `operators.json`、`runtime.json`，算子、Shape、Runtime 下发和 Memcpy |
| `metrics/hardware/` | `hbm.json`、`pmu.json`、`cache.json`，带宽、流水线和缓存 |
| `metrics/parallelism/` | `communication.json`、`timeline.json`，卡间通信及其与计算的重叠 |

每档并发使用独立目录，例如 `measurements/c1/attempts/<attemptId>/`。`result.json` 分别记录执行情况（`executionStatus`）、测量是否有效（`assessment.status`）、清理情况（`cleanupStatus`）和测量数据（`result.payload.measurement`），`files.json` 记录清单、校验值和缺失项。各轮的 Harness 日志、逐请求导出和回放覆盖在 `performance/outputs/` 或 `profiling/outputs/`，诊断预热在 `profiling/outputs/warmup/`。各轮的会话与轨迹位于本轮的 `agent/`。

预热和正式测量分别统计。每档的分位数按该档请求计算，吞吐使用 Harness 的测量时长；token 用量汇总两个窗口中均有统计的字段。

要重新测量，请重新运行同一份 YAML。AgentX 每次都要连接模型服务，不能用 `--resume` 续跑或用 `retry` 补测。如果只想重建报告和分类文件，执行 `arsi-evaluator report <run-dir>` 即可。请保留当前格式的完整[运行目录](../reference/results.zh-CN.md)。

## vLLM 与 Ascend NPU 指标

`evaluation.target.service.telemetry` 可分别启用 vLLM 和 Ascend 采集；省略时只测会话性能，不探测监控端点、不调用设备工具。已有 AgentX Harness 负责 Prometheus 采集和 profiling/warmup 聚合，Evaluator 负责保存及展示各来源结果。

这些监控配置用于有监控访问权限的自建服务。直接使用在线模型 API 时不配置 telemetry，不能采集服务端引擎与硬件指标；模型 API 的响应不是 Prometheus 监控端点。

Evaluator 与 NPU 位于同一服务器、使用 `environment: local` 时，可以自动启动裸机采样，不需要提前运行 `ascend_metrics.py`。Evaluator 在管理容器中时通过 toolbox 控制通道调用裸机采样；直接在裸机运行时自动启动本机 Python 子进程，无需管理容器。在 `evaluation.target.service` 中配置：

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

设备号必须换成推理服务实际使用的 `npu-smi` NPU ID；不自动选择服务器的其他设备。未填 `chipId` 时，通过 `npu-smi info -m` 查询该设备的计算芯片，排除 MCU。例如，要选择 0 号设备上的 0 号芯片，将同一列表项的 `deviceId` 和 `chipId` 都设为 `0`。设备列表不得为空或重复；`deviceId`/`chipId` 不一定等于模型进程中的逻辑设备编号。

每个测量点在 Harness 启动前自动创建回环采样端点，端口自动分配，覆盖预热及正式测量。结束、失败、超时和取消后停止采样并关闭端口。采样所在裸机必须已有 Python 3.9+ 和 PATH 中的 `npu-smi`；各芯片独立执行有超时限制的只读查询。单卡故障保留其他卡和会话数据，报告显示逐卡诊断，不把缺失值补零。

`bash scripts/toolbox/run.sh` 自动准备经过令牌认证的裸机控制通道，只有 AgentX `run` 请求指定卡号时才开始查询设备。local 和 Docker 都优先使用该通道；未配置通道时，只允许在裸机直接启动标准库 Python 子进程。容器缺少通道时，`doctor` 检查失败，实际运行记录采样不可用原因，不回退到容器内查询。`doctor` 只检查控制通道或程序可用性，不查询设备；`--dry-run` 不启动采样。管理容器不映射 NPU，不需要安装 npu-smi。

使用 `environment: docker` 时，Harness 仍在独立任务容器中运行，采样仍在 Docker 宿主机执行。任务使用显式 host 网络访问模型及回环采样端点，任务容器也不映射 NPU。采样程序不提供模型启动或任意 shell 命令接口。

裸机采样只允许 `npu-smi info -m` 和显式设备/芯片的 `info -t usages|memory|power|temp`。不会执行 `npu-smi set`、改 device-share、安装包、改系统文件或绑定设备到管理/任务容器。仅在工作目录保存控制和诊断文件。Docker 示例见 [agentx-npu-docker.yaml](../../../playbook/agentx/agentx-npu-docker.yaml)；不需要手动启动采样脚本、额外的执行容器或 SSH Worker。

可使用[local Ascend 标准测评示例](../../../playbook/agentx/agentx-npu-local.yaml)。启动 vLLM 后，导出模型变量，在 YAML 中填写匹配的 tokenizer、`vllm.endpoint` 和实际设备号，再执行 `doctor`、`run --dry-run` 和 `run`。前两步不启动设备采样。InfraAgent 仍通过原 SSH Worker 运行这些 CLI 命令，只需在生成的 YAML 中加入上述采样配置；无需另起采样服务，也无需传入 NPU 采样端口。

外部已运行的采样服务继续使用 `endpoint` 配置；不能与 `mode: local` / `devices` 混用。Evaluator 只抓取外部端点，不启动或关闭该服务：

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

可直接使用 [Ascend 两条 Trace 示例](../../../playbook/agentx/agentx-npu-replay.yaml)，额外设置 `VLLM_METRICS_ENDPOINT` 和 `ASCEND_METRICS_ENDPOINT`。这两个 URL 必须是 Harness 执行环境能够访问的完整 HTTP(S) 指标地址，不能包含用户名、密码、查询参数或认证值。Docker 内的 localhost 指向容器自身，需要另外安排端口访问。

地址按 Harness 规则去除末尾斜线，未以 `/metrics` 结尾时追加该路径。两个来源可以使用同一监控地址，仍按指标名、模型标签和设备标签分别读取。

vLLM 端点使用服务的 `/metrics`。报告包含 KV cache 使用率、运行/等待请求、抢占、prefix cache 查询/命中和输入/输出 token；字段按实际版本明确匹配。Counter 显示测量窗口内增量及每秒速率，不使用启动后的累计值。Counter 按采集顺序累计相邻差值，服务重启后的计数重置也会记录。模型标签、端点和 profiling/warmup 分别计算，窗口内首个快照使用前一次采集值作基线。

上游原始 JSON/JSONL 保持不变。报告中的 Counter 使用按采集顺序计算的结果。速率分母为实际末次入窗快照与基线的时间差，时间差不为正时显示为空。窗口外快照不计入，因此 Counter 与逐请求 token 汇总可能存在采样边界差额；采样间隔内丢失的历史计数也无法恢复，报告不会用请求 token 数替换设备端计数。

硬件采样端使用 NPU 服务器现有的 Python 3 和驱动提供的 `npu-smi`，不需要额外 Python 包。

使用 SSH + 远端 Python Worker 下发容器任务时，也可以由 Worker 在裸机自动启动采样端、将动态端点注入上述 `ascend.endpoint`，并在 CLI 结束、失败或取消后停止采样。该部署只需要服务器已有 Python 标准库和只读 `npu-smi info`，不安装裸机依赖、不执行 `npu-smi set`。管理容器只下发任务，AgentX 在独立执行容器中运行；两者无需映射 NPU，只有推理容器映射实际计算卡。

这是可选的旧部署方式，常规 CLI 流程不依赖该 Worker。端点必须能从执行容器访问：AgentX Docker 的 host 网络可以访问裸机回环地址，其他网络方式需要明确可达的地址。若选择独立维护采样服务，可手动启动：

```bash
python3 dist/runtimes/agentx/assets/ascend_metrics.py \
  --device-id 4 --chip-id 0 --host 127.0.0.1 --port 18095
```

程序只执行带固定 `-i 4 -c 0` 的 usages、memory、power、temp 查询。目标采样间隔为 1 秒，每轮串行执行四条查询，实际更新间隔受命令耗时影响；单条命令默认超时 2 秒。可通过 `--interval` 和 `--command-timeout` 调整。快照有效期为 `max(3 × 采样间隔, 4 × 单条命令超时 + 采样间隔)`，默认 9 秒，避免上一轮有效快照在新一轮查询尚未完成时被过早判为失效。查询失败或超过有效期时 `/metrics` 返回 503，后续成功采样后自动恢复，不会把缺失数据记为 0。SIGTERM/SIGINT 会停止 HTTP 服务和采样线程；正在执行的查询最多等待其超时。

硬件报告按设备和芯片展示 NPU/AI Core 利用率、HBM 使用率/容量/带宽、功耗和温度，不将不同芯片的利用率合并为整卡利用率。HBM 容量单位沿用 npu-smi 的 MB，不用取整后的百分比推算精确已用内存。只有用户手动启动的推理容器映射计算卡；管理容器和任务容器不映射 NPU。配置填写裸机物理卡号，不能直接假设它等于推理容器内的逻辑设备号。

远端服务建议绑定回环地址，通过 SSH 转发访问，例如：

```bash
ssh -N -L 18094:127.0.0.1:18094 -L 18095:127.0.0.1:18095 user@server
```

SSH 认证属于部署操作，不写入实验 YAML。模型必须支持所选 Trace 的完整上下文和输出长度；262144 上下文的小模型仍需在单卡上实际验证。服务启动、模型安装及预检不计入请求指标。

`agentx-summary.json` 保存各来源的状态、标签序列、缺失指标、profiling/warmup 窗口及样本数；样本数统计上游 JSONL 中窗口内的不同快照，不等于 HTTP 抓取次数。上游聚合窗口可能延伸至最终采样，报告显示实际边界。原始 `server_metrics_export.json` / `.jsonl` 随该轮保存。临时抓取失败后沿用 Harness 的下一周期采集，不中止请求测评，也不丢弃已获得的监控统计；数据完全不可用或所需指标缺失时仍明确标记。离线 `report` 不访问设备或指标端点。

遥测只接受 v2 格式，支持多个设备、芯片和发现失败时的空端点。本机采样另在 Harness 产物中保存 `local-telemetry.json`，包含设备、芯片、动态端点和采样错误。来源状态表示所需统计的数据可用性：`complete` 表示所需指标有可用统计，不保证每次抓取成功；`partial` 表示部分数据或指标缺失；`unavailable` 表示无法获得可用统计。已有统计时，采样过程诊断保存在来源的可选 `warnings` 中，并在报告中展示。请求性能与监控状态分别判断，监控告警不改变 Harness 的 `submission_valid` 或请求性能可比性。

适配会把上游累计采集错误数写入原始导出的 `evaluator_collection_error_count`，并在摘要的可选 `telemetry.collectionErrors` 中保存。该计数是全部端点合计，只在报告中展示一次，不分配给每个来源，也不据此自动把所有来源改成 `partial`。摘要缺少该字段时显示“未记录”，不假定错误数为零。

## 用一份 YAML 切换性能测量和服务端诊断

在 [AgentX 优化模板](../../../playbook/agentx/agentx-service-profiling.yaml) 中设置 `evaluation.collect`。配置好服务、tokenizer 和共享目录后，每次切换模式只需改这一项。

| 模式 | 每个并发档执行的工作 | 报告内容 |
| --- | --- | --- |
| `performance` | 关闭采集的服务上运行正式负载 | 请求吞吐、token 吞吐、TTFT、TPOT、ITL、请求时延，以及 KV Cache 和队列 |
| `profiling` | 一棵树预热，再采集一次有界回放 | 所选诊断类型的证据及原始文件位置 |
| `all` | 每档并发先执行正式轮，再执行诊断轮 | 一份报告按并发对齐两轮结果，诊断失败时仍保留正式成绩 |

```bash
arsi-evaluator run playbook/agentx/agentx-service-profiling.yaml
```

示例在正式和诊断两轮都使用相同的前 8 棵会话树，分别按并发 1 和 8 回放。省略 `evaluation.profiling.traces` 时，每个诊断档的树数等于会话并发数。一棵树可以发送多次请求。`evaluation.workload.type: time-window` 保留 Harness 的预热和正式窗口，诊断始终使用有界回放。请求级 TPOT 为一次成功请求的（总时延 − 首 token 时延）除以（输出 token 数 − 1），仅纳入至少两个输出 token 的请求。

正式轮从服务的 `/metrics` 每秒采样，并保留正式时间窗口内的原始 JSONL。默认读取 vLLM 的 KV Cache 使用率、运行和等待请求数。用 `engineMetrics` 可指定其他 Prometheus 名称。Gauge 显示每组标签的均值、峰值和样本数，Counter 显示增量；重置或缺失会标为 `partial`。省略时只执行正式轮。

| `evaluation.profiling.preset` | 服务准备及采集内容 |
| --- | --- |
| `full`（显式 collect 的默认值） | 在同一次诊断回放中开启服务 profiler，收集所有可用指标类型。在推理节点使用回环服务地址并指定物理卡号（例如 `devices: [0, 1]`），同时启动系统资源采样及 msprof 的 HBM、L2 计数器采集。 |
| `timeline` | 为 vLLM Ascend 启用 torch profiler，并将服务启动参数 `--profiler-config` 中的 `torch_profiler_dir` 和 YAML 的 `traceDirectory` 指向同一共享目录。协调端通过 `/start_profile` 和 `/stop_profile` 控制服务，只读取本轮新增的 rank。SGLang 用户设 `engine: sglang`，服务会收到本档的独立输出目录。 |
| `compute` | 在服务主机使用本机回环地址和已配置 CANN 的 `msprof`、`npu-smi`，指定 `devices: [1]` 等物理卡号。按 PipeUtilization 采集 Cube、Vector、MTE 等已导出字段。 |
| `bandwidth` / `cache` | 使用相同的本机设置。分别采集片上内存读写带宽或 L2 Cache 命中指标，实际字段取决于硬件和 CANN 导出。每次诊断只选一种。若 CANN 只导出命中及缺失后重分配次数，报告保留原始计数，并列出“命中 /（命中 + 缺失后重分配）”的口径。 |

综合诊断的服务配置与 timeline 相同。要查看 Shape 和框架显存分配，在 vLLM Ascend 启动参数 `--profiler-config` 中设置 `torch_profiler_record_shapes: true` 和 `torch_profiler_with_memory: true`。多卡服务运行实际跨卡负载后可查看 HCCL 数据。各类型在报告中标明来源、覆盖数和缺失原因，`metrics/index.json` 提供分类数据入口。

| 优化问题 | 证据 |
| --- | --- |
| Host 有没有供给瓶颈 | 服务节点 CPU 忙碌率及 I/O 等待、总/可用内存、按块设备的读写次数、读写字节、I/O 时间，以及各网口收发字节。主机视图取决于采样进程所在命名空间，块设备与分区分别列出。 |
| NPU 和显存如何使用 | 指定物理芯片的利用率、HBM 容量与占用率。框架 allocated / reserved / active 内存另按 rank、组件报告。 |
| 时间花在哪、计算单元忙不忙 | 原生算子和 Shape、Runtime、Memcpy、设备时间线、逐 kernel 的 Cube / Vector / MTE 数值。PMU 列的统计按导出行计算，保留各列原始单位。 |
| 显存或缓存是否受限 | 优先读取 rank 数据库 HBM 表的通道读写时序（Byte/s 转十进制 MB/s）；服务版本也可能将其写到 msprof CSV。L2 从实际导出读取，保留命中及缺失重分配的口径。 |
| 多卡通信拖慢了多少 | 每个 rank 的 HCCL 调用耗时、等待、计算重叠，以及通信矩阵中各链路的传输类型、大小、耗时和带宽。不同 rank 的时间独立统计。 |

每个并发档的 `profiling/trace/` 保留新增的 API 进程 trace 和 rank 文件，包括原生分析目录、profiler 数据库、元信息和可重分析的原始数据。每个 rank 的 `evaluator-artifacts.json` 按相对路径列出文件和大小。分析多卡通信时，可从 `ASCEND_PROFILER_OUTPUT/communication.json` 查看逐次调用，从同目录下的 `communication_matrix.json` 查看链路。磁盘需求随 rank 数和采集窗口增长。专项计数器覆盖 profiler 开启到停止的窗口，包含回放客户端的准备和收尾。

模板中的 `devices: [0, 1]` 指向同机推理服务使用的两张物理卡，请按部署调整。如果压测端通过网络访问推理服务，移除本机卡号，使用共享 trace 目录和服务节点的 `nodeMetrics`。磁盘、网络的计数器同时提供窗口增量和按实际采样时长计算的每秒速率。

时间线报告列出每个 rank 的热点算子、输入 Shape、Runtime 调用和 Memcpy，以及 HCCL 的执行时间和与计算重叠的时间。重叠按同一设备时钟上的区间求交；缺少相应事件时显示为缺失。多 rank 时报告标出未被计算覆盖的通信时间最长的 rank。能导出 Shape 的服务端 profiler 和 CANN 版本才能提供 Shape。只有主机事件时状态为 `host-only`。协调端需要 Python 3.11–3.13，原始 rank 需要离线解析时可用 `evaluation.target.service.analysisPython` 指向安装了匹配 torch_npu 的解释器。

在同机使用回环地址时，设置 `evaluation.target.service.devices: [1]` 也会在诊断期间读取服务主机的 CPU 忙碌率、可用内存、各网口收发字节，以及所选物理 NPU 的利用率和 HBM 占用。记录保留采集所在主机或容器可见的网络接口。服务在容器里时可用 `evaluation.target.service.samplerPython` 指定在该容器中执行 Python 的程序，该程序需转发标准输入，且能以相同路径访问 Evaluator 的 AgentX 脚本和结果目录。

诊断轮还可指定服务节点的 Prometheus exporter。以下名称适用于 node_exporter；NPU 显存、利用率等需按设备 exporter 实际暴露的名称配置。同名序列按标签分开，保留 endpoint 及时间戳。

```yaml
evaluation:
  target:
    service:
      traceDirectory: /data/shared/agentx-traces
      nodeMetrics:
        endpoint: http://inference-node:9100/metrics
        names: [node_cpu_seconds_total, node_memory_MemAvailable_bytes, node_network_receive_bytes_total]
```

`concurrency: [1, 8]` 和 `collect: all` 会依次运行并发 1 的正式轮、诊断轮，再运行并发 8 的两轮。正式轮结果写入 `measurements/c1/attempts/<attemptId>/performance/`、`measurements/c8/attempts/<attemptId>/performance/`，诊断的原生 rank 导出在 `measurements/c1/attempts/<attemptId>/profiling/trace/`、`measurements/c8/attempts/<attemptId>/profiling/trace/`。若诊断失败，已验证的正式轮仍用于比较。单轮模式仅创建所选轮次。每档的 `run.timeoutSeconds` 须覆盖压测和 trace 导出。服务共享目录保留源 trace。

使用 `collect: all` 时，两轮都完成并通过检查，整档才有效。正式轮的必需文件缺失、轨迹未写完或归档失败时，会跳过诊断轮。在[结果文件](../reference/results.zh-CN.md#判断一次尝试)中可区分整档结论和已经保存的单轮数据。

[返回用户手册](../README.zh-CN.md) · [快速上手](../quick-start.zh-CN.md)

[产物规范](../reference/artifacts.zh-CN.md)
