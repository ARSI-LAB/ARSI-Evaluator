# 错误码与结构化诊断

> [English](./errors.md) | 中文

错误码表示原因，`action` 表示默认处理策略，评分是否有效由独立的结果字段决定。不要用错误文本或进程退出码代替这些字段。框架只产生注册表中的标准码，不保留旧码别名或错误码转换表。注册表见 [registry.ts](../../../src/core/errors/registry.ts)。

## 查看错误

正常运行命令即可在报错时直接看到阶段、任务、标准错误码、领域、原始原因和处理建议，无需附加日志格式参数。例如：

```text
[42.0s] [error] [verify] Task 2/50 task=example-task ERROR: VERIFY_TIMEOUT: verify exceeded its task-specific time limit [verifier/attempt]
[hint] Verification exceeded its budget. Preserve official verification deadlines; ordinary verification timeouts are not retried.
```

完整结构化诊断自动保存在每个 attempt 的 `result.json` 中，不需要另行开启。准备阶段诊断也保存在 manifest 的 `preparationRounds[].failure` 或 `tasks[].failure` 中；`report.md` 汇总错误码、处理建议及清理结果。`EVALUATOR_DEBUG=1` 仍可用于查看额外执行细节。

`details` 只记录允许的诊断信息，例如组件、操作、HTTP 状态、退出码、网络原因、容器或 CPU 配额。原因链会截断和脱敏。分享原始文件前仍要检查模型输入、工具输出和外部日志，避免泄露凭据。

## 处理与评分

| 字段 | 含义 |
| --- | --- |
| `executionStatus` | `completed`、`timed-out`、`failed` 或 `cancelled`，表示本次执行如何结束 |
| `assessment.status` | `valid` 表示结论可用，`invalid` 表示领域判定证据无效，`unavailable` 表示没有可用结论。后两种必须有 `reason`。 |
| `cleanupStatus` | `cleaned` 表示收尾未发现未确认资源；`unconfirmed` 表示不能确认释放 |
| `assessment.passed` 和 `assessment.score` | 只在有效结论中可选。未测量就省略。答错可得到有效零分，性能测量可以有效且没有这两个字段。 |
| `result` | 带有 `schema`、`version` 和 `payload` 的领域证据。有效结论必须有此项。 |

`manifest.json` 和 `result.json` 使用 `schemaVersion: 4`。单条错误的版本号独立，`errors[].schemaVersion` 为 `1`。命令行与报告根据上表字段生成便于阅读的状态。旧结果用生成它们的版本查阅。参见[结果文件](results.zh-CN.md)。

- **Agent 解题超时**：整题还有时间时默认验证已有产物。总时限已耗尽或显式关闭超时后验证时，结果为 `timed-out`，计有效 0 分，`result.payload.verdict` 为 null。[超时与并发](../concurrency.zh-CN.md)
- **系统故障**导致无法可靠判断时，结果为不可用或无效。可恢复的网络操作在各自预算内重试。Harness 还允许在模型流式响应截断时重跑整个单元，前提是协议允许恢复、已确认清理且重试预算尚未耗尽。见[网络重试](../network-retry.zh-CN.md)。
- **环境准备失败**：镜像拉取及非构建操作的运行时安装只在可安全重试的网络操作内恢复；镜像构建失败不触发任务补测，APT 只在当前指令内重试下载。平台、权限、编译、普通阶段超时等不补测。`run.onError` 决定普通任务故障是否继续；批次准备屏障未通过时不会执行 Agent。
- **认证、额度、存储或协议全局故障**：停止本次运行，即使 `run.onError: continue` 也不能继续盲目请求或派发。
- **清理未确认**时停止派发，避免重试和旧任务同时占用资源。任务超时后才创建成功的资源也要释放。释放报错记为 `CLEANUP_FAILED`，等到时限仍无法确认则记为 `CLEANUP_TIMEOUT`。已经得到的有效结论会保留。
- **证据不完整**时，已经完成评分的任务保留分数。多阶段测量有额外要求。使用 `collect: all` 时，正式轮和诊断轮都需要完成归档才能给出整档结论。详见[结果文件](results.zh-CN.md#判断一次尝试)。
- **续跑**仅适用于 `protocol.recovery: resume`。先处理未确认释放的资源，再重做未完成或无效的任务。已经有效的结果会跳过，其中也包括有有效结论的智能体超时。原有的清理错误记录会保留，因而可能仍看到 `error`。

错误上报时，对应操作的自动重试已结束，`retryable` 为 false；显式手动补测另外检查网络证据、评分和资源回收情况，不根据此字段自动重新派发。`abort_run` 与 `stop_dispatch` 当前都会停止后续派发并取消在途任务；后者表示需先修复节点或释放资源，不自动启动后台清理器或换节点。

CLI 退出码继续使用 `0`（运行完成，允许答错及有效 Agent 超时）、`1`（运行/系统故障）、`2`（配置或参数错误）、`130`（用户取消）。某道题保留有效评分不等于整次 run 退出码一定为 0。

## 错误码

| 错误码 | 场景 | 默认处理 |
| --- | --- | --- |
| `NETWORK_FAILURE` | 请求或下载的有限重试耗尽 | 检查[补测条件](../network-retry.zh-CN.md)。Harness 确认模型响应截断且清理成功时可自动重跑整题，最多两次 |
| `UNIT_TIMEOUT` | 一次尝试超出总时限，协议未指定更具体的错误码 | 结束本次尝试，查看 `assessment` 和耗时。不能直接按答错处理 |
| `CONFIG_INVALID` | 配置、参数、组件初始化非法 | 中止运行 |
| `SOURCE_CHANGED` | 来源、选题、插件或求解器版本与锁定状态不一致 | 中止运行 |
| `DATA_FETCH_FAILED` | 数据源访问失败，下载器自身重试已耗尽 | 中止运行 |
| `TASK_DATA_INVALID` | 单题元数据或公开文件非法 | 无效，不重试 |
| `BENCHMARK_UNSUPPORTED` | 不支持此任务能力或协议 | 不支持，不重试 |
| `ENV_IMAGE_PULL_FAILED` / `ENV_IMAGE_PULL_TIMEOUT` | 镜像拉取失败 / 超时 | 无效，不重试 |
| `ENV_IMAGE_REFERENCE_INVALID` | 镜像引用或镜像身份非法 | 无效，不重试 |
| `ENV_CAPABILITY_UNSUPPORTED` | 环境不支持所需操作 | 无效，不重试 |
| `ENV_SESSION_CLOSED` | 环境会话已经关闭 | 停止使用该会话，完成清理 |
| `ENV_IMAGE_BUILD_FAILED` / `ENV_IMAGE_BUILD_TIMEOUT` | 镜像构建失败 / 超时 | 无效，不重试 |
| `ENV_ARCH_UNSUPPORTED` | 镜像平台、宿主架构或执行格式不兼容 | 无效，不自动换平台 |
| `ENV_DOCKER_DAEMON_UNAVAILABLE` | Docker daemon 不可用 | 停止派发 |
| `ENV_RESOURCE_EXHAUSTED` | 磁盘、内存、PID 等明确的资源不足 | 停止派发 |
| `ENV_RESOURCE_REQUIREMENTS_UNMET` | 任务 CPU 或内存要求超过节点容量 | 无效，不降低任务要求 |
| `ENV_CONTAINER_START_FAILED` | 容器创建或启动失败 | 无效，不重试 |
| `ENV_RUNTIME_ASSET_MISSING` | 框架运行时文件缺失 | 修复打包并重建镜像 |
| `ENV_SERVICE_HEALTHCHECK_FAILED` | 服务健康探针失败 | 无效，不跳过探针 |
| `ENV_CONTAINER_EXITED` / `ENV_CONTAINER_OOM` | 服务提前退出 / Docker 确认 OOM | 无效，检查日志和资源限额 |
| `ENV_RUNTIME_INSTALL_FAILED` | Agent 运行时未准备好或安装失败 | 无效，不重试 |
| `ENV_CPU_BUDGET_FAILED` | 无法应用任务 CPU 预算 | 无效，不重试 |
| `ENV_PREPARED_IMAGE_LOST` | 准备回执对应镜像丢失或改变 | 停止派发 |
| `ENV_PREPARATION_FAILED` / `ENV_PREPARATION_TIMEOUT` | 其他准备失败 / 超时 | 无效，不重试 |
| `SOLVER_AGENT_TIMEOUT` | Agent 解题预算耗尽 | 整题还有时间时默认验证已有产物 |
| `SOLVER_PROCESS_CRASHED` | Agent 进程异常退出 | 无效，不重试；不能只凭 137 断定 OOM |
| `SOLVER_PROTOCOL_INVALID` | Agent 事件流、状态或输出协议非法 | 无效，不重试 |
| `SOLVER_RESULT_INCOMPLETE` | Agent 未完整结束当前轮次 | 无效，只有明确网络故障才补测 |
| `SOLVER_OUTPUT_LIMIT` | 输出被 token 上限截断 | 无效，不补测；按主仓 Harness 保留截断错误 |
| `MODEL_RATE_LIMIT` | 模型服务 429 / 限流 | 明确可恢复时归类 NETWORK_FAILURE；缺少证据不补测 |
| `MODEL_AUTH_FAILED` | 模型服务认证失败或登录过期，包括 `start_profile` 和推荐评测服务的必需请求返回 HTTP 401 或 403 的情况 | 检查服务地址、凭据及访问权限。即使配置了 `run.onError: continue` 也会停止派发 |
| `MODEL_ACCESS_DENIED` | 服务明确拒绝当前账户使用指定模型 | 中止运行 |
| `MODEL_QUOTA_EXHAUSTED` | 模型额度耗尽 | 中止运行 |
| `MODEL_UPSTREAM_TIMEOUT` | 模型服务请求或流式响应超时 | 明确传输超时时归类 NETWORK_FAILURE；普通预算耗尽不补测 |
| `MODEL_UNAVAILABLE` | 模型连接失败、服务 5xx | 明确临时网络故障时归类 NETWORK_FAILURE；缺少证据不补测 |
| `MODEL_CONTEXT_LIMIT` | 模型上下文超限 | 无效，不重试 |
| `MODEL_REQUEST_INVALID` | 模型请求参数或协议非法 | 无效，不重试 |
| `TRANSFER_TIMEOUT` / `TRANSFER_FAILED` | 工作区传输超时 / 失败 | 不自动补测，检查传输和收尾日志 |
| `TRANSFER_AUTH_FAILED` | 传输认证失败 | 中止运行 |
| `TRANSFER_PROTOCOL_INVALID` | 传输消息、回执或身份不符合协议 | 中止运行 |
| `TRANSFER_CONFLICT` | 同一传输标识对应不同内容或上传已结束 | 拒绝冲突，不覆盖已有产物 |
| `TRANSFER_NOT_FOUND` | 传输记录不存在 | 先创建上传再发送文件 |
| `TRANSFER_CHECKSUM_MISMATCH` | 工作区或补丁摘要不匹配 | 拒绝损坏数据，不作为网络故障补测 |
| `TRANSFER_UNSAFE` | 不安全归档或恢复路径 | 无效，不重试 |
| `VERIFY_TIMEOUT` | 验证器超过官方验证预算 | 无明确网络原因时不补测 |
| `VERIFY_EXEC_FAILED` | 验证执行失败或没有评分文件 | 无效，不重试 |
| `VERIFY_RESULT_INVALID` | 评分文件格式非法 | 无效，不伪造 0 分 |
| `ARTIFACT_COLLECTION_INCOMPLETE` | 原生 session、轨迹或产物缺失 | 保留合法评分及不完整证据说明 |
| `RAY_WORKER_LOST` | Ray 执行节点/进程失联 | 先确认退出和回收，失联本身不证明网络故障 |
| `RAY_HEARTBEAT_TIMEOUT` | Ray 心跳或协调执行预算超时 | 先确认退出，未确认时停止派发；不凭超时补测 |
| `RAY_RESULT_UNCOLLECTED` | 执行返回但没有已接受的结果回执 | 核实结果和节点证据，缺少明确网络原因时不补测 |
| `RAY_PROTOCOL_INVALID` | 协议或回执不匹配 | 中止运行 |
| `SCHEDULER_UNAVAILABLE` | 调度服务初始化或通信失败 | 中止运行 |
| `STORE_WRITE_FAILED` | 无法可靠保存结果 | 中止运行 |
| `STORE_RECORD_INVALID` | 记录、文件清单或轨迹不完整或身份不符 | 拒绝损坏记录，中止运行 |
| `STORE_LOCKED` | 存储锁由其他进程持有或所有权改变 | 中止运行，先确认原进程状态 |
| `STORE_CONFLICT` | 同一结果标识已有不同内容 | 保留已有结果，中止运行 |
| `STORE_STATE_INVALID` | 存储未打开或被其他运行使用 | 中止运行，检查生命周期 |
| `STORE_SNAPSHOT_CHANGED` | 报告使用的快照已经变化 | 从当前结果重新生成报告 |
| `REPORT_FAILED` | 报告生成失败 | 保留结果，修正后离线重建 |
| `CLEANUP_TIMEOUT` / `CLEANUP_FAILED` | 资源释放超时 / 失败 | 保留合法评分，停止派发 |
| `RUN_CANCELLED` | 用户或运行控制器取消 | 保留部分结果，停止本次执行 |
| `INTERNAL_ERROR` | 无法识别的组件异常 | 无效，不盲目重试 |

模型 HTTP 状态只在模型/求解边界识别。镜像仓库的 403 不会被解释成模型权限错误。未知外部错误保留原始代码与原因链，确定不了 OOM、网络或模型原因时不伪造具体结论。

插件作者如何抛出结构化错误，见[插件错误处理](../../development/diagnostics.md)。

[返回用户文档](../README.zh-CN.md) · [快速上手](../quick-start.zh-CN.md)
