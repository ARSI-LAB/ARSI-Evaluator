# Tracer

运行实验时加上 `--tracer`，即可在浏览器中跟踪模型调用和工具执行过程，并查看每次尝试（Attempt）的指标和反馈。

> [English](./tracer.md) | 中文

[使用指南](README.zh-CN.md) · [Tracer 命令参考](reference/cli.zh-CN.md#tracer)

## 查看评测过程

Tracer 随 ARSI-Evaluator 发布，将每次 Attempt 的评测证据同步到 Collector。Collector 作为 Node.js 进程运行，使用 SQLite 保存数据。评测结果以配置的 Store 为准。Collector 连接或推送失败时，评测会记录告警并继续运行。

在仓库根目录按 [GSM8K 快速开始](quick-start.zh-CN.md#3-设置模型变量)设置模型变量，然后执行：

```bash
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml --tracer
```

Tracer 默认按需启动本地 Collector，或复用使用同一数据库的健康实例。在运行 Collector 的机器上，将 `http://127.0.0.1:8787` 粘贴到浏览器地址栏。在 **Trajectory** 查看模型调用和工具事件，在 **Metrics** 查看性能指标，在 **Feedback** 查看规则反馈和已配置的 LLM 分析。反馈也可以导出给 RSI。

在 `--tracer` 后传入 URL 可以为本次运行指定 Collector 地址。单独启动、查看状态、读取日志和停止 Collector 的命令见 [CLI 参考](reference/cli.zh-CN.md#tracer)。

### 分析轨迹

同一次运行中，一个 `unitId` 可以对应多个 Attempt。用 `attemptId` 找到该次尝试的 `result.json`。Tracer 从 `assessment` 读取有效结论，未测量的通过状态或分数会留空。若只有耗时或吞吐，先查[测量结果和文件](reference/results.zh-CN.md)。

运行中，Tracer 跟踪协议声明的实时轨迹。导入结果目录时，它按 `files.json` 中的用途和格式读取 ATIF-v1.7 轨迹、会话关联和 AgentX 摘要。多步任务优先使用合并轨迹。工具调用见 `steps[].tool_calls`，结果在同一步的 `observation.results`。推理阶段的轨迹可以位于 `performance/driver/trajectory.json`。

Hermes 和接入 Evaluator 中间件的 DeepAgents 图会在每个 Attempt 执行期间更新轨迹。工具调用可先出现在 **Trajectory** 中，返回后补上结果。工具开始和返回时间均由运行时提供时，瀑布图使用实测区间。其余记录沿用原有的步骤时间展示。未接入中间件的 DeepAgents 图在运行结束后从图的最终消息生成轨迹。

**Feedback** 展示规则诊断和改进建议。LLM 分析指出具体步骤时，点击 **Locate step** 可跳到轨迹瀑布图中的对应位置。

![Tracer Feedback 页面展示改进建议、规则诊断，以及可跳转到失败工具调用的 LLM 分析结果](imgs/tracer-trajectory-analysis.png)

### 比较两轮实验

在 **Feedback** 中打开本轮运行，选择 **关联父轮次**，选中要比较的上轮运行并确认。页面会列出记录到的配置变化。例如，同一模型从 MiniMax Code 切换到 OpenCode 时，可以看到 Harness 的名称变化。评测协议或评测范围变了，结论会显示为待定。配置指纹有差异而摘要无法定位时，请对照两轮实际使用的配置。

比较时，先看**判分覆盖率**，也就是本轮有多少题能判定对错。再看**整体成功率**，也就是这些题中有多少通过。最后看**共同判分题成功率**，它只比较两轮都能判定对错的同一批题。

假设上轮答对了 40 道题中的 20 道。本轮这 20 道仍然答对，另外 20 道验证超时。

| 指标 | 上轮 | 本轮 |
| --- | --- | --- |
| 判分覆盖率 | 40/40（100%） | 20/40（50%） |
| 整体成功率 | 20/40（50%） | 20/20（100%） |
| 共同判分题成功率 | 20/20（100%） | 20/20（100%） |

这 20 道共同判分的题都没变，结论为**待定**。请检查验证超时的原因，补齐缺少的判分再比较。即使两轮判分覆盖率相同，也可能有不同的题目缺少判分。

Tracer 只在两轮判了对错的题目完全相同、至少有 20 道题、成功率相差至少 2 个百分点且差值的 95% 置信区间不包含零时，才会把整体成功率变化标为显著。逐题由错变对、由对变错会单独列出。

任务摘要里的执行异常和答题失败可能重叠。求解超时且判为未通过时，既记一次异常，也计入成功率的分母。验证超时且无法判分时，只记异常。只有分数、没有对错判定的题仍可参与平均分计算。

## Collector 配置

在启动评测或 Collector 的终端中设置这些环境变量。默认数据路径位于当前工作目录下。修改数据库路径后，评测和 Collector 管理命令需使用同一个路径。

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `TRACER_URL` | `http://127.0.0.1:8787` | Collector 地址。`run --tracer` 或 `tracer serve --url` 显式传入的地址优先。 |
| `TRACER_DB` | `.cache/tracer/trace.db` | 使用新 SQLite 文件或 `user_version = 2` 的已有数据库。旧库保留给原 Tracer 读取。 |
| `TRACER_SPOOL` | `.cache/tracer/spool` | 暂存待发送的 Attempt 数据。 |
| `TRACER_LOG` | 数据库同级的 `collector.log` | 指定通过 `arsi-evaluator tracer serve` 启动的 Collector 日志路径。`run --tracer` 自动启动时，日志写在数据库同级目录。 |
| `TRACER_COLLECTOR` | 随包发布的 Collector 入口 | 指定其他 Collector 入口路径。 |
| `TRACER_TOKEN` | 未设置 | Collector 写入接口使用的可选 Bearer token。 |

Collector 在启动时继承环境变量。修改配置后，先使用当前数据库配置停止旧进程，再用新配置启动。CLI 将进程信息记录在数据库同级的 `tracer.pid` 中。

## 可选的 LLM 反馈

Collector 默认提供规则反馈。启用 LLM 分析需要一个兼容 OpenAI Chat Completions 的端点和模型。在启动 Collector 的终端中设置以下变量：

| 环境变量 | 回退值或默认值 |
| --- | --- |
| `TRACER_LLM_BASE_URL` | `MODEL_ENDPOINT` |
| `TRACER_LLM_MODEL` | `MODEL_NAME` |
| `TRACER_LLM_API_KEY` | `MODEL_API_KEY` |
| `TRACER_LLM_TIMEOUT` | 120 秒 |
| `TRACER_LLM_MAX_TOKENS` | 8000 |

如果要用单独的模型生成反馈，可在 Bash 中设置变量并启动 Collector：

```bash
export TRACER_LLM_BASE_URL="https://your-model-service.example/v1"
export TRACER_LLM_MODEL="your-model-id"
read -rsp 'Tracer LLM API key: ' TRACER_LLM_API_KEY
printf '\n'
export TRACER_LLM_API_KEY
arsi-evaluator tracer serve
```

如果 Collector 已在运行，先停止再用新变量启动。应用回退值后仍缺少端点或模型时，Feedback 页会显示 LLM 分析未配置。

## 排查问题

- 用 `arsi-evaluator tracer status` 检查地址、数据库路径和健康状态。如果 Collector 使用的数据库与评测配置不一致，可将 `TRACER_DB` 设为同一路径，或先停止旧 Collector 再在该地址启动新实例。
- 用 `arsi-evaluator tracer logs --lines 50` 查看启动错误。如果源码安装找不到 Collector 入口，执行 `pnpm build` 后重试。

[产物规范](reference/artifacts.zh-CN.md)

## 最终轨迹和预算变化

运行时的轨迹用于查看进度。一次执行提交后，Tracer 从正式文件清单读取最终 ATIF 主轨迹并补送，Collector 按修订号去重。多步骤评测优先使用合并轨迹。

对比 Harness 实验时，查看 `configSummary.evaluation` 中的 `solveTimeoutSeconds`、`verifyTimeoutSeconds` 和 `scoreAfterSolveTimeout`。空值表示没有显式覆盖。预算或超时判分规则变化时，对比说明会列出前后值。建议固定这些条件后再判断能力变化。
