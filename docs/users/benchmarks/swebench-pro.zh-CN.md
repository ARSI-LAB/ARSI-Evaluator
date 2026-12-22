# SWE-bench Pro Public V2

[English](swebench-pro.md) | 简体中文

`swebench-pro` 的版本 `"2.0"` 使用 Scale AI [Public V2 的 642 题](https://github.com/scaleapi/SWE-bench_Pro-os/tree/66f92766bba642462d4bbe5479e83f91f9211862/v2)。内置配置锁定归档提交和 SHA-256，以任务目录名作为 unit ID。SWE-bench Verified 仍使用 `swebench`。

## 运行一题

准备可运行 Linux 容器的 Docker、GHCR 拉取权限及充足的镜像存储。每题使用对应的任务镜像。先通过环境变量设置 `MODEL_NAME`、`MODEL_ENDPOINT` 和 `MODEL_API_KEY`。模型端点须能从容器访问。

使用 [DSH 示例](../../../playbook/swebench-pro/dsh.yaml) 时，将 `DSH_RESOURCES` 设为自己包含 `plugins/` 的资源目录的绝对路径。请选择会将改动保留在工作区的插件。请勿直接复用 [DeepSWE 示例插件](../../../playbook/resources/dsh-deepswe/README.md)，它会要求 Agent 提交代码，在这里可能产生空补丁。

```bash
arsi-evaluator run playbook/swebench-pro/simpleagent.yaml --dry-run
arsi-evaluator warmup playbook/swebench-pro/simpleagent.yaml
arsi-evaluator run playbook/swebench-pro/simpleagent.yaml
```

[SimpleAgent 示例](../../../playbook/swebench-pro/simpleagent.yaml) 和 DSH 示例都限制为一题。指定题目时可追加 `--unit-ids-file ids.json`，文件内容示例如下。运行多题时移除 `run.maxUnits`。不设上限也不指定 ID 时将运行完整题集。

```json
{"unitIds":["instance_navidrome__navidrome-56303cde23a4122d2447cbb266f942601a78d7e4"]}
```

遇到镜像拉取问题，可给预热和运行命令追加 `--network network.yaml`。在[镜像下载配置](../image-downloads.zh-CN.md)中选择 `docker.pull.method: registry-client`、`backend: nodejs` 并配置宿主代理。使用 Docker 原生拉取时，代理由 Docker daemon 管理。下载代理只用于准备资源。求解容器只允许访问模型 API，禁用网页搜索、抓取和外部 Git 下载。Hermes 在该模式下仅支持固定版本、只含元数据的插件描述和终端、文件工具。

## 初测与复测

Agent 有 3000 秒修改工作区。解题超时后仍会尝试采集并验证已有改动。不要缩短整个运行时限来代替解题时限。Agent 停止后，Evaluator 在注入测试前按当前 HEAD 采集 Git 差异，包含未忽略的新文件。仅提交到 HEAD 的改动不会出现在补丁中。

请将希望计分的改动保留在工作区。如果 Agent 提交代码或切换分支导致 HEAD 变化，Evaluator 会发出 `PATCH_HEAD_CHANGED` 告警。可在 `verifier/replay.json` 对照求解前的 `heads.beforeSolve` 和采集时的 `heads.atCapture`。报告会单独标出 HEAD 变化后产生的空补丁。如果 Agent 只提交部分改动，干净环境只能复测当前 HEAD 之后的差异。旧运行可能没有这些诊断记录。

`PATCH_BINARY_DIFF` 表示 Git 文本补丁仅记录二进制文件发生变化，无法通过该补丁恢复文件内容。复评仍按原规则执行。请结合 `application`、`applyCode` 和复评成绩判断补丁的实际效果。

1. 在原容器运行题目验证器，保留诊断结果和日志到 `initial/`。
2. 在干净任务容器中只重放 `artifacts/model.patch`，按[上游实现](https://github.com/scaleapi/SWE-bench_Pro-os/blob/66f92766bba642462d4bbe5479e83f91f9211862/v2/tooling/patch_replay.py)依次尝试普通应用、三方合并和宽松匹配。空补丁直接验证原代码。应用失败仍执行测试，检查 `verifier/replay.json` 和 `verifier/apply.log`。
3. 正式判定取干净容器的二值奖励。复测未完成时保留失败原因，初测成绩不能替代复测成绩。

SDK 和 ARSI 应使用 **`patch-score.replayScore`** 作为正式优化指标，对应 `metrics/quality/patch-score.json` 中的 `data.replayScore`。`initialScore` 仅用于诊断。两项均值的分母都是已有试次的题数，未判分试次贡献 0，待执行题目不进入分母。例如选中 100 题，已尝试 90 题，有效判分 80 题，通过 40 题，正式均分为 40/90（44.44%）。通用 `success-rate` 会从分母中排除无效评测，并将待执行题目计入分母，因此两项指标可能不同。

比较候选时，应使用相同题目并先检查覆盖率。完整判分要求 `verified == selected`、`pending == 0` 且 `ungraded == 0`。可通过 `initialCount`、`differences`、`applyFailures`、`changedHeads` 和 `emptyAfterHeadChange` 排查两轮差异。抽样成绩不代表全量成绩。

## 复测历史运行

如需续跑已开始的复测，请保留原始发布目录，在副本上重建报告。旧版报告重建时会在 `results.jsonl` 中补入证据摘要。由于已开始的复测锁定了原索引摘要，覆盖原索引会使续跑报 `SOURCE_CHANGED`。

将 `SOURCE_RUN` 设为已发布的常规运行目录，目录下应有 `manifest.json`、`publication.json`、`results.jsonl` 和任务证据。相对路径从实验 YAML 所在目录解析。使用本地调度器和 Docker，无需模型服务、密钥或 Solver。

```bash
arsi-evaluator run playbook/swebench-pro/replay.yaml
arsi-evaluator run playbook/swebench-pro/replay.yaml --unit-ids-file ids.json
```

[复测示例](../../../playbook/swebench-pro/replay.yaml) 使用 `protocol: patch-replay` 和 `evaluation.sourceRun`。默认重放来源运行选中的题目，每题取发布索引中的当前尝试。新运行保存来源身份、补丁摘要和新判分，初测分取自原运行。保留原目录及文件清单。缺少已登记补丁、摘要不符或数据集版本不同会报错。离线重建报告参见[结果指南](../reference/results.zh-CN.md)。

归档时请完整复制同一次运行。新发布的 `results.jsonl` 为每个已选尝试保存 `evidenceSha256`，绑定已校验的 `result.json` 和 `files.json`。复测还会将原判分记录与实际补丁和已有初测证据逐项核对。旧索引可以凭原判分记录中的补丁摘要复测。若运行中断且没有判分记录，必须存在发布时绑定的证据摘要和唯一完整的补丁。核对失败时，请从同一次尝试恢复原始文件。
