# 评测产物规范

[English](artifacts.md) · [结果字段与判分](results.zh-CN.md)

拿到运行目录，先读 `publication.json`。确认 `complete` 为真、文件摘要与清单一致，再按需要查询。看整体表现用 `report.md`，逐个分析用 `results.jsonl`，读取数值用 `metrics/index.json`。只看成功率会漏掉判分缺失，比较两个版本时应按 `unitId` 对齐，并核对双方的有效样本。

## 目录与身份

```mermaid
flowchart TD
    M["manifest.json · 运行与有序对象清单"] --> A["每个对象的 attempts/"]
    A --> R["allocation.json · 分配顺序"]
    A --> E["result.json · 执行与判定"]
    A --> F["files.json · 证据用途及校验值"]
    R --> S["选择当前尝试"]
    E --> S
    S --> J["results.jsonl · 每个对象一行"]
    S --> I["metrics/index.json · 分类指标"]
    S --> P["report.md · 整体和可选的对象报告"]
    J --> V["publication.json · 版本与摘要"]
    I --> V
    P --> V
```

一次运行对应一个 `runId`。脱敏后的配置在 `config.yaml`。清单按选中顺序保存 `units[].id`、公开维度 `dimensions` 和目录名 `directory`。一次执行由 `runId + unitId + attemptId` 唯一标识，路径是 `<protocol.root>/<directory>/attempts/<attemptId>/`。可通过包根导出的 `unitDirectory(manifest, unitId)` 和 `resultDirectory(manifest, key)` 定位。目录名仅供查找，跨实验关联请用对象 ID 和来源版本。

| 领域 | 示例目录 | 尝试内常用文件 |
| --- | --- | --- |
| Harness | `tasks/build-pov-ray/` | `agent/trajectory.json`、`agent/session.jsonl`、`agent/model-usage.json`、`verifier/`、`steps/` 和按需导出的 `artifacts/artifacts.tar` |
| 推理引擎 | `measurements/c8/` | 正式测试放在 `performance/`，诊断放在 `profiling/`，阶段内的 `driver/` 保存轨迹，`outputs/` 保留工具数据 |
| 算子 | `kernels/add-relu/` | `candidate/identity.json`、`correctness/result.json`、`performance/result.json` 和 `profiling/{summary.json,raw.json,raw/}` |

协议通过 `evidenceName` 声明可以公开的名称。框架处理危险字符、长度、保留名及大小写冲突。需要区分时追加 ID 的 SHA-256 前 12 位，必要时延长。未声明名称时使用完整摘要。目录名和维度不得包含答案、密钥、私有路径或未授权的记录。各节点复用协调端的清单。

对输出 JSONL 的 CLI，`agent/session.jsonl` 保留脱敏后的原生事件顺序。`agent/trajectory.json` 中的 ATIF 步骤按对话和工具调用组织。Claude Code 的思考进度、Kimi Code 的工具进度和 MiniMax Code 的流式片段不会逐条生成独立步骤。需要检查每次增量时读取原生会话，不能用 ATIF 步数推算模型请求数。

轨迹中相邻步骤的时间戳倒退时，Harness 记录 `TRAJECTORY_TIMESTAMP_REGRESSION` 警告。按 `step_id` 顺序回放，原始时间戳保持不变。UTC 起止时间差与记录耗时明显不符时，Markdown 报告会同时列出两者。分析耗时请使用记录的时长。

## 当前结果与原始证据

清单和尝试结果的 `schemaVersion` 为 4，内置布局版本为 2。领域内容单独记录 `result.schema` 和 `result.version`。Harness 和推理版本为 1，算子版本为 2。旧格式请用原版本打开。

- `allocation.json` 记录分配顺序。框架按有效完成情况和分配顺序选择当前记录。不要按目录名或修改时间选择。
- `result.json` 分开保存执行状态、判分、清理、采集和错误。按领域读取 `result.payload`。有效的零分、有效但没有二元判分的测量、无法判分的错误是三种不同情况。
- `files.json` 版本为 3。`files[]` 保存相对尝试目录的路径、大小和 SHA-256。按 `kind`、`format`、`stage` 查找证据。标准轨迹用 `trajectory` 和 `atif`，`sessionPath` 指向原始会话。优先用 `primary` 标明的合并轨迹。`missing[]` 保留原因及已登记的要求。超时或取消不撤销要求。
- `results.jsonl` 每行格式版本为 2，按清单顺序保存 `unitId`、`dimensions`、`attemptId`、`attemptCount`、`executionStatus`、`assessment`、`durationMs`、`collection`、`errorCodes` 和相对运行目录的 `path`。没有已提交结果时状态为 `pending`，尝试 ID 与路径为空。远端回传状态见可选的 `remoteStatus`。索引在收尾和离线重建时生成，执行中请看进度事件。

### 请求观测

每次尝试至多一份请求摘要。先读 `files.json` 的可选字段 `inlineObservations`。缺少该字段时，按 `kind=runtime-observations`、`format=jsonl`、`required=false` 查找独立文件。两者互斥。旧版独立文件可继续导入。使用新版 Collector 读取内联摘要。

本地 Store 只在原始 JSONL 和序列化后的整个清单都不超过 4 KiB，且编码后数据不超过 2,048 个字符时考虑内联。`format=jsonl+deflate-raw+base64` 表示将 JSONL 做原始 DEFLATE 压缩后编码。对 `data` 做 Base64 解码后，按压缩字节核对 `size` 和 `sha256`，解压上限为 4 KiB。SDK 可用 `parseObservations(inlineObservationText(entry), key)` 校验并读取。大摘要和未开启该能力的 Store 沿用独立文件。

两种载体使用相同的 JSONL。首行包含 `schemaVersion=1`、`key`（Run、Unit、Attempt）、省略的请求数 `dropped` 和去掉间隔直方图的请求数 `reduced`。其后每行对应一个请求 ID 的最后状态。只有首事件、耗时、状态、计数和可得的用量，不复制请求或响应正文。

`source` 标明采集方式。`pi` 对应“SDK 层采集”，`relay` 对应“HTTP 层采集”。`startedAt` 是 Unix 毫秒，耗时在采集进程用单调时钟计算。流模式 `events` 支持完整事件统计，`prefix` 只观察响应前缀，`none` 表示非流式，`unknown` 表示尚未确认。缺失字段不补零。未结束的请求在封存时标为 `interrupted`。有间隔样本时，`gaps` 的 12 桶分别表示不超过 1、2、4、8、16、32、64、128、256、512、1024 毫秒和更长的互斥区间。

`piTurn` 从 1 开始对普通 SDK 回复编号，含重试。能单独识别的压缩摘要调用另行记录。`agentOffsetMs` 是相对首次调用的单调时钟偏移。`answerCandidate` 只在结束时没有工具调用，且正常停止或长度截断时出现。Collector 从完整序列确定最终轮，将该轮的 `agentOffsetMs` 与 `firstTextMs` 相加，得到尝试级 `finalTextMs`。计算不依赖跨进程时间戳。

当前每次尝试最多保留 4,096 条请求，文件上限为 2 MiB。超出文件上限时先省略间隔直方图，再省略请求。分析分位数时请同时检查 `reduced` 与 `dropped`。

没有观测时不产生该文件。可用空间不足、暂存写入超时或封存失败时 `result.json` 记录 `RUNTIME_OBSERVATIONS_INCOMPLETE` 警告，不影响判分和正式采集分组。已登记文件仍按清单校验大小和 SHA-256。查看方法见 [Tracer](../tracer.zh-CN.md#实时查看与离线复查)。

### 可选的 Harness 观测

一次已提交的尝试至多登记一份 `kind=harness-observations`、`format=json`、`required=false` 的文件。按 `files.json` 查找并核验大小、SHA-256 和完整尝试键。文件自带 `schemaVersion=1`，包含 `key`、按执行顺序记录的 `inputs`、`events`、丢弃计数与受影响步骤 `dropped`，以及可选的评分与验证声明。文件不复制完整 ATIF、模型请求正文、Skill 原文或验证日志。运行清单和尝试仍为 v4，文件清单为 v3，结果索引为 v2。

`events` 中的 `context` / `compaction` 可携带触发原因、状态、起止计时依据、摘要调用数、压缩前 Token、压缩后估计值和原生会话用量。一次活动可含多次摘要调用。紧随成功压缩的助手结束事件可以带 `inputAfterCompaction`，表示该回复实际报告的输入。事件不保存摘要正文。实时阶段和预览序号仅供 Collector 暂存，正式文件不保存预览副本。

题库声明允许公开的内容。单步题面已保存在结果里时，可按摘要引用。原有 `includeTaskAnswer` 单独控制结果中的披露。已提交的证据只记录实际交付给 Solver 的输入。实时预览只包含进入准备阶段的步骤。可选文件封存失败产生 `OPTIONAL_EVIDENCE_INCOMPLETE` 警告，不新增必需收集分组。旧运行缺少的观测保持未知。可直接用[只读 SDK](../sdk.zh-CN.md#按题读取-harness-评测证据)查询，无需启动 Collector。

### 从一行索引找到证据

以 GSM8K 的 `test:0` 为例，下面简化了执行编号和耗时。冒号被替换，框架加上了短摘要。读取程序直接使用 `path`。

```json
{
  "schemaVersion": 2,
  "unitId": "test:0",
  "dimensions": null,
  "attemptId": "a1",
  "attemptCount": 1,
  "executionStatus": "completed",
  "assessment": { "status": "valid", "passed": true, "score": 1 },
  "durationMs": 7289,
  "collection": { "status": "complete", "groups": {
    "execution-trace": { "status": "complete", "expected": 1, "collected": 1, "missing": 0, "incomplete": 0 }
  } },
  "errorCodes": [],
  "path": "tasks/test-0-d13a029069ef/attempts/a1/result.json"
}
```

实际的 JSONL 中每行一个对象。打开同级的 `files.json`，筛选 `kind` 为 `trajectory` 的条目。将条目的相对路径拼到 `a1/`，再核对该文件的 `sha256`。这里没有要求导出工作产物，所以没有 `work-products` 分组。

## 指标与发布

指标索引和分类文件的格式版本为 1。遍历 `files`，按相对指标目录的 `path` 读取 `<category>/<group>.json`。状态有完整 `complete`、部分可用 `partial`、不可用 `unavailable`、未启用 `disabled` 和不适用 `not-applicable`。路径为空时跳过文件读取。具体测量点的状态保留在 `data`。

每份文件包含 `definitions`、`source` 和 `data`。指标定义有独立的版本、单位、统计范围、聚合方式、样本数和可选的优化方向。样本数未知时为 `null`。保留工具原始单位和分布，不能用测量点数量代替请求数或硬件采样数。`efficiency/tokens.json` 统计当前结果，`execution/accounting.json` 统计所有尝试。分析成本时查看后者的已知值和未知次数。

读取同一次发布时核对 `snapshotDigest`、`revision`、文件摘要和 JSONL 行数。发布过程中断会留下不完整标记。指标或报告生成失败时，已生成的索引可以单独排查。下次打开时检查异常，诊断保存在 `report-recovery.json`。执行 `arsi-evaluator report <run-dir>` 从已提交记录重新计算，不需要访问模型。支持续跑的协议在显式续跑时保留 `reports/initial/` 和 `reports/resume-N/`，`reports/current.json` 指向当前版本。对象报告位于 `points/<id>/`。历史 JSONL 的路径仍相对原运行目录。

仓库中的 [Python 读取示例](../../../scripts/read-results.py) 只依赖 Python 3.10 及以上的标准库。

```bash
python3 scripts/read-results.py <run-dir>
```

## 证据和恢复

查看 `collection.status`，再遍历 `collection.groups`。每组列出预期、已收集、缺失和不完整的产物数量。没有登记的分组可以不存在。`cleanup.issues` 解释失败或跳过的动作，`cleanup.quarantine` 定位留在执行节点的隔离材料。按来源、指标 ID、单位和阶段读取 `accounting.observations`。版本 2 的累计用量指标在 `data.meters` 中统计所有尝试。参见[资源生命周期](../../development/resource-lifecycle.md)。

## 如何定位执行失败

`phase` 是公共流程中的位置，`stage` 是领域定义的活动。例如验证器中断时可以同时看到 `phase: execute` 和 `stage: verify`。`phaseDurationMs` 与 `stageDurationMs` 分别记录两种耗时。`efficiency/duration` 分别发布 `phases` 与 `stages`。两者会覆盖同一段时间，不能相加计算总耗时。运行时身份见 `manifest.executorRuntime`。节点的私有资源记录不属于结果文件。

## 步骤和准备耗时

多步骤 Harness 的每个已开始步骤都会登记 `steps/<name>/result.json`。即使最后的清理未确认，已封存的步骤结果也可在正式目录读取。未能保存的文件在 `files.json.missing` 中按具体步骤列出。

按需准备只计时一次，可对照 `result.json` 的 `phaseDurationMs.prepare` 和 `metrics/efficiency/duration.json` 的 `data.phases.prepare`。批量准备仍按准备轮次记录。
