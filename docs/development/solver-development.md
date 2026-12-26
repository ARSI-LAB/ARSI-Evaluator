# Solver 开发参考

> [English](./solver-development.en.md) | 中文

从[新增 Solver](add-solver.md)运行第一份受控实验。本文说明实现时需要选择哪些接口，以及如何验证带模型、运行时和进程的 Solver。

## 选择 Solver 接口

实现 [Solver](../../src/domains/harness/contracts/solver.ts) 的 `requirements()` 和 `solve(input, session, context)`。`requirements()` 声明环境需要提供的运行时。`solve()` 返回 `finalText` 和 token 用量。无法获知的用量填 `null`，确定没有调用模型时可以填 `0`。

需要在 attempt 启动时绑定进程或准备状态时，实现 `prepare(session, context)` 并返回 `PreparedSolver`。Evaluator 使用它的 `solve()` 执行，资源由该对象的 `dispose(signal)` 释放。传递 `context.signal`，并覆盖正常返回、失败和取消。跨 attempt 持有的资源由插件工厂通过 Cordis 生命周期释放。

要固定可续跑的模型或运行时来源时，可实现 `provenance()`。返回稳定、可持久化的标识，避免包含认证、临时目录和宿主路径。

## 绑定模型与保存证据

调用模型时，用 `bindComponentService(runtime)` 读取 `evaluation.solver.service` 选中的模型和认证，向模型请求传递 `context.signal`。可参考 [`choice-logprobs`](../../src/domains/harness/solvers/choice-logprobs.ts) 和它的[注册工厂](../../src/domains/harness/solvers/index.ts)。Solver 使用 `PublicTask` 和执行环境，评分由 Benchmark 或 Verifier 完成。外置 Solver 的编译和加载见[独立项目中的 Solver](external-plugins.md#独立项目中的-solver)。

Solver 在 `context.paths.execution` 下写入 ATIF-v1.7 文档 `trajectory.json` 和后端会话 `session.jsonl`。外部插件可从包根导入 `TrajectoryWriter`；按顺序传入已脱敏的输入、消息、工具调用与结果，成功结束后关闭写入器。文档的 `steps[].step_id` 从 1 连续编号，`extra.complete` 标记是否已收到结束事件。参见[最小示例](add-solver.md#最小示例)。

接入 CLI 时，用测试服务独立记录请求，再按主进程、委派进程和辅助调用逐一核对。运行时可能在新进程中重新读取配置。应在创建进程前绑定本次尝试的网关，并在正常结束时为已发送的请求留出有界的收尾时间。若网关和原生会话都记录了同一批调用，只选一份可信的合计。详见[用量与回退规则](../users/reference/results.zh-CN.md#harness-的-token-统计)。

原生进度事件适合保存在会话日志里。写 ATIF 时按消息归并分片，用调用 ID 关联工具结果，包括工具报错。只有能唯一对应到某个助手步骤的请求才填写 `steps[].metrics`。CLI 失败时，先停止写入并读取已知用量，再记录错误并封存未完成轨迹。测试应分别核对原始事件、轨迹和最终结果，避免仅比较由同一计数器生成的文件。

## 声明安装步骤

Solver 的 `runtimeInstallation()` 返回 `RuntimeInstallation` 时，可将 `cacheName` 设为 `example-agent-1.0.0` 等名称。名称由 1～48 个小写 ASCII 字母、数字、点或连字符组成，首尾必须是字母或数字，不能使用 Windows 设备保留名称。

本机运行时缓存目录为 `<缓存根目录>/<cacheName>/<内容哈希的前 12 位>`，其中 `cacheName` 默认为 `runtime`。完整的内容哈希由 `id`、平台、文件及命令计算。更改 `cacheName` 只影响本机运行时缓存目录，不影响内容哈希或 Docker 镜像身份。安装直接在最终目录执行，因此命令可以保存 `{root}` 的绝对路径。缓存位置及清理方法见[安装指南](../users/installation.zh-CN.md#本机运行时缓存与-windows-路径长度)。

`runtimeInstallation()` 返回安装所需文件、命令和探针。需要落在目标环境内的安装交给 Environment，避免在组件注册或配置校验时启动安装。

Docker 构建阶段只执行 `commands`。复制安装目录到题目镜像并恢复题目用户后，再运行 `probes`。例如动态链接的 CLI 可以依赖题目镜像已有的共享库。在探针中调用实际入口检查版本和运行依赖。探针失败会阻止发布镜像，改变探针会使旧镜像缓存失效。Ray 的 Docker 工作节点也使用此流程。

## 验证

- 用 `inspect` 检查注册名、配置类型、未知字段和服务绑定。
- 跑一份受控实验，检查返回的 `finalText`、用量、评分和产物。若实现会调用模型或工具，分别覆盖失败、超时和取消后的退出与清理。
- 声明额外运行时或需要 Docker、Ray 时，在对应环境验证安装与执行。受控本地样例只覆盖本地路径。

## 图片与 PDF 输入

Solver 或 PreparedSolver 通过可选 `inputModalities` 声明实际支持的输入，省略时仅支持文本。具体消息转换、模型能力检查和最小例子见[多模态插件开发](multimodal.md)。
