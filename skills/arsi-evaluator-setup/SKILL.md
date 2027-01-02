---
name: arsi-evaluator-setup
description: Use when the user wants to run an ARSI-Evaluator benchmark without writing an experiment YAML, asks to be interviewed for required and optional settings, needs a network connectivity preflight, or wants the agent to generate the YAML and launch the run.
---

# 交互式配置并运行 ARSI-Evaluator

先核对目标 checkout 的 `git rev-parse HEAD` 和 `skills/arsi-evaluator-setup/SKILL.md`。若安装副本与目标版本不同，按目标版本的说明和本地构建 `node dist/cli.js` 操作。`--help` 无法证明版本一致。
`--patch` 会加载并执行插件代码，包括发现题库、生成配置和 `inspect`。来源不明时只静态读取 patch 和引用的模块，确认可信后再执行。

在 Evaluator 仓库根目录操作。用户不需要手写 YAML：先盘点当前版本原生支持的 Benchmark 和默认 Profile，再分批询问真正需要用户决定的信息，生成实验 YAML，按用户选择的模式执行 `inspect`、`doctor` 或 `run`，并在需要时补充 network YAML。

通过 `npx skills add` 安装到其他项目时，本文件中的 `../../playbook/...` 和 `../../docs/...` 是 Evaluator checkout 内的仓库路径，不是安装目录的相对路径；先定位 Evaluator 仓库根目录，再按这些路径读取。

已有实验 YAML、只需要诊断或续跑时，使用 `arsi-evaluator` Skill，不要重复访谈。实验创建完成或运行结束后，后续诊断、结果分析和 retry/resume 同样交给 `arsi-evaluator`，本 Skill 不重复承担。

按用户意图选择结束点：

- **配置模式**：生成 YAML 并执行 `inspect` 后停止，不触发下载或构建探针。
- **预检模式**：生成 YAML，执行 `inspect` 和 `doctor` 后停止。
- **运行模式**：完成配置、预检和用户确认后，才执行 `run`。

## 核心原则

- **先发现，后提问。** 先运行 `benchmark list`、`benchmark info` 和 `init`，复用 Profile 提供的版本、场景、数据来源、验证器、默认并发和运行参数。只问没有原生默认值、会改变评测结果或执行成本的事项。
- **按模式收集必填项。** 对 harness，Benchmark、Harness、模型服务（model + base_url + 密钥变量名）属于必选，集中在第 1 轮询问。每个问题给出“比如 <名称>”示例，并说明可通过 `benchmark list`、`benchmark info <name>` 查询更多候选；条件必填项（独立裁判、`HF_TOKEN`、SSH 凭据）随所属必选项一并询问。
- **可选项先确认开关。** 第 2 轮只询问是否配置可选项（运行任务数量、并发度、执行环境等）。选择“采用默认值”则不再询问其他项，直接进入生成阶段；选择“需要配置”才进入第 3 轮。
- **书面语提问。** 每个问题标 `[必选]` / `[可选]` / `[条件必填]`，标签只放在 header；问句使用简洁、规范的书面语，默认值、示例与限制条件放在选项描述中。用户回答“默认”“你决定”或“不知道”时采用默认值，并在后续摘要中写明。
- **密钥只留在环境变量。** YAML 中只写 `${ENV_NAME}` 引用；询问变量名，不询问密钥值，也不把值写进 YAML、命令、日志或对话。
- **先预检，后确认，再运行。** 按用户选择的模式执行：配置模式只跑 `inspect`；预检模式和运行模式跑 `inspect` 与 `doctor`。只有运行模式需要在 Preflight 汇总后取得用户确认，再执行 `run`。
- **Benchmark 字段只以 Profile 和 CLI 输出为准。** `benchmark list` 决定真实存在的 Benchmark ID，`benchmark info`、`init` 和 Profile 决定字段与默认值。不得根据名称或其他 Benchmark 的格式推测字段：不把 `math500` 改写成 `math-500`，也不假设 Judge/Verifier 字段在所有 Benchmark 中位置相同。Profile 未声明的字段不得编造。Benchmark 不在注册表时，按“回退流程”询问用户提供配置、数据来源或插件 patch，不要臆造 URL、路径或字段。每个访谈问题都必须能追溯到 CLI 输出、Profile 字段或校验要求，无法追溯就不要问。

## 流程总览

| 阶段 | 目标 | 关键命令 |
| --- | --- | --- |
| 0. 定位 | 确认 CLI、仓库根目录和输出位置 | `arsi-evaluator --help` |
| 1. 发现 | 查原生 Benchmark、版本、场景和默认配置 | `benchmark list`、`benchmark info`、`init` |
| 2. 访谈 | 分批补齐必填项和用户决策 | 见[问题清单](references/questions.md) |
| 3. 生成 | 写出 `experiment.yaml` | `init` 后按回答调整 |
| 4. 预检 | 校验配置并探测网络 | `inspect`、`doctor` |
| 5. 网络 | 失败时问询代理或下载源并复检 | 见[网络与 doctor](references/network-and-doctor.md) |
| 6. 确认 | 汇总配置、并发、预算和检查结果 | 用户确认后继续 |
| 7. 运行 | 正式评测并交付结果 | `run <yaml> --progress plain` |

## 0. 定位命令

先运行 `arsi-evaluator --help`。从源码运行时，按仓库要求执行 `pnpm install --frozen-lockfile` 和 `pnpm build`，并用 `node dist/cli.js` 替换下文的 `arsi-evaluator`。所有命令都在 Evaluator 仓库根目录执行，除非用户明确指定其他目录。

输出目录默认使用仓库内 `.scratch/arsi-setup/`，避免污染 `playbook/`。用户指定路径时遵从用户；路径应使用绝对路径或相对当前工作目录的路径。

## 1. 先发现原生能力

1. 运行 `arsi-evaluator benchmark list`（需要结构化处理时加 `--json`），确认目标 Benchmark 是否已注册，记录名称、版本、场景和默认组件。
2. 运行 `arsi-evaluator benchmark info <name>`，查看该 Benchmark 的版本、场景、解析后的设置和数据来源要求。
3. 运行 `mkdir -p .scratch/arsi-setup`，再运行 `arsi-evaluator init --benchmark <name> --output .scratch/arsi-setup/<name>.yaml` 生成最小配置。已有文件不会被覆盖；需要重新生成时换一个文件名。需要修改已有 YAML 时，先读取内容并核对它是否属于当前 Benchmark 与版本，再只改用户确认的字段，改完重新 `inspect`。Harness 模式的 `init` 会生成 `MODEL_NAME` / `MODEL_ENDPOINT` / `MODEL_API_KEY` 占位符；Profile 需要裁判时再生成 `JUDGE_NAME` / `JUDGE_ENDPOINT` / `JUDGE_API_KEY`。
4. 在 [Playbook](../../playbook/README.md) 中找同名 Benchmark 的示例，优先复用其数据来源、版本、场景、Solver 和网络要求。默认值以实际加载的配置为准。把示例里的路径和机器名改成真实环境的值。
5. 用户已有插件 patch 时，`benchmark list`、`benchmark info` 和 `init` 也要带同一个 `--patch`，否则插件中的 Benchmark 不会出现在注册表里。
6. 把“已由原生配置确定”的字段列成简短清单，只对清单之外的必填项和用户决策提问。

Benchmark 未注册时，进入[回退流程](#回退流程)，不要先用通用模板猜一个 YAML。

## 2. 分批访谈

先从 `benchmark info` 读取生效的 `protocol`，并沿用 `init` 的模板。

- `infer-engine` 包括 AgentX、AISBench 和推荐负载。用 `evaluation.target` 指定目标，用 `evaluation.workload` 指定负载。请将 `init` 示例中的 `my-target` 换成已登记的目标或直接填写机器信息。测量时按需填写 `evaluation.concurrency` 和 `evaluation.collect`。AISBench 单独准备或校验图文数据时只要发压机，省略这两项。
- `operator` 先确认 `benchmark.config.manifest` 指向的清单、Python 解释器和设备。按需设置 `benchmark.config.operation`，默认 `evaluate`。不询问模型或判题服务。
- `harness` 按下文收集模型、作答工具及按题选项。
- 其他类型先读扩展提供的示例和规则，按其实际需要提问。

完整问题、默认值和跳过条件见[问题清单](references/questions.md)。优先使用 Agent 自带的结构化提问工具；没有时用编号问题。下列三轮访谈示例用于 harness：

```text
第 1 轮（必选 3 项，一次问完）
1. [必选] 选择要评估的 Benchmark。
   选项：gsm8k（轻量数学推理）／deepswe（代码修复）／terminalbench（终端任务）
   提示：可运行 arsi-evaluator benchmark list 查看全部候选。
2. [必选] Harness 采用默认配置，还是指定其他实现？
   默认：该 Benchmark 的默认 Harness（gsm8k 为 simpleagent）。
3. [必选] 配置模型服务：模型名称与 API 地址。
   默认：init 生成的 MODEL_NAME / MODEL_ENDPOINT。

第 2 轮（1 个问题）
4. [可选] 是否配置可选项（运行任务数量、并发度、执行环境等）？默认：采用默认值。

第 3 轮（仅当第 2 轮选择“需要配置”时）
5. [可选] 运行任务数量。默认：全部；建议首次运行 2～10 条。
6. [可选] 并发度。默认：1。
7. [可选] 是否还有其他默认项需要修改？默认：不需要。
```

推荐顺序：

| 轮次 | 主题 | 必选 | 选填 |
| --- | --- | --- | --- |
| 1 | 三项必选 | Benchmark、Harness、模型服务（model + base_url + 密钥变量名）；条件必填项随所属项一并询问 | 无 |
| 2 | 可选项开关 | 无 | 是否配置可选项；选择“采用默认值”则结束访谈并生成 YAML |
| 3 | 关键可选项（仅开关选择“需要配置”时） | 无 | 运行任务数量、并发度、其他默认项 |

规则：

- 用户不需要编辑 YAML；YAML 由你生成，只在最终审阅时展示。
- 第 2 轮选择“采用默认值”时，不再询问第 3 轮的任何内容（包括“是否还有其他默认项需要修改”），直接进入生成阶段。
- 用户已经提供的字段不再问；Profile 已给出默认值的字段只在会显著影响成本或结果时确认一次。
- 某个 Benchmark 需要额外认证（例如 Hugging Face 受限数据、独立裁判模型）时，在该轮把对应项标为 `[条件必填]`，并说明申请条件。
- 用户不确定并发时，先按 Profile 默认值给出小样本方案，并说明正式运行前会根据宿主机和准备开销复核。
- 每轮问题必须根据前一答案、`benchmark info` 结果和已生成配置动态收敛：用户选 local 就不问 Ray；不需要 Judge 的 Benchmark 不问裁判模型；已有模型服务不重复问部署方式；只有触发条件成立时，条件必填项才出现。
- 用户中途改变决定时，先明确指出受影响的前序结论已失效，再只重问受影响的项，并同步修订 YAML。
- 每轮结束时用两三行复述已确认项和仍待确认项，避免用户重复回答。

## 3. 生成 experiment.yaml

以 `init` 生成的配置为底稿，只加入用户确认的字段。保持渐进式配置：能由 Profile 补齐的字段不要重复写。以下是 harness 结构。其他模式的最小结构见[按场景选择配置](../../docs/users/config.zh-CN.md#按场景选择配置)。

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}

benchmark:
  name: gsm8k
evaluation:
  solver:
    name: simpleagent
    service: default
run:
  maxUnits: 2
```

生成规则：

- 每份实验都选 `benchmark`。做题用 `services`，压测用 `evaluation.target`，算子使用本地清单。按所选类型填写，其他字段保留默认值。
- 认证一律使用环境变量引用，例如 `${MODEL_API_KEY}`、`${HF_TOKEN}`、`${JUDGE_API_KEY}`。在最终摘要中列出需要导出的变量名。
- 相对路径以实验 YAML 所在目录为基准；需要跨目录复用时优先写绝对路径。
- 不写已废弃字段，不把旧版 `benchmarks` 数组、顶层 `model` 或 `solver` 混进新格式。
- 写完把完整的最终 YAML 展示给用户；用户要求修改时只改相关字段并重新预检。
- 每次修改 `experiment.yaml` 后都必须重新执行 `inspect`；涉及执行环境、并发或网络时，同时重跑受影响的 `doctor` 检查。Preflight 摘要必须回读即将执行的那份 YAML，不能使用访谈过程中的暂存参数。

## 4. 运行 inspect 和 doctor

四个命令职责不同，不要混用：

| 命令 | 职责 | 副作用 |
| --- | --- | --- |
| `inspect` | 解析和校验配置结构与内容 | 不下载、不启动组件、不发模型请求 |
| `doctor` | 检查运行条件和下载连通性 | 可能执行临时下载、构建探针或访问服务的模型列表，不能替代实际运行 |
| `warmup` | 准备任务镜像和运行时依赖 | 拉取或构建镜像，不执行任务 |
| `run` | 正式执行评测 | 依实验调用模型、测量服务或运行算子，可能产生费用 |

不要用 `doctor` 代替 `warmup`，也不要把 `warmup` 的资源准备描述成 `doctor` 的行为。

先解析配置，再探测网络和运行前置条件：

```bash
arsi-evaluator inspect <experiment.yaml>
arsi-evaluator doctor <experiment.yaml>
```

使用外部插件或显式网络配置时，给后续所有命令传同一份参数：

```bash
arsi-evaluator inspect <experiment.yaml> --patch <cordis.patch.yaml> --network <network.yaml>
arsi-evaluator doctor  <experiment.yaml> --patch <cordis.patch.yaml> --network <network.yaml>
```

省略 `--network` 时，CLI 可能加载用户级默认网络配置（例如当前用户目录下的 `.arsi-evaluator/network.yaml`）。不同机器内容不同；需要可复现时，始终显式传 `--network`。

`inspect` 只解析和校验配置，不下载、不启动组件，也不发模型请求。`doctor` 会检查配置、Docker/Python、本地路径、Ray 连接和下载连通性，可能执行临时下载或 Docker 构建探针，但不调用模型或执行任务。

doctor 的退出码：

| 退出码 | 含义 | 下一步 |
| --- | --- | --- |
| `0` | 无 `failed` 检查，且 `network.status` 为 `passed` | 注意仍可能有 `not-checked` 项，不能当作全部通过 |
| `1` | 存在 `failed` 检查，或 `network.status` 不为 `passed`（常见为 `incomplete`） | 先看是否有 `failed`：有则按失败操作、端点和执行位置分类处理；只有 `not-checked` 导致 `incomplete` 时，表示证据不足，不等于网络失败，可在风险说明后继续 |
| `2` | 配置错误 | 先修 YAML，不要改网络配置 |
| `130` | 用户取消 | 询问是否继续或停止 |

向用户报告 `passed`、`failed`、`not-checked` 的数量和具体失败项。宿主机探测成功不代表 Docker daemon、构建容器、任务运行时或 Ray 节点也能访问同一网络。

推理压测的 doctor 会从发压机检查模型列表和数据，诊断轮还会检查服务节点。对于 harness，`model and task execution` 始终是 `not-checked`。使用自定义网关、供应商代理或不确定模型 ID 时，可以额外核对一次模型是否存在（可选，部分兼容网关不提供 `/models`）：

```bash
curl -s -H "Authorization: Bearer ${MODEL_API_KEY}" "${MODEL_ENDPOINT}/models"
```

确认 Solver 绑定服务的 `model` 出现在返回的 `data[].id` 中。接口不可用或返回结构不符时，标记为“无法验证”，不要据此判定模型 ID 错误。常见问题是 ID 多带了版本或日期后缀，doctor 不会发现，只有 run 才会以 404 `model_not_found` 失败。发现不一致时先和用户确认用哪个 ID，再重新 `inspect` 和 `run`。

## 5. 网络失败时再问网络配置

只在 doctor 明确显示网络、下载、镜像或代理相关失败时进入本轮；配置错误和缺少本地文件不属于网络问题。详细字段、模板和位置说明见[网络与 doctor](references/network-and-doctor.md)。

按一轮问题询问：

```text
网络预检发现 <操作/端点/位置> 失败。需要你确认连接方式：
1. [必填] 本机是否有可用的 HTTP(S) 代理？有则给地址；没有则回复“无”。
2. [选填] 下载源偏好：官方源 / 镜像源 / ModelScope 归档 / 自建源？默认：官方源。
3. [选填] Docker daemon、构建和任务运行时是否使用不同代理或镜像源？默认：与宿主机相同。
4. [条件必填] 代理需要认证时，凭据放在哪个环境变量？不要把用户名密码发到对话里。
```

根据回答生成独立的 `network.yaml`，放在实验 YAML 同目录或用户指定位置，然后复用同一路径重新执行：

```bash
arsi-evaluator inspect <experiment.yaml> --network <network.yaml>
arsi-evaluator doctor  <experiment.yaml> --network <network.yaml>
```

规则：

- 不虚构代理地址、镜像地址或认证信息；用户没有提供就保持默认或停止。
- 代理地址属于用户环境，写入 `network.yaml` 前确认它是用户明确给出的值；含认证信息时改用环境变量引用。
- 优先复用 [network Playbook](../../playbook/network/) 中现成的官方源、镜像源或 ModelScope 归档配置，只改需要变的字段。
- 网络仍然失败时，报告阻塞点和已尝试的配置，不要继续 run。

## 6. 预检审阅并确认（Preflight）

预检完成后，在启动正式评测前给出一份可审阅摘要，覆盖配置、并发能力、预算和执行范围。

说明并发建议的依据。做题时结合题库默认值、机器资源、Docker 或 Ray 容量、模型限流和准备开销。压测时核对服务和发压机的容量以及每档请求规模。内置算子评测一次执行一个候选。

| 项目 | 内容 |
| --- | --- |
| 评测对象 | 类型、名称、版本和数据来源。做题说明作答工具和判题方式，压测说明目标和负载，算子说明清单和操作 |
| 模型服务 | 需要时列出服务名、模型 ID、地址和密钥变量名，标明独立裁判以及尚未核实的模型 ID |
| 范围 | 题目 ID、数量或抽样规则，压测的请求数、回放数或测量时长，算子候选清单 |
| 执行环境 | 环境、平台和实际执行位置，按需列出服务节点、发压机或 NPU |
| 调度与并发 | 做题写调度和准备并发，压测写每档并发和采集轮次，内置算子评测单机串行 |
| 准备 | 是否需要先 `warmup`；预计拉取或构建的镜像与运行时依赖 |
| 预算 | 超时、最大题数、模型调用或外部花费上限（如有） |
| 预检 | inspect 结果、doctor 的 passed/failed/not-checked、仍存在的风险 |
| 下一步 | 即将执行的完整 `run` 命令 |

然后询问用户是否确认配置和执行范围并开始运行。用户选择调整时，回到对应轮次，修改后重新执行 `inspect` 和受影响的 `doctor` 检查。配置模式在 `inspect` 后停止并交付 YAML；预检模式在此停止并交付配置摘要与预检结论。

若用户此前已经确认过同一配置、同一范围和同一花费上限，可以直接引用该确认继续，不重复询问；配置、选题、网络或预算发生实质变化时重新确认。

## 7. 运行并交付

用户确认后执行：

```bash
arsi-evaluator run <experiment.yaml> --progress plain
```

使用外部插件或网络配置时带上同样的参数：

```bash
arsi-evaluator run <experiment.yaml> --patch <cordis.patch.yaml> --network <network.yaml> --progress plain
```

需要预览题目或测量点时，可用 `run <yaml> --dry-run`。它可能读取、下载或生成数据，不会开始正式评测。输出目录和相对路径以 `inspect` 的结果为准。

跟踪运行到结束。先按[结果说明](../../docs/users/reference/results.zh-CN.md)核对 `manifest.json`、各次尝试的 `result.json` 和 `report.md`。

| 要判断的事 | 去哪里看 | 怎么处理 |
| --- | --- | --- |
| 是否执行完成 | `executionStatus` 和 `errors` | 记录未完成、失败、超时、取消及原因 |
| 结论是否可用 | `assessment.status` | 分开统计有效、无效和没有数据的情况。有效零分保留 |
| 实际测到了什么 | `assessment` 与 `result.payload` | 做题报成绩，压测按档列吞吐和延迟，算子按操作报告正确性、计时或采集结果 |
| 资源和文件是否完整 | `cleanupStatus`、`collection` 和 `files.json` | 清理未确认时先核对资源，缺失的文件单列 |
| 能否恢复 | `manifest.json` 中的 `protocol.recovery` | `single-run` 要重新开始。`resume` 可按原配置续跑。仅对符合[补测条件](../../docs/users/network-retry.zh-CN.md#哪些失败可以补测)的任务建议 `retry` |

交付内容：

- Run ID、结果目录和 `report.md` 路径。
- 完成、失败、无效或跳过的任务数量及原因。
- 定向补测或续跑命令（如适用）：`retry --run <run-id>`、`run <yaml> --resume <run-id>`。
- 用户导出过的密钥变量名；不要在结果中复述密钥值。

交付完成后，后续诊断、结果分析和恢复操作交由 `arsi-evaluator` Skill 处理，本 Skill 不重复实现。

需要预热任务镜像或运行时依赖时，先运行 `arsi-evaluator warmup <experiment.yaml> --progress plain`，确认退出码为 `0`、就绪数等于所选任务数且失败数为零，再执行 run。

## 回退流程

**Benchmark 未注册或原生配置不存在。** 先向用户确认是否已有可用的外部 Benchmark 插件、数据来源或配置样例：

- 有插件时，用 `--patch <cordis.patch.yaml>` 加载，并在 inspect、doctor、run 中保持一致。
- 有配置样例时，只复用与当前环境相关的字段，仍按本流程完成访谈和预检。
- 没有可用的 Benchmark 或集成契约时，报告缺失项并停止；不要用猜测的下载地址或字段生成一个无法运行的 YAML。

**用户只想要配置。** 配置模式完成 `inspect` 后交付 YAML；预检模式额外执行 `doctor` 并交付预检结论。两种情况都明确说明尚未运行。

**doctor 阻塞且用户无法调整网络。** 交付已生成的 YAML、失败项和修复建议，不启动 run。

**需要模型调用或镜像下载预算。** 在确认轮明确列出预计范围。无法可靠估算时标注“未验证”。做题可先限制 `run.maxUnits`，压测先选一个并发档，算子先试一个候选。

## 参考

- [问题清单](references/questions.md)：分批提问、默认值、必填和选填判断。
- [网络与 doctor](references/network-and-doctor.md)：失败分类、网络 YAML 模板和复检方法。
- [实验 YAML 字段参考](../../docs/users/reference/experiment-yaml.zh-CN.md)
- [渐进式实验配置](../../docs/users/config.zh-CN.md)
- [并发与环境准备](../../docs/users/concurrency.zh-CN.md)
- [网络下载配置](../../docs/users/network.zh-CN.md)
- [Playbook 示例](../../playbook/README.md)
