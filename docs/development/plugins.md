# 插件开发与加载

> [English](./plugins.en.md) | 中文

本文介绍公共组件、领域协议、显式 patch 和 Ray 部署。示例中的路径以 Evaluator 仓库根目录为基准。

[返回项目主页](../../README.zh-CN.md) · [用户手册](../users/README.zh-CN.md)

## 新增领域协议

领域协议定义一个评测单元如何执行、如何判定，指标组件从已保存的结果计算统计值。两者可以在同一个插件里注册。参见[自定义领域示例](add-domain.md)和[指标开发指南](built-in-role-development.md)。

### 协议、组件与配置

1. 调用 `registerProfile` 发布默认 `protocol` 和可选的 `protocols` 列表。覆盖项必须属于该列表。只声明默认协议时仅允许使用该协议。未提供或继承默认协议时，实验必须显式指定 `protocol`。公开 YAML 在 `benchmark` 下选择来源、版本和场景，在 `evaluation` 下填写领域参数。Profile 中的组件默认值写在 `defaults.components`。
2. 用 `register("benchmark", …)` 提供 [UnitSource](../../src/core/contracts/protocol.ts)。`enumerate` 返回可独立调度的 `EvaluationUnit`，`prepare` 返回有相同 `id` 的领域任务。`planRun` 可选。无需为新领域实现求解或验证接口。
3. 通过 `registerComponent(contract, name, validate, factory, transport?, extensions?)` 注册能力。契约提供带版本标识和运行时类型检查。例如 `memory.backend@1`。同一契约下的实现名唯一。`validate` 先检查配置，工厂随后创建实例。插件从包根导入公共类型。
4. 用 `registerDomain(definition)` 声明组件槽 `components`、配置规则 `configuration`、结果编解码器 `results.codec` 和协议工厂 `execution.create(config, source)`。`components` 中每个槽指定契约、是否必选、服务和默认实现。至多一个槽可设 `runtime: true` 以安装运行时。`benchmarkServiceFields` 声明题库使用的服务引用，例如 Harness 的 `judgeService`。`normalize` 将领域参数解析为 `components` 和可选的 `protocolOptions`，两者的字段名不能重叠。`validateOptions` 在本机和 Ray 节点校验可传输的领域参数。`resolveReferences` 只解析配置引用，`validateProfile` 和 `validateResolved` 校验领域设置。注册、预览及校验阶段不能启动评测。
5. 在 `execute` 中调用 `context.component(slot, contract)`。用 `runStage` 管理阶段，用 `activity` 记录操作耗时，将 `signal` 传给所有长操作。显式声明所有权，资源用 `resources.acquire` 获取，其他清理动作交给 `resources.plan`。跨尝试复用的键、作用域、独占策略和状态须预先声明。详见[资源和恢复](architecture.md#资源和恢复)。
6. 用 `evidence.write` 独占写入尝试目录内的相对路径，用 `evidence.retain` 留下中断时可用的部分数据。`codec.parse` 负责验证，不填默认值或转换旧数据。`assess` 只返回结论。离线需要检验结论一致性时使用 `codec.validateAssessment`。在线与离线必须使用同一编解码器。

[领域注册接口](../../src/application/plugins/domain.ts)组合[配置规则](../../src/config/profile-schema.ts)和[执行协议](../../src/core/contracts/protocol.ts)。插件在宿主进程运行，只加载可信代码。

### 可选组件和执行时限

`runtime: true` 指定哪个组件可以提供运行时依赖。若同时设置 `required: false` 且没有选中默认或显式实现，解析后的配置会省略 `runtimeSlot`，Ray 也不会要求这个组件。协议应先检查该槽是否有配置，再调用 `context.component`。选中组件后，本地和节点都会校验契约和运行时能力。没有引用模型服务的协议可以把空服务表传给 Ray。只要组件或题库引用了服务，节点仍会校验该服务的配置和凭据。

题库工厂从 `runtime.components` 读取验证器等依赖。这个集合排除了选中的 `runtimeSlot`，工厂也收不到 `runtime.nativeSolver`。需要调用执行组件时，在协议的 `execute` 中通过 `context.component` 取得它。

整题超时会中止 `context.signal`。协议可读取 `context.deadlineFailure`，把框架已经记录的错误附到被打断的步骤，避免重复调用 `context.failure`。若 `deadline(phase)` 返回了 `result`，框架会先用它判定。要补充过程记录，在同一返回值中定义 `withEvidence(retained)`，从通过 `codec.parse` 校验的部分结果中选择字段，返回完整的领域结果。省略这个方法时保留原超时结果。详见[超时后如何保留过程记录](architecture.md#超时后如何保留过程记录)。

实现 `materialize` 时，把等待安装描述和准备环境放在同一个 `prepareEnvironment` 回调里。这样框架才能统一应用单环境时限、并发倍数和整轮取消。下例展示只准备验证环境的情形。

```ts
return prepareEnvironment("verify", async signal => {
  if (!environment.materialize) throw new TypeError("Environment cannot prepare this task");
  return { ...task, environment: await environment.materialize(task.environment, signal) };
});
```

执行阶段的异步操作要返回实际工作的 Promise。收到取消信号后，驱动仍要确认远端任务已停止。如果无法确认，应报告 `CLEANUP_FAILED` 或 `CLEANUP_TIMEOUT`。用 `resources.plan` 注册最终释放动作，使用回调收到的新信号。用 `after` 表达先后顺序，用 `requires` 表达必须满足的条件。框架封存记录前可通过 `evidence.account` 提交已经观测到的用量。详见[框架职责](architecture.md#哪些事由框架保证)。

## 扩展 doctor 和 inspect

调用 `ctx.evaluator.register(role, name, validate, factory, transport, commands)` 时，第六个参数可提供 `doctor`、`inspect`，两者都可省略。无需传输规则时，第五个参数传 `undefined`。宿主使用既有的插件索引和 patch 注册表，按当前实验实际选中的组件调用回调，并传入该组件校验后的配置。相同组件的别名和子 profile 使用展开后的实现名。

`doctor(config, context)` 通过 `await context.check("检查名", async () => ...)` 添加检查，用 `context.signal` 取消探测。失败原因会脱敏，其他检查仍可执行。Ray Jobs 的节点检查沿用远端诊断流程。`inspect(config, context)` 离线返回 `CommandPreview`，也可以返回 `undefined`。命令预览只读配置，避免启动服务或访问 SSH。单个预览写入 `invocation`，多个预览写入带有组件名与角色的 `invocations`。CLI 与 SDK 的 `evaluator.doctor()`、`evaluator.inspect()` 使用同一注册表。公开类型为 `ExperimentCommands<T>`、`DoctorContext`、`ExperimentCommandContext` 和 `CommandPreview`。

Metrics 和 Reporter 的 `doctor` 回调收到本组件校验后的配置，上下文只含 `directory`、`signal` 和 `check`。需要单独声明回调类型时，可写 `ExperimentCommands<T, "metrics">` 或 `ExperimentCommands<T, "reporter">`。Benchmark 和 Solver 的服务探测使用 Solver 绑定的密钥，Verifier 使用自身绑定的密钥。只有绑定并解析了相应凭据，宿主才提供 `context.serviceKey`。

## 为推理驱动注册 target

使用 `driverContract` 和第六个参数的 `binding`。以下片段接入已有的校验器和驱动工厂。

```ts
import { driverContract, type InferenceTargetAdapter } from "arsi-evaluator";

const binding: InferenceTargetAdapter = {
  loadKey: "foo",
  bind({ settings, load }) {
    return { driverConfig: { ...settings, tokenizerPath: load.tokenizer } };
  },
};
ctx.evaluator.registerComponent(driverContract, "foo", validateFoo, createFoo, undefined, { binding });
```

`loadKey` 对应 `evaluation.target.load.foo`。`bind` 是纯函数，可返回 `driverConfig`、`driverName`、`benchmarkDefaults` 与 `performanceDefaults`。同一个 target 可包含多个驱动的配置块。只需要模型服务的驱动可省略绑定。同步 SDK 的 `resolveConfig` 需要当前注册表的 `ctx.evaluator.configCatalog()`。推理 Profile 在 `evaluation.workloads` 中声明负载预设与 `dataOnlyActions`。插件可以用 `nativeArguments(args, reserved)` 检查原生参数。

## 插件种类

组件可选提供实时活动：Solver 通过 `AttemptContext.activity?.({ message, lines, activity })` 报告模型/工具活动；Environment 的 `materialize` 第四参数、`prepare` 第五参数和 `installRuntime` 第四参数提供相同回调。原 `onImageReady` 参数位置和语义不变；未实现回调的插件仍可运行。`ActivityListener`、`ComponentActivity` 从包根导出。

`Environment.materialize` 第五参数是可选的 `EnvironmentPreparationContext`（`{ unitId, phase: "solve" | "verify" }`），类型从包根导出。整批准备、流水线及 Ray 节点传入该参数。Docker 按题号选择任务专用构建配置，按阶段命名镜像。直接调用 `prepare` 时从 attempt 获取题号和阶段。外部环境可以忽略此参数，代理 `materialize` 时应转发全部参数。命名及缓存行为见 [Docker FAQ](../users/faq/docker.zh-CN.md#如何查看评测镜像)。

提供上下文时，Docker 会把固定摘要的外部任务镜像迁移到稳定的 Evaluator 标签，核对内容并保存本地来源记录后移除对应官方本地引用。插件应使用返回的准备凭据，不假定 Docker 中始终存在原官方引用。原来源仍保留在环境声明及结果中；固定 Node、可变标签和无上下文调用不执行此迁移，见上述 FAQ。

Benchmark 的 `resolveSource`、`enumerate` 第三参数及 `prepare`、`planRun` 第四参数同样接受可选 `ActivityListener`。来源适配器可报告实际下载字节、缓存校验和文件处理计数，规划可报告当前任务序号；不要把私有测试路径或内容传入回调。旧插件可继续省略这些参数。回调只报告实际处理活动，不用定时心跳模拟进展；步骤计时和结束状态由调用方维护。

独立插件可从包根复用 `DatasetCache`、`GitBlobCache`、`parseGitTree`、`writeGitFile`、`checkedPath` 和 `planBenchmarkRun`。`GitLfsCache` 处理标准 pointer/batch 协议，`GitHubLfsSource` 按 repository/revision/path 获取归档并校验指针文件的 Git SHA；`DockerImageArchiveLoader` 负责并发共享、取消、加载与候选标签重命名。插件只需提供来源参数及镜像映射，示例见 [DocOps 包](../../plugins/docops/README.md)。

需要为 Docker 构建准备外部基础镜像时，可向 `DockerEnvironment` 构造器传入 `prepareBuild(spec, signal, activity?)`。回调在任务镜像缓存未命中、构建快照校验通过后执行，`spec.build.context` 指向临时快照；只读取快照，不修改任务文件。回调完成后才构建任务镜像，失败或取消会终止构建，临时快照由环境清理。该选项仅用于插件代码，不是 YAML 字段；继承 DockerEnvironment 可以直接保留 materialize、installRuntime、prepare 和 recoverAttempts 等方法。使用准备凭证启动 attempt 时不会重新调用回调。

`lines` 只包含公开执行过程的命令或工具输出；不要发送模型思考、答案、隐藏测试或认证值。应在组件自身先脱敏，接收端还会做长度限制和脱敏。只有实际收到执行器输出、模型流或工具事件时才报告活动；仅提供能力说明时使用 `activity: false`。活动不改变评分，也不能代替原有结果和轨迹。Scheduler 可通过 `SchedulerContext.onProgress` 回传结构化进度，但不要序列化整个 context。

组件内部有独立子步骤时，可提供唯一的 `operationId` 和 `status`（`started`、`updated`、`completed`、`failed`、`cancelled`）。同一子步骤沿用 ID，结束后不能复用；核心将其放在调用方操作之下，并在父步骤结束时关闭尚未结束的子步骤。共享镜像构建向各等待者发布相同的组件操作 ID，各等待者的任务和 attempt 身份仍由核心补充。

一个 Cordis 模块可以注册多个实现。`register` 接受六种公共角色。`registerComponent` 按带版本的约定注册作答、验证、发压等能力。`registerDomain` 声明如何选择和使用它们。一个协议也可以完全不需要额外组件，例如 `operator`。

记录型 Benchmark 的定义放在 `src/domains/harness/benchmarks/definitions/`：各题库文件负责题目转换和选择评分入口，`records.ts` 负责记录校验与任务构造，`prompts.ts` 保存题目提示词。评分实现放在同目录的 `scoring/` 中，按答案匹配、生成式选择题、概率评分、模型裁判和代码执行划分；DROP 这类复杂算法可单独保留。新增题库时优先使用已有评分机制，不要求每个题库都新增一个 `*-score.ts`。评分属于 Benchmark 的业务规则，不因文件名含 score 就改成独立 Verifier 插件。

| 种类            | 职责与接口                                                                | 内置实现                                                                   |
| ------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `registerDomain` | [执行协议](../../src/core/contracts/protocol.ts)、结果校验、证据和恢复 | harness、infer-engine、operator |
| `benchmark` | [UnitSource](../../src/core/contracts/protocol.ts) 负责来源、单元枚举和准备 | GSM8K、Harbor、算子候选 |
| `verifierContract` | 私有验证与原始奖励证据，见 [Verifier](../../src/domains/harness/contracts/verifier.ts) | harbor-shell、harbor-python |
| `environment` | 进程执行、文件传输和环境生命周期；[Environment](../../src/core/contracts/environment.ts)    | `local`、`docker`                                                       |
| `solverContract` | Harness 通过 [Solver](../../src/domains/harness/contracts/solver.ts) 执行模型或 Agent 请求 | simpleagent、agentbundle、choice-logprobs |
| `driverContract` | 推理协议通过 [WorkloadDriver](../../src/domains/inference-engine/workload.ts) 发压，产出测量 | agentx-replay、aisbench-ssh |
| `metrics`     | 从结果快照计算指标；[Metrics](../../src/core/contracts/metrics.ts)                   | `success-rate`、`duration`、`usage`、`harbor-score`、`quality-score`、`agentx-performance`    |
| `reporter`    | 将结果和指标渲染为报告；[Reporter](../../src/core/contracts/reporter.ts)               | `markdown`                                                             |
| `store`       | 保存 run、attempt、文件清单和结果快照；[RunStore](../../src/core/contracts/run-store.ts) | `local`                                                                |
| `scheduler`   | 安排任务准备、就绪队列和执行并发；[UnitScheduler](../../src/core/contracts/scheduler.ts)         | `local`、`ray`                                                          |

### 报告和存储

`Reporter.render` 接收快照和指标。普通运行可以再实现 `unitReports(snapshot, metrics)`，为每个需要单独报告的任务返回 `{ id, unitId, title }`。框架筛选当前任务的记录、尝试历史和准备信息，重算指标。根报告应列出目录。子报告用 `ReportContext.evidenceRoot` 定位运行目录。

`Metrics.compute(snapshot)` 返回 `{ value, files }`。`value` 供报告渲染，`files` 描述分类、分组、版本、定义、范围、状态和数据。Store 接收 `saveReportBundle(bundle)`，保存索引、分类文件、报告及可选的 `points/<id>/` 对象报告。每个对象报告单独计算指标。

支持 Ray 的 Store 可实现 `remoteUnitResult(unitId)`。它返回该任务当前选中的 `record` 和同一次尝试的 `remote` 诊断，缺少任一项时返回 `null`。Ray 仍会核对运行、任务、尝试和上传回执。没有该方法时，Ray 从 `snapshot()` 读取相同信息。内置本地 Store 在导入和确认时只校验当前任务的证据，`listAttempts()` 和 `snapshot()` 仍校验整个运行。

在 `harness` 中，`runtime.protocolOptions` 携带 YAML 的可选解题、评分覆盖值，不注入阶段默认值。Benchmark 应先校验任务声明，再用覆盖值决定 `PreparedTask.phaseTimeoutSeconds`；验证器有内部计时器时，其描述也必须使用同一个最终时限。`VerificationTask.timeoutSeconds` 缺省时，不创建验证阶段计时器，只响应调用方传入的 signal；核心仍执行整题上限。Harbor 内置实现和 Ray 准备、执行均遵循这一规则。

镜像清理使用可选能力：`Environment.cleanupImages(request, signal)` 返回当前 Docker 的处理结果；远端 Scheduler 实现 `cleanupImages(request, environment, pluginVersions, signal)`，在目标节点调用环境能力。`ImageCleanupRequest`、`ImageCleanupNode`、`ImageCleanupSummary` 从包根导出。`execute: false` 只预览；不得删除镜像或变更任务关联。`acquireImageLease(signal)` 返回异步释放函数，框架在准备和运行期间使用它阻止并发清理。未实现能力的组件明确返回不支持，框架不会调用 Solver 或根据插件名猜测删除方式。

内置 Docker 按 `runtime.imageConfigFingerprint` 和准备上下文的任务、阶段记录镜像关联；指纹排除服务认证、输出路径、调度参数及插件声明的节点本地字段，保留题目选择。独立的第三方镜像获取代码需要自行接入归属记录，不能把预先存在的来源引用视为可删除资源。Ray 部署须持久化节点的 `EVALUATOR_CACHE_DIR`。

Benchmark 实现 `planRun()` 时，Scheduler 需要实现 `prepareUnits(jobs, plan, context, signal)`。本地 Scheduler 在这里选择整批等待或有界流水线；单题准备调用框架提供的 `context.prepareUnit(task, signal, { roundId, timing })`，运行时安装与任务依赖由协议的 `materialize` 按需处理。整批模式返回 `{ units }`，流水线返回 `{ pipeline }`；流水线必须提供可取消的任务源、`completion` 和 `cancel()`，提前关闭后等待已开始的准备退出。所有 Scheduler 必须实现 `executeReady(jobs, executor, signal)`，它负责执行槽位和动态补测任务；任务源是可取消的异步流，整批就绪任务也通过同一入口派发。

准备阶段的输入是 `EvaluationUnit`。调用 `prepare` 后得到 `PreparedUnit`，具体字段由协议定义。`planRun` 将这些对象放在 `plan.units` 中。整批准备返回 `{ units }`，流水线从 `pipeline.units` 逐个读出 `{ unit, timing, failure? }`。保存的各轮准备耗时在 `manifest.preparationRounds[].units`。

`PreparationContext`、`ScheduledPreparation` 等类型以及 `createPreparationRound`、`runPreparationRound` 从包根导出。前者创建公共准备记录并校验预算，后者在 Scheduler 提供的整批工作外设置绝对预算并保存结果。`context.settings` 可能省略，此时由 Scheduler 选择默认值；内置 Local 默认 pipeline，准备并发等于自身执行并发，Ray 默认 batch。配置解析会为显式声明的 preparation 补齐 mode 和 concurrency，外部 Scheduler 的缺省模式仍为 batch。Scheduler 公共契约不再包含数组版 `execute()` 或 `prepareRun()`；带 `planRun()` 的 Benchmark 需要 `prepareUnits()`；没有运行计划的 Benchmark 仍可使用原来的 attempt 内准备。Ray 节点调用公共单题准备函数，协调端只安排节点和检查回执，不能在协调端调用本地环境准备回调。

远端 Scheduler 支持独立 `warmup` 时，还需实现 `setupPreparation(context, signal)`。`SchedulerPreparationContext` 提供来源、配置摘要、插件版本、协议标识和运行时来源，以及进度回调；没有评测 Store。此入口只初始化节点连接和准备控制通道，不能创建评测 Run、分配 Attempt 或启用评测结果上传。正式评测仍调用 `setup(SchedulerContext, signal)`。两个入口应复用连接和节点分配代码。`prepareUnits()` 可返回 `placements: { unitId, nodeId }[]`，包括已分配但准备失败的题，供预热摘要显示；执行必须使用已经准备的节点。资源通过插件生命周期释放，取消后等待节点准备工作退出。

Store 和 Scheduler 只能提交 `schemaVersion: 4` 的 [AttemptRecord](../../src/core/contracts/result.ts)。执行看 `executionStatus`，清理看 `cleanupStatus`，结论看 `assessment`。用 `harnessResult(record)`、`inferenceResult(record)`、`operatorResult(record)` 访问相应领域数据，用 `attemptStatus()` 和 `attemptTimeoutKind()` 生成展示值。不得将展示值写回记录。旧结果只能使用写出它们的版本读取。详见[结果文件](../users/reference/results.zh-CN.md)和[错误码](../users/reference/errors.zh-CN.md)。

实现自定义 Store 时，只有在提交、导入和重新打开运行目录时都能保留并校验 `FileManifest.inlineObservations`，才声明 `supportsInlineObservations = true`。包装器应透传内部 Store 的能力。未声明时，框架继续登记独立 JSONL。Ray 任务需要执行端和接收端同时支持内联。任何实现都需要支持大摘要回退到独立文件，详见[请求观测](../users/reference/artifacts.zh-CN.md#请求观测)。

## 编写插件

### 为已有角色新增内置实现

先在[对应目录](add-built-in-plugin.md)实现现有接口，再在角色入口注册。通用部分放在 `src/plugins/`，依赖作答、测量或算子细节的算法放在 `src/domains/` 中相应目录。可按[完整指标例子](built-in-role-development.md)操作。独立发布的插件使用下文的 `--patch` 加载方式。

需要安装依赖的运行组件（作答工具或发压工具等）的 `runtimeInstallation()` 返回 `RuntimeInstallation` 时，可以设置 `cacheName`，例如 `agentx-1.0.7-py3.12`。本机托管目录为 `<缓存根目录>/<cacheName>/<12 位内容哈希>`；未设置时名称为 `runtime`。名称为 1～48 个小写 ASCII 字母、数字、点或连字符，首尾必须是字母或数字，不接受 Windows 设备保留名称。名称仅用于本机缓存目录，不参与内容摘要；完整摘要仍根据 `id`、平台、文件及命令计算，Docker 镜像身份不受名称影响。安装直接在最终目录执行，因此命令可以保存 `{root}` 的绝对路径。缓存位置及清理方法见[安装指南](../users/installation.zh-CN.md#本机运行时缓存与-windows-路径长度)。

编写或修改 Benchmark 插件时，接口、代码职责、生命周期及受控示例见 [Benchmark 开发指南](benchmarks.md)。数据集的官方要求、镜像、平台、资源、超时配置和真实运行验收见 [Benchmark 评测要求与验收指南](benchmark-evaluation-requirements.md)。

下面以“已完成任务数”指标为例，新建 `experiments/plugins/completed-count.mjs`：

```js
export const inject = ["evaluator"];

export function apply(ctx) {
  ctx.evaluator.register(
    "metrics",
    "completed-count",
    (config) => {
      if (
        config === null || typeof config !== "object" ||
        Array.isArray(config) || Object.keys(config).length > 0
      ) {
        throw new TypeError("completed-count 不接受配置参数");
      }
      return {};
    },
    () => ({
      name: "completed-count",
      async compute(snapshot) {
        const value = {
          completed: snapshot.records.filter(
            (record) => record.executionStatus === "completed",
          ).length,
        };
        return { value, files: [{ category: "quality", group: "completed-count",
          version: 1, status: "complete", scope: "selected-results",
          definitions: [{ id: "completed-count", version: 1, unit: "count", population: "selected-units",
            aggregation: "count", samples: snapshot.run.units.length }], data: value }] };
      },
    }),
  );
}
```

`register(role, name, validate, factory)` 的四个参数分别是组件种类、注册名、配置校验函数和实例工厂。工厂可以接收 `(config, runtime)`，其中 runtime 提供模型配置、运行时认证和 `resolvePath()` 等上下文；认证只用于调用模型，不写入日志或结果。

执行组件从 `runtime.hardware` 获取 `npu` 或 `gpu`。bootstrap 和 Ray worker 均传入实际配置。需要设备的插件应在分配资源前拒绝不支持的硬件。Metrics 与 Reporter 只使用报告上下文，离线报告不探测硬件。

使用 TypeScript 开发时，可从 `arsi-evaluator` 包根导入 `HardwareKind`、`Metrics`、`Benchmark`、`Solver`、`PluginFactoryContext` 等公共类型，并实现对应契约。发布产物只加载已编译的 JavaScript；从源码启动的 `pnpm dev` 会按清单回退到对应的 `.ts` 文件。

## 仓库插件构建与扩展

`pnpm build` 扫描 `plugins/*/arsi-evaluator-plugin.json`，依次校验清单、按清单构建，并把声明的文件安装到 `dist/plugins/<id>/`；构建同时生成 `dist/bundled-plugins.patch.yaml` 和索引 `dist/plugins/index.json`。没有清单的目录不编译、不复制，只能在源码中直接 import。

```json
{
  "id": "example",
  "entry": "./dist/index.js",
  "cli": "./dist/cli-register.js",
  "flags": [
    { "command": "run", "flag": "--example [url]", "description": "Enable example", "config": "url" }
  ],
  "build": {
    "tsconfig": "./tsconfig.json",
    "install": ["dist", { "from": "assets", "to": "dist/assets" }]
  }
}
```

ID 必须与目录名一致。version 默认继承宿主包版本。entry 是 Cordis 入口，cli 是可选的 CLI 注册模块。build.tsconfig 和 build.script 都可省略：只安装已编译的 JavaScript 时给出 build.install 即可，声明 tsconfig 时构建会执行 tsc。build.install 必填；`dist` 的内容平铺到 `dist/plugins/<id>/`，其他路径保留相对位置。安装后清单的相对路径仍然有效，越界路径和符号链接会被拒绝。

构建产物：

```text
dist/plugins/
├── <id>/
│   ├── arsi-evaluator-plugin.json  # 原样复制，便于运行时追溯来源
│   ├── cordis.patch.yaml  # 仅在清单声明 patch 时存在
│   └── index.js
```

清单中的 entry 是相对插件目录的编译产物路径（如 `./dist/index.js`），安装后位于 `dist/plugins/<id>/` 下。从 TypeScript 源码直接启动（`pnpm dev`）时，若声明的产物不存在，入口回退到对应的 `.ts` 文件；发布产物只加载已编译的 JavaScript。

只给已有命令加参数时，可声明 `flags` 而不写 CLI 模块：宿主按清单注册参数，command 目前仅支持 `run`；flag 支持 `--name`、`--name <value>`、`--name [value]`；config 指定写入插件配置的键，声明 config 时 flag 必须能取值。`flags` 与 `cli` 可以同时使用，冲突检查覆盖两者。需要自己的子命令或动态逻辑时，再提供 `cli` 模块。

需要 esbuild 等自定义产物的插件可声明 `build.script`，以插件目录为工作目录执行，由脚本自行产出 `dist`；同时声明 `build.tsconfig` 时先执行 `tsc`，再执行脚本。只通过 `--patch` 加载的插件声明 `patch`，构建时复制 `cordis.patch.yaml` 到安装目录，并把其中 `./dist/` 前缀改写为 `./`。

CLI 模块导出 `registerCli(cli: PluginCliRegistrar)`，公共类型从 `arsi-evaluator` 导入：

```ts
export function registerCli(cli: PluginCliRegistrar): void {
  cli.addCommand({ name: "example", description: "Example tools", async run(argv, io, signal) {
    const { run } = await import("./command.js");
    return run(argv, io, signal);
  } });
  cli.extendCommand("run", {
    flags: "--example [url]", description: "Enable example",
    configure(value, activation) { activation.enable(typeof value === "string" ? { url: value } : {}); },
  });
}
```

宿主先发现安装索引和显式 --patch，加载注册声明，再严格解析完整参数。命令、参数及别名冲突时直接报错，不覆盖内置功能。注册阶段不能启动进程、访问网络或打开数据库。patch 插件可在 Cordis 入口同时导出 registerCli，无需 manifest；随包插件和 patch 插件不能使用相同 ID。

运行扩展通过 `ctx.evaluator.registerStoreDecorator(name, validate, factory)` 注册，factory 返回接收底层 Store 的包装函数。宿主记录所属插件，注册名不必等于模块 ID，只为显式启用的插件创建包装。validate 在组件工厂之前执行；使用 Cordis effect 释放资源、runtime.signal 取消网络操作，并保留底层 Store 的可选能力和真实返回值。

SDK 使用 `overrides.plugins: [{ id, config }]` 启用扩展。配置只包含可持久化 JSON，凭证使用环境变量引用。manifest.json 中的 pluginRuntime.plugins 保存启用项和配置，resume/retry 自动恢复；显式传入不同配置拒绝续跑。

tracer 的 `--tracer [url]` 和 `tracer serve/stop/status/logs` 均由 plugins/tracer 注册。SDK 可通过 tokenEnv 指定认证环境变量，不接受 token 明文。默认数据目录为工作目录下的 .cache/tracer。Ray Jobs 把可移植扩展配置传给协调端；worker 只加载预装模块进行注册和版本检查，不创建协调端 Store 包装。tracer 采集协调端已导入的远端证据，不代表 worker 轨迹实时流。

构建摘要包含带 manifest 的插件源码及资源，排除 dist、依赖和缓存。默认测试集自动发现这些插件下的 tests/**/*.test.ts。新增插件不需要修改 src、根 TypeScript include 或测试列表。

## 用 `--patch` 引用外部插件

在独立目录新建 `cordis.patch.yaml`：

```yaml
- insert:
    - id: custom-metrics                    # 插件模块的唯一标识，用于来源与版本记录
      name: ./completed-count.mjs            # 模块路径，相对本 patch 文件所在目录
      # name 也可填已安装的 npm 包名；npm 包从 patch 文件目录解析。
      # 当前 patch 仅支持 insert，条目只接受 id 和 name。
```

目录结构如下：

```text
experiments/
├── gsm8k.yaml
└── plugins/
    ├── cordis.patch.yaml
    └── completed-count.mjs
```

随后将 `gsm8k.yaml` 的 `metrics` 改为：

```yaml
metrics:                       # 显式列表会替换默认指标，需保留的内置指标也要列出
  - name: success-rate
  - name: duration
  - name: usage
  - name: completed-count      # register() 声明的组件名，不是 patch 的 id 或模块路径
    # config: {}               # 组件参数写在这里；本示例插件不接受非空参数
```

运行时显式指定 patch；省略 `--patch` 时只加载内置组件：

```bash
arsi-evaluator run experiments/gsm8k.yaml --patch experiments/plugins/cordis.patch.yaml
```

`--dry-run` 也接受相同的 `--patch <path>` 参数。patch 路径相对当前工作目录解析；patch 内的本地模块和 npm 依赖相对 patch 文件目录解析。实验配置中的 `cacheDir`、输出目录等仍相对实验 YAML 所在目录解析。

更多安装与构建说明见 [DocOps package README](../../plugins/docops/README.md)。

Ray 节点不会接收协调端的本机 patch 路径或源码。使用外部插件时，先将 patch 和模块安装到每个执行节点；在各节点 EVALUATOR_NODE_CONFIG 指向的 JSON 中设置 pluginPatchPath，该相对路径以节点配置文件所在目录为基准。所有节点的 patch 内容必须一致，worker 会在执行前校验 patch 与插件版本摘要。

Ray Jobs 部署还需在协调端容器设置 EVALUATOR_PLUGIN_PATCH_PATH，指向容器内已安装的同一 patch 文件；相对路径以 Jobs 进程工作目录解析，建议使用绝对路径。worker 节点仍需在自己的 Node 配置中设置 pluginPatchPath。这样提交命令的 --patch、Jobs 协调端和执行节点会加载同一插件版本。

Ray 回传尝试文件时只接受 `agent/`、`verifier/`、`artifacts/` 和 `logs/artifacts/` 下的安全相对路径。自定义证据可写成 `context.evidence.write("artifacts/answer.json", data)`。直接写入尝试根目录或自建顶层目录的文件，即使本地运行成功，回传时也会触发 `TRANSFER_UNSAFE`。详见[传输路径校验](../../src/infrastructure/transfer/protocol.ts)。

### 组件配置传到 Ray 节点

`register(role, name, validate, factory, transport?)` 的第五个参数声明配置的传输规则，类型 `PluginConfigTransport` 从包根导出。无需修改 Ray 内的组件名称列表。例如：

```ts
ctx.evaluator.register("benchmark", "my-records", validateConfig, createBenchmark, {
  nodeLocal: { cacheDir: "cache", dockerExecutable: "docker" },
  containerPaths: [["defaults", "workdir"], ["taskProfiles", "*", "extraPaths", "*"]],
  validate(config) {
    // 只检查配置；不要下载、创建容器或请求模型。
    if (config.sourceKind === "local") throw new TypeError("Local input cannot be distributed");
  },
});
```

- `nodeLocal` 只声明顶层字段。发送端删除这些字段；接收端把 `cache` 设置为 `<outputRoot>/cache/<role>/<name>`，把 `docker` 设置为节点配置中的 `dockerExecutable`。节点未指定 Docker 路径时省略字段，由组件自己的校验器提供默认值。
- `secretFields` 声明不允许发送的顶层凭据字段，例如 `["hfToken"]`。投递及 Jobs 重试配置删除这些字段，接收端拒绝任务中携带这些字段；组件在节点上自行读取本地凭据。使用 `${NAME}` 配置敏感字段时，保存和导出的本地配置保留完整变量引用，不保存展开值。
- `containerPaths` 声明容器内绝对路径的精确位置，`*` 匹配一层对象键或数组下标。路径必须是规范 POSIX 绝对路径，不允许 Windows 路径、双斜杠或 `..`；相邻字段和更深的子字段不会自动放行。
- `validate` 是可选的纯检查，检查删除节点字段后的配置，接收端也会执行。Harbor 在自己的声明中拒绝本地数据来源，并声明工作目录字段。
- 声明由各端已安装的插件提供，不接受请求携带的声明。未声明的绝对路径、`cacheDir` / `dockerExecutable`、认证字段和带认证的 URL 仍会被拒绝。相对的预装资源路径仍相对接收端实验目录解析，不会自动上传。
- 直接 Ray、Ray Jobs 提交、Jobs 协调端和 worker 使用相同规则。本地调度不执行这些转换。声明只解决配置传输，不代表组件自动支持远端执行；来源、私有材料和 runtime 仍须满足现有契约。

## 验证器运行环境

本节针对 `harness`。推理引擎在自己的协议中检查压测证据，算子由 `evaluate` 返回评测结果。

需要额外 Python 进程或容器的 Benchmark 可实现 `verificationRuntime: VerificationRuntime`，类型从包根导出。它与任务本身的 `solveEnv` / `verifyEnv` 分开：例如 WorkBuddy 的 Python 辅助进程通过 RPC 检查任务容器，不能替换任务容器。纯函数评分和直接在任务环境执行的 Shell verifier 无需声明。

- `materialize(task, signal, activity?)` 准备共享依赖，返回 JSON 回执，不创建 attempt 容器。批量、流水线和 Ray 节点在发布 ready 之前调用；无 `planRun` 时在求解前调用。回执写入 `PreparedTask.verificationRuntime`，不会传给 Solver。不要在进度中输出私有测试内容。
- `prepare(task, receipt, { key, paths, signal, activity? })` 使用回执创建本次验证资源，返回 `VerificationRuntimeSession`。这里禁止重新构建或下载镜像；准备失败时应释放已分配资源，无法确认释放时抛出带 `CLEANUP_FAILED` 的错误。
- 句柄的 `verify(result, environment, signal)` 返回 `VerifyResult`；有运行句柄时 `harness` 调用该方法，否则调用 `Benchmark.verify`。`environment` 是按原共享/独立规则选择的任务验证环境，允许为 null。`metadata` 保存到 `result.json` 的 `environments.verificationRuntime`，只能包含可持久化的运行信息。
- 框架在成功、失败、取消及准备句柄迟到时调用 `dispose`，使用独立的清理信号。清理异常写入 attempt，不能吞掉异常后报告清理成功。需要续跑回收的组件同时提供 `recoverAttempts(keys, signal)`，仅回收指定 attempt 的资源。
- Ray 只把本题没有最终记录或清理未确认的历史尝试交给 Worker 恢复。首次执行或所有历史尝试都已确认清理时，私有验证器可以省略 `recoverAttempts`。需要确认回收却没有该方法时，Worker 返回 `CLEANUP_FAILED`，不启动新任务。

可组合的 Verifier 使用 `runtime: VerificationRuntime<JsonValue, VerificationEvidence>`，接收它自己的私有描述。Harbor 将其接入上述流程，并继续用原评分配置处理返回的奖励。内置 `harbor-python` 与 HumanEval 已使用该生命周期；其容器按 attempt 打标签，并通过不可变镜像 ID 创建，执行阶段禁止自动 pull。

工厂通过包根导出的 `bindComponentService(runtime)` 绑定组件所选的服务。该函数用 `runtime.serviceName` 查询 `runtime.services`。需要显式指定服务名时调用 `bindService(runtime, name)`。Verifier 只在配置了服务时绑定模型，不默认使用 Solver 的服务。Ray worker 接收 `{ services }`，Ray Jobs 接收 `serviceAuth`。

[产物规范](../users/reference/artifacts.zh-CN.md)

[资源生命周期和扩展接口](resource-lifecycle.md)
