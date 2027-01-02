# ARSI-Evaluator 开发入口

ARSI-Evaluator 让不同智能体、推理服务和算子的评测结果可核查。
读者需要知道测了什么、在什么条件下运行、为什么这样判定，以及消耗了多少资源。
一次 Run 可以选定多个 EvaluationUnit，每个单元可以有多次 Attempt。一次尝试失败也可能产生费用。

## 开发流程

1. 用 `git status --short --branch` 核对任务基线，保留已有修改。读取目标目录适用的 AGENTS.md。
2. 明确用户期望观察到的变化和必须保持的行为。按需从[架构决策与源码地图](ARCHITECTURE.md)找到契约、实现和测试，以当前检出的代码为准。
3. 大功能、跨模块重构、共享接口或持久化格式变化先确认设计和影响范围，再拆任务、实施和验收。已有设计可引用，小修复和文字调整可直接改。
4. 根据契约和证据选择实现，只改相关文件。改变用户操作时同步更新中英文指南和 Playbook。
5. 按[验收指南](docs/development/verification.md)核对行为。交付时给出实际结果、证据位置、失败或未验证范围，以及完成验证还需要什么。

## 代码开发规范

- `core` 只依赖 `core`，公共执行层不得按 Benchmark 名称或领域选择业务逻辑、权限或清理动作。领域只引用本领域及 `domains/shared` 中的领域代码。
- Solver 只接触公开任务和执行环境。答案、隐藏测试与验证材料留在验证侧。认证信息不得进入提交、日志、配置快照、报告或轨迹。
- 通过 `runStage` 和 `resources.acquire` 声明资源范围、所有权和停止条件。传递取消信号，只释放本次拥有的资源，只封存稳定文件。
- 默认只维护当前契约。除非需求明确要求或已有契约明确承诺向后兼容，否则不为旧接口保留兼容逻辑。
- 接口变更时直接迁移所有受影响的调用方，同步清理被替代的实现、类型、配置、测试和文档。
- 测试验证当前契约和可观察行为。通过一次性检查确认删除是否彻底，不新增仅用于证明旧接口或旧实现已删除的测试。
- 分开记录执行事实、`assessment` 和领域结果。未知用量保留未知，明确区分真实模型、真实运行时和受控回放。

涉及判分、用量、隔离或重放时，先用[评测可信度](docs/development/evaluation-integrity.md)中的反例检查方案。

## 按任务读取

只做用户操作从[用户手册](docs/users/README.zh-CN.md)开始。

| 正在改什么 | 先读什么 |
| --- | --- |
| TypeScript、依赖、构建、测试、提交或 PR | [贡献指南](CONTRIBUTING.md) |
| 配置、插件、Benchmark、协议、指标或报告器 | [组件注册与验收](docs/development/component-rules.md) · [按扩展类型选择教程](docs/development/README.md) |
| 调度、取消、资源、Docker、Ray、续跑 | [资源生命周期](docs/development/resource-lifecycle.md) · [隔离和恢复](docs/development/runtime-rules.md#隔离与恢复) |
| Solver、程序锁、原生会话、Hermes、JiuwenSwarm | [运行时约束](docs/development/runtime-rules.md) · [Solver 开发](docs/development/solver-development.md) |
| 用量、网关、ATIF、超时、Harbor 产物、离线报告 | [结果与用量验收](docs/development/result-rules.md) · [产物格式](docs/users/reference/artifacts.zh-CN.md) |
| 实验 YAML、Skill 或资源 | [基线和资源规则](docs/development/component-rules.md#实验基线) · [Playbook](playbook/README.md) |
| 文档、设计、任务、实验记录 | [文档规范](docs/AGENTS.md) |

按 [package.json](package.json) 准备 Node.js 和 pnpm。首次执行 `pnpm install --frozen-lockfile`，用本次构建的 `node dist/cli.js --help` 核对 CLI。
临时材料放 `.scratch/`，不要直接修改或提交 `dist/` 和 `node_modules/`。
提交和推送前核对范围与目标分支。
Git 提交信息、PR 标题和描述统一使用英文。提交格式和示例见[Git 提交规范](CONTRIBUTING.md#git-提交规范)，撰写 PR 时使用[英文模板](.github/pull_request_template.md)。
