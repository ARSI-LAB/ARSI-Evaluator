---
name: arsi-evaluator
description: Use when an agent needs to configure, inspect, diagnose, warm up, run, resume, or report an arsi-evaluator benchmark experiment, or develop and load a Cordis evaluator plugin.
---

# 使用 ARSI-Evaluator 完成评测

先核对目标 checkout 的 `git rev-parse HEAD` 和 `skills/arsi-evaluator/SKILL.md`。若安装副本与目标版本不同，按目标版本的说明和本地构建 `node dist/cli.js` 操作。`--help` 无法证明版本一致。
`--patch` 会加载并执行插件代码，包括发现题库、生成配置和 `inspect`。来源不明时只静态读取 patch 和引用的模块，确认可信后再执行。

在 Evaluator 仓库根目录操作。通过 `npx skills add` 安装到其他项目时，示例和指南仍在 Evaluator checkout 的 `playbook/` 和 `docs/` 下，按链接中的仓库路径查找。用 `arsi-evaluator --help` 和子命令的 `--help` 确认可用命令；从源码运行时，按仓库要求用 `pnpm install --frozen-lockfile` 和 `pnpm build`，然后用 `node dist/cli.js` 替换下文的 `arsi-evaluator`。

用户没有实验 YAML、希望分批问答生成配置并运行，使用配套的 `arsi-evaluator-setup` Skill。

- 查命令和执行副作用时，读 [CLI 速查](references/cli.md)。
- doctor 报错、下载慢或需要代理时，读 [网络排障](references/network.md)。
- 加载或开发外部组件时，读 [外部插件](references/plugins.md)。

## 新实验

先查 `arsi-evaluator benchmark info <name>` 中的 `protocol`，再按[场景](../../docs/users/config.zh-CN.md#按场景选择配置)准备实验。

- `harness` 做题时设置 `services`。通过 `evaluation.solver` 选择作答工具，需要独立判题时使用 `evaluation.verifier`。按题选样、预热和补测见下文。
- `infer-engine` 包括 AgentX、AISBench 和推荐负载。配置 `evaluation.target`、`evaluation.workload`、`evaluation.concurrency`、`evaluation.collect`。`init` 生成的 `my-target` 需要替换为实际目标。单独准备或校验图文数据时省略并发和采集设置。
- `operator` 读取 `benchmark.config.manifest`，`benchmark.config.operation` 选择操作。检查 Python 和 NPU，跳过模型配置。
- 其他类型按插件提供的配置和规则运行，先确认其默认值和恢复方式。

1. **写实验 YAML。** 用 `benchmark list` 和 `benchmark info <name>` 查版本、场景和默认组件。从 [Playbook](../../playbook/README.md) 选相近示例，或运行 `arsi-evaluator init --benchmark <name> --output experiment.yaml`。核对模型、数据来源、样本规模、并发和结果路径。认证使用环境变量引用，输出和共享材料里保留变量名即可。用户只要求生成配置或预检时，到相应步骤交付。
2. **检查生效配置。** 运行 `arsi-evaluator inspect experiment.yaml`，确认展开后的配置与评测目标一致。inspect 不探测下载连通性。使用外部插件或显式网络配置时，为 inspect、doctor、dry-run、warmup 和正式 run 传入同一份 `--patch cordis.patch.yaml`、`--network network.yaml`。
3. **检测网络和前置条件。** 运行 `arsi-evaluator doctor experiment.yaml`。下载慢或不通时，定位端点、操作和实际执行位置，再按网络排障参考调整。配置变更后重跑 inspect 和 doctor。必要前置条件仍失败时，报告具体阻塞。
4. **预览和准备。** 做题时如需核对选题，运行 `arsi-evaluator run experiment.yaml --dry-run`，它可能下载数据并列出任务 ID。按需运行 `arsi-evaluator warmup experiment.yaml --progress plain` 准备镜像和运行时，确认退出码为 `0`、就绪数等于所选任务数且失败数为零。要求两阶段选题严格一致时，为 warmup 和 run 传同一个 `--unit-ids-file tasks.json`，其中是形如 `{"unitIds":["实际任务ID"]}` 的对象。该参数覆盖 YAML 选题。
5. **运行并交付。** 运行 `arsi-evaluator run experiment.yaml --progress plain`，跟踪到结束。按[结果说明](../../docs/users/reference/results.zh-CN.md)检查 `executionStatus`、`assessment.status`、`cleanupStatus`。交付运行 ID、目录、报告、完成情况和失败原因。做题区分有效评分和答对，压测列出各档测量值，算子区分正确性与计时。只需离线重建时执行 `arsi-evaluator report <run-dir>`。

## 恢复已有实验

先看 `manifest.json` 中的 `protocol.recovery`。`single-run` 需要新建运行，不能续跑或补测。`resume` 才适用下表，恢复前还要确认资源已清理。旧格式用原版本查看。

| 目的 | 命令 | 选题 |
| --- | --- | --- |
| 修复原因后定向补测 | `arsi-evaluator retry --run <run-id-or-directory>` | 默认选择明确的网络故障。显式传 `--unit-id` 还可补测[两类指定错误](../../docs/users/network-retry.zh-CN.md#哪些失败可以补测)。 |
| 中断后继续，或补齐所有无效结果 | `arsi-evaluator run experiment.yaml --resume <run-id>` | 按续跑规则重跑未完成或无效任务，包括符合条件的非网络失败。 |

两者沿用原 Run ID，并为重跑的题创建新 attempt。答错、有效零分和按规则计为有效结果的 Agent 超时会保留。比如 5 题因拉镜像失败，20 题未开始，retry 只补测符合条件的 5 题，resume 会处理这两组。

- **retry** 可以给仍在运行的评测提交请求。在线补测使用原进程的网络配置，已结束的 run 可以显式传 `--network network.yaml`。插件由原 run 记录恢复，保持原 patch 和已编译模块可用。收到 `pending` 或 `accepted` 后继续检查补测结果。请求未确认时，用原 `--request-id` 重发。
- **resume** 使用原实验 YAML、匹配的数据来源与插件，并按需传回原 `--patch` 和原选题用的 `--unit-ids-file`。需要显式网络配置时传入 `--network network.yaml`。显式指定 Run ID，避免自动匹配选错。模型、选题或并发变更后创建新 run。
- 恢复前补齐原配置引用的认证变量。用保存的产物确认结果，保留历史 attempt。

详见 [网络补测](../../docs/users/network-retry.zh-CN.md)和[续跑说明](../../docs/users/usage.zh-CN.md#续跑与重建报告)。
