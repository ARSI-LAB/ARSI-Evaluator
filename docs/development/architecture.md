# 源码架构与执行流程

> [English](./architecture.en.md) | 中文

一次评测从配置解析和插件注册开始，经过任务准备、执行和资源清理，最终根据保存的结果生成报告。修改评测流程时，可按下文的调用顺序定位负责该功能的模块，确认由哪个组件释放资源。

## 领域与公共框架如何分工

**领域定义评测流程和指标。** 在 Agent Harness 评测中，智能体先作答，验证器再检查答案。成功率只统计有明确通过或未通过结论的题目。推理服务可以按并发档发压，统计延迟和吞吐量，按需另做性能分析。算子可以校验精度、测量耗时并计算加速比。

**公共框架管理一次实验。** [架构图](../../imgs/01-flowchart-evaluation-architecture.png)里的五个动词概括了执行流程。插件可以参与多个环节，例如同一个 Benchmark 既能准备输入，也能提供报告内容。

| 环节 | 公共框架负责 | 领域及插件提供 |
| --- | --- | --- |
| Prepare · 准备 | 按 ID 选择评测单元，组织准备和预热 | `UnitSource` 列出单元，准备题目、负载或算子输入 |
| Schedule · 调度 | 分配执行位置和尝试 ID，控制并发与重试 | 可独立调度的单元边界、共享资源需求和恢复限制 |
| Run · 执行 | 管理时限、取消、阶段资源和清理 | `EvaluationProtocol.execute` 编排步骤，`assess` 判断结果是否有效、是否有分数 |
| Save · 保存 | 提交每次执行记录，校验文件，按单元生成结果索引 | 通过 `results.codec` 校验领域数据，登记需要保留的证据及用途 |
| Report · 报告 | 从保存的结果生成快照，发布分类指标和报告 | 指标组件定义样本范围和计算方法，`reporting.sections` 提供专属内容 |

例如，答错一道题可以得到有效零分，一次成功的服务测量可以只有延迟和吞吐量。新增领域时，先确定什么算一个单元、哪些结果能参与统计。参见[新增评测领域](add-domain.md)。

[开发规范](../../AGENTS.md) · [插件开发与加载](plugins.md) · [接入题库](benchmarks.md) · [扩展诊断与配置预览](plugins.md#扩展-doctor-和-inspect)

Solver 可提供离线运行时检查和 Ray 文件清单。运行时适配器识别来源并生成 `RuntimeInstallation`，环境负责在目标平台安装和运行探针。Ray 按内容摘要分发文件，工作节点在创建 Solver 前解析运行时来源。

### 原生 Solver 与优化器的边界

[Solver 注册表](../../src/domains/harness/solvers/index.ts)从所选 Solver 获取来源适配器。[扩展声明](../../src/domains/harness/solvers/extensions)定义可用资源、校验方式和工具开关。需要安装原生资源的适配器在各自的 `src/runtimes/<name>/assets/` 中维护检查与安装入口。工作节点只接收本次执行需要的文件。共享模块负责目录安全、摘要、文件复制和进程管理。新增一种布局时，在对应适配器中实现，保持其他 Solver 的安装路径独立。

跨轮实验通过 [SDK 的运行时入口](../../src/application/solver-runtime.ts) 从同一注册表取得 Solver 的检查、锁定和导出操作。[公共实现](../../src/domains/harness/solvers/runtime-operations.ts) 校验原选择、快照和版本。适配器决定如何发现程序及如何保留外部依赖，例如 JiuwenSwarm 的安装入口和解释器必须留在同一个 Python 环境。检查阶段只装配内置组件，执行阶段继续验证包、插件和运行时摘要。多轮锁独立于单次运行的 `SolverRuntimeBinding` 和 Ray 分发，不会放宽 `limited` 来源的续跑校验。

Evaluator 可以单独从 YAML 运行。与 ARSI 配合时，Application 管理候选、可编辑范围、独立交付、写回与回滚。Evaluator Binding 将候选映射到公开配置，组织评测并读取结果。所选 Solver 负责解析程序来源、构建、加载原生资源和记录执行证据。文件摘要可验证传输内容，安装回执可验证准备步骤。核实某项能力是否被使用还需要检查运行轨迹中的调用和返回值。

## 目录职责

| 位置 | 负责的行为与主要入口 |
| --- | --- |
| [src/index.ts](../../src/index.ts) | 显式导出包根 API 和公共类型；内部模块直接引用所属实现，不通过包根转引 |
| [src/cli.ts](../../src/cli.ts)、[cli/](../../src/cli) | 注册进程信号处理函数、定义和分派命令、显示终端进度、设置退出码 |
| [application/](../../src/application) | 完成运行、报告、预热、补测、诊断等用户操作；创建和释放组件，选择本地执行或 Ray Jobs |
| [config/](../../src/config) | 读取 YAML、展开环境变量和 Profile、校验与脱敏；不创建 Cordis Context 或运行组件 |
| [core/](../../src/core) | 定义组件契约；执行来源锁定、选题、准备、调度、attempt、恢复、结果和产物处理 |
| [domains/](../../src/domains) | 各领域的 Protocol、Benchmark、执行组件、专用指标及报告表格。shared 保存多个领域复用的分步执行逻辑。 |
| [plugins/](../../src/plugins) | 组合注册入口及通用环境、调度、存储、指标和报告 |
| [runtimes/](../../src/runtimes) | 保存特定外部程序的安装描述、调用桥接、输入输出协议和资源，如 Pi、DSH、Hermes、AgentX |
| [infrastructure/](../../src/infrastructure) | 实现进程、Shell、容器、网络、数据下载、安装锁、IPC、传输和摘要读取等 I/O 能力 |

core 的契约位于 `contracts/`；执行在 `execution/`，准备在 `preparation/`，恢复和补测资格在 `recovery/`，选题在 `selection/`，结果和来源规则在 `results/`，文件清单与轨迹在 `artifacts/`。完整目录树见[仓库目录结构](../../AGENTS.md#仓库目录结构)。

使用模型的运行时可以发布 ATIF 轨迹。内核校验产物身份并建立文件清单，Harness 负责汇总多步用量。Tracer 读取当前结果和 ATIF 文档。原始 `session.jsonl` 仅供诊断。

请求观测沿 [ModelObserver](../../src/core/contracts/observations.ts) 回传。Pi 和 Model Relay 在源端计时，发送状态变化和限频的累计进度。[RequestRecorder](../../src/core/artifacts/request-observations.ts) 按尝试保存有界摘要，在正式证据发布后、Store 提交前封存可选摘要。支持内联的 Store 可在文件清单中保存小摘要，较大摘要沿用独立 JSONL。采集不依赖 Tracer。启用 `--tracer` 时，[Store 装饰器](../../plugins/tracer/store.ts) 合并实时副本，异步上传已提交证据。Collector 按请求 ID 和修订号更新 SQLite，封存时在同一事务中删除多余预览并校正有差异的记录。Pi 最终轮首正文按完整的已封存请求序列和已提交的尝试计算。指标页通过 SSE 接收变化通知，通过 `GET /v1/observations` 获取聚合和分页明细。[离线导入](../../plugins/tracer/collector/importer.ts) 沿用相同判分与聚合逻辑。

config 负责配置文件读取和解析，不加载插件模块。[plugin-patch.ts](../../src/config/plugin-patch.ts) 读取 patch、校验条目并计算 patch 摘要；[load-module.ts](../../src/application/plugins/load-module.ts) 按 patch 所在目录定位模块、读取版本或计算文件摘要并执行动态 import。配置文件读取仍有 I/O，不能把整个 config 当作纯函数集合。core 也包含文件读写，并通过契约触发组件 I/O；其约束是不依赖应用装配和具体组件实现。infrastructure 可以使用 Evaluator 契约，但不决定题目得分、补测资格或调度策略。

## 允许的源码依赖

下表描述仓库源码之间的允许关系，不限制 Node 内置模块和第三方包。

| 调用方 | 允许引用的目录 |
| --- | --- |
| core | core |
| config | config、core |
| infrastructure | infrastructure、core、允许清单中的 config 模块 |
| runtimes | runtimes、infrastructure、core、允许清单中的 config 模块及 Harness 契约的纯类型 |
| domains | 同一领域、domains/shared、core、允许清单中的 config 模块、plugins、runtimes、infrastructure |
| plugins | plugins、runtimes、infrastructure、core、允许清单中的 config 模块。只有注册和报告组合入口可以引用领域 |
| application | application、config、core、plugins、runtimes、infrastructure。网络诊断和推荐对比入口可以引用相应领域 |
| cli | cli、application、core |

`src/index.ts` 和 `src/cli.ts` 是公开导出和进程入口，不受上表的目录限制。其他内部模块不得引用包根或用 `arsi-evaluator` 自引用绕过规则。config、infrastructure、runtimes 还禁止引用 `core/execution/`。`domains/harness/contracts/` 只允许从 core、自身契约目录和 `domains/shared/verdict.ts` 导入类型。

运行 `pnpm check:dependencies` 检查这些限制。规则和 config 允许清单维护在 [check-dependencies.mjs](../../scripts/check-dependencies.mjs)，[dependency-baseline.json](../../scripts/dependency-baseline.json) 必须保持为空。新增 config 文件不会自动获得其他层的引用权限。

检查覆盖静态导入、类型导入、再导出、字符串动态 import、可解析 require、缺失的相对模块和可执行导入循环；纯类型引用仍受目录规则约束，但不计入初始化循环。以下内容需要另外检查：

- plugins 内部允许跨角色引用，脚本不能判断引用是否有合理的业务用途。
- config 允许清单不是对函数无副作用的自动证明。
- 变量拼出的模块地址、`assets/` 中的代码、Python 依赖和资源 URL 不由导入图完整覆盖。
- 资源复制、进程入口、取消和清理行为需要构建、集成及分发验证；零依赖违规不能替代这些验证。

## 运行流程与资源所有权

CLI `run` 和 SDK `Evaluator.run()` 使用 [application/run.ts](../../src/application/run.ts) 的 `executeExperiment`。普通执行路径如下：

1. [plugins/open-registry.ts](../../src/application/plugins/open-registry.ts) 创建 Cordis Context，注册内置组件、随包发布的仓库插件和显式 patch 中的插件。
2. [application/config.ts](../../src/application/config.ts) 将该注册表的 Profile 和校验能力传给 config，读取并校验实验；[plugins/create-components.ts](../../src/application/plugins/create-components.ts) 的 `createRunComponents(registry, config, directory)` 使用同一注册表创建组件。
3. [run-engine.ts](../../src/application/run-engine.ts) 提供补测控制和运行身份读取，再调用 [core/execution/engine.ts](../../src/core/execution/engine.ts)。
4. core 处理来源、选题、恢复和准备，通过 Scheduler 调度，[run-task.ts](../../src/core/execution/run-task.ts) 执行 attempt。
5. application 保存指标与报告，并在退出时关闭注册表，通过 Cordis effect 释放组件资源；失败和取消也进入清理流程。

### 题库工厂能用哪些组件

题库负责准备输入、组织验证。在 Harness 中，它可以使用 Verifier 检查答案。调用模型作答是 Solver 的工作，原生登录也只授权给选中的 Solver。如果题库工厂拿到了这个 Solver 实例，即使没收到登录参数，也能间接使用这项权限。因此，检查权限时还要看框架传给工厂的对象能做什么。

协议用 `runtime: true` 声明哪个组件负责执行。[注册表](../../src/application/plugins/registry.ts)检查配置中的 `runtimeSlot` 是否与实际选择一致。[装配入口](../../src/application/plugins/create-components.ts)为题库工厂单独创建一份组件表，去掉这个槽，也不传入原生登录绑定。协议仍能通过 `context.component` 取得执行组件。单独创建题库时，框架跳过执行组件的创建。新领域可以自行命名执行组件，这条规则仍然适用。

这项限制控制框架交给插件的对象。插件与宿主在同一进程中运行，仍需信任所加载的代码。

### 从一次运行到一次尝试

```mermaid
flowchart TD
    R["一次运行 Run"] --> S["题库或负载来源列出可选对象"]
    S --> U["选中的每个对象 EvaluationUnit"]
    U --> A["为这次尝试分配 attemptId"]
    A --> D["按评测类型执行步骤并判断结果"]
    D --> F["记录执行情况、结论、清理状态和文件"]
    F --> M["从已保存的尝试中选择结果，汇总并生成报告"]
    F -. "符合续跑或补测条件" .-> A
```

例如选了两道题，第一题第一次就答完，第二题因网络中断而补测了一次。运行里仍然只有两道题，保留了三次尝试。报告按题选择结果，不会多算一道题。

`Run` 记录配置、插件版本、协议身份、来源和选中的单元。`EvaluationUnit` 是可以单独分配的最小对象，含稳定的 `id`、来源引用 `recordKey` 和可选的 `dimensions`。命令行和节点之间用 `unitId` 表示其 ID。每执行一次产生一个 `Attempt`，有独立的 `attemptId`。是否允许重跑由协议决定。一次尝试内的步骤由协议组织，调度器不会单独分发。

[UnitSource](../../src/core/contracts/protocol.ts) 枚举单元。实现 `planRun` 时可批量准备，在支持的本地调度器上也可流水准备。未实现时在执行节点按需准备。可选的 `validatePrerequisites` 可读取已提交结果，例如在运行诊断前确认测量已完成。

[executeAttempt](../../src/core/execution/attempt.ts) 为所有协议创建相同的上下文。宿主管理取消、时限、资源、计时、脱敏、证据清单和结果提交。协议用 `parseTask` 验证准备产物，用 `execute` 编排任意步骤，用 `codec.parse` 校验领域输出，再由 `assess` 给出结论。领域只能提交自己的输出，不能改写执行事实。依赖创建、请求与子进程都要接收当前阶段的 `AbortSignal`。

| 领域 | 执行与私有边界 | `result.payload` 内容 |
| --- | --- | --- |
| [Harness](../../src/domains/harness/benchmarks/protocol.ts) | Solver 只接收公开输入。题库或独立 Verifier 使用私有材料，可自行组织多步交互 | `solve`、`verdict`，按需记录 `steps` |
| [推理引擎](../../src/domains/inference-engine/benchmarks/protocol.ts) | WorkloadDriver 发压，题库检查测量证据。驱动绑定服务时为 `single-run`，未绑定时协议允许续跑 | `measurement`、`verdict`，按需记录测量步骤 |
| [算子](../../src/domains/operator/benchmarks/protocol.ts) | 通过 `OperatorBenchmark.evaluate` 在准备好的环境执行候选，记录候选摘要，校验正确性和性能证据 | 领域判定和 `details` |
| [外部记忆评测](../../tests/fixtures/memory/plugin.mjs) | 在回环服务写入历史再提问，自定义后端、配置和指标 | `recalled` |

### 哪些事由框架保证

拿一次推理压测来说。性能测量通过后，要不要接着做性能分析，由题库判断。怎样恢复同一个容器、调用服务的 `stop_profile`、确认远端作业已经退出，由推理协议和驱动处理。框架只需知道这项工作还有没有在运行、能否继续派发，以及哪些结果可以保存。这样新增评测类型时，调度器仍能遵守同一套约定。

| 时刻 | 领域负责 | 公共框架负责 |
| --- | --- | --- |
| 准备任务 | 识别哪条输入有问题，例如某个算子缺少回放文件 | 将单项失败和可执行项分开，按 `run.onError` 继续或停止。来源变化、整批配置错误和取消仍会中止准备 |
| 准备环境 | 说明要安装什么、在哪个环境执行，使用框架传入的取消信号 | 在工作获得准备名额后开始计时。每个环境有自己的时限，等待共享安装描述占用该环境的时间。单项超时不取消其他任务共用的安装描述 |
| 执行与判定 | 决定步骤、步骤间的状态交接和证据要求，判断测量或答题是否有效 | 记录实际执行状态和耗时。执行返回后停止整题计时，单独限时释放资源 |
| 中断与收尾 | 停止请求和文件写入，确认远端作业已停止，交回已知用量 | 按资源依赖停止工作、确认停止、回收证据和释放资源。超时或无法确认清理时记录 `unconfirmed` 并停止后续派发 |
| 保存与重读 | 定义结果的含义、校验方式和汇总方法 | 固定目录和标识，保存结论、清理状态、用量与文件清单。离线报告读取同一份记录 |

例如，验证前把工作区交给验证器属于执行过程。验证完成后删除容器属于最终清理。如果后者失败，已验证的分数仍然有效，但继续使用这台机器的风险要单独处理。相反，若模型在回答中途被取消，已经记录的用量仍然有用，却不能据此推断回答正确或费用完整。

实现入口见[逐项准备](../../src/core/preparation/plan-units.ts)、[环境准备](../../src/core/preparation/materialize-task.ts)和[尝试执行与收尾](../../src/core/execution/attempt.ts)。接入新领域时，还应验证一条坏输入、一次取消和一次清理失败对其他任务的影响。

多阶段评测由领域决定何时可以结束。以 `collect: all` 为例，正式轮通过只表示可以进入诊断轮。归档出错时，推理协议保留各轮记录，只有题库明确给出结束决定才能提交整体结论。服务拒绝认证则由发起请求的组件识别，框架按错误码决定是否继续派发。同样发生在 `execute` 的文件或监控错误有各自的处理方式。

### 超时后如何保留过程记录

假设一道题有三步，第一步得了 0.8 分，第二步作答时整题时间用完了。读报告的人需要知道整题得了几分，也需要知道时间花在了哪里。这两个问题分别由 `assessment` 和 `result.payload` 回答。

1. 框架记录整题时限在哪个阶段耗尽，并通知协议停止执行。协议的 `deadline` 定义该阶段超时如何判定。Harness 在求解中耗尽整题时限时给出有效零分。
2. 协议在收尾时通过 `evidence.retain` 交回已有记录。Harness 将第一步的得分留在第一步，把框架记录的超时错误写进第二步。第三步没有执行，结果中只列出前两步。
3. 框架在限定时间内等待收尾。协议可以用 `withEvidence` 选择要补入超时结果的内容。框架检查格式、排查凭据，并按协议核对结果与原结论是否一致。这个过程不会重新评分。补充失败时保留原来的超时判定，另记收集错误。

在这个例子中，第一步的答案只属于第一步，整题的 `solve` 和 `verdict` 仍为空。换成推理压测，完成的几轮测量也可以单独留存，能否据此得出整体结论仍由推理协议判断。接入新领域时，应分别写清中断时能得出什么结论、哪些过程记录值得保存。公共框架无需识别步骤、题面或测量字段。

### 谁来判断产物是否收齐

沿用上面的三步任务。假设第一步的归档已经保存，第二步超时后导出失败。此时 `executionStatus` 记录整题超时，`assessment` 保留有效零分，`collection.groups["work-products"].status` 是 `partial`。这三个字段分别说明执行怎样结束、整题如何计分、产物是否收齐。

1. **题库定义要保留什么。** 例如 Harbor 任务可以指定工作区里的文件。允许某个源文件不存在时，归档仍然可以成功。文件内容是否符合题目要求，由验证器判断。
2. **领域协议声明并采集产物。** [Harness](../../src/domains/harness/execution/run-attempt-step.ts) 用 `evidence.artifacts` 标出产物目录，用 `evidence.require` 登记最终应保存的文件。中断后协议用独立的清理时间尝试导出，已经登记的要求仍然有效。
3. **公共框架核对实际文件。** [收集逻辑](../../src/core/execution/evidence.ts) 在收尾后生成 `files.json`，按登记的路径核对文件，记录缺失项和收集状态。框架无需知道怎样打包工作区，也不会根据某次导出报错推断文件最终丢失，因为收尾时可能已经补救成功。
4. **报告展示保存下来的结果。** [Markdown 报告](../../src/plugins/reporters/markdown.ts) 将 `partial` 和 `missing` 都计入产物不完整的任务数。同一任务缺少多个文件也只计一次。

[Harness 的步骤交接](../../src/domains/harness/execution/execute.ts)决定什么时候登记。求解环境就绪后，单步任务和多步任务的第一步都在求解器初始化前登记归档。多步任务复用工作目录，每步的归档最终保存在 `steps/<步骤名>/artifacts/`。清空上一轮的临时文件后，下一步才接管目录。若在交接前取消，第一步的文件只属于第一步。按目录交付的任务则在开始求解时登记 `<目录名>/outputs/` 下的必需文件。

接入新领域时，先确定从哪个时刻开始要求交付文件，以及收尾后到哪个目录核对。若缺失的材料会影响结论是否有效，由领域协议明确规定评分条件。通用文件清单只说明哪些材料保存了下来。

### 资源和恢复

`resources.acquire` 默认跟随当前阶段或尝试，调用时必须显式声明所有权。`resources.plan` 按依赖组织清理。预先声明跨尝试资源的键、范围、共享方式和状态。详见[资源的归属、清理和恢复](resource-lifecycle.md)。

[资源池](../../src/core/execution/resource-pool.ts) 合并并发创建。独占资源按声明顺序取得，等待可以取消。清理动作按依赖运行，无依赖的动作可以并行。归还目标租约前先关闭依附的操作。清理无法确认时停止复用，同时保留已经产生的有效结论。资源所有者结束时按创建顺序的反序关闭。`stateful` 资源令协议成为 `single-run`，禁止自动重试、补测和续跑。可重建的协议仍可自行限制恢复。可自动重试的网络失败由协议声明，宿主先检查取消、清理、恢复资格和次数上限。

取消后所有剩余动作共用清理截止时间。迟到的资源仍会尝试释放。超过预算时停止派发，隔离未确认稳定的文件。后台释放成功也不会改写已封存的记录。

### 结果与离线读取

`manifest.json` 和每次尝试的 `result.json` 使用 `schemaVersion: 4`。协议身份锁定协议名、版本、被测对象、结果结构与版本、证据根目录、布局版本、恢复策略和共享资源声明摘要。切换身份须新建运行。历史结果只能交给写出它们的版本读取。当前 Store 在取得写锁之前检查格式，不转换旧目录。

[AttemptRecord](../../src/core/contracts/result.ts) 单独记录执行状态、清理状态、计时、用量和错误。`assessment.status` 为 `valid`、`invalid` 或 `unavailable`。只有有效结论能包含布尔 `passed` 或有限的 `score`。未测量时省略相应字段。推理测量可以有效且没有分数。用户设定的验收阈值不改变这些原始事实。领域数据放在 `result: { schema, version, payload }` 中。

框架把 `manifest.units` 作为唯一的对象清单。协议在 `evidenceName` 声明公开名，协调端处理重名并分配目录，节点复用该目录。存储只分配尝试根目录与 `allocation.json`。各领域声明需要的执行位置，用 `evidence.register`、`trajectory`、`require` 和 `write` 登记、要求或写入证据。验证器私有文件和执行认证仍受各自的访问限制。

Tracer 通过协议声明的位置跟踪运行中的轨迹，归档后从 `files.json` 查找轨迹和测量摘要。合并轨迹优先。报告层在同一个快照上选择当前结果、计算指标并渲染报告。存储在写锁下复核摘要，最后发布 `publication.json`。目录命名、分类指标、对象报告、恢复策略分别决定，新领域无需改动公共存储。

### Harness 证据的写入和读取

[Harness 记录器](../../src/domains/harness/evidence/recorder.ts)在每步交付给 Solver 时，按 Benchmark 的 `publicEvidence` 声明投影题面、附件摘要与标量约束。运行时只通过 `observeRuntime` 传递受限事件。激活选择、已核对的交付回执和会话内发现或调用分别保留。未知插件默认不披露题面，验证详情需显式声明可公开的映射。

通过 `ProtocolContext.observeEvidence` 和 `RunStore.observeEvidence` 可选通道，[实时预览](../../src/domains/harness/evidence/live.ts)只传当前步骤获准的输入、阶段与受限事件。Tracer 复用[异步批次](../../plugins/tracer/live-requests.ts)，按运行、题目、尝试与序号去重。Collector 单独保存限量预览，SSE 通知页面按需查询。正式提交以一个事务替换相应预览，迟到事件不能覆盖判定。关闭 Tracer 后无需生成实时副本。Docker 中 SimpleAgent 仅在原子发布前调整新建的私有 ATIF 文件属主，宿主以只读方式跟踪。

[公共执行收尾](../../src/core/execution/attempt.ts)停止生产者后冻结并检查凭证。稳定文件发布后，[通用写入器](../../src/core/artifacts/diagnostic.ts)独占发布可选证据。单份上限 256 KiB，暂存超时后只清理私有临时文件。只有成功后才追加清单条目。它不参与必需收集分组，远端仍由 Store 按已登记文件核对传输。

包根导出的 [Harness 查询](../../src/domains/harness/evidence/query.ts)组合[只读存储访问](../../src/plugins/stores/evidence-reader.ts)、正式选优器与 Harness 编解码器。读者绑定快照、授权题目和可读字段，按需解析单题证据，不申请写锁或执行实验插件。Tracer 在线和离线使用[相同的公开投影](../../src/domains/harness/evidence/projection.ts)和[工具行为统计](../../src/domains/harness/evidence/tools.ts)，在现有数据库中每次尝试只保存一份可选详情。指标刷新不解析题面和事件数组。

### 谁来判断两轮评测能否比较

领域协议决定一次执行能得出什么结论。比如，Harness 把求解超时判为未通过，验证服务失效时则可能无法判定对错。有些题只有连续分数。共享内核保存这些事实、任务标识和运行配置。Tracer 根据要回答的问题选择证据，保留缺失的判定，不替领域补分。

| 要回答的问题 | Tracer 使用的记录 |
| --- | --- |
| 本轮覆盖了多少任务，平均每题花费多少 | 本轮记录的全部任务。单题成本以总任务数为分母 |
| 哪些任务执行异常 | 根据执行状态统计失败和超时。求解超时可能同时计入异常和未通过，验证超时且没有判分时只计入异常 |
| 判分覆盖率是多少 | 能判定对错的题数除以本轮记录的任务数 |
| 整体成功率和区间是多少 | 通过数除以能判定对错的题数。用这两个原始计数计算区间 |
| 两轮有哪些判分可以直接比较 | 按任务 ID 找到两轮都判了对错的题。在这组题上分别计算两轮成功率，并记录各有多少题只在一轮得到判分 |
| 哪些题的表现发生了变化 | 统计由错变对、由对变错和对错不变的题数。连续分数下降另用两轮都有分数的题目判断 |
| 延迟是否变化 | 有延迟记录的任务。延迟变化不能证明成功率变化 |

[统计模块](../../plugins/tracer/collector/aggregate.ts)读取一次上轮结果，按[任务 ID 配对](../../plugins/tracer/collector/task-comparison.ts)。[指标比较](../../plugins/tracer/collector/delta.ts)和[自动结论](../../plugins/tracer/collector/conclusion.ts)共用这份配对结果。反馈页和导出报告只公布汇总数量、比率和必要的举例。

例如，上轮 40 道题答对 20 道。本轮答对的 20 道题没变，其余 20 道验证超时。两轮整体成功率分别为 50% 和 100%，判分覆盖率从 100% 降到 50%。两轮都判了对错的 20 道题上，成功率始终是 100%。即使可比题数已达到 20，仍无法确认有提升。

只要有题目仅在一轮判了对错，整体成功率之差和区间就只描述各轮的观测结果。即便两轮判分数相同，也要核对题目是否相同。共同判分的题目没有变化时，验证提前结束带来的提速也不能成为通过的理由。实测的性能回退仍可单独报告。

明确的逐题变化沿用逐题规则，至少需要 3 道相应的可比题，并按可比题数标注置信度。要据此判定没有回退，至少需要 20 道可比题，且不能有单边的对错判定。只有连续分数的任务按两轮都有分数的题数判断。可选的模型分析可以对结论提出质疑。未启用模型时，页面展示的规则提示只算一份证据。

[运行摘要](../../src/core/execution/engine.ts)记录 `protocol`，有运行时组件时还记录 `executor`。Harness 的执行组件是 Solver，推理引擎使用 Driver，当前算子协议不要求执行组件。[配置比较](../../plugins/tracer/collector/attribution.ts)检查两轮摘要中出现的所有字段。切换协议或评测范围后，Tracer 提示无法直接比较。新增协议即使没有专门的显示名称，执行组件的变化也会保留下来。

摘要能定位具体差异，[续跑指纹](../../src/core/results/run-manifest.ts)可以发现摘要没有列出的配置变化。该指纹排除了输出目录和网络设置。指纹变了而摘要相同，Tracer 会说明无法定位变化。摘要或指纹不足时，Tracer 不会确认配置相同。即便两者都相同，外部服务和运行环境仍可能变化，单凭配置无法解释成绩变化的原因。

### 注册表由谁关闭

`createRunComponents` 和 `createBenchmark` 必须接收已有注册表，不负责打开或关闭注册表。前者返回不含 `dispose()` 的 `RunComponents`，后者直接返回 Benchmark；工厂创建的资源一直由该注册表管理，装配失败也由注册表所有者的 `finally` 清理。

公开的 [bootstrap](../../src/application/plugins/bootstrap.ts) 自行打开注册表。装配失败时由 `bootstrap` 关闭注册表。成功时返回 `BootstrappedComponents`，调用方应在 `finally` 中执行 `await components.dispose()`。重复释放由注册表处理。

通常只需传入前两个参数，即 `const components = await bootstrap(config, experimentDir)`。下表按位置列出参数。传入后面的可选参数时，跳过的位置用 `undefined` 占位。

| 参数 | 类型 | 用途 |
| --- | --- | --- |
| `config` | `LoadedConfig` | 必填。传入 `loadConfig` 返回的实验配置 |
| `experimentDir` | `string` | 必填。指定实验目录，组件以此为基准解析相对路径 |
| `patchPath` | `string` | 可选。指定要额外加载的插件 patch 文件路径 |
| `onWarning` | `(message: string) => void` | 可选。接收组件发出的警告消息 |
| `imageConfigFingerprint` | `string` | 可选。传入已有的镜像配置指纹。省略时根据实验配置计算 |
| `options` | [`RunComponentOptions`](../../src/application/plugins/create-components.ts) | 可选。传入插件选择、取消信号或运行时绑定等设置，默认启用运行时准备 |

`executeExperiment` 负责关闭它使用的注册表，包括通过内部 `execution` 参数转交的注册表；`executeWarmup` 自建的注册表由它关闭，通过 `execution` 借用的注册表由 Jobs 入口关闭。预览、诊断和 Ray worker 入口在退出时关闭各自注册表。Worker 执行函数必须接收注册表，结果上传前不执行无效的组件释放调用。直接调用公开 `runEngine` 时，它只关闭自己创建的补测控制，不创建注册表、不替换组件，也不关闭调用方资源。

[离线报告](../../src/application/report/index.ts) 按运行锁定的提供者加载协议编解码器、指标和报告。在线提交、远端导入、续跑和离线聚合都使用[相同的校验逻辑](../../src/core/results/codec.ts)。报告读取已保存的结论和证据，不启动模型、数据下载、设备探测或重新评分。缺失提供者、结果版本不符或内容不合法时停止聚合。

### Solver 运行时输入

Cordis Solver 工厂注入运行时提供者。各 CLI 的 `adapter.ts` 描述来源、入口和探针，构建脚本放在自身 `assets`。共享解析逻辑按 Git 清单或目录收集文件，按需生成依赖锁。安装描述与来源记录共享一次解析，临时目录由插件生命周期释放。SimpleAgent 和 Pi Solver 共用 Pi SDK。各个 Solver 分别校验原生资源、运行时来源和依赖身份。

提交端通过 `solverRuntimeInput` 准备运行时输入。支持版本选择的适配器在省略配置或指定 `latest` 时查询发布源，把具体版本、安装锁或源码提交一起归档。静态检查只展示选择策略，Worker、续跑和补测不再查询最新版本。可移植配置保留选择语义，归档摘要和相对入口通过 `solverRuntime` 传输。协调端和节点显式注入 `solverRuntimeBinding`。通用 `resolvePath` 只解析实验路径。运行目录保留私有归档供补测，Jobs 网关不将其作为普通报告文件下载。Worker 严格核对完整来源记录，续跑在来源与依赖相同时允许更新启动器。

### Harness 模型用量

运行时以求解为边界采集原生模型流、回调或模型代理响应，覆盖同一路径的子 Agent。`SolveResult.usage` 返回一组一致的数值，`observations.tokenAccounting` 记录来源和完整性。模型代理的 `requests` 统计需要核算的请求，`reported` 统计已收到最终用量的请求，可选的 `provisional` 统计仅有中间用量的请求。后续累计帧只替换同一请求的贡献。确认终态时将该请求从临时计数转入最终计数。

模型代理在发送时登记请求，排除计数接口。先解析失败响应中的用量，再排除未上报用量的明确拒绝。正常结束用 `finish()` 停止接收新请求并最多等待 5 秒，强制关闭用 `close()` 中止在途请求。代理和 DSH 通过原子替换写入 `agent/model-usage.json`。DSH 在交出用量帧前保存快照，DeepAgents 按模型运行 ID 更新累计用量。Hermes 和 JiuwenSwarm 从完整 stderr 流中提取控制记录，诊断日志单独限长。

JiuwenSwarm 0.2.11 通过标准输入提交 0.1 请求，按请求、会话和序号校验 JSONL 事件，使用唯一终态的输出。SDK 在进入题目工作区前绑定私有日志目录。仅 JiuwenSwarm 启用非流式响应回收。客户端提前断开后，代理最多继续读取已发出请求的响应 5 秒，仍受整体关闭时限约束。流式请求保持断开即取消。

超时后继续评分会生成占位结果，和未返回结果一样需要恢复计数。Claude Code 失败时优先保存 `modelUsage`，缺失时按消息 ID 合并重复快照。ATIF v1.7 的 `final_metrics.extra.authoritative` 标记已核对的 Token 合计，恢复时直接采用它，避免重复的助手步骤放大用量。多步任务先逐步恢复并核对各字段，再汇总，不能用最后一步的检查点覆盖合计。

`collectAttemptAccounting` 保留已核定的用量，避免重复的 ATIF 明细放大总数。多步任务按步骤汇总。未完成或缺少完整证据的尝试保留已知值并标记不完整。统计与重试口径见[结果指南](../users/reference/results.zh-CN.md)。

## 补测、Ray 与 Docker

Engine 在 `admitRetryRequests` 中读取结果、检查资格、预留队列并填写请求绑定。`prepareRetryTask` 为新的 attempt 重新规划并准备依赖。内部队列把任务和准备结果一起传递，区分按需准备、已生成描述、依赖就绪和准备失败。执行器通过 `attemptId` 取回本次准备结果。流水线的就绪时间只属于对应的 attempt。[准备状态定义](../../src/core/preparation/task-preparation.ts)

公开 Scheduler 仍接收 `UnitJob`。Ray 的准备凭证保留在 worker 上，worker 验证凭证后才把任务作为依赖就绪交给执行器。

补测由 [application/retry-control/mailbox.ts](../../src/application/retry-control/mailbox.ts) 负责请求文件、锁、事务和 IPC，core 负责资格检查与队列预留。交接接口在 [core/contracts/retry-control.ts](../../src/core/contracts/retry-control.ts)。在线请求先预留任务，保存请求状态和 attempt 绑定成功后才 `commit` 入队，最后通过 `finally release` 释放预留。保存失败不得留下已入队任务；相同请求不得重复调度。关闭控制通道前要停止接收并等待在途事务。

| 操作 | 实现位置 |
| --- | --- |
| 提交、跟踪 Ray Jobs 和下载远程结果 | `application/ray/`，调用 `infrastructure/ray/` 客户端 |
| 将 attempt 调度到 Ray 节点 | `plugins/schedulers/ray/`，使用 Ray 协议和 Python driver |
| 节点加载插件并执行任务 | `application/ray/node-worker.ts`，调用应用装配和核心执行流程 |
| 准备 Docker 镜像、运行时及会话 | `plugins/environments/docker/environment.ts` |
| 会话内执行、传输、阶段切换和关闭 | `plugins/environments/docker/session.ts` |
| 共用 Docker 命令、镜像和构建工具 | `infrastructure/containers/` |

Ray Jobs 部署与 RayScheduler 的任务调度处于不同层次。Jobs 入口直接调用 application 的操作函数，不通过 CLI 参数解析执行。Docker 准备实现仍包含多种镜像策略；现有拆分不表示每种策略已有独立模块。

Docker 的 `materialize()` 和按需 `prepare()` 共用 `prepareDependencies()`，准备主容器、网关和 Compose 服务的镜像及运行时。`prepare()` 有凭证时先校验本地镜像，再把已确定的镜像交给 `startSession()`。启动主容器和网关时使用 `--pull never`，Compose 还使用 `--no-build`。启动失败时先清理已创建的容器、Compose 项目和网关，再释放镜像租约。启动成功时，容器、网关、Compose 项目和租约交给 `DockerSession.dispose()`。

Docker 读取构建目录中的文件和权限来计算镜像缓存键。缓存未命中时，`taskImage()` 将目录复制到快照，核对内容和权限后才运行构建。AgentX 使用打包时组装的 bridge 目录，其中包含共享的 `reasoning_effort.py`。

本地 `taskImage()` 在构建任务快照时启动[包源转发服务](../../src/infrastructure/containers/build-package-relay.ts)，通过构建参数指定原 Dockerfile 指令使用的公共 PyPI 或 npm 包源。服务按请求重试和回退，构建完成或取消时由 `taskImage()` 关闭。镜像命中本地缓存或从仓库下载时跳过这一步。

## Benchmark 与插件注册

[注册入口](../../src/plugins/index.ts) 组合内置实现。六个公共角色为 `benchmark`、`environment`、`scheduler`、`store`、`metrics`、`reporter`。通过 `registerDomain` 声明执行协议，通过 `registerComponent` 注册按契约标识和名称选择的领域组件。协议决定需要哪些角色，新增驱动或后端无需扩展公共枚举。

用户在 `benchmark` 选择题库、版本、场景和来源，在 `evaluation` 配置该协议的行为。先用 Profile 的 `protocol` 或允许的覆盖选中协议，再由协议解析专有字段和引用。加载器在解析命名 target 之前检查兼容性。配置校验和注册不能分配执行资源。详见[插件开发与加载](plugins.md)。

推理测量也可按长度和并发绑定到 `measurements/L<length>-c<concurrency>/`，原生配置决定并发时使用 `measurements/configured/`。推荐、AgentX 和 AISBench 驱动复用 `runtimes/agentx/service-profile.ts`。

同一功能可以跨角色目录。例如 AgentX 的输入和证据在 `domains/inference-engine/benchmarks/agentx/`，负载调用在 `domains/inference-engine/drivers/agentx-replay.ts`，安装和桥接在 `runtimes/agentx/`，指标与报告分别在 metrics 和 reporters。`evidence/` 直接解析保存的结果，不通过注册入口加载安装器或采样进程；共享版本信息来自无 I/O 的 `runtimes/agentx/versions.ts`。

### 根目录插件如何接入 CLI

宿主在 `src/` 定义内置命令，并提供通用的插件发现、注册和调用机制。新增仓库插件时，将清单、组件注册入口、配置校验、命令声明与实现、运行所需的脚本及测试放在 `plugins/<id>/`。使用已有扩展接口即可接入，无需在 `src/` 导入该插件、登记其命令名或按插件名分支。只有需要向多个插件开放新的通用能力时，才扩展宿主接口。

1. **发现插件。** 构建时扫描 `plugins/*/arsi-evaluator-plugin.json`，将插件安装到 `dist/plugins/<id>/`，生成供组件注册表加载的 `dist/bundled-plugins.patch.yaml` 和供 CLI 发现插件的 `dist/plugins/index.json`。运行时优先读取索引，源码检出缺少索引时直接扫描根目录下的插件清单。[构建脚本](../../scripts/build-plugins.mjs) · [插件发现](../../src/application/plugins/catalog.ts)
2. **加载命令。** CLI 在解析完整参数前读取插件声明及显式 `--patch`。清单可通过 `flags` 给 `run` 添加选项，也可通过 `cli` 指定导出 `registerCli()` 的模块。插件用 `addCommand()` 注册顶层命令。宿主检查命令或选项是否冲突，并在用户选择插件命令时调用其处理函数。例如，`arsi-evaluator tracer` 和 `run --tracer` 都由 Tracer 提供。[CLI 扩展加载](../../src/application/plugins/cli-extensions.ts) · [Tracer 清单](../../plugins/tracer/arsi-evaluator-plugin.json) · [Tracer 命令注册](../../plugins/tracer/cli-register.ts)
3. **扩展已有命令。** `doctor` 和 `inspect` 是宿主命令。插件在注册组件时提供可选回调，宿主按当前实验选中的组件调用并汇总结果。例如，AISBench 在自己的插件目录中定义发压机依赖检查和 `ais_bench` 命令预览。[组件回调约定](plugins.md#扩展-doctor-和-inspect) · [AISBench 注册入口](../../plugins/aisbench/index.ts)

## 构建、发布与维护

[package-runtime.mjs](../../scripts/package-runtime.mjs) 在编译后复制 Profile、Python 和运行时资源，生成完整性清单。安装包的 Ray worker 和 Jobs 入口位于 `dist/application/ray/`，Python driver 位于 `dist/infrastructure/ray/python/`，Pi 和 AgentX 桥接位于 `dist/runtimes/`。部署使用这些正式路径。通过 [verify-distribution.mjs](../../scripts/verify-distribution.mjs) 在仅安装生产依赖的解包目录中检查入口。

修改跨模块调用时运行依赖检查、类型检查和相关测试；改动构建或运行时资源时还要构建并验证实际安装包。测试位置、组件验收和真实环境要求见[插件开发与加载](plugins.md)、[运行时与并发检查](runtime-validation.md)及[仓库开发规范](../../AGENTS.md#开发流程)。

职责、调用关系或所有权发生变化时更新本文及对应英文版本；组件细节在插件/Benchmark 指南维护，用户操作在用户指南维护。日期目录中的 design/task 保存决策与当次验证证据，不作为长期架构说明的唯一入口。

## 多模态输入传递

在 `harness` 中，题库用 `PublicTask.attachments` 声明公开文件。来源锁保存摘要，执行环境准备文件。Harness [核对附件与来源](../../src/domains/harness/execution/attachments.ts)，在[作答前检查输入能力](../../src/domains/harness/execution/attempt-resources.ts)。`runtimes/multimodal` 从执行环境读文件，确认内容摘要并按需渲染 PDF 页。各作答工具把内容转换成自己的消息格式。见[多模态插件开发](multimodal.md)。推理压测中生成图片负载走[推理配置](../users/benchmarks/inference-workloads.zh-CN.md)。

[产物规范](../users/reference/artifacts.zh-CN.md)

[资源生命周期和扩展接口](resource-lifecycle.md)
