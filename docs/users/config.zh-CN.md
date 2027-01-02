# 渐进式实验配置

> [English](./config.md) | 中文

先选 `benchmark`，再按评测协议填写实验参数。下表列出三个内置领域，都用 `arsi-evaluator run <实验文件>` 启动。

| 想做什么 | 需要提供 | 怎样控制规模 |
| --- | --- | --- |
| 答题或操作工具（`harness`） | 题库和 `services`。要换作答工具可写 `evaluation.solver` | `run.maxUnits` 限题数，`scheduler.concurrency` 限同时执行的任务数 |
| 测推理服务（`infer-engine`） | `evaluation.target` 和 `evaluation.workload` | 在负载中设请求量或会话数，用 `evaluation.concurrency` 选择并发档 |
| 测已有算子（`operator`） | `benchmark.config.manifest` 指向候选清单 | 按清单和操作选择候选，本机串行执行 |

[分场景示例](#按场景选择配置) · [字段、类型与默认值](reference/experiment-yaml.zh-CN.md) · [结果文件](reference/results.zh-CN.md)

首次运行可直接用[两题示例](quick-start.zh-CN.md)。已有 YAML 时，先[查看实际配置](#查看实际配置)，核对默认值后再调整。

选择 `services.<name>.auth: native` 时，Solver 使用官方登录，省略 `base_url`、`api_key`、`api`、`provider` 和 `gateway`。详见[原生订阅登录](native-auth.zh-CN.md)。

[SWE-bench Pro Public V2](benchmarks/swebench-pro.zh-CN.md) 默认使用 `harness`。复测历史补丁时选择 `protocol: patch-replay`，通过 `evaluation.sourceRun` 指定来源运行目录，省略服务和 Solver。

例如测 WorkBuddy Office 时，题库已预设验证方式和运行环境。只需填入模型服务和场景。

Harness 实验可以在 `gateways` 声明共享网关，在 `services.<名称>.gateway` 引用。网关服务按 Solver 选择默认协议，支持与 API Key 直连混用，见 [Magpie 接入与单题示例](gateways.zh-CN.md)。

实验 YAML 可以只声明模型服务和 Benchmark，框架通过插件 Profile 补齐其余参数：

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}

benchmark:
  name: workbuddy
  scenario: office
```

直接使用 [Office 示例](../../playbook/workbuddy/workbuddy-office.yaml) 或 [DeepSWE 示例](../../playbook/deepswe/deepswe.yaml)。DeepSWE 默认版本为 1.1；WorkBuddy 默认 code，支持 code、office、web、security。来源固定到现有 Git revision 或归档摘要，未知版本和场景会报错。

正式 YAML 见 [Playbook 导航](../../playbook/README.md)，各任务的版本、评分和执行条件见 [Benchmark 指南](benchmarks/README.zh-CN.md)。

Terminal-Bench 用 `benchmark.name: terminalbench`，默认版本为 `2.0`。SWE-bench Verified 用 `benchmark.name: swebench`，默认版本为 `1.0`。GSM8K、HumanEval 和 MMLU 也有默认缓存设置。模型预算、题目范围、独立裁判和自定义作答工具在实验里指定。使用 Ray 的示例通常只需填写 `scheduler.name: ray` 和并发数。未指定连接地址时，正式运行会准备本机 Ray 集群。

Terminal-Bench 的版本、任务镜像与支持条件见 [Terminal-Bench 指南](benchmarks/terminalbench.zh-CN.md)。

## 按场景选择配置

省略顶层 `protocol` 时采用 Benchmark Profile 的默认协议。如果 Profile 及其父级都没声明默认协议，实验必须显式设置 `protocol`。声明了支持列表时，只能选择列表中的协议。`benchmark` 选择来源、版本、场景和题库参数，`evaluation` 配置协议专属选项，`run.preparation.mode` 控制准备方式。

修改已有配置时，把作答工具和验证器写进 `evaluation.solver` 和 `evaluation.verifier`。推理压测的目标、负载、并发和采集方式放在 `evaluation` 下。`components` 和 `protocolOptions` 属于内部配置，不能直接填进实验 YAML。用 `arsi-evaluator inspect <实验文件>` 查看实际选择。旧格式的运行请用当时的版本读取。

下面的 Harness 示例只跑一道 GSM8K。

```yaml
services:
  default:
    model: "${MODEL_NAME}"
    base_url: "${MODEL_ENDPOINT}"
    api_key: "${MODEL_API_KEY}"
benchmark: gsm8k
run:
  maxUnits: 1
```

这份 AISBench 配置每档压测 100 条 TextVQA 输入，先测性能，再收集诊断数据。把配置保存到包含 [targets.yaml](../../plugins/aisbench/playbook/targets.yaml) 的目录，并先按实际服务、发压机和安装路径修改 `vllm-tp2`。也可以[直接写入目标配置](benchmarks/inference-workloads.zh-CN.md)。

```yaml
protocol: infer-engine
benchmark:
  name: aisbench
evaluation:
  target: vllm-tp2
  workload:
    type: dataset
    dataset: textvqa_gen_base64
    requests: 100
  concurrency: [ 1, 8 ]
  collect: all
```

算子评测从清单读候选和参考实现，默认执行 `evaluate`。`benchmark.config.operation` 还可选 `precision`、`bench`、`profile` 或 `full-call`。省略 `services`、`benchmark.scenario` 和 `evaluation`。运行前按[算子指南](benchmarks/kernel-npu.zh-CN.md)准备清单和设备。

```yaml
protocol: operator
benchmark:
  name: kernel
  config:
    manifest: ./kernels.json
```

## 配置名称与默认值

| 名称 | 你要决定什么 | 例子 |
| --- | --- | --- |
| `benchmark` | 选择题库、负载工具或候选来源 | `gsm8k`、`aisbench`、`kernel` |
| `protocol` | 用哪种方法评测 | `harness`、`infer-engine`、`operator`，或由[插件注册](../development/add-domain.md)且该 Benchmark 支持的协议名 |
| `evaluation` | 设置该方法的行为 | 作答工具、验证器，或压测目标和负载 |
| `services` | Harness 要调用的模型和认证引用 | `services.default`、`services.judge` |
| `environment` | 在哪执行 | 本机 `local`、容器 `docker` |
| `scheduler` | 怎样分发任务 | `local`、`ray`，具体支持情况见各评测指南 |

Benchmark 的 Profile 是一组默认配置。例如选 `workbuddy` 的 `office` 场景后，会自动带上对应数据来源、验证器和默认预算。先使用默认组合，有需要再改；用 `inspect` 查看最终用了什么。

框架默认使用 Docker、单机调度（并发 1）、本地存储和 Markdown 报告，各评测可提供自己的默认值，例如 `kernel` 使用本机环境。未指定 `output.directory` 时，框架在安装目录的 `results/<Benchmark 名>/<YAML 文件名去掉扩展名>/` 下保存各次运行。用 `inspect` 确认实际位置。

显式填写 `output.directory` 可以覆盖默认位置；此时相对路径仍相对实验 YAML。已有运行需要续跑时，应保留原来的输出目录配置；`inspect` 输出和运行保存的配置会记录实际输出目录。Harbor 缓存默认使用系统用户缓存目录，可通过 EVALUATOR_CACHE_DIR 或 benchmark.config.cacheDir 覆盖；Security 必须使用 Linux 原生目录，不能解压到 Windows 或 /mnt/c、/mnt/d。

本地做题时，如果题库提供准备计划且没有另设准备方式，默认边准备边执行。有空位时，准备好的题就能开始。选 `run.preparation.mode: batch` 会等整批准备完成再执行。没有准备计划时按需准备。内置推理压测默认逐项准备。具体并发和默认值见[并发说明](concurrency.zh-CN.md)。

组件支持字符串简写，例如 `reporter: markdown`、`metrics: [harbor-score, success-rate, duration, usage]`，以及 `{ name, config }` 完整写法。Environment 的 platform 与 Scheduler 的 concurrency、nodes 支持平铺；与 config 重复提供同一参数会报错。更换插件名称会清除上一实现的专属配置。

默认选择全部任务，单题失败后继续其他题（`run.onError: continue`）。能否续跑取决于保存的 `protocol.recovery`，见[结果指南](reference/results.zh-CN.md)。

## NPU 与 GPU 选择

在实验 YAML 顶层设置 `hardware`，作用于整个实验：

```yaml
hardware: npu # npu 或 gpu；省略时默认 npu
```

用户 YAML 覆盖 Profile 默认值，未指定时使用 NPU。`inspect` 和保存的运行配置记录实际选择，Ray 节点接收同一值。该字段不探测本机设备，不启动或切换远端模型服务，也不将 CUDA 题目转换为 NPU 题目。无需加速卡的任务在两种选择下行为相同。

| 场景 | `npu` | `gpu` |
| --- | --- | --- |
| AgentX API 回放、vLLM 指标 | 支持 | 支持 |
| AgentX `telemetry.ascend` | 使用 Ascend 采集 | 配置冲突，运行前报错 |
| Kernel 精度、计时与 profiling | 使用 NPU | 运行前报 GPU 后端尚未实现 |
| Harbor 题目明确要求 GPU | 报题目与所选硬件不匹配 | 报 GPU 任务执行尚未实现 |

普通模型 API 调用不要求 Evaluator 所在机器有 GPU/NPU。GPU 硬件采集和任务设备挂载当前不支持。硬件不匹配的题目记录为失败，后续处理遵循 `run.onError`，不会静默跳过或替换硬件。

公开 YAML 省略 `hardware` 时选择 `npu`，保存配置始终记录展开后的值。修改硬件选择后须新建运行。离线 `report` 不访问设备。

## 按需增加参数

```yaml
benchmark:
  name: deepswe
  version: "1.1"

environment:
  platform: linux/amd64

scheduler:
  concurrency: 8

run:
  unitIds:
    - fastapi-deprecation-response-headers
  timeoutSeconds: 18000

output:
  directory: ./results/my-experiment
evaluation:
  solver:
    name: dsh
    # service: default
```

上面的片段需要与 `services` 一起使用。Harness 默认用 `simpleagent` 作答。选择 `dsh` 时默认使用原生 Profile。需要额外插件时才设置 `evaluation.solver.config.resources.path`。未指定 `evaluation.solver.service` 时，先找 `services.default`，其次选唯一的服务。存在多个服务且没有默认项时，需要显式指定。直连服务协议缺省为 openai-completions，网关服务按 Solver 选择协议。模型预算由 Harness 和模型服务管理。

### 整题与阶段超时

```yaml
run:
  timeoutSeconds: 7200        # 整题上限，单位秒
evaluation:
  solveTimeoutSeconds: 3600   # 可选：解题阶段上限
  verifyTimeoutSeconds: 600   # 可选：评分阶段上限
  # scoreAfterSolveTimeout: false   # 解题超时直接计有效 0 分
```

`run.timeoutSeconds` 保留为单个 attempt 的整题上限。框架默认值为 7200 秒（2 小时）；所选 Profile 或 YAML 显式提供的整题值仍优先于框架默认值，已有示例的显式值不会自动改写。

解题和评分分别选择自己的时限：显式 `evaluation.solveTimeoutSeconds` / `evaluation.verifyTimeoutSeconds` 优先，其次采用任务 `agent.timeout_sec` / `verifier.timeout_sec`。对应两处均未设置时，不额外创建该阶段的时限，只遵循整题上限。两个新字段均为可选正整数；省略表示不覆盖任务声明，`0`、`null` 和负数不是关闭时限的方法。

阶段时限从进入对应阶段开始，到期时结束该阶段。整题时限一直生效，到期时结束当前评测。提前环境准备与清理使用各自时限。

`evaluation.scoreAfterSolveTimeout` 控制本次 run 的质量型评测如何处理解题超时。省略或设为 `true` 时，在整题剩余时间内用已有产物评分。设为 `false` 时跳过 verifier，整题计有效 0 分。解题耗尽整题时限时，超时步骤没有剩余时间启动 verifier。

解题和验证时限、超时后判分、保存答案这四项都属于 Harness 的 `evaluation` 配置。整题时限仍由 `run` 控制。Ray 协调端、worker 和 Jobs 应使用同一版本的评测程序。

下载源、代理及镜像获取方式使用独立的 [网络 YAML](network.zh-CN.md)，由 `--network` 指定。

Pi / SimpleAgent 和内置 Judge 对显式 `base_url` 的 OpenAI Chat Completions 服务遵循同一输出规则：配置 `services.<服务>.maxTokens` 时发送该上限；省略时不发送 `max_tokens` 或 `max_completion_tokens`，由 API 服务决定回复上限。SDK 必需的模型预算仍用于本地上下文管理，不构成隐含的请求输出限制。通过已注册 Provider 使用模型时保留其 SDK 协议默认值；其他外部 Agent 保留各自的模型配置机制。

Pi 的本地模型预算依次使用显式 `maxTokens`、随包发布的 [模型默认配置](../../src/runtimes/pi/model-defaults.json)、已注册模型参数，最后为 `128000`。默认配置支持模型 ID 或 `provider/模型 ID`，后者优先；配置参与运行时内容摘要。服务端仍可能因自身回复或上下文限制截断；Evaluator 会保留真实终止原因，不将截断回复当作合法评分。

### 思考强度

在 Solver 选择的模型服务里配置 `reasoningEffort`。

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
    api: openai-completions
    reasoningEffort: max
```

可选值为 `minimal`、`low`、`medium`、`high`、`xhigh`、`max`。显式配置时，由所选 Harness 设置主 Agent 的思考档位，并按自身规则决定支持哪些档位、以什么格式发送，以及辅助请求是否继承。省略字段时沿用 Agent 和模型服务的默认行为。指定的档位会保存到解析配置、导出配置和续跑指纹中。

SimpleAgent 和 Pi 设置会话的 `thinkingLevel`。JiuwenSwarm 在选中的模型配置上设置 `reasoning_level`。Hermes 使用原生 `--reasoning`。DeepAgents 将 `reasoning_effort` 交给支持该参数的 `build_agent_for_run` 工厂，工厂可以为主图和子 Agent 分别构建模型实例。各 CLI 的原生入口和协议限制见 [Solver 配置指南](solvers.zh-CN.md)。

Judge 采用自身选择的 Service 档位。AgentX 在回放 worker 组装请求时应用配置的档位，可覆盖原始轨迹中的值。Dify 的工作流发布功能需要单独实现，当前遇到显式 Service 覆盖会报配置错误。

使用 LiteLLM 等会转换协议的服务时，还需要核对网关实际发送给上游的请求。网关负责将 Service 协议转换为模型厂商协议。

### 环境准备时限

```yaml
run:
  preparation:
    concurrency: 8
    environmentTimeoutSeconds: 600 # 可选：并发为 1 时的单环境基础时限
    # roundTimeoutSeconds: 7200    # 可选：整轮上限，不乘并发
```

单任务的求解环境和验证环境分别从实际准备开始计时，实际时限为 `基础时限 × min(有效准备并发, 10)`。排队、就绪后等待执行不计入。Local 的有效并发取准备并发与待准备任务数的较小值；Ray 再受所在节点槽位数限制，不使用集群总并发。系数在本轮分配完成后固定，尾部任务不缩短时限。

基础时限优先取显式 `run.preparation.environmentTimeoutSeconds`，其次取任务对应环境声明，再取 Benchmark 缺省值。Harbor 保留求解、独立验证环境各自的 `build_timeout_sec`，缺省为 `defaults.buildTimeoutSeconds`；记录型题库缺省为 600 秒，OfficeQA Pro V2 和 AgentX 为 3600 秒。验证镜像与 verifier runtime 准备共享验证阶段时限；没有独立镜像但需要 verifier runtime 时，也执行验证准备限时。两个新配置均为有限正数秒数，缺省不写入配置，最终毫秒值不能超过 Node timer 范围。

默认没有整轮准备上限。显式设置 `roundTimeoutSeconds` 时，Local batch 与 Ray 按整轮墙钟计时；Local pipeline 只统计有准备工作进行的时间，仅等待执行时暂停，网络和构建等待仍计时。该上限不乘并发。没有 `planRun()` 的外部插件不创建准备轮次，其 attempt 内准备仍受整题时限约束；单环境准备阶段采用相同倍率，并累计对应阶段的准备忙时间。

准备超时记为 `ENV_PREPARATION_TIMEOUT`，不产生评分，也不自动重试；`onError: continue` 时允许其他正常任务继续，清理或存储故障仍可能要求停止。基础值 600 秒、有效并发 32 时，单环境最多等待 6000 秒；基础值 1800 秒则为 18000 秒。需要缩短等待时降低基础值，或显式设置整轮上限。

可用 `roundTimeoutSeconds` 限制整轮时间，用 `environmentTimeoutSeconds` 指定单环境准备时限的基础值。配置身份包含 Profile 展开后的设置。改变设置后新建运行，不要修改已有清单绕过检查。

## 指定起始题目与题数

以下按题选取的写法适用于 Harness。推理压测请改用[负载和并发设置](benchmarks/inference-workloads.zh-CN.md)。

`run.offset` 表示跳过前多少道题，必须是非负安全整数；省略或设为 `0` 时从第一题开始。`run.maxUnits` 表示本次最多运行多少道题，必须是正整数；省略或设为 `null` 时运行剩余全部题目。例如，从第 11 题开始运行 5 道题（第 11～15 题）：

```yaml
run:
  offset: 10
  maxUnits: 5
```

默认按 Benchmark 枚举顺序选题。同时设置 `run.unitIds` 时先筛选候选题目，仍保留来源顺序。将 `run.sampling.strategy` 设为 `random`、`run.sampling.seed` 设为 `42` 后，再按固定种子打乱候选顺序。随后跳过 `offset` 道题，最后取最多 `maxUnits` 道题。要按原题库位置连续运行，请省略 `unitIds` 和 `sampling`。

剩余题目不足 `maxUnits` 时运行实际剩余题目；`offset` 大于或等于候选题数时会报选题为空。CLI 和 SDK 均支持 YAML 中的这两个参数，`--dry-run` 使用相同规则，可在正式运行前查看所选任务 ID。续跑需保持原来的 `offset` 和其他选题配置。CLI 的 `--unit-ids-file` 会覆盖 YAML 选题，忽略 YAML 中的 `offset`、`maxUnits` 和 `sampling`。

## Hugging Face 受限数据认证

GPQA 使用受限仓库 [Idavidrein/gpqa](https://huggingface.co/datasets/Idavidrein/gpqa)，OfficeQA Pro V2 也需要访问授权。先用自己的 Hugging Face 账号接受数据集访问条件并获得权限，再创建具有该仓库读取权限的 [User Access Token](https://huggingface.co/settings/tokens)。Token 不会替代数据集访问审批，模型 API key 也不能用作 HF_TOKEN。

在 YAML 中像模型 key 一样直接引用环境变量，SDK 的 `env` 也可提供此值。以 GPQA 为例，完整配置见 [GPQA 全量配置](../../playbook/gpqa/gpqa-simpleagent.yaml)：

```yaml
benchmark:
  name: gpqa
  config:
    hfToken: ${HF_TOKEN}
```

10 个 HF 记录型题库（gsm8k、mmlu、mmlu_pro、math500、gpqa、mgsm、triviaqa、humaneval、simpleqa、healthbench）、OfficeQA Pro V2 和 AgentX 均支持 `benchmark.config.hfToken`。DROP 直接下载 AllenAI 官方原始数据包，不使用 hfToken，配置仅支持 cacheDir。旧 `hfTokenEnv` 字段不再接受。公开数据可省略 hfToken，避免引入不必要的必填环境变量；GPQA 和 OfficeQA 示例显式声明认证。

AgentX 的 Trace 数据集公开，原有示例不需要额外设置 HF_TOKEN。tokenizer 由用户随推理服务准备，按现有 tokenizer 字段提供相应模型的本机目录，不增加 tokenizer 认证参数。WorkBuddy 的现有公开归档不要求 HF token。

配置保存和导出只保留变量引用，不保存展开值。Ray 消息及 Jobs 重试文件删除显式凭据字段，执行节点使用自身固定名称的 HF_TOKEN；未显式配置 hfToken 时也可从该变量读取。不自动读取 `hf auth login` 的本地缓存。WSL 中可以交互输入，避免把值写入命令历史：

```bash
read -rsp 'HF token: ' HF_TOKEN
printf '\n'
export HF_TOKEN
```

也可将只有 token 的 UTF-8 文本文件放在 Windows，再在 WSL 中读取，例如 `export HF_TOKEN="$(cat /mnt/c/Users/your-name/Desktop/hf_token.txt)"`。不要把 token 值写入 YAML、命令参数、聊天或结果。使用其他环境变量名时直接引用，例如 `hfToken: ${DATASET_TOKEN}`；Ray 节点仍需配置 HF_TOKEN。认证请求建议使用官方 `HF_ENDPOINT=https://huggingface.co`；镜像对 gated 数据的支持可能不同。权限要求见 [HF gated datasets](https://huggingface.co/docs/hub/datasets-gated)。

## Docker 原生状态存储

默认使用 `storage: container`。每次求解尝试拥有独立容器，条件允许时可以将原生 HOME、配置和数据目录放在有上限的内存文件系统中。

```yaml
environment:
  name: docker
  config:
    runtimeState:
      storage: tmpfs
      size: 512MiB
```

`tmpfs` 必须指定正整数大小，单位为 `KiB`、`MiB` 或 `GiB`。`container` 不接受 `size`。仅挂载求解容器的 `/opt/evaluator-agent/state/native`，允许执行 Skill 脚本，禁用设备和 setuid。候选交付目录、依赖、题目、独立缓存与临时目录、轨迹和用量检查点仍在磁盘上。Docker 停止时会清空 tmpfs，需要在重启后延续状态的多步任务自动使用容器可写层。如果 Compose 的主服务已声明 `tmpfs`，请保留默认存储方式，Evaluator 会拒绝覆盖已有挂载。实际存储方式见求解环境元数据 `runtimeState.storage`。

Docker 内存限制由题目决定，tmpfs 用量会占用容器内存。内存紧张、插件较大或需要在重启后读取状态时使用默认值。清理时移除容器和随附的匿名卷，保留用户具名卷与宿主挂载。

## 本机模型服务与 Docker

隔离网络的任务通过本次 Attempt 专属的数据套接字访问模型网关。求解进程可以继续使用镜像中的非 root 用户，网关的网络策略控制接口只在网关容器内可见。

如果本地服务无需鉴权，但客户端要求填写 `api_key`，建议按服务说明使用 `EMPTY` 等不易与答案混淆的占位值。框架会检查结果中的字符串和字段名。对于仅由 1 至 3 个英文字母或数字组成的值，框架检查它是否独立出现。例如，使用 `x` 时，`finalText`、`linux` 和 `x64` 都可以正常保留。回答中单独出现的 `x` 仍可能被遮盖或拦截。

在原生 Linux Docker（包括 WSL 内独立启动的 daemon）中，宿主的 `127.0.0.1` 与容器的回环地址属于不同网络命名空间。框架将宿主回环模型地址映射到 `host.docker.internal`；该别名指向宿主网关，不会让只监听 `127.0.0.1` 的服务自动接受网桥连接。

本机运行 LiteLLM 等模型服务时，应提供 Docker 私有网桥可访问的监听地址，或增加只绑定该网桥的转发入口。需要同时保留宿主回环访问时，可继续监听回环地址并单独转发网桥连接。容器与服务的实际网络路径必须经过预检：使用实际 Solver 镜像、映射后的 endpoint 和相同 Harness 发起一次请求；仅在 CLI 所在宿主请求成功不足以证明容器可访问模型。连接失败且用量为零时，先检查监听地址、网关映射与代理绕过配置。

## 验证器与裁判模型

DeepSWE 和 Security 使用 shell 验证；Code 使用上游程序评分；Office 默认关闭可选模型评分。Office 如需开启，增加 `services.judge` 并将 `evaluation.verifier.service` 设为 `judge`。

WorkBuddy Web 必须用模型判分，默认使用默认服务。若需单独的裁判，请声明 `services.judge` 并设置 `evaluation.verifier.service: judge`。验证器的名称和参数分别填在 `evaluation.verifier.name` 和 `evaluation.verifier.config`。

默认指标为 harbor-score、success-rate、duration、usage；DeepSWE 包含 f2p/p2p/partial 维度。deepswe-score 和 workbuddy-score 是 Profile 提供的配置别名，保存时展开为通用 harbor-score。

## 查看实际配置

用 `inspect` 查看最终生效的配置。想确认这次选中了哪些评测单元，可以用 `run --dry-run`。这一步在解析数据来源时可能会下载文件。

![根据已注册的插件和实验 YAML 选择评测协议、补全默认值并校验配置，再创建组件](imgs/02-framework-config-plugins.png)

```bash
arsi-evaluator inspect experiment.yaml
arsi-evaluator inspect experiment.yaml --patch ./patch.yaml
```

`inspect` 输出包含实际实验配置与网络设置的 JSON，保留密钥环境变量引用。它校验配置，不启动组件工厂、下载、任务枚举、容器或模型调用。模型设置从 YAML 读取；模型覆盖参数仅由 run 支持。

先用框架默认值，再按父级、当前版本与场景的预设补齐，最后应用用户 YAML 和适用的命令行覆盖。对象逐项合并，数组整体替换。`inspect` 中的 `origins` 能帮助你找到每项设置来自哪里。运行目录保存的是内部配置。下次修改请用原始 YAML。重建程序后续跑仍须满足[续跑条件](usage.zh-CN.md#续跑与重建报告)。

## Ray 与执行节点

![Ray 协调端派发任务，节点执行后通过 HTTPS 上传证据，接收端校验文件清单并导入 Store](imgs/07-flowchart-ray-execution-v2.png)

协调端的 patch 路径不会作为节点可访问的文件传过去。节点使用自己的预装插件和认证配置，并校验包、插件及 patch 摘要；结果通过上传回执确认，不依赖共享文件系统。

Ray 根据组件注册的传输声明处理配置，不按 Benchmark 名称区分。内置记录型题库和 Harbor 的 `cacheDir` 不会传给执行节点；节点按自己的 `outputRoot` 使用 `cache/<role>/<name>`，Jobs 协调端按 `EVALUATOR_JOBS_ROOT` 使用同样的目录结构。组件声明的 `dockerExecutable` 也由执行节点配置提供，未设置时使用组件默认值。本机运行仍使用实验中的原值。新增外部组件的声明方式见[插件开发说明](../development/plugins.md#组件配置传到-ray-节点)。容器工作目录仅在组件明确声明的位置允许传输，Harbor 本地数据来源仍不能直接分发。

使用配套本机 Ray 集群，只需增加：

```yaml
scheduler:
  name: ray
  concurrency: 4
```

未指定连接地址或 deployment 时，框架补齐本机 Ray Jobs 部署参数，正式运行会准备集群；查看配置不会启动集群。省略整个 scheduler 时仍使用 Local，不启动 Ray。

使用已部署的远端集群时，再填写连接参数：

```yaml
deployment:
  kind: ray-jobs
  endpoint: https://your-head:9443
  caFile: ./cluster-ca.pem
  tokenEnv: EVALUATOR_JOBS_TOKEN
  managedLocal: false
scheduler:
  name: ray
  concurrency: 25
  nodes: 2
```

run 在最外层根据 deployment 提交整实验；提交端不创建本地执行环境、Solver 或 Store。远端协调端读取内部执行配置并创建真正的 Ray UnitScheduler，不再次部署。CA、网关认证和 managedLocal 属于 deployment；nodes 和 concurrency 属于 scheduler。连接方式不根据 URL 协议隐式猜测。

显式填写 deployment 时，managedLocal 缺省 false，表示连接已有集群；设置 true 才会准备配套本机集群。省略 deployment 和 Ray Client endpoint 时，简写配置自动补齐 kind: ray-jobs、managedLocal: true。远端部署不会自动安装插件。nodes 选择已存在的节点，不负责部署或扩容。节点选择、准备、执行和清理沿用同一容量规则。

显式配置 scheduler.config.endpoint 且省略 deployment 时，由当前进程执行 Engine，通过 Ray Client 连接已有集群：

```yaml
scheduler:
  name: ray
  concurrency: 4
  config:
    endpoint: ray://your-head:10001
    collector:
      host: 0.0.0.0
      certFile: ./collector-cert.pem
      keyFile: ./collector-key.pem
      publicUrl: https://your-coordinator
      tokenEnv: EVALUATOR_TRANSFER_TOKEN
```

## 发现、初始化与诊断

benchmark list/info 从组件注册和 Profile 获取能力，不调用组件工厂。`init --benchmark <name> --output <yaml>` 生成新版最小配置，以 wx 写入，已有文件不会覆盖。benchmark list/info、init、inspect 和 doctor 都支持显式 --patch。

`doctor <yaml>` 复用正式配置和 Benchmark 组合校验，检查所需 Docker/Python、本地路径及 Ray 网络连接。会执行临时下载和 Docker 构建探针，不发送模型请求或执行任务。通过、失败和未检查分别显示为 passed、failed、not-checked；本地连通不等于远端节点环境或模型权限有效。发现失败返回 1，配置错误返回 2，取消返回 130。

--dry-run 会解析来源、检查缓存并按需下载，最终枚举所选任务 ID。与 doctor 的副作用范围不同。

## 记录型模型裁判

SimpleQA/HealthBench 通过 benchmark.config.judgeService 显式选择 services 中的独立服务。不自动复用被测模型；需要使用相同模型时也必须显式填写同一服务名。init 会生成默认的 judge 服务占位符。具体评分规则与自定义协议边界见[评分说明](reference/scoring.zh-CN.md)。

插件作者的 Profile 注册和发布方法见[开发指南](../development/benchmarks.md#发布默认-profile)。

## 网络故障补测

先看运行目录 `manifest.json` 里的 `protocol.recovery`。`single-run` 需要重新开始。允许恢复时，`arsi-evaluator retry --run <run-id>` 可补测符合条件的网络失败。有效零分、取消、清理未确认或混有其他错误的任务不会被选中。

Harness 有一条例外处理。若模型的流式回答中途截断、只有这类网络错误，且取消和清理检查通过，框架最多自动重跑整题两次，之前的工具操作也会重新执行。详见[网络补测](network-retry.zh-CN.md)。

[返回用户手册](README.zh-CN.md) · [快速上手](quick-start.zh-CN.md)

## 多模态输入

模型服务可设置 `inputModalities: [text, image, pdf]`，只声明目标端点实际接收的类型。附件准备、PDF 模式及 Harness 限制见[图片与 PDF 评测](multimodal.zh-CN.md)。

[产物规范](reference/artifacts.zh-CN.md)

## 中断后的清理

`run.cleanupTimeoutSeconds` 控制每次尝试的清理总时限，默认 120 秒。清理未确认时停止派发。续跑前检查 `result.json` 并按[节点恢复说明](../development/resource-lifecycle.md)核对资源归属。
