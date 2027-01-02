# 日常操作

> [English](./usage.md) | 中文

> 使用 `--patch` 时，列出题库、生成配置或执行 `inspect` 都可能加载并执行插件代码。只加载可信插件。来源不明时，先以文本方式检查 patch 和它引用的模块。

下文用 `first-run.yaml` 代表你正在编辑的配置。
如需跟着示例操作，把[两题示例](../../playbook/gsm8k/gsm8k-quick-start.yaml)另存到工作目录，命名为 `first-run.yaml`，再[设置模型变量](quick-start.zh-CN.md#3-设置模型变量)。
将片段合并到同名字段，不要重复声明 `run`。
推理服务见[负载与并发档](benchmarks/inference-workloads.zh-CN.md)，已有算子见[清单和操作](benchmarks/kernel-npu.zh-CN.md)。

| 目标 | 操作 | 会发生什么 |
| --- | --- | --- |
| 只看参数 | [inspect](#查看实际配置) | 解析配置，无需下载题库 |
| 确认选中的题 | [run --dry-run](#查看并保存实际任务-id) | 可能下载数据，列出 ID，不求解 |
| 提前准备 Docker | [warmup](#只预热镜像不开始测评) | 可下载或构建镜像，不发题 |
| 继续原实验 | [run --resume](#续跑与重建报告) | 可能创建新尝试并调用模型 |
| 只读已有结果 | [查看结果文件](reference/results.zh-CN.md) | 直接打开报告或逐题记录，无需执行命令 |
| 重新生成报告 | [report](#续跑与重建报告) | 读取已存证据并写入指标和报告，不再求解 |

## 选择题目与并发

### 按顺序取少量题

```yaml
run:
  maxUnits: 2
  timeoutSeconds: 300
```

省略 `maxUnits` 会运行所有选中任务。不要直接把两题样例的限制删掉后就开始大规模运行，先确认题量和预算。

需要从中间某题开始运行时，增加 `run.offset`，用法见[指定起始题目与题数](config.zh-CN.md#指定起始题目与题数)。

### 固定随机抽样

```yaml
run:
  maxUnits: 2
  sampling:
    strategy: random
    seed: 42
```

相同来源和 seed 得到可重复的选题。来源更新后，不能仅靠 seed 保证还是同一批题；Evaluator 会另外保存来源版本和摘要。

### 查看并保存实际任务 ID

```bash
arsi-evaluator run first-run.yaml --dry-run > unit-ids.json
```

`--dry-run` 会锁定来源、检查缓存、按需下载和枚举题目，不执行 Solver 解题。输出格式为下面的 JSON；GSM8K 的示例 ID 如下，其他 Benchmark 使用自己的 ID：

```json
{"unitIds":["test:0","test:1"]}
```

以后可明确指定这批 ID：

```bash
arsi-evaluator run first-run.yaml --unit-ids-file unit-ids.json
```

CLI 文件会替换配置里的选题 ID，并清除原 `offset`、`maxUnits` 和随机抽样限制。也可在 YAML 写 `run.unitIds`；它仍受同一 YAML 中 `sampling`、`offset` 和 `maxUnits` 的后续处理，因此只想固定这些题时请省略这三个参数。

### 只预热镜像，不开始测评

下面用 `docker.yaml` 代表要正式运行的 Docker 配置，例如 [Terminal-Bench](quick-start/terminalbench.zh-CN.md) 的 YAML。请换成你的文件路径。

```bash
arsi-evaluator warmup docker.yaml --progress plain
```

命令按 YAML 的 `unitIds`、`sampling`、`offset` 和 `maxUnits` 选择题目，准备解题镜像、独立验证镜像、侧车镜像，以及 Evaluator 运行时和 Solver 安装层。镜像下载、Dockerfile 构建、镜像层拼接和网络 YAML 使用与正式运行相同的逻辑，准备并发和预算也沿用 YAML。构建需要的临时容器可以执行安装命令；预热不调用模型、不启动解题或评分会话，不创建评测结果目录、指标或报告。

命令结束时只输出一行就绪/失败数量，以及各失败任务的 ID、错误码和原因，不再打印成功任务明细和完整 JSON。全部成功时只输出统计行；存在失败时退出码为 `1`。

设置 `EVALUATOR_DEBUG=1` 后，预热还会向 stderr 输出各失败任务的准备步骤和已记录的错误原因链。每条新增诊断经脱敏后最多输出 8,192 个字符，汇总和退出码保持不变。

如需固定题目或加载外部插件，使用该 Docker 实验自己的任务 ID 文件和 patch。下面的第二条命令会正式运行。

```bash
arsi-evaluator warmup docker.yaml --unit-ids-file docker-unit-ids.json --patch cordis.patch.yaml
```

确认全部就绪后再运行。

```bash
arsi-evaluator run docker.yaml --unit-ids-file docker-unit-ids.json --patch cordis.patch.yaml
```

`--unit-ids-file` 覆盖 YAML 选题的规则与 `run` 相同。预热完成后，使用相同配置、任务版本、平台和 Docker daemon 运行评测，即可复用本机缓存；再次预热会检查并复用已有缓存。预热不要求模型 API key；YAML 引用的模型名称、端点、资源路径等配置仍需有效。它与只下载数据、枚举 ID 的 `run --dry-run` 是两个独立操作，不接受 `--dry-run` 或 `--resume`。

本机 Docker、直接 Ray Client 和 Ray Jobs 均可使用同一命令。Ray 在拉取或构建任务镜像前，按执行节点槽位容量分配题目；每题只分配一个节点，该节点只准备自己的题目及其依赖镜像。没有分到题目的节点不会收到准备请求。预热不会在协调机准备任务镜像；Ray Jobs 的进度、取消和准备摘要通过现有网关返回，仍需集群认证和 TLS 配置。

部署更新时，gateway、coordinator 和所有 worker 需要一起更新运行包及预装插件；旧网关不支持预热操作，版本不匹配的节点不能接收准备任务。

同一来源、选题顺序、节点集合和槽位配置下，预热与正式评测得到相同分配，可复用各节点镜像缓存。正式评测仍检查本次准备回执，并固定在准备节点执行。节点或容量改变时重新分配，新的执行节点按需准备；镜像缓存不会自动跨节点搬运。公共基础镜像及 Solver 安装层可在需要它们的多个节点分别缓存。详见 [Ray 节点准备与执行](concurrency.zh-CN.md#ray-节点准备与执行)。

进度写入 stderr，stdout 的汇总格式为 `Image warmup: 2/2 units ready; 0 failed`（以两题为例）。
全部就绪返回 `0`，取消返回 `130`。Ray Jobs 只保存预热控制信息与摘要。
外部插件的准备接口见[组件约束](../development/component-rules.md#角色与协议)。

### 删除评测镜像

`cleanup images` 默认预览匹配的镜像。把 `docker.yaml` 或 `ray.yaml` 换成原实验配置，按范围选择一条命令。

```bash
# 只看这份配置关联的镜像
arsi-evaluator cleanup images docker.yaml
# 查看当前 Docker 下所有可识别的评测镜像
arsi-evaluator cleanup images --all
# 查看 Ray 配置指定的所有目标节点
arsi-evaluator cleanup images ray.yaml --all
```

**删除会影响后续续跑和回放。** 先核对目标节点、镜像和需要保留的历史 Solver 版本。
确认允许删除时，在选定的命令末尾加 `--yes`。该参数会直接删除，无交互确认。

命令支持本机 Docker、Ray Client 和 Ray Jobs；YAML 使用外部插件时加 `--patch cordis.patch.yaml`。清理不调用模型、不下载数据集或镜像、不执行题目，也不会自动启动或重建 Ray 集群。Ray Jobs 仍需网关认证和 TLS。gateway、coordinator 和 worker 需一起更新。

评测和预热会在对应 Docker 所在节点保存镜像记录。按 YAML 清理匹配 Benchmark、Environment、Solver、Verifier 及选题配置；输出位置、模型认证和调度并发不参与匹配。修改选题、镜像或安装配置后，原记录仍属于原配置，需要使用原 YAML 或 `--all`。共享镜像还有其他配置关联时保留；最后一个关联被清理后才能删除。

构建输入相同的任务共用成品镜像。预热记录构建输入及镜像 ID，正式评测核对 ID 后启动独立容器。镜像已被清理时，续跑进入现有的重新准备流程。镜像清单对每个引用只记录一次同一实验配置，并在写入旧清单时去掉重复关联。

清理包含 Evaluator 管理的解题基础镜像、成品、独立验证镜像、Node 和 Sidecar。Solver 安装阶段保存在 BuildKit 缓存中。评测器实际下载的来源引用有记录时也可删除；评测前已存在的来源引用保留。历史 `arsi-evaluator/…` 镜像可通过 `--all` 清理，历史外部来源引用没有下载证明时不会删除。第三方组件在自身实现中获取、且未接入镜像记录的镜像，不会被按 YAML 推断删除。

运行中和已停止的容器仍引用的镜像会跳过。准备和评测期间持有镜像占用记录，清理不会删除这些镜像；占用状态无法确认时同样跳过。删除前再次核对镜像 ID，只删除选中的引用，不强制删除其他引用，不执行全局 prune。多个 Ray 节点连接同一 Docker daemon 时，必须共享 `EVALUATOR_CACHE_DIR` 和镜像记录，才能合并为一次删除；记录不同会报告冲突并跳过。

stdout 输出 JSON，按节点列出 `candidate`（预览候选）、`deleted`、`retained`、`skipped` 和 `failed`，每项包含原因。正常完成返回 `0`，删除失败或节点不可达返回 `1`，参数错误返回 `2`，取消返回 `130`。重复清理允许镜像已不存在。

节点的镜像记录默认保存在 `EVALUATOR_CACHE_DIR/docker-images`；未配置时本机使用系统缓存目录，Ray 使用节点 `outputRoot/cache/docker-images`。Ray 部署应持久化该目录，避免节点重建后丢失来源镜像的下载记录。

该命令不会删除 Docker 构建缓存、数据集缓存、下载归档、评测结果或常驻 Ray 集群。删除镜像引用也不保证释放相同大小的磁盘空间：其他镜像和构建缓存可能仍引用相同的层。

清理前会核对 Docker 中的引用。已经不存在的标签不再参与共享镜像保护，也不会出现在清理列表中。执行清理时会从当前 daemon 的镜像清单移除这些旧记录，预览保留清单内容。

### 增加执行并发

```yaml
scheduler:
  name: local
  concurrency: 2
```

这表示最多同时执行两个任务，不改变总题数。并发越高，模型限流、内存、CPU、镜像准备压力也可能越高。先从 1 开始；批次准备、本地流水线及 Ray 槽位规则见[并发说明](concurrency.zh-CN.md)。

在 `protocol: infer-engine` 下，`evaluation.concurrency` 定义压测档位。AgentX 使用 `evaluation.workload.traces` 选择完整会话数，AISBench 使用 `evaluation.workload.requests` 限制每档输入条数。

## 调整预算与失败处理

```yaml
run:
  timeoutSeconds: 900
  onError: continue
```

- `timeoutSeconds`：每题总预算。Harbor 任务还可能声明自己的解题、验证或构建时限；不能只改这个字段就假定上游时限全部改变。
- `onError: continue`：普通单题失败后继续其他题；设为 `abort` 则停止。认证、额度、资源不足、清理未确认等故障仍可能终止整个 run。
- 网络操作通常只重试当前请求。Harness 确认模型响应被截断且满足清理等条件时，最多自动重跑整题两次。支持的适配器可以读取 `services.<名称>.retry.maxAttempts` 控制单次请求重试。[重试与补测范围](network-retry.zh-CN.md)

模型答错、正常解题超时、环境准备失败并不会都触发重试。不要为了提高分数重复运行失败题而覆盖历史 attempt，具体规则见[错误与恢复](reference/errors.zh-CN.md)。

环境准备和清理有自己的预算，增加 `run.timeoutSeconds` 不会自动延长它们。需要本地准备流水线时使用 `run.preparation`，当前不支持 Ray 流水线，见[准备与并发](concurrency.zh-CN.md)。

## 查看实际配置

```bash
arsi-evaluator inspect first-run.yaml
```

`inspect` 输出实际实验配置和网络设置的 JSON，保留密钥环境变量引用。输出用于检查，不是独立的实验 YAML；结果目录里的 `config.yaml` 仍是内部执行记录。

`run` 命令可覆盖当前 Solver 绑定的模型服务：

```bash
arsi-evaluator run first-run.yaml --model your-other-model --api-key-env OTHER_MODEL_API_KEY
```

支持 `--model`、`--endpoint`、`--api-key-env`，以及直接传值的 `--api-key`；后两者不能同时使用，建议使用环境变量方式。独立 Judge 服务不会随 Solver 的覆盖一起修改。

`warmup`、`doctor` 和 `inspect` 从 YAML 读取模型设置，不接受上述覆盖参数。检查或准备其他配置时，请修改 YAML 或其中引用的环境变量。

## 续跑与重建报告

运行时依赖未完全锁定（`runtimeReproducibility: limited`）时，仅当数据来源已锁定、所有题目都有有效结果且清理已确认，本机 `--resume` 才能在核对候选和运行时身份后复用结果。启动新 Attempt、补测或恢复资源仍要求锁定依赖。仅需重建报告时可使用 `report`。

只有 `schemaVersion: 4` 且 `protocol.recovery: resume` 的运行可以续跑。旧运行只能使用生成它的版本查看或重建报告。切换到当前格式需要新建运行。单次运行协议也支持离线报告。

```bash
arsi-evaluator run first-run.yaml --resume RUN_ID
```

只重建报告时，单独执行下面的命令。用实际 ID 替换 `RUN_ID`，用 CLI 输出的完整运行目录替换 `RUN_DIRECTORY`。

```bash
arsi-evaluator report RUN_DIRECTORY
```

`--resume` 接受运行 ID，`report` 接受包含 `manifest.json` 的目录。只有输出目录中恰好有一份运行时才能省略 ID。配置、协议身份、来源和外部插件需要匹配。修改模型、选题、并发、准备方式等设置后，请新建运行。

从源码运行时，修改 Evaluator 代码后，需先在仓库根目录执行 `pnpm build`，再执行续跑命令。CLI 使用 `dist/` 中的构建产物，未重新构建时仍会执行旧代码：

```bash
pnpm build
arsi-evaluator run first-run.yaml --resume RUN_ID
```

续跑先处理未确认清理的资源。对于还没有有效结果的任务，框架会从该任务开头重新执行。已经判分的错题和计为有效零分的智能体超时会跳过。使用 Ray 时，客户端、协调端和执行节点必须部署匹配的包和插件。绑定推理服务的压测要重新启动整次实验。

`report` 加载运行记录指定的协议编解码器、指标和报告插件。请保留匹配的提供者、版本和完整运行目录。离线重建不调用模型，也不会重新评分。

报告的“错误分类与处理”分别显示异常任务数和错误记录数，并区分主流程、证据收集和资源清理。同一题可能产生多条错误，各行的涉及任务数不能相加作为异常任务总数。解题超时后，若必需文件均已保存、只有轨迹未完整结束，则记录证据警告；文件缺失或导出失败仍记为收集错误。

Tasks 表中的解题用时取已保存的 solve 阶段实际耗时，验证用时取 verify 阶段实际耗时，均以秒显示并保留两位小数。解题用时包含超时前已执行的时间，不包含环境准备、验证和清理；性能评测对应显示测量用时。缺少计时记录或未执行对应阶段时显示 `—`。“错误”列只列错误码，同一题的重复错误码只显示一次；完整报错保留在结果 JSON 中。“证据”列提供各题结果、文件清单和已记录轨迹的链接。

![report 命令从已保存的结果重新计算指标并生成报告，无需再次调用模型](imgs/08-flowchart-results-reporting.png)

运行根目录包含 `results.jsonl`、`metrics/index.json` 和 `report.md`。首次显式续跑保存 `reports/initial/`，后续版本按 `reports/resume-N/` 编号。`reports/current.json` 指向当前版本。补测、自动重试和离线重建更新当前版本。

服务压测采用单次运行策略。通过指标索引找到对应分类文件，再看 `data.points` 的逐点状态。

## 如何读结果

先打开运行目录中的 `report.md`。若有一道题没有分数，先看 `manifest.json` 的选题和失败记录。找到对应的 `result.json`，读 `executionStatus`、`assessment` 和 `errors`。同一题补测了多次也只统计一个当前结果，历史记录仍会保留。目录和字段详见[怎样看懂一次评测](reference/results.zh-CN.md)。

| 想查的内容 | 在哪里看 |
| --- | --- |
| 作答过程和判分 | `tasks/` 下的 `result.payload.solve` 和 `result.payload.verdict`，以及实际生成的 `agent/`、`verifier/`、`artifacts/`。参见[评分口径](reference/scoring.zh-CN.md) |
| 推理服务是否测全、有多快 | `measurements/` 下的 `result.payload.measurement`。对照[AgentX](benchmarks/agentx.zh-CN.md)或[AISBench](benchmarks/aisbench.zh-CN.md)检查请求覆盖、错误和计时 |
| 算子是否正确、有没有性能数据 | `kernels/` 下的 `assessment` 和 `result.payload.details`，结合[操作类型](benchmarks/kernel-npu.zh-CN.md#选择操作)解读 |
| 资源是否回收、文件是否齐全 | `cleanupStatus`、`collection` 和同目录的 `files.json` |

Harness 默认不把完整题面和答案写入结果摘要。若确有需要，在原 YAML 中设置 `evaluation.includeTaskAnswer: true`，再查看 `result.payload.task`。只有题库允许披露时才有 `answer`。多步任务记录最后一步。原始会话、轨迹和文件可能包含题目内容，分享前请检查。

SimpleAgent 会记录会话中模型、上下文压缩和 SDK 上报的辅助调用用量，包括缓存读写。`usage` 汇总各任务当前选中记录的 `accounting.observations`。有尝试历史时，`attempt-accounting` 汇总历次尝试，包含失败、超时和取消前已经保存的用量。`covered` 表示有数值的记录数，`partialAttempts` 表示用量记录不完整的尝试数。轨迹中的用量是累计值，多次相加会重复计算。未知用量不能算成零，客户端价格为零也不能证明服务免费。

### DSH 工具输出

DSH 大工具结果以“完整文件 + 短预览事件”保存，无需新增 YAML 配置。小结果仍直接保留在 `agent/session.jsonl` 和 `agent/trajectory.json`；超过 8 KiB 或整条 JSON 超过 32 KiB 的结果保存到当前 attempt 的 `agent/tool-outputs/`。

事件始终保留 `callId`、`status` 和 `result`。大结果额外包含：

- `truncated: true`：只表示事件中的预览被截断，不表示工具失败。预览包含开头和结尾。
- `resultRef`：相对 attempt 根目录的完整输出路径，例如 `agent/tool-outputs/唯一ID.txt`。文件名独立生成，不直接使用 callId。
- `originalBytes`：脱敏前完整工具文本的 UTF-8 字节数。
- `storedBytes`：实际输出文件的字节数。
- `sha256`：实际输出文件的 SHA256。接收时检查文件大小和摘要，缺失或损坏会明确报错。

完整文件和预览会脱敏当前模型认证密钥；摘要对应脱敏后的文件。这里的“完整”指 DSH 导出前已有的工具结果文本，不是绕过工具自身的输出上限。模型上下文不受此导出策略影响。

`files.json` 会包含这些文件的路径、大小和摘要，Local 和 Ray 均沿用现有的证据保存及传输流程。评测中断时，已经写入的输出仍随其他证据保留；未写入结果目录的输出无法通过重建报告恢复。

该导出适配针对固定的 DSH `0.1.6-alpha.2` headless JSON 导出器，在当前 DSH 进程加载时接入，不修改全局安装。外部 DSH 使用不同导出实现时，可能需要对应适配；不能依靠猜测 callId 或工具状态恢复残缺事件。

## 本地、Docker 与 Ray

| 方式 | 配置方式 | 适合什么 |
| --- | --- | --- |
| 当前机器执行 | `environment: local`，本地 scheduler | 简单记录型题库、AgentX、本机调试；没有容器级隔离 |
| 本机 Docker | `environment: docker`，本地 scheduler | 代码、文件、终端和 Harbor 任务；需可用的 Linux 容器引擎 |
| 配套本机 Ray 集群 | `scheduler.name: ray`，按需填写 concurrency | 框架在正式运行时准备本机 Ray Jobs 集群 |
| 当前进程协调 Ray 任务 | `scheduler.name: ray` 和 `scheduler.config.endpoint`，不设置 deployment | 已有 Ray 集群；准备 collector/TLS 和执行节点配置 |
| Ray Jobs 整实验部署 | `deployment.kind: ray-jobs`，配合 Ray scheduler | 将协调端也放到 Jobs；提交端不创建本地求解组件 |

通用默认环境是 Docker；Profile 可覆盖，例如 AgentX 默认 local。环境选择与 scheduler 是两件事：`scheduler: local` 仍可以调度 Docker 任务。

仅选择 Ray 时，无需填写 `deployment`。查看配置不会启动集群。本机托管集群自动生成 Jobs 令牌，默认从 `.scratch/ray-smoke/security/jobs-token` 读取。Linux 普通用户首次运行时，令牌由提交用户持有，权限为 `0600`。再次运行会复用令牌。请勿公开该文件或放宽读取权限。

连接已部署远端 Ray Jobs 集群时，可使用以下高级配置。

```yaml
deployment:
  kind: ray-jobs
  endpoint: https://your-head.example:9443
  caFile: ./cluster-ca.pem
  tokenEnv: EVALUATOR_JOBS_TOKEN
  managedLocal: false
scheduler:
  name: ray
  concurrency: 4
  nodes: 2
```

先准备 CA 文件、对应环境变量、网关和节点，再运行原来的 `run <yaml>` 命令。`nodes` 选择已部署节点，不自动扩容；这里 managedLocal 缺省 false，不准备本机集群；未填写 deployment 和 Ray Client endpoint 的简写则会自动选择配套本机集群。Jobs 通过回执支持跟随、取消、结果下载和续跑，不要把 scheduler endpoint 改成 HTTPS 来代替 deployment。

具体准备方式见[Ray 配置](config.zh-CN.md#ray-与执行节点)、[配套集群示例](../../playbook/README.md)及[管理容器](deployment/container-toolbox.zh-CN.md)。Docker 架构选择和 QEMU 条件见[平台指南](deployment/docker-platform.zh-CN.md)。

## 加载外部插件

```bash
arsi-evaluator benchmark list --patch experiments/plugins/cordis.patch.yaml
arsi-evaluator doctor experiment.yaml --patch experiments/plugins/cordis.patch.yaml
arsi-evaluator run experiment.yaml --patch experiments/plugins/cordis.patch.yaml
```

把路径换成实际文件；不传 `--patch` 时不会扫描默认 patch。发现、初始化、配置检查、doctor 和运行要使用同一份 patch。patch 路径相对当前工作目录；模块路径相对 patch；实验里的业务路径相对 YAML。

插件加载方式见[插件开发与加载](../development/plugins.md)，实现代码和可运行示例见[Benchmark 开发指南](../development/benchmarks.md)，评测条件与运行验收见[Benchmark 评测要求与验收指南](../development/benchmark-evaluation-requirements.md)。Ray 还需在节点安装相同插件并配置节点本地 patch，不能只传协调端路径。

## 常见问题与退出码

| 现象 | 先检查什么 |
| --- | --- |
| 模型 401/403 | 模型 key、服务地址、模型权限；`doctor` 不会调用模型验证 key 是否有效 |
| GPQA 或 tokenizer 401/403 | 数据审批及 `HF_TOKEN`，与模型 API key 分开；见[数据认证](config.zh-CN.md#hugging-face-受限数据认证) |
| 数据下载失败 | `HF_ENDPOINT`、代理和数据访问权限；默认 HF 镜像可切换为官方地址 |
| 一直显示 prepare | 查看正在拉镜像、构建还是安装运行时，确认磁盘、网络与准备预算 |
| Docker 无法连接或架构不符 | Docker daemon、目标平台和已有 QEMU 条件 |
| 模型输出截断 | 结果中的实际终止原因；显式设置上限时调整 `maxTokens`，未设置时检查服务端限制 |
| 无法续跑 | 核对 `protocol.recovery`、运行 ID、配置、来源、协议身份与外部插件版本。旧格式或 `single-run` 请新建运行 |
| `cleanupStatus: unconfirmed` | 先恢复本次资源，不要在有其他评测运行时做全局 Docker 清理 |

需要更多诊断时，Bash 使用 `EVALUATOR_DEBUG=1 arsi-evaluator run first-run.yaml`；PowerShell 先设置 `$env:EVALUATOR_DEBUG="1"`，再执行原命令。进度和错误写入 stderr，最终结果路径写入 stdout。

### 实时执行预览

框架生成的终端提示、进度、警告和错误处理建议使用英文；任务内容、工具及第三方进程的原始输出保持原文。Markdown 报告仍使用中文。

`run`、`retry` 默认使用 `--progress auto`：交互终端底部显示各任务当前步骤、累计耗时和最近最多 10 行活动。面板最多占终端高度的一半且不超过 20 行，先保留任务状态行，再分配预览空间；窗口较小或并发任务较多时，每个任务实际显示的预览会减少。成功步骤清除预览并留下完成记录；失败保留最多五行脱敏现场。`--progress plain` 关闭动态面板；`--progress tty` 请求动态显示，但非交互终端和 `TERM=dumb` 仍使用普通日志。CI 默认关闭动态面板；`NO_COLOR` 只关闭颜色。

```bash
arsi-evaluator run first-run.yaml --progress auto
arsi-evaluator retry --run <run-id> --progress plain
```

Docker 拉取和构建使用实际输出；Pi、DSH、DeepAgents 显示已有模型活动、工具命令和输出；Dify 显示工作流与节点活动；AgentX 显示 Harness 活动。Hermes、JiuwenSwarm 当前不提供实时工具细节，面板会说明这一限制。模型回复和思考正文、验证私有输出不进入预览。没有完整换行的输出先报告收到活动，待完整行到达后再显示文本，避免拆包泄露密钥。

数据来源准备显示缓存校验、下载字节、仓库目录与文件准备计数；本地目录显示扫描和文件摘要计数，压缩包显示检查与解压条目数。只有下载响应提供可靠总大小且未压缩时才显示百分比；压缩传输或未知总量只显示已读取字节。环境规划显示当前任务序号和 ID、文件准备活动及累计失败数；任务枚举显示已读取数量和最终选择数量。这些计数来自实际处理过程，不表示镜像已就绪，也不计入“准备就绪”任务数。

60 秒没有新活动时只提示检查，不自动取消、重试或修改任务超时。界面计时刷新、节点心跳和重复快照不算实际活动；没有下载总量时不显示百分比。任务较多时先显示状态行，窗口放不下的任务显示为隐藏数量，放大窗口可展开更多内容。

本地、直接 Ray 和 Ray Jobs 都使用相同面板。Ray Jobs 部署端需配置集群内可访问的 `EVALUATOR_JOBS_PROGRESS_ORIGIN`（默认 `https://gateway:9443`），与网关使用相同 CA 和 Jobs 凭据；配套部署脚本已提供该配置。客户端重新跟随可取得当前内存快照。预览连接中断超过 10 秒会提示；现有心跳、结果收集和普通日志独立工作。请确保网关和反向代理均开放 `/jobs/{id}/progress`。遇到 HTTP 404 时客户端仍会重试，恢复后继续显示进度。

预览不新增日志文件，不写入结果、轨迹或 Ray 日志；原有证据保存保持不变。每个步骤最多保存 10 行预览、每行 2KiB，远端每个运行的预览正文最多 2MiB；超出时省略预览，保留状态。网关仅在内存保存进度，结束后保留 60 秒供最后读取，重启后依靠下一次来源快照恢复。不要把“预览无活动”直接解释为执行器已卡死。

| 退出码 | 含义 |
| --- | --- |
| `0` | 运行完成，允许模型答错及按协议处理的 Agent 超时 |
| `1` | 运行或系统故障；doctor 中也可表示检查失败 |
| `2` | 配置或命令参数错误 |
| `130` | 用户取消 |

完整错误分类、恢复和重试规则见[错误码](reference/errors.zh-CN.md)。命令参数的当前清单可随时通过 `arsi-evaluator --help` 查看。

[返回用户手册](README.zh-CN.md) · [快速上手](quick-start.zh-CN.md) · [完整配置参考](config.zh-CN.md)

## 查询 Benchmark

`arsi-evaluator benchmark list` 默认显示表格，包含名称、版本（括号内为配置相同的别名）、默认版本、场景、默认场景和底层实现。未声明版本的插件显示 `undeclared`。信息来自当前注册表与 Profile，不检查数据集或镜像是否已下载。

```bash
arsi-evaluator benchmark list
arsi-evaluator benchmark list --json
arsi-evaluator benchmark info terminalbench
arsi-evaluator benchmark list --patch ./patch.yaml
```

`list --json` 保留全部版本名称及别名分组；`info` 输出 JSON，包含各版本的展开配置。外部插件通过显式 `--patch` 加载。单独输入 `benchmark` 显示该层帮助。

[产物规范](reference/artifacts.zh-CN.md)

## 中断后的清理

`run.cleanupTimeoutSeconds` 控制每次尝试的清理总时限，默认 120 秒。清理未确认时停止派发。续跑前检查 `result.json` 并按[节点恢复说明](../development/resource-lifecycle.md)核对资源归属。
