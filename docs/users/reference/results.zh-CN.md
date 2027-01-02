# 怎样看懂一次评测

> [English](./results.md) | 中文

从命令打印的运行目录打开 `report.md`。想追查某一题、某档并发或某个算子时，先看 `manifest.json`，再看那一次尝试的 `result.json`。**程序跑完了、拿到了有效结果、答对了题，是三个不同的问题。**

| 你看到的情况 | 下一步 |
| --- | --- |
| 零分或没有分数 | [核对一次尝试](#判断一次尝试)，先查 `assessment.status`，再读得分和错误 |
| 用量和轨迹合计不同 | [核对 Token](#harness-的-token-统计)，区分最终结果、重试和能归属到步骤的请求 |
| 报告缺失或运行中断 | [重建或续跑](#重建报告或继续运行)，先确认是否需要重新执行 |

## 找到文件

```mermaid
flowchart TD
    R["运行目录"] --> M["manifest.json<br/>选了什么，能否续跑"]
    R --> P["report.md<br/>查看整次评测"]
    M --> J["results.jsonl"]
    R --> I["metrics/index.json"]
    M --> D["按协议和任务找到尝试目录"]
    D --> A["result.json<br/>执行情况、结论与清理状态"]
    D --> F["files.json<br/>已收集与缺失的文件"]
```

`manifest.json` 的 `runId` 标识整次运行，`units` 按顺序列出所选对象。每个对象用 `id` 对应结果里的 `unitId`。每次补测新增一个 `attemptId`，题内多步仍属于同一次尝试。

| `protocol.name` | `protocol.root` | `result.schema` | 在 `result.payload` 中看什么 |
| --- | --- | --- | --- |
| `harness` | `tasks` | `harness.result` | `solve` 是作答，`verdict` 是判定，有多步任务时还可看 `steps` |
| `infer-engine` | `measurements` | `inference.measurement` | `measurement` 是测量记录，`verdict` 是对测量的检查，可能还有 `steps` |
| `operator` | `kernels` | `operator.evaluation` | `details` 记录算子检查和测量细节 |

使用内置本地存储时，目录大致如下。只有产生相应数据时才会看到对应文件。

```text
<run-dir>/
  manifest.json
  config.yaml
  report.md
  results.jsonl
  publication.json
  metrics/index.json
  metrics/<category>/<group>.json
  <protocol.root>/<目录名>/attempts/<attemptId>/
    allocation.json
    result.json
    files.json
```

- `results.jsonl` 中每个单元一行。`attemptCount` 记录尝试次数，`attemptId` 和 `path` 指向选中的尝试。尚未选中记录时，两者为 `null`，执行状态为 `pending`。
- 查完整历史时，在 `manifest.json` 的 `units` 中找到 `id` 等于目标 `unitId` 的条目。用它的 `directory` 和清单中的 `protocol.root`，从运行目录打开 `<protocol.root>/<directory>/attempts/`。
  每个尝试目录下的 `result.json` 保存该次记录。只看到分配信息时，不能推断已经判分或消耗为零。
- 已选尝试的发布索引行可包含 `evidenceSha256`。它取已校验的 `result.json` 和 `files.json` 组成 `{record, files}`，计算规范化 JSON 的 SHA-256。单个文件的摘要另见文件清单。旧索引可能没有该字段。如需续跑[补丁复测](../benchmarks/swebench-pro.zh-CN.md)，请保留原发布目录。
- 通过 `metrics/index.json` 的 `files` 查状态和相对路径，读取分类文件中的 `data`。`path: null` 表示没有对应文件。
- `files.json` 记录文件、校验值和缺失项。`config.yaml` 是本次运行保存的脱敏配置。要修改实验，请改启动时用的原始 YAML。

[SWE-bench Pro Public V2](../benchmarks/swebench-pro.zh-CN.md) 以干净容器的复测成绩为准。`metrics/quality/patch-score.json` 同时列出初测、复测、无判分数量和待执行题数。

## 判断一次尝试

按这个顺序读 `result.json`，先用 `key.unitId` 和 `key.attemptId` 确认对象。

1. **执行到哪一步？** `executionStatus` 为 `completed`、`failed`、`timed-out` 或 `cancelled`。遇到异常，查 `errors` 中的 `phase`、`code` 和 `message`。`warnings` 记录提醒。
2. **结果能用吗？** `assessment.status` 为 `valid` 时有有效结论。`invalid` 表示结果无效，`unavailable` 表示没有可用结论，两者都要看 `assessment.reason`。统计完成的评测要求结论有效，且执行状态为 `completed` 或 `timed-out`。
3. **结论是什么？** 只读取实际存在的 `assessment.passed` 和 `assessment.score`。答错可以是有效的零分。连续评分可能只有分数。一次有效的服务压测可以两项都没有，此时看吞吐和延迟。
4. **证据齐吗？** 先看 `collection.status`，再遍历 `collection.groups`。Harness 可登记 `execution-trace` 和 `work-products`。未登记的分组可以不存在。`cleanupStatus` 只表示资源是否确认清理。`accounting` 若存在，先看 `complete`，未知用量按未知处理。

| `collection.status` | 保存情况 |
| --- | --- |
| `not-produced` | 没有保存产物，也没有发现缺失项 |
| `complete` | 已保存产物，没有发现缺失项 |
| `partial` | 保存了部分产物，仍有缺失项 |
| `missing` | 有缺失项，没有保存任何产物 |

报告把 `partial` 和 `missing` 都计入“产物不完整”。例如，Harbor 任务超时或取消后，若归档导出失败，可在 `files.json` 的 `missing` 中查找 `artifacts/artifacts.tar`。多步骤任务按 `steps/<步骤名>/artifacts/artifacts.tar` 分别核对。归档完整只表示文件保存情况，答案是否正确要看评测结论。

使用 `evaluation.collect: all` 时，先看整档的 `assessment.status`，再到 `result.payload.steps` 查看每轮的测量数据、结论和错误。例如正式轮测量成功、下载必需文件失败时，诊断轮会跳过，整档的 `executionStatus` 为 `failed`，`assessment.status` 为 `invalid`。此时正式轮自己的 `verdict` 仍可查看，整体 `result.payload.verdict` 为 `null`。

Harness 在作答时耗尽整题时限 `run.timeoutSeconds`，整题计有效零分，`result.payload.solve` 和 `result.payload.verdict` 均为 `null`。多步骤任务可在 `result.payload.steps` 查看已执行的步骤，在被打断的那一步查找 `SOLVER_AGENT_TIMEOUT`。每一步的单独记录位于 `steps/<步骤名>/result.json`。只耗尽求解阶段时限且整题还有时间时，仍按 `evaluation.scoreAfterSolveTimeout` 决定是否继续验证。

开启 `evaluation.includeTaskAnswer` 后，`result.payload.task` 保存当前步骤的题面，以及题库允许公开的参考答案。输入附件信息单独保存在 `result.payload.inputAttachments`，不受这个开关影响。

### Harness 的 Token 统计

一次求解的统计范围包括主 Agent、并行或嵌套的子 Agent，以及运行时发起并返回用量的重试、上下文压缩等模型请求。Verifier 和 LLM Judge 的消耗不并入求解。一次模型请求只统计一次。流式响应中的反复上报、父会话的工具结果和原生累计快照不会再次累加。OpenAI 的缓存输入和推理输出已包含在对应字段中。Anthropic 的输入另含缓存读取和写入。

| 要核对的内容 | 查看位置 |
| --- | --- |
| 当前选中结果的 Token | 报告的「最终结果」和 `metrics/efficiency/tokens.json` |
| 包含历史重试的消耗 | 报告的「运行累计」和指标 `attempt-accounting` |
| 单次求解的数据来源 | `result.payload.solve.observations.tokenAccounting`（可用时） |
| 单次尝试是否完整 | `accounting.complete` 和各项 `accounting.observations[].complete` |

`covered` 是有数值的记录数。`partialAttempts` 表示其中核算不完整的记录数。例如 10 题都返回总量，其中 2 题有请求未上报用量，覆盖数为 10，不完整数为 2。报告保留已知数值。未知数值为 `null`，不能当作零。旧结果不会凭空补齐缺失的子会话。

#### 最终结果和运行累计

报告将选中题目的最终结果和全部尝试并列展示。前者每题最多取一条记录，后者还包括历史尝试。一次尝试内部的 SDK 重试已计入该次求解。查看 `metrics/efficiency/tokens.json` 的 `data` 和 `metrics/execution/accounting.json` 的 `data.usage` 可获得两列数字。

| `result.payload.solve.usage` 字段 | 含义 |
| --- | --- |
| `inputTokens`、`outputTokens`、`totalTokens` | 包含缓存的输入、包含推理的输出、输入与输出之和。仅有总数时，输入与输出保留未知。 |
| `cacheReadTokens`、`cacheWriteTokens` | 输入中从缓存读取和写入缓存的部分。写入已包含在未命中缓存的输入中。 |
| `reasoningTokens` | 输出中用于推理的部分。以上细分项均不再累加到总量。 |
| `costUsd` | 有明确美元费用依据时记录。不根据模型名猜测价格。 |
| `modelUsage` | 以已知模型标识为键保存用量。未提供模型的请求仍计入整体，模型明细合计可能偏低。 |

原始记录中缺失或为 `null` 的细分项表示未知，明确上报的零会保留。同次求解的部分请求缺少某项明细时，不能将其余请求的该项小计当作求解合计。跨题汇总保留已知值，括号标记有明细的记录数和对应的基础记录数。报告用 `—` 表示未知。

报告按题统计 Agent 解题超时，单题多次超时只记一次。其中超时后完成评分的题按实际判分计入答对或答错，不能再把超时数加到题数上。执行概览中因超时终止的尝试单独统计。关闭 `evaluation.scoreAfterSolveTimeout` 时，超时计有效零分，未执行验证。

JiuwenSwarm 执行失败、达到原生时限或触发评测器外层超时时，可对照 `result.payload.solve.usage`、ATIF 的 `final_metrics` 与 `agent/session.jsonl` 末尾的汇总。评测器保留已经校验的事件和已知用量，包括网关提供的模型明细。中断的求解标为不完整，不提供候选答案。终帧 `result.output` 已包含的历史正文不会作为工具调用后的新回复重复写入。

缺少网关汇总时，评测器会检查数字检查点和原生用量。仅凭数字检查点无法恢复模型名称。即使工作区已完成评分，中断尝试的用量仍标为不完整。若进程在证据保存前被强制终止，可查看顶层 `accounting` 中恢复的计数。

- 两列中的 `unattributedTokens` 均为已知总量减去各模型已知总量之和。有差额时报告单列“未归属”。总量未知时该字段为 `null`。未返回用量的请求不会被估算进差额。
- `uncachedInputTokens` 为输入减去缓存读取量。`cacheHitRate` 为缓存读取量之和除以输入量之和。只有两者覆盖相同记录时才计算，输入合计为零时命中率未知。
- `tokenAccountingCompleteness` 的分子为输入、输出和总量全部完整的记录数。最终结果的分母是选中题数，运行累计的分母是全部尝试数，包括未收集到结果的尝试。可选字段缺失不影响该比例。例如 50 次尝试有 49 次基础计数完整，运行累计完整率为 98%。

**优先使用哪份统计？** 本地网关观察到的每次请求都有最终计数时，以网关合计为准。有请求缺少用量时，比较网关已知总量和原生总量，保留较大的一份及其明细，标记统计不完整。例如，网关只观察到 120 个 Token，原生会话记录 150 个，最终保留 150 个，两份用量不相加。没有经过网关的 Solver 可提供原生证据。所选来源未提供的明细保持未知。

Choice Logprobs 分别统计每次返回用量的 HTTP 请求，只有成功回答对应的请求计入 ATIF 回答步骤。Pi 按响应 ID 去重，忽略无法确认的推理用量占位零值。仅部分步骤有价格时，不据此推算整次求解费用。`incompleteRecords` 包含未收集的结果。已选题但没有任何计数时，完整率为 0%，Token 总量未知。

配置模型服务时，内置 CLI 和 Pi 可按经过评测代理的请求核算。Hermes 的自定义 Chat Completions 模型和 JiuwenSwarm 的 OpenAI 路径也使用该代理。DeepAgents 默认 Graph 的主 Agent 和子 Agent 共用评测代理。即使 LangChain 只记录一次模型调用，代理也会分别统计 SDK 重试中每次返回用量的请求。代理与 LangChain 回调的统计只取一份。自行绑定模型的自定义 Graph 依赖回调覆盖范围。DSH 对显式配置且不带查询参数和片段的 Chat Completions、Responses 和 Messages 端点使用评测代理。原生服务商路径沿用 DSH 模型流事件，这类事件可能缺少推理用量、值为零的缓存计数或模型名称。Claude Code 可回退到按模型累计的 `modelUsage`。代理无法观察绕过配置端点的扩展、独立凭据或订阅客户端的请求。无完整计数时应核对原生用量和服务方记录。Dify 和自定义 Solver 的统计取决于外部运行时提供的证据。

对于 OpenAI 兼容的 Chat Completions 和 Responses，同一响应有明确的总量和其中一项基础计数时，网关可用非负整数差值恢复另一项。仅有总量、缺少整个用量对象或响应未结束时，不填零或猜测缺失值。Anthropic 单独上报的缓存不套用此差值规则。JiuwenSwarm 还在原生会话和 ATIF 的原生收尾事件中记录可用的 `tokenAccounting`，以区分求解结束和用量收集完整。

Hermes 还会核对原生 API 调用数。若原生记录显示的调用多于网关观察到的请求，覆盖状态为不完整。原生回退时，`cache_read_tokens` 已包含在输入中，只有可核对的辅助用量才计入整轮合计。Claude Code 将 `costBasis` 标为 `unknown` 时，即使返回美元估值，也不采用该模型的累计费用。

模型代理在发送请求时登记，正常退出最多等待 5 秒。Qwen Code 等 ACP 客户端给出最终答复后，已发出的辅助请求仍可能返回用量。网关在收尾窗口内继续读取，既不重发请求，也不延长用户设置的求解时限。失败响应带有有效用量时也会计入，随后成功的重试单独计算。明确拒绝且未返回用量的请求可排除。网关超时等无法确认消耗的情况会标记为不完整。Chat Completions 或 Messages 断流前若只收到中间计数，报告保留已知值，`provisional` 表示这类请求数。多步骤中任一步缺少 Token 用量，汇总也会标记为不完整。自定义程序可以[通过 JSON 返回包含子调用的合计](../solvers.zh-CN.md)。

JiuwenSwarm 0.2.11 的原生终态用量可能只覆盖主会话。网关按请求统计，包括子 Agent、模型能力探测和后台建议。CLI 断开后，网关会在剩余求解预算内等待已发出的非流式响应，最多 30 秒。响应完成即结束等待，不重发请求。超过时限仍缺少用量时标记不完整。ATIF 步骤仅展示能明确归属的模型调用，步骤之和可能小于最终用量。

超时或取消后，Harness 会从 `agent/model-usage.json` 或已保存的轨迹中恢复一份已知用量，即使继续对工作区评分也会恢复。例如，已记录 12 个输入 Token、20 个输出 Token 和 0.01 美元时，报告保留这些数值并将 `accounting.complete` 设为 `false`。评测进程退出后才由服务端生成的用量可能无法恢复，实际费用请核对服务商记录。评分结果另见 `assessment`。

CLI 未交付最终回答时，如果能在封存轨迹前读到有效计数，`final_metrics` 会保留同一份用量并标记 `extra.recovered: true`。仅有数字检查点时不推断模型归属。此标记不改变失败状态，不能把该合计再加到 `accounting`。

#### 查看单次模型调用的用量

在 `agent/trajectory.json` 中查看 `source: "agent"` 的步骤。`steps[].metrics.prompt_tokens` 是包含缓存的输入量，`completion_tokens` 是输出量，`cached_tokens` 是可确认的缓存读取量，已包含在输入中。步骤还可记录 `cache_write_tokens` 和 `reasoning_tokens`。缺少字段表示无法确认该值或归属。同一响应的多次快照按字段保留最新有效值。并行工具调用和历史回放不会重复记账。

`final_metrics.total_cached_tokens` 优先使用整次求解的缓存读取量，包含未展开的子调用。缺少整次求解的缓存计数时，回退到逐步去重后的已知部分。缓存读取量不再加到输入或总量中。

| 用量证据 | 逐步记录方式 |
| --- | --- |
| Pi、SimpleAgent、Claude Code、CodeBuddy、Hermes 的单条助手消息 | 使用消息自带的用量。同一消息 ID 的多次快照只保留一份计数。Claude Code 使用评测代理时，按消息 ID 匹配供应商最终用量。CodeBuddy 未上报缓存写入时，忽略其占位零值。 |
| DSH、DeepAgents、Qwen Code、JiuwenSwarm | 使用能唯一对应一个步骤的模型调用或实时消息。交错调用无法区分时省略用量。DSH 多模态轨迹仅在末条助手消息与最终回答一致时关联该消息用量。 |
| Choice Logprobs | 将单次请求的用量记在对应的答案步骤。 |
| ZCode | 仅当同一会话和轮次的请求起止、流边界及助手消息能唯一匹配时写入用量。重复摘要不再累计。工具报错也会结束对应调用。 |
| Codex、TRAE、MiniMax Code、OpenCode、Kimi Code、Custom、Dify | 仅有轮次、会话、工作流或程序合计时，不给最终回答分配用量。单独提供的消息用量可随对应消息记录。 |

整次求解仍以 `final_metrics` 和尝试的 `accounting` 为准。未单独展开的子调用、重试和上下文压缩可能只出现在汇总中。例如主轨迹两步各用 110 和 330 Token，子调用另用 220 Token，则步骤合计为 440，求解合计为 660。不要把两种合计相加。

例如，下面是一次作答记录的节选。

```json
{
  "schemaVersion": 4,
  "executionStatus": "completed",
  "assessment": { "status": "valid", "passed": false, "score": 0 }
}
```

这道题已经正常判完，答案没有通过。还有一种特殊情况，智能体耗尽答题时间且没有判题结果时，`SOLVER_AGENT_TIMEOUT` 可以产生有效零分。环境准备超时、验证器没有产出结论等故障要按错误记录排查，不能直接记作答错。若任务的验证脚本可能在失败时也写出零分，请同时查看测试日志和原始评分文件。

`result` 可能缺失，作答、测量或判定也可能为空。写程序读取结果时，先检查格式与版本，再按场景用 `harnessResult(record)`、`inferenceResult(record)` 或 `operatorResult(record)` 读取细节。汇总时按选中的尝试计算，避免把多次尝试当成多道题。

## 重建报告或继续运行

```bash
arsi-evaluator report <run-dir>
```

`report` 读取已保存的记录和报告所需的插件，不调用模型。它不会补回缺失的测量。要继续执行，先看 `manifest.json` 的 `protocol.recovery`。

- `resume` 允许用原始实验配置执行 `arsi-evaluator run <experiment.yaml> --resume <run-id>`，并检查配置、来源和版本是否匹配。仅符合条件的失败可[单独补测](../network-retry.zh-CN.md)。
- `single-run` 对应绑定服务的整次压测。要再测一次，请启动新运行，各档数据保留在各自的运行中。

清单和尝试结果使用版本 4。Harness 和推理的领域结果版本为 1，算子为 2。旧数据请用生成它的版本查看。

[日常操作](../usage.zh-CN.md) · [评分口径](scoring.zh-CN.md) · [错误码](errors.zh-CN.md) · [命令行](cli.zh-CN.md)

[产物规范](artifacts.zh-CN.md)
