# 怎样看懂一次评测

> [English](./results.md) | 中文

从命令打印的运行目录打开 `report.md`。想追查某一题、某档并发或某个算子时，先看 `manifest.json`，再看那一次尝试的 `result.json`。**程序跑完了、拿到了有效结果、答对了题，是三个不同的问题。**

## 找到文件

```mermaid
flowchart TD
    R["运行目录"] --> M["manifest.json<br/>选了什么，能否续跑"]
    R --> P["report.md<br/>查看整次评测"]
    M --> D["按协议和任务找到尝试目录"]
    D --> A["result.json<br/>执行情况、结论与清理状态"]
    D --> F["files.json<br/>已收集与缺失的文件"]
```

`manifest.json` 里的 `runId` 标识整次运行，`taskIds` 列出选中的评测对象。每个对象有自己的 `taskId`，每次尝试有自己的 `attemptId`。同一题被补测时会新增尝试。题内多个步骤仍属于同一次尝试。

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
  metrics.json                 或 metrics/index.json 和分类文件
  <protocol.root>/<目录名>/attempts/<attemptId>/
    result.json
    files.json
```

- 有 `manifest.resultLayout` 时，用 `resultLayout.directories[taskId]` 找目录名。例如并发 8 可能是 `c8`。从 `metrics/index.json` 的 `files` 查每类指标的状态和相对路径。`path: null` 表示没有该指标文件。
- 其他运行使用任务 ID 的 SHA-256 摘要作为目录名，汇总指标在 `metrics.json`。程序可直接调用 `resultDirectory(manifest, record.key)` 得到相对于运行目录的尝试路径。
- `files.json` 记录文件、校验值和缺失项。`config.yaml` 是本次运行保存的脱敏配置。要修改实验，请改启动时用的原始 YAML。

## 判断一次尝试

按这个顺序读 `result.json`，先用 `key.taskId` 和 `key.attemptId` 确认对象。

1. **执行到哪一步？** `executionStatus` 为 `completed`、`failed`、`timed-out` 或 `cancelled`。遇到异常，查 `errors` 中的 `phase`、`code` 和 `message`。`warnings` 记录提醒。
2. **结果能用吗？** `assessment.status` 为 `valid` 时有有效结论。`invalid` 表示结果无效，`unavailable` 表示没有可用结论，两者都要看 `assessment.reason`。统计完成的评测要求结论有效，且执行状态为 `completed` 或 `timed-out`。
3. **结论是什么？** 只读取实际存在的 `assessment.passed` 和 `assessment.score`。答错可以是有效的零分。连续评分可能只有分数。一次有效的服务压测可以两项都没有，此时看吞吐和延迟。
4. **证据齐吗？** `cleanupStatus` 表示环境是否确认清理，`collection.trajectory` 和 `collection.artifacts` 分别表示轨迹和产物的收集情况。`accounting` 若存在，先看 `complete`。未知用量按未知处理。

| `collection.artifacts` | 保存情况 |
| --- | --- |
| `not-produced` | 没有保存产物，也没有发现缺失项 |
| `complete` | 已保存产物，没有发现缺失项 |
| `partial` | 保存了部分产物，仍有缺失项 |
| `missing` | 有缺失项，没有保存任何产物 |

报告把 `partial` 和 `missing` 都计入“产物不完整”。例如，Harbor 任务超时或取消后，若归档导出失败，可在 `files.json` 的 `missing` 中查找 `artifacts/artifacts.tar`。多步骤任务按 `steps/<步骤名>/artifacts/artifacts.tar` 分别核对。归档完整只表示文件保存情况，答案是否正确要看评测结论。

使用 `evaluation.collect: all` 时，先看整档的 `assessment.status`，再到 `result.payload.steps` 查看每轮的测量数据、结论和错误。例如正式轮测量成功、下载必需文件失败时，诊断轮会跳过，整档的 `executionStatus` 为 `failed`，`assessment.status` 为 `invalid`。此时正式轮自己的 `verdict` 仍可查看，整体 `result.payload.verdict` 为 `null`。

Harness 在作答时耗尽整题时限 `run.timeoutSeconds`，整题计有效零分，`result.payload.solve` 和 `result.payload.verdict` 均为 `null`。多步骤任务可在 `result.payload.steps` 查看已执行的步骤，在被打断的那一步查找 `SOLVER_AGENT_TIMEOUT`。每一步的单独记录位于 `steps/<步骤名>/result.json`。只耗尽求解阶段时限且整题还有时间时，仍按 `evaluation.scoreAfterSolveTimeout` 决定是否继续验证。

开启 `evaluation.includeTaskAnswer` 后，`result.payload.task` 保存当前步骤的题面，以及题库允许公开的参考答案。输入附件信息单独保存在 `result.payload.inputAttachments`，不受这个开关影响。

Harness 在整题超时或取消后会读取已保存的轨迹。例如，轨迹里已经记录 12 个输入 token、20 个输出 token 和 0.01 美元，结果就保留这些数值，并将 `accounting.complete` 设为 `false`。这些值可以用来核对已发生的消耗，最终账单仍要以服务方的记录为准。此时能否计分要另看 `assessment`。

例如，下面是一次作答记录的节选。

```json
{
  "schemaVersion": 2,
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

当前 `manifest.json` 和 `result.json` 的 `schemaVersion` 均为 `2`。上表三种 `result.version` 均为 `1`，它们和协议版本分别记录。旧格式请用生成它的版本查阅。要在当前版本重新评测，请新建运行。

[日常操作](../usage.zh-CN.md) · [评分口径](scoring.zh-CN.md) · [错误码](errors.zh-CN.md) · [命令行](cli.zh-CN.md)
