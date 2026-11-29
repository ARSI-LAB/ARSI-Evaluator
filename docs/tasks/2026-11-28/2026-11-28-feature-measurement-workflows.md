# 可组合测量流程开发与验收

类型为功能开发。软件验收已完成，设备验收条件见下文。实现范围见[同日设计](../../design/2026-11-28/2026-11-28-measurement-workflows.md)，操作示例见[用户指南](../../users/workflows.zh-CN.md)。

| 验收项目 | 实施与验证 |
| --- | --- |
| 模板与编排 | 三个模板都通过真实 CLI 的 `init --workflow` 和 `inspect`。编译器推断唯一相邻端口，校验缺失或歧义；外部步骤和分析器可从空流程组装。 |
| Kernel | WSL 使用同一个候选、输入和受控执行进程对照 Benchmark 与纯计时结果、源文件摘要；验证无模型运行、精度门禁、采集绑定、离线报告、续跑和候选变更。 |
| AgentX | 受控进程回放两个并发档位，对照 Benchmark 的 profiling 结果。原始导出保留未知计数器。单独核对了固定版本 1.0.7 wheel 的阶段接口，并验证了预热不触发采样。 |
| AISBench | 显式加载外部 patch，通过受控 SSH 可执行程序走远程作业协议、产物清单和分块下载，比较新旧入口的 CSV，包括新增列。 |
| 采集与清理 | WSL 以真实 Python helper 启动模拟 msprof 子进程，覆盖正常采样、无数据和取消。三次均检查了采集 PID 已退出。无数据生成失败回执，新增 CSV 计数器原值可读。 |
| 分布式 | 使用固定的 Python 3.12.14、Ray 2.58.0，在 WSL 的隔离容器中运行真实 Ray。Jobs 核对 Benchmark tracer、续跑及按题补测，Ray worker 验证新采集器的产物回收和恢复。 |

设备验收待完成。真实 NPU 上的数值与耗时、CANN/msprof 的设备计数器、实际推理服务与真实 AISBench SSH 部署须在对应的环境上测量。受控工具给出的数字仅用于检验软件行为。

## 已执行的验证

- Node.js 24.22.1 和 pnpm 11.22.0 的类型检查、依赖边界检查和生产构建通过。依赖边界违规为 0。
- Windows 默认测试集通过 2719 项，跳过 149 项，失败 0 项。真实 CLI 的 `init --benchmark kernel` 仍生成 `benchmark.evaluate`。
- WSL 默认测试集通过 2744 项，跳过 124 项，失败 0 项。三个场景与组合测试额外单独运行 12 项，全部通过。
- 实际 Ray 集群的 auto、local 和 Jobs 三项通过，验证远端采集、产物回收、取消、续跑、补测和 Benchmark tracer。
- 使用模拟采集可执行文件运行真实 msprof Python helper，确认正常、无数据和取消三条路径均回收子进程。

## 默认集跳过原因

| 测试条件 | Windows | WSL | 核对情况 |
| --- | ---: | ---: | --- |
| Docker、Compose、Harbor 等专用集成开关和测试镜像 | 47 | 47 | 这些场景由各自环境变量启用，默认运行不拉取实验镜像。 |
| 外部 Agent CLI、原生代码库、专用运行时及附件集成 | 47 | 47 | 需要部署对应的 CLI、源码、运行时或服务；包含 21 项原生代码集成测试。 |
| 完整的 AgentX 测试解释器 | 8 | 8 | 完整 Harness 组要求设置 `AGENTX_TEST_PYTHON`。本次新旧流程对照使用受控进程。 |
| APT 真实下载 | 3 | 3 | 需要启用 `EVALUATOR_APT_TESTS`。 |
| 真实 Ray、Ray Jobs | 3 | 3 | 已用专门的集群测试开关单独运行。 |
| 操作系统限定 | 40 | 4 | Windows 的跳过项需要 POSIX 权限、可执行夹具或 Linux 行为。WSL 的跳过项验证 Windows 的文件句柄、路径或进程行为。 |
| 渲染工具 | 1 | 2 | 鹈鹕浏览器渲染需要指定 Chromium。WSL 还缺少 PDF 用例所需的 Poppler 渲染器。 |
| Python 命令或版本 | 0 | 10 | 8 项 HumanEval 用例调用 `python`，另外 2 项 Harbor 用例要求合适的 Python 版本。已在 WSL 的 Python 3.12.14 容器补跑这三个文件，24 项全部通过。 |
