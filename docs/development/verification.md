# 如何证明改动有效

先写出一个能区分新旧行为的场景。例如“进度接口短暂返回 404，任务仍继续，恢复后正式日志只出现一次”。
从下表选择能观察到该行为的检查。跨模块和公共契约变更还要执行[贡献指南的完整检查](../../CONTRIBUTING.md#按影响范围验证)。

## 准备同一版本

在仓库根目录按[准备工作区](../../CONTRIBUTING.md#准备工作区)安装依赖。
用 `git rev-parse HEAD` 和 `git status --short` 记录版本及本地改动。改动源码后运行 `pnpm build`，用 `node dist/cli.js` 调用本次构建。
`--help` 只能确认命令可用。使用已安装的 Skill 时，先核对其内容与对应 checkout 的 [skills](../../skills) 是否一致。

## 从行为选择测试

下表的测试路径相对仓库根目录，复制到 `pnpm test --run` 后即可运行。先查看测试的前提、替身和跳过条件。

| 要证明什么 | 从哪里开始 | 除了退出码还要看什么 |
| --- | --- | --- |
| 指南中的命令可用 | `node scripts/check-docs.mjs`，再按[快速上手](../users/quick-start.zh-CN.md)检查内置示例 | 链接检查不执行命令。确认选题上限、并发和组件名，区分配置解析与真实调用 |
| CLI 和 SDK 使用相同配置 | [`tests/integration/config-commands.test.ts`](../../tests/integration/config-commands.test.ts)、[`tests/integration/sdk.test.ts`](../../tests/integration/sdk.test.ts) | 相同输入的默认值、相对路径、无效参数的诊断，敏感值不得出现在输出中 |
| 外部插件可以加载 | [`tests/integration/plugin-loading.test.ts`](../../tests/integration/plugin-loading.test.ts)、[`tests/integration/plugin-module-loading.test.ts`](../../tests/integration/plugin-module-loading.test.ts) | 正常注册、错误路径和冲突。`--patch` 可执行模块代码，只运行已确认可信的插件 |
| 新题库或领域能正确判定 | [`tests/integration/domain-protocol.test.ts`](../../tests/integration/domain-protocol.test.ts)，另按[题库验收要求](benchmark-evaluation-requirements.md)选场景 | 正确、错误、验证失败分别留下什么记录。核对公开输入、评分依据、报告分母和恢复策略 |
| 原生 Solver 使用预期程序 | [`tests/integration/harness-runtime-sdk.test.ts`](../../tests/integration/harness-runtime-sdk.test.ts)、[`tests/unit/solver-input-contract.test.ts`](../../tests/unit/solver-input-contract.test.ts) | 程序来源、导出及锁不匹配时的行为。隔离性还需在目标环境中检查可读文件 |
| 失败、取消或补测不会改写有效判分 | [`tests/integration/network-recovery.test.ts`](../../tests/integration/network-recovery.test.ts)、[`tests/integration/timeout-outcomes.test.ts`](../../tests/integration/timeout-outcomes.test.ts)、[`tests/integration/resume.test.ts`](../../tests/integration/resume.test.ts) | 对照新旧 attemptId、有效零分和未判定。确认不符合条件的单元没有新尝试 |
| 用量或报告字段正确 | [`tests/unit/attempt-accounting.test.ts`](../../tests/unit/attempt-accounting.test.ts)、[`tests/unit/metrics.test.ts`](../../tests/unit/metrics.test.ts)、[`tests/unit/report-fields.test.ts`](../../tests/unit/report-fields.test.ts) | [逐次核对两列用量和完整率](evaluation-integrity.md#示例续跑后多算了-token)。改动存储时再用保存的 Run 离线重建并比较 |
| Docker 或 Ray 故障能安全恢复 | [`tests/integration/docker-private-state.test.ts`](../../tests/integration/docker-private-state.test.ts)、[`tests/integration/ray-node-failure.test.ts`](../../tests/integration/ray-node-failure.test.ts) | 取消、停止超时和节点隔离。模拟结果不能确认真实进程已退出或设备已释放 |
| 推理或算子指标有意义 | [`tests/integration/inference-workload.test.ts`](../../tests/integration/inference-workload.test.ts)、[`tests/integration/operator-protocol.test.ts`](../../tests/integration/operator-protocol.test.ts) | 先核对点位覆盖和失败记录。性能结论还需要目标服务或设备、负载参数和实际测量值 |

## 什么时候还需要真实环境

[默认测试](../../vitest.config.ts)不包含插件包自己的集成套件和[单独的 live 套件](../../vitest.live.config.ts)。
检查通过数和跳过数，例如 [AgentX 桥接测试](../../tests/integration/agentx-bridge.test.ts)依赖 `AGENTX_TEST_PYTHON`。
需要设备、远端服务或付费调用时，先核对授权和成本，按[运行时验证](runtime-validation.md)选择具体场景。

- [原生 Hermes 测试](../../tests/e2e/native-hermes.live.test.ts)运行真实程序并使用模拟模型，适合检查程序接入。
- [Office 真实模型测试](../../tests/e2e/office-hermes-real.live.test.ts)还需要数据和模型凭据。要判断实际任务表现，保留可分享的版本、任务范围、失败数和报告位置。

## 示例：进度中断是否意味着任务失败

```bash
pnpm test --run tests/unit/jobs-progress-client.test.ts -t "a temporary progress 404"
```

[这个用例](../../tests/unit/jobs-progress-client.test.ts)模拟 Jobs 接口，检查[客户端](../../src/infrastructure/ray/jobs-client.ts)能否继续跟踪状态、恢复进度且不重复输出正式日志。
要验证部署，还需在目标集群记录任务状态、断连前后的进度和最终日志。

以下是通过该用例后可用的英文 PR 写法。按实测结果填写，失败时保留预期与实际差异，跳过时写明原因和下一步。

> Ran `pnpm test --run tests/unit/jobs-progress-client.test.ts -t "a temporary progress 404"` with mocked Jobs responses.
> Status tracking continued through a temporary progress 404. Progress recovered and the formal log appeared once.
> No live cluster was available. To verify deployment, repeat the interruption on Ray and compare the job status and logs before and after recovery.
