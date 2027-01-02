# 架构决策与源码地图

同一套框架可以评测智能体答题、推理服务负载和算子实现。
它们都需要调度、回收资源和保存证据，但一个负载点的吞吐量无法用一道题的对错来解释。
改功能前先判断谁拥有这项决定，再从下表找到实现和测试。

## 一次评测经过哪里

`CLI / SDK → 应用装配 → Run → EvaluationUnit → Attempt → 持久化快照 → 指标与报告`

一个 Run 固定本次评测的单元集合。重试在同一单元下留下新的 Attempt。
[执行流程](docs/development/architecture.md)（[English](docs/development/architecture.en.md)）给出调用顺序和[允许的依赖方向](docs/development/architecture.md#允许的源码依赖)。

## 哪些决定应保留

| 需求 | 在哪里做决定 | 为什么 |
| --- | --- | --- |
| 给某个题库增加判分规则 | [领域协议](src/domains)定义单元、执行、结果语义和恢复策略。[核心契约](src/core/contracts)只承载共性 | 在执行引擎里按题库名分支会把特例带给其他领域。先找现有协议能否表达需求，新增题库通常可以复用它 |
| 为 CLI 新增默认值 | [应用层](src/application)统一解析配置并装配插件，CLI 负责参数与输出 | 只在命令行补默认值会让 SDK、预览与实际运行产生不同实验 |
| 支持取消或回收远端任务 | [执行层](src/core/execution)管理阶段，[资源层](src/core/resources)记录所有权，适配器执行停止操作 | 客户端断连后工作可能仍在运行。清理未确认就复用环境会影响下一次尝试 |
| 改变重试、计分或计费 | [恢复规则](src/core/recovery)决定能否再试，[结果层](src/core/results)选定记录，[指标](src/plugins/metrics)按目标汇总 | 取最高分会改变实验，丢弃失败尝试会少计消耗。一次有效零分也必须保留 |
| 增加报告列 | 从已保存记录产生指标和报告，沿用[同一快照](src/application/report) | 离线重建时可能没有模型或集群。从日志猜执行事实会使重建结果随环境改变 |

改变这些边界时，说明原约束为何不再适用，检查受影响的消费者、旧记录和恢复路径。
具体反例见[评测可信度](docs/development/evaluation-integrity.md)。

## 从问题定位源码和测试

| 问题 | 从入口追到实现 | 可以先读的回归测试 |
| --- | --- | --- |
| CLI 不识别参数，或退出码不对 | [命令定义](src/cli/commands.ts) → [分派](src/cli/main.ts) → [进程入口](src/cli.ts) | [CLI](tests/integration/cli.test.ts) |
| YAML 默认值、环境变量或 inspect 输出不对 | [应用配置](src/application/config.ts) → [配置展开](src/config/resolve.ts) → [预览](src/application/inspection.ts) | [配置命令](tests/integration/config-commands.test.ts) |
| 预热失败，或就绪数与选题不符 | [预热入口](src/application/warmup.ts) → [单元准备](src/core/preparation/materialize-task.ts) · [CLI 汇总](src/cli/main.ts) | [预热行为与输出](tests/integration/warmup.test.ts) |
| patch 找不到模块或注册名 | [读取 patch](src/config/plugin-patch.ts) → [定位模块](src/application/plugins/load-module.ts) → [打开注册表](src/application/plugins/open-registry.ts) | [模块定位](tests/integration/plugin-module-loading.test.ts) · [加载](tests/integration/plugin-loading.test.ts) |
| SDK 和 CLI 行为不同 | [包根导出](src/index.ts) → [SDK](src/application/evaluator.ts) → [运行入口](src/application/run.ts) | [SDK](tests/integration/sdk.test.ts) |
| 新题库需要不同的执行或判定方式 | [协议契约](src/core/contracts) → [领域实现](src/domains) → [协议绑定](src/core/execution/bind-protocol.ts) | [领域协议](tests/integration/domain-protocol.test.ts) |
| 单元未执行、重试或续跑不符合预期 | [引擎](src/core/execution/engine.ts) → [执行尝试](src/core/execution/attempt.ts) · [恢复资格](src/core/recovery) | [续跑](tests/integration/resume.test.ts) · [重试](tests/integration/task-retry.test.ts) |
| Docker 状态串用，或 Ray 节点失败后资源未释放 | [资源计划](src/core/resources) · [环境](src/plugins/environments) · [Ray](src/application/ray) | [私有状态](tests/integration/docker-private-state.test.ts) · [节点故障](tests/integration/ray-node-failure.test.ts) |
| Solver 版本、源码快照或回放不一致 | [运行时 SDK](src/application/solver-runtime.ts) → [Solver 操作](src/domains/harness/solvers/runtime-operations.ts) → [原生适配](src/runtimes) | [锁定与导出](tests/integration/harness-runtime-sdk.test.ts) |
| Token 被重复统计，或报告与逐题记录不一致 | [Harness](src/domains/harness) → [存储](src/plugins/stores) → [报告装配](src/application/report) | [用量](tests/integration/harness-token-accounting.test.ts) · [报告字段](tests/unit/report-fields.test.ts) |

## 如何缩小范围

收到“续跑后多算了 Token”时，先核对[选中结果和累计消耗](docs/development/evaluation-integrity.md#示例续跑后多算了-token)。
若同一次调用被重复记账，查[请求与汇总](docs/development/result-rules.md#请求与汇总)。
若逐次用量正确，查[指标聚合](src/plugins/metrics/aggregate.ts)和报告是否使用相同快照。
修复后按[验收指南](docs/development/verification.md)说明用什么输入证明了哪一层的行为。
