# Benchmark 开发指南

> [English](./benchmarks.en.md) | 中文

本文面向编写或修改 Benchmark 插件的开发者，回答“需要改哪些代码、实现哪些接口、怎样注册和验证”。交付物是插件实现、Profile/patch 和代码回归测试。

开发前先取得[Benchmark 评测要求与验收指南](benchmark-evaluation-requirements.md#2-接入前填写任务规格)中的任务规格；代码完成后按其[分阶段验收](benchmark-evaluation-requirements.md#11-分阶段验收)进行真实运行。官方镜像选择、平台支持、资源限制、超时配置和运行验收只在评测要求与验收指南维护，本文引用这些要求并说明代码实现。

## 选择代码实现位置

整体目录职责、调用流程和依赖限制见[源码架构与执行流程](architecture.md)；本文维护题目转换、评分、Profile 与协议实现的具体位置。

先确定服务于哪类评测。`src/domains/harness` 负责作答与验证，`src/domains/inference-engine` 负责压测，`src/domains/operator` 负责算子。每个目录都有自己的协议、Benchmark 和 Profile。下表先列常用的题库接入方式。

| 实现方式 | 适用范围 | 需要修改的代码 |
| --- | --- | --- |
| `BenchmarkDefinition + DatasetRecordSource` | 来源可按记录读取，求解输入和结果主要是文本 | Definition 实现公开/私有转换和评分；Source 实现来源固定与记录读取 |
| Harbor Profile | 任务已能用 Harbor 协议、现有 Environment 和 Verifier 表达 | 增加 Profile 声明默认来源与组件组合，不复制协议执行代码 |
| 自定义领域 | 任务、执行或判定方式不同 | 实现 `UnitSource` 与协议。基于答案的场景可复用 `HarnessBenchmark` |

不要在 Engine 或 Solver 中增加按 Benchmark 名称判断的业务分支。新增下载来源也不应复制已有题目转换和评分。

| 目录 | 职责 |
| --- | --- |
| `src/domains/harness/benchmarks/definitions/` | Evaluator 定义 GSM8K 等题库的题目转换、私有答案和评分规则 |
| `src/domains/harness/benchmarks/protocols/harbor/` | 按 Harbor 任务协议组合环境、产物及 Verifier |
| `src/plugins/benchmarks/index.ts` | 调用三类注册入口；不作为证据解析的导入入口 |
| `src/domains/inference-engine/benchmarks/agentx/` | 推理负载、保存结果、遥测和统计证据 |
| `src/domains/operator/benchmarks/kernel/` | 算子精度、计时、profiling、评分与 Python 资源 |
| 各类别的 `profiles/` | 内置默认组合、数据来源政策、版本和场景 |
| `src/infrastructure/datasets/sources/` | 按 Hugging Face、GitHub 等来源实现下载、缓存和来源锁定 |
| `src/infrastructure/datasets/input-readers/` | 读取 JSONL、Parquet、CSV 等记录；Harbor TOML 与 Compose 语义在 Harbor 的 readers 目录 |
| `src/infrastructure/datasets/cache.ts` | 不同数据来源共用的内容寻址缓存 |

![数据适配器负责来源和缓存，Benchmark 生成公开任务与私有验证材料，Solver 不读取隐藏答案](../users/imgs/04-framework-benchmark-boundary.png)

上图适用于 Harness。Solver 只接收公开输入，协议将答案与允许交付的产物传给 `HarnessBenchmark.verify` 或私有验证运行时。其他领域自行组织内部步骤。

## 新需求的修改入口

| 需求 | 实现和注册位置 | 验证重点 |
| --- | --- | --- |
| 问答、选择题、代码题与自定义评分 | harness/benchmarks/definitions、来源配置、Profile、harness/benchmarks/index.ts | 公开输入与私有答案隔离、评分和来源恢复 |
| Harbor 任务集 | harness/benchmarks/profiles；协议差异才修改 protocols/harbor | 单步/多步、状态传输、验证资源与取消 |
| 独立 Agent 评测 | harness 下实现 `HarnessBenchmark`，按需增加 Solver 和 Verifier | 公开输入与私有验证的隔离 |
| 推理引擎负载 | inference-engine 下的 Benchmark、WorkloadDriver、evidence 和 Profile | 测量条件、证据完整性、离线指标 |
| 算子测评 | `OperatorBenchmark`、执行后端、精度/计时证据和 Profile | 错误分类、精度门槛、计时和 profiling |
| 新 Agent 框架 | runtimes 下安装描述/桥接，以及对应 Solver | 进程协议、认证脱敏、取消和运行产物 |
| 新步骤或跨任务状态 | 在评测协议中使用 `stage` 和 `resources`。先声明共享范围及状态能否重建 | 并发隔离、取消、能否续跑和资源释放 |

在领域入口注册来源与 Profile。领域专属指标、报告与证据放在该领域目录里。跨领域复用已有实现时再引入 shared。

AgentX 的 evidence 只读取保存结果，依赖链不加载安装器、采样进程或网络探测。WorkloadDriver 调用 runtimes/agentx 后把原始输出交给 evidence。Runtime 不反向引用 Benchmark；双方共享的版本常量放在无 I/O 的 runtime 叶子模块。

单元测试放 tests/unit，跨组件流程和注册/配置/续跑测试放 tests/integration，可复用输入放 tests/fixtures。至少验证正常、失败、取消、资源释放和离线报告；真实 Docker、Ray、NPU 或模型验收单独记录，不能用 Mock 结果代替。

## 记忆评测的直接协议

[记忆评测](add-domain.md)把一整段对话作为一个单元，在同一次尝试里先写入历史再提问。这个例子展示什么时候要增加协议，以及怎样让它和现有评测使用相同的调度、保存和报告流程。

## 完整 Benchmark 接口

三类来源都实现 [UnitSource](../../src/core/contracts/protocol.ts)。前三个方法必需。

| 方法 | 实现要求 |
| --- | --- |
| `resolveSource(previous, signal)` | 返回锁定来源；恢复时检查 `previous`，不能将变化后的内容视为原来源 |
| `enumerate(source, signal)` | 产生唯一、稳定的 `EvaluationUnit`；固定记录顺序，避免选题和恢复时 ID 变化 |
| `prepare(ref, source, signal)` | 返回 `id === ref.id` 的领域任务。Harness 还要求 `input.id === ref.id` |
| 可选 `planRun(refs, source, signal)` | 提前规划所选单元及准备预算 |

领域决定后续方法。`harness` 的 [HarnessBenchmark](../../src/domains/harness/contracts/benchmark.ts) 还需要 `verify(task, result, session, signal)`。推理引擎和算子分别使用 `verifyMeasurement` 和 `evaluate`，详见下文。

Harness 在 [PreparedTask](../../src/domains/harness/contracts/task.ts) 中用 `input` 保存公开输入、`verification` 保存私有描述；`solveEnv`、`verifyEnv` 和 `transfer` 声明环境与状态传输。`shared` 模式复用求解环境，`verifyEnv` 和 `transfer` 都必须为 `null`。独立验证的环境与传输必须配套，不能在 Benchmark 中假定执行节点共享文件系统。

任务要求的平台和资源填写到 [EnvironmentSpec](../../src/core/contracts/environment.ts) 的 `platform`、`resources`。`phaseTimeoutSeconds.solve`、`.verify` 只表示执行阶段上限；`preparationTimeoutSeconds.solve`、`.verify` 分别表示两个环境的准备基础时限。`planRun()` 返回任务及 `preparation.defaultTimeoutSeconds`，Scheduler 提供本节点有效准备并发，公共准备函数按基础值乘 `min(C, 10)` 计时，默认不设置整轮上限。外部 Scheduler 调用准备回调时，通过 `UnitPreparationContext` 传入 `concurrency`、`defaultTimeoutSeconds`、`roundSignal` 及可选 `environmentTimeoutSeconds`；共享描述工作使用 roundSignal，单任务阶段使用自己的信号。相关配置见[环境准备时限](../users/config.zh-CN.md#环境准备时限)。

通用的 `validateRun(config)` 可做跨组件配置检查，不能分配资源。`validateSourceOnCompletedResume` 让已完成的运行在续跑时也检查来源。Harness 专有的 `discloseAnswer` 可在允许披露时保留参考答案，不能改变作答组件收到的输入。

## Evaluator 定义题目转换与评分

`definitions/benchmark-definition.ts` 中的 `BenchmarkDefinition` 定义记录分区、可选预处理和辅助数据加载、`prepare()` 题目转换及 `verify()` 评分。公开题目与私有验证数据分别保存在 `input` 和 `verification` 中，Solver 不接收私有答案。

`definitions/defined-benchmark.ts` 中的 `DefinedBenchmark` 接收 `DatasetRecordSource`，该接口提供 `resolve(previous, signal)` 和 `rows(lock, selection, signal)`。来源可以来自任意实现这两个方法的 adapter；Benchmark 不自行创建 HF 下载器。

`BenchmarkDefinition.prepare()` 只返回 `input` 和 `verification`，`DefinedBenchmark` 填入默认环境；不能在 Definition 中直接声明完整的任务资源和阶段时限。需要指定任务容器、状态传输或独立验证环境时，选择 Harbor 或完整 `Benchmark`；只有额外私有验证进程时，可使用下述 `verificationRuntime`。

GSM8K 示例：

1. `definitions/gsm8k.ts` 定义 `gsm8kDefinition`：转换 question/answer 字段、生成 Prompt、提取和比较答案。
2. `definitions/index.ts` 的内置组合清单关联该 Definition 和 `openai/gsm8k` 的文件选择声明。此处维护下载哪些数据的政策，不执行下载。
3. `domains/harness/benchmarks/index.ts` 通过 Cordis 注册 `gsm8k`。工厂创建 `HuggingFaceFilesSource`，将其注入 `DefinedBenchmark`。
4. 实际网络访问、HF_TOKEN、镜像地址、内容缓存和来源锁均由 `infrastructure/datasets/sources/huggingface/` 实现。

给其他来源实现 adapter 后，可以复用相同 Definition；不需要修改题目转换、评分或 Engine。第三方插件可从包根导入 `DefinedBenchmark`、`BenchmarkDefinition` 和 `DatasetRecordSource`，通过现有 Cordis 注册与显式 patch 加载。注册和校验阶段不能启动下载或评测。公共契约和复用能力由包根导出。

`benchmark.name`、`cacheDir`、`hfToken`、`dockerExecutable` 由所选组件及 Profile 校验。下面以采用内置 Hugging Face 来源的题库为例说明认证配置。

旧配置中的 `hfTokenEnv: HF_TOKEN` 会触发未知字段错误。迁移时删除该字段，改用 `hfToken: ${HF_TOKEN}`，并通过运行环境或 SDK 的 `env` 提供 `HF_TOKEN`。含凭据的组件用 `secretFields: ["hfToken"]` 声明敏感字段。Ray 投递时会删除该字段，因此还需在执行节点配置 `HF_TOKEN`。

Definition 需要额外验证进程时，可通过 `verificationRuntime(context)` 返回运行环境实现，`DefinedBenchmark` 会交给框架准备和释放。HumanEval 的 Python 镜像在环境准备阶段解析为本机镜像 ID，评分代码只在已创建的验证容器内运行。接口及失败处理要求见[验证器运行环境](plugins.md#验证器运行环境)。

## Harbor 题库

`protocols/harbor/source.ts` 维护协议来源政策，`task.ts` 解析任务，`verify.ts` 将上游 Verifier 奖励映射为标准结果，`compatibility.ts` 维护兼容约束。`harbor-benchmark.ts` 通过公共契约组合这些能力，实际 shell/Python 验证仍在已有 Verifier 插件中。

任务包已经符合 Harbor 且执行能力已受支持时，增加继承 `harbor` 的 Profile，复用通用 Benchmark 与 Verifier。确有特殊执行行为时，修改负责该行为的协议 adapter 或注册 Verifier，不复制整套执行流程。镜像选择和配置实例引用[评测要求与验收指南](benchmark-evaluation-requirements.md#4-官方镜像优先于-dockerfile)，完整 Harbor 字段见[通用 Harbor 指南](../users/benchmarks/harbor.zh-CN.md)。

## 数据来源 adapter

`sources/huggingface/` 处理 Hub 文件和 endpoint；`sources/github/` 处理 Tree/blob 与目录物化；`sources/local/` 读取本地目录快照；`sources/http/` 下载并安全解压固定摘要的 HTTP 压缩包。HTTP 下载复用 `datasets/cache.ts`，通用目录物化负责平台限制与原子发布，不解析题目或实现评分。当前 `local/` 和 `http/` 提供目录型数据接入，并不自动把任意目录或压缩包转换为定义型题目的记录。

## 任务准备失败的处理

使用公共 `planBenchmarkRun()` 时，`prepare()` 可以用 `new EvaluatorError("TASK_DATA_INVALID", message)` 明确声明本题数据无效，或用 `BENCHMARK_UNSUPPORTED` 声明本题协议不受支持。规划函数把该题写入 `preparationFailures`，继续检查剩余题；是否执行其余题由 `run.onError` 决定。插件从包根导入 `EvaluatorError`，不需要借用 Harbor 错误码。

只有异常自身显式声明的这两种单题错误可以采用上述行为；来源变化、配置错误和未知异常仍终止规划。普通 `Error`、消息中的错误码、未知 `UNSUPPORTED_*` 前缀以及仅出现在 cause 中的单题错误码都不构成声明。有明确网络证据的任务来源失败保留有限补测行为；显式运行级错误不会因此被降为单题失败。Harbor 也直接使用这两个通用码，不保留旧码或转换表。

修改下载实现要验证来源锁和离线恢复；修改 Definition 要验证公开题目、私有答案边界和评分；修改默认组合要验证配置解析。重命名内部文件不修改任务 ID 或数据来源标识；源码和发布目录变化仍参与包摘要校验，续跑不能绕过插件版本一致性检查。

## 生命周期与资源所有权

| 方法/阶段 | 职责与允许的 I/O |
| --- | --- |
| import / apply / validate / Profile | 只声明和校验，不下载数据、分配容器或调用模型 |
| resolveSource | 锁定来源、版本和内容摘要，允许受 AbortSignal 控制的来源 I/O |
| enumerate | 按锁定来源列出唯一、稳定的 `EvaluationUnit` |
| prepare / planRun | 准备领域需要的输入。可选的 `planRun` 返回整批计划和准备预算，正式测评留到执行阶段 |
| 协议的 execute | 在一次尝试内取得资源，运行本领域的步骤并返回证据。模型作答、发压、评测算子分别由各自协议组织 |
| Harness 的 Solver / 验证 | Solver 只接收公开任务和运行环境。题库或 Verifier 用私有材料判定，按需启动独立验证环境 |
| 协议的 codec / assess | 校验结果，依据执行事实和证据给出结论。离线读取使用同一份格式检查 |
| Metrics / Reporter | 只从 ResultSnapshot 离线计算；工厂上下文只有 configDirectory/resolvePath，不提供模型认证 |

一个命令持有一个 Registry，在配置和装配间显式共享；独立 loadConfig/bootstrap 调用持有自己的生命周期。所有选中组件先校验，再调用工厂。资源由创建它的 Cordis effect、Session 或 PreparedSolver 释放，失败和取消也遵循同一规则。

所有 I/O、子进程和容器操作都要传递并响应 `AbortSignal`。仅用 Promise 超时停止等待，不能保证底层工作停止；取消后必须停止写入、回收资源，不能把仍在写入的目录交给后续任务。长同步计算要避免阻塞事件循环，否则取消信号无法及时处理。

## 评分结果与诊断证据

`VerifyResult.score` 缺省表示没有测得分数，不等于零分；`passed: null` 表示没有测量二元正确性。质量评测可以只有连续 score，不应为此虚构阈值。官方奖励、成功阈值和报告分母应先按[评分口径](benchmark-evaluation-requirements.md#9-核对官方评分与结果口径)确认，再实现对应返回值。

推理使用 [WorkloadBenchmark 和 WorkloadDriver](../../src/domains/inference-engine/workload.ts)。驱动返回测量，`verifyMeasurement` 校验负载身份、产物格式和完整性。性能测量可以有效且不包含 `assessment.passed` 和 `assessment.score`。用 `inferenceResult(record)` 读取测量。

算子插件实现 [OperatorBenchmark](../../src/domains/operator/contracts.ts)，声明 `protocol: operator`。`prepare` 返回 `PreparedOperatorTask`，包含候选摘要、执行环境和验证输入。`evaluate(task, session, signal)` 使用分配好的会话评测候选，返回 `VerifyResult`。协议把摘要保存到 `candidate/identity.json`。[本地加法示例](../../tests/fixtures/operator/plugin.mjs) 只判定正确性，未测量分数。可以用 `operatorResult(record)` 读取证据。

Harness 评分未完成时可抛出 `new VerificationError(message, jsonEvidence, { cause })`，协议可将脱敏诊断保存在 `result.payload.verdict.details`。统计分数前检查 `assessment.status`，取消与清理状态独立记录。

轨迹路径由框架写入 `AttemptRecord.trajectory`，有无 verdict 都使用这个位置。`VerifyResult` 不接受 `trajectory` 字段；Verifier 只返回验证结果，不能通过旧字段重复声明证据位置。

### Harness 的公开证据声明

在 `HarnessBenchmark` 或 `BenchmarkDefinition` 上声明 `publicEvidence`。每个字段都需要题库确认可披露。未声明时，只读视图默认不返回题面、结构化载荷或验证详情。交给 Solver 的任务可能含有只允许在评测过程中使用的内容。

```ts
import type { HarnessDisclosure } from "arsi-evaluator";

const publicEvidence = {
  prompt: true,
  attachments: true,
  constraints: ["language", "limit"],
  verification: "checks",
  scoringId: "service-check.v1",
} satisfies HarnessDisclosure;
```

- `constraints` 只选择 `input.payload` 中允许公开的标量。附件只提供类型、内容摘要和可披露的文件名。题面与 `includeTaskAnswer` 分开处理。
- 使用 `checks` 时，在 `verdict.details.checks` 中提供 `{ id, status, group?, reasonCode? }`，使用稳定的公开标识。检查项可以是 `passed`、`failed`、`skipped`、`error` 或 `unknown`。只有完整列举、显式设置 `details.coverage = "complete"` 且全部有二元结论时才计算比例。只提供 `failedChecks` 时可以披露名称和组，私有的 `detail` 仍然省略。
- `scoringId` 标识可比较的评分规则。规则、阈值或判分器版本变化时应更新该标识。无法确认等价时省略。Harbor 使用原生奖励、主项、通过阈值和多步骤策略。
- 通过[只读 SDK](../users/sdk.zh-CN.md#按题读取-harness-评测证据)校验实际导出字段。至少覆盖不披露答案、提前终止和私有验证信息。格式和上限见[产物说明](../users/reference/artifacts.zh-CN.md)。

## 发布默认 Profile

Profile 是配置元数据，通过 Cordis 注册，仍由现有 Benchmark、Solver 等执行组件提供行为：

```js
// 由 Cordis 注入 Evaluator 注册表，加载模块时调用 apply。
export const inject = ["evaluator"];
export function apply(ctx) {
  ctx.evaluator.registerProfile({
    // 实验用 benchmark.name 选择此 Profile，执行时复用 harbor 的协议和实现。
    id: "my-benchmark",
    role: "benchmark",
    extends: "harbor",
    plugin: { name: "harbor", config: { /* 固定 source、tasks、scoring */ } },
    // 实验未指定整题时限时，默认使用 3600 秒。
    defaults: { run: { timeoutSeconds: 3600 } },
  });
}
```

这个例子继承 `harbor` 的 `harness` 协议。独立 Profile 通常直接声明 `protocol`。若允许使用其他协议，在 `protocols` 中同时列出默认项和允许的覆盖项。没有声明或继承默认项时，实验必须自己指定。`versions` 和 `scenarios` 可以分层提供配置，`defaultVersion` 和 `defaultScenario` 指定缺省选择。

Profile 中的 `plugin` 指向实际实现，`defaults.components` 可以预选组件，例如 WorkBuddy Web 的 `verifier.service: $default`。实验作者使用 `evaluation.verifier.service` 指定实际服务。请分清插件内部的默认配置和[公开 YAML](../users/reference/experiment-yaml.zh-CN.md)。类型 `ConfigProfile`、`UserConfig`、`ResolvedProfiles` 及纯函数 `resolveConfig` 从包根导出。需要解析外部目标文件时用异步 `loadConfig`。

内置声明位于各类别的 profiles 目录。增加继承 harbor 的 YAML 即可发布使用相同协议的数据集，无需修改 Loader 或 Engine。外部插件可以用包根导出的 readProfileDirectory 读取自己的随包 YAML，再逐个 registerProfile。重复标识、继承环、缺失父项均报错。文件必须随包发布并纳入节点版本摘要；本仓库构建已经包含内置 Profile YAML。

## 三种可运行的接入示例

这三种示例都沿用 `harness`。`example-protocol` 是题库注册名。若要新增 `protocol`，请看[记忆评测示例](add-domain.md)。

完整文件在 [tests/fixtures/benchmark-examples](../../tests/fixtures/benchmark-examples)，每种示例均有两道题。插件只从包根导入，使用同一个 [patch.yaml](../../tests/fixtures/benchmark-examples/patch.yaml)，无需修改 Core 或内置注册表。

本节用于开发时验证插件发现、配置和执行链路。真实数据集的官方镜像、平台、资源和评分验收使用[评测要求与验收指南](benchmark-evaluation-requirements.md#11-分阶段验收)，不能由夹具测试替代。

| 接入方式 | 实现与配置 | 应用场景 |
| --- | --- | --- |
| Definition + Source | [definition.mjs](../../tests/fixtures/benchmark-examples/definition.mjs)、[source.mjs](../../tests/fixtures/benchmark-examples/source.mjs)、[definition.yaml](../../tests/fixtures/benchmark-examples/definition.yaml) | 来源可按记录读取，转换公开问题并用私有答案评分 |
| Harbor Profile | [harbor-profile.mjs](../../tests/fixtures/benchmark-examples/harbor-profile.mjs)、[任务目录](../../tests/fixtures/benchmark-examples/harbor)、[harbor.yaml](../../tests/fixtures/benchmark-examples/harbor.yaml) | 已有 instruction.md、task.toml 和 tests/test.sh，复用 Harbor 生命周期 |
| 自定义 Harness 题库 | [protocol.mjs](../../tests/fixtures/benchmark-examples/protocol.mjs)、[protocol.yaml](../../tests/fixtures/benchmark-examples/protocol.yaml) | 自己控制来源、任务准备和验证，仍使用 `harness` |

先按[安装指南](../users/installation.zh-CN.md)安装依赖并构建，设置 `MODEL_NAME`、`MODEL_ENDPOINT`、`MODEL_API_KEY`，在仓库根目录执行（WSL / Bash）：

```bash
arsi-evaluator benchmark list --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator benchmark info example-definition --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator doctor tests/fixtures/benchmark-examples/definition.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator run tests/fixtures/benchmark-examples/definition.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
```

将 `definition.yaml` 替换成 `protocol.yaml` 即运行自定义 Harness 题库示例，替换成 `harbor.yaml` 即运行 Harbor 示例。Harbor 需要可用的 Docker 和固定 Node 镜像，模型需要能调用工具并写入任务文件。`doctor` 执行下载和构建探针，不调用模型；实际运行可能下载运行时。结果目录在仓库 `.scratch/benchmark-examples/`，将 `run` 输出的目录传给 `arsi-evaluator report <run-dir>` 即可离线重建，无需认证。报告重建根据已保存的报告插件来源装配 Metrics/Reporter，命令无需重复传 patch。

需要从 `init` 生成配置时，把示例数据复制到输出目录，使 Profile 的相对路径仍然成立：

```bash
mkdir -p .scratch/benchmark-init
cp tests/fixtures/benchmark-examples/questions.json .scratch/benchmark-init/
arsi-evaluator init --benchmark example-protocol --output .scratch/benchmark-init/experiment.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator doctor .scratch/benchmark-init/experiment.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
arsi-evaluator run .scratch/benchmark-init/experiment.yaml --patch tests/fixtures/benchmark-examples/patch.yaml
```

`init` 不覆盖已有文件。Harbor 初始化时将 `harbor/` 目录一并复制到配置旁边。换用其他来源时修改 `benchmark.config.path`（记录示例）或 `benchmark.config.source`（Harbor）；路径始终相对实验 YAML，不相对 patch。

### 示例的边界

两个记录示例共享的 `source.mjs` 每次读取都检查取消、记录结构与内容身份，恢复时拒绝来源改变；它只服务这个两题示例。`example-protocol` 显式检查单元引用，答案只放在 `verification`。Harbor 的私有测试只在验证阶段注入，不能放进公开镜像或 Solver 输入。需要固定原始文件字节时，应像已有数据 adapter 一样在 SourceLock.files 记录字节摘要；示例 revision 固定的是解析后的题目内容。

示例本身没有额外后台进程。自己的实现如果创建进程或临时目录，创建者应接入 Cordis effect、Session.dispose 或 PreparedSolver.dispose，失败和取消时也要回收。`planRun` 可选，省略时在执行节点按需准备。

复杂性能协议可继续参考 AgentX：来源/测量点在 Benchmark，请求回放在 adapter，统计和报告只读已保存 observations；不新增插件类别。

## 插件回归测试

执行 `pnpm build` 后运行 `pnpm test --run tests/integration/benchmark-examples.test.ts`，检查上述三个插件的来源锁、唯一 ID、序列化、公开/私有边界、来源改变与取消；其中两个记录示例还用受控 Solver 跑通发现、doctor、运行、离线报告和续跑。这个测试不发送模型请求，也不启动 Docker；Harbor 的实际 Docker 执行须单独验收。

资源失败路径继续复用[插件装配与释放测试](../../tests/integration/registry-lifecycle.test.ts)、[执行生命周期测试](../../tests/integration/engine.test.ts)、[AgentX 完成/取消/续跑测试](../../tests/integration/agentx.test.ts)。测试 fixture 中的内存来源和模拟进程可复用，不需要新测试 SDK。

类型检查、构建和测试命令见[开发规范](../../AGENTS.md#代码开发规范)。测试记录区分受控回归与真实运行，完整交付仍需引用接入验收结果。

[返回开发文档](README.md) · [Benchmark 评测要求与验收指南](benchmark-evaluation-requirements.md) · [插件开发与加载](plugins.md)

## 图片与 PDF 题目

在 `harness` 下用 `PublicTask.attachments` 声明公开文件。最小例子、来源锁、准备路径及验证要求见[多模态插件开发](multimodal.md)。
