# 实验配置示例

先按想测的对象选一份 YAML。三类实验都使用 `arsi-evaluator run <yaml>`，可用同一套命令查看配置、检查环境和重建报告。各类实验需要填写的内容见[配置指南](../docs/users/config.zh-CN.md)。

[原生订阅单题示例](../docs/users/native-auth.zh-CN.md)覆盖 Codex、Claude Code、Kimi Code、智谱 BigModel 的 Local 和 Docker 运行方式。

正式 YAML 按 Benchmark 分类，均使用[渐进式配置](../docs/users/config.zh-CN.md)。正式质量评测配置默认运行所选版本、场景的全部题目；[GSM8K 快速入门](gsm8k/gsm8k-quick-start.yaml)运行两题，[Magpie + Codex](gsm8k/gsm8k-magpie-codex.yaml) 运行一题，用于检查安装和模型配置。

通过 Magpie 使用订阅前，请先阅读[订阅使用与反向代理风险说明](../docs/users/gateways.zh-CN.md)。

| 想测什么 | `protocol` | 先改哪里 |
| --- | --- | --- |
| 智能体能否做对题 | `harness` | 在 `services` 填模型服务，在 `evaluation.solver` 选智能体。需要独立判题工具时配置 `evaluation.verifier`。 |
| 推理服务能承受多少并发 | `infer-engine` | 在 `evaluation.target` 选服务和发请求的机器，在 `evaluation.workload` 写负载，在 `evaluation.concurrency` 选并发档位。 |
| 已有算子是否正确、跑得多快 | `operator` | 在 `benchmark.config.manifest` 指定候选清单和参考实现。 |

内置题库通常已指定 `protocol`，示例可以省略这个字段。首次做题可用 [GSM8K 快速入门](gsm8k/gsm8k-quick-start.yaml) 跑两题。大多数正式做题示例默认跑全量。

实验文件按题库放在 `playbook/<名称>/`，AISBench 的示例与插件一起维护。目录也包含配套网络和机器配置。基线使用所选 Harness 的原生配置，不额外加载 Skill 或插件。[Pi 技能示例](resources/README.md)单独展示如何添加资源。测试夹具放在 `tests/fixtures/`，临时输出放在 `.scratch/`。

第一次使用先完成[安装说明](../docs/users/installation.zh-CN.md)，再按[两题快速上手](../docs/users/quick-start.zh-CN.md)检查环境。示例可能需要专用资源、镜像、裁判或 Ray，运行前先阅读注释并执行 doctor。

| Benchmark | 目录 | 运行配置 |
| --- | --- | --- |
| 推理引擎推荐场景 | [recommendation](recommendation) | [北极星五档](recommendation/north-star.yaml)、[自定义长度与并发](recommendation/custom.yaml)、[生成数据](recommendation/generated.yaml) |
| AgentX | [agentx](agentx) | [正式并发扫描](agentx/agentx-standard.yaml)、[Docker 裸机 NPU 采样](agentx/agentx-npu-docker.yaml)、[在线模型 API](agentx/agentx-model-api.yaml)、[GPU 服务 API](agentx/agentx-gpu-api.yaml)、[前 50 个会话完整回放](agentx/agentx-replay.yaml)、[两条 Trace 与 Ascend 指标](agentx/agentx-npu-replay.yaml)；[性能评测说明](../docs/users/benchmarks/agentx.zh-CN.md) |
| AISBench | [aisbench/playbook](../plugins/aisbench/playbook) | [TextVQA](../plugins/aisbench/playbook/05-target-textvqa.yaml)、[合成文本](../plugins/aisbench/playbook/06-target-synthetic-text.yaml)、[合成图文](../plugins/aisbench/playbook/07-target-synthetic-multimodal.yaml)、[机器配置](../plugins/aisbench/playbook/targets.yaml) |
| Kernel | [kernel](kernel) | [已有候选 NPU 评测](kernel/existing.yaml)；[精度、计时与 profiling](../docs/users/benchmarks/kernel-npu.zh-CN.md) |
| DeepSWE | [deepswe](deepswe) | [最简配置](deepswe/deepswe.yaml)、[单机 SimpleAgent](deepswe/deepswe-simpleagent.yaml)、[Ray + DSH](deepswe/deepswe-dsh-ray.yaml) |
| WorkBuddy | [workbuddy](workbuddy) | [Office 最简配置](workbuddy/workbuddy-office.yaml)、[Code](workbuddy/workbuddy-code.yaml)、[Web](workbuddy/workbuddy-web.yaml)、[Security](workbuddy/workbuddy-security.yaml) |
| Terminal-Bench | [terminalbench](terminalbench) | [4.0 全量](terminalbench/terminalbench-4.0.yaml)、[2.0 SimpleAgent](terminalbench/terminalbench-simpleagent.yaml)、[DSH](terminalbench/terminalbench-dsh.yaml) |
| SWE-bench Verified | [swebench](swebench) | [DSH](swebench/swebench-dsh.yaml) |
| GSM8K | [gsm8k](gsm8k) | [两题快速入门](gsm8k/gsm8k-quick-start.yaml)、[Magpie + Codex 单题](gsm8k/gsm8k-magpie-codex.yaml)、[SimpleAgent 全量](gsm8k/gsm8k-simpleagent.yaml)、[DeepAgents + Docker](gsm8k/gsm8k-deepagents-docker.yaml)、[Pi 基线](gsm8k/gsm8k-pi-ray.yaml)、[Pi + Skill](gsm8k/gsm8k-pi-with-skill-ray.yaml) |
| HumanEval | [humaneval](humaneval) | [SimpleAgent](humaneval/humaneval-simpleagent.yaml) |
| GPQA Diamond | [gpqa](gpqa) | [SimpleAgent 与 HF 认证](gpqa/gpqa-simpleagent.yaml)；需先接受题库访问条件 |
| OfficeQA Pro V2 | [officeqa-pro-v2](officeqa-pro-v2) | [解析 JSON 全部 90 题](officeqa-pro-v2/officeqa-pro-v2-parsed-json-full.yaml)、[解析 JSON + SimpleAgent](officeqa-pro-v2/officeqa-pro-v2-parsed-json-simpleagent.yaml)、[原始 PDF](officeqa-pro-v2/officeqa-pro-v2-original-pdf.yaml)、[解析 JSON + Ray](officeqa-pro-v2/officeqa-pro-v2-parsed-json-ray.yaml)；均运行全部 90 题，[输入口径说明](../docs/users/benchmarks/officeqa-pro-v2.zh-CN.md#输入与测评口径) |
| MMLU | [mmlu](mmlu) | [5-shot 概率评分](mmlu/mmlu-simpleagent.yaml)；模型服务须返回 logprobs/top_logprobs，使用 choice-logprobs Solver |
| MATH-500 | [math500](math500) | [SimpleAgent 与独立等价裁判](math500/math500-simpleagent.yaml)；需配置 Judge 服务 |
| MMLU-Pro | [mmlu-pro](mmlu-pro) | [SimpleAgent](mmlu-pro/mmlu-pro-simpleagent.yaml) 关闭工具并在 Docker 中运行。配置名为 `mmlu_pro` |
| MGSM | [mgsm](mgsm) | [SimpleAgent](mgsm/mgsm-simpleagent.yaml)；运行全部 11 种语言的题目 |
| TriviaQA | [triviaqa](triviaqa) | [SimpleAgent](triviaqa/triviaqa-simpleagent.yaml) |
| DROP | [drop](drop) | [SimpleAgent](drop/drop-simpleagent.yaml) |
| SimpleQA | [simpleqa](simpleqa) | [SimpleAgent 与独立裁判](simpleqa/simpleqa-simpleagent.yaml)；需设置 `JUDGE_MODEL_*` |
| HealthBench | [healthbench](healthbench) | [SimpleAgent 与独立裁判](healthbench/healthbench-simpleagent.yaml)；需设置 `JUDGE_MODEL_*` |
| Harbor 通用协议 | [harbor](harbor) | [SimpleAgent](harbor/harbor-simpleagent.yaml)；使用 Terminal-Bench 2.0 数据，可替换 `dataset` |

按步骤首次运行，可选 [Terminal-Bench 4.0 入门](../docs/users/quick-start/terminalbench.zh-CN.md)或 [AgentX 性能入门](../docs/users/quick-start/agentx.zh-CN.md)。配置字段、测量口径和限制分别在对应专项指南中说明。

AgentX 的 Trace 数据集公开，现有示例不强制要求 HF_TOKEN；需要显式数据认证的题库配置见[数据认证](../docs/users/config.zh-CN.md#hugging-face-受限数据认证)。

网络配置放在独立 YAML 中，通过 `--network` 与实验配置一起传入。例如，从 ModelScope 下载 Terminal-Bench 4.0 任务镜像：

```bash
arsi-evaluator warmup playbook/terminalbench/terminalbench-4.0.yaml --network playbook/network/archives.yaml
arsi-evaluator run playbook/terminalbench/terminalbench-4.0.yaml --network playbook/network/archives.yaml
```

先准备 Docker 和实验引用的模型配置；示例默认全量选题，镜像是否已发布以远端仓库为准。`archives.yaml` 只修改该题库的任务镜像来源；镜像源、代理、组合配置和默认文件的使用步骤见[网络配置指南](../docs/users/network.zh-CN.md#1-先选一份网络配置)。

从仓库根目录执行：

```bash
arsi-evaluator inspect playbook/workbuddy/workbuddy-office-ray.yaml
arsi-evaluator run playbook/deepswe/deepswe-simpleagent.yaml
```

完成[安装](../docs/users/installation.zh-CN.md)后，可以在任意目录使用 YAML 的绝对路径运行，例如 Terminal-Bench 4.0：

```bash
arsi-evaluator run '/path/to/arsi-evaluator/playbook/terminalbench/terminalbench-4.0.yaml'
```

Playbook 省略 `output`，使用 Evaluator 安装目录下的 `results/<Benchmark 名>/<YAML 文件名（不含扩展名）>/<runId>/`。例如 `playbook/gsm8k/gsm8k-dsh.yaml` 的结果写入 `results/gsm8k/gsm8k-dsh/<runId>/`。显式填写 `output.directory` 时，其中的相对路径仍以 YAML 所在目录为基准。模型环境变量需要在实际运行命令的终端中设置。

运行前设置 YAML 实际引用的环境变量。用 `arsi-evaluator inspect <yaml>` 查看展开配置。启动新实验用 `run`，重建已有报告用 `report <运行目录>`。是否能够续跑以及结果保存在哪里，见[读取评测结果](../docs/users/reference/results.zh-CN.md)。

- **智能体做题**。用 `run.maxUnits: 2` 小范围试跑。`run.offset: 10` 和 `run.maxUnits: 5` 表示跳过前 10 题，再做 5 题。改为全量时新建运行。SimpleQA 和 HealthBench 的示例另配 `services.judge`，还要设置 `JUDGE_MODEL_NAME`、`JUDGE_MODEL_ENDPOINT` 和 `JUDGE_MODEL_API_KEY`。
- **测推理服务**。AgentX 按时间窗口或 `evaluation.workload.traces` 回放会话。AISBench 用 `evaluation.workload.requests` 控制请求数。每档并发单独记录。要重新压测就新建运行。
- **测算子**。为 [kernel](kernel/existing.yaml) 设置 `KERNEL_MANIFEST` 和 `KERNEL_EVAL_PYTHON`。用 `benchmark.config.operation` 选择操作，不需要模型密钥。

Ray 示例只写 scheduler.name: ray 和并发数；未指定连接地址时，框架在正式运行时准备并使用仓库配套本机集群，无需填写 deployment。查看配置不会启动集群。使用已部署的远端集群时，在 deployment 中指定 kind: ray-jobs、endpoint、caFile，并将 managedLocal 设为 false；nodes 可选择现有执行节点数量。

实验相对路径以 YAML 所在目录为基准。Ray 在提交端读取显式选择的资源，再将文件和可执行标记交给工作节点，工作节点无需挂载相同路径。

插件 Profile 统一维护数据来源、校验摘要、任务解析、验证器和默认超时。

使用 WorkBuddy 示例时，还需按场景检查评分方式和缓存位置。

- Office 默认使用规则评分。
- Web 的最简配置让作答和评分共用默认模型服务。示例若已配置独立的 `judge` 服务，评分仍使用该服务。
- Security 必须使用 Linux 原生文件系统上的缓存目录。在 WSL 中也应避开挂载的 Windows 目录。

Harbor Benchmark 共用“任务声明镜像优先，无镜像才构建”的[环境选择规则](../docs/users/benchmarks/harbor.zh-CN.md#执行与验证边界)。Terminal-Bench 4.0 示例使用官方预构建任务包，并指定 linux/amd64；ARM64 节点需要可用的 QEMU/binfmt。来源从旧 Git 数据切换到发布包后，应新建实验，不能绕过历史续跑的来源校验。

本地临时测试配置放在 .scratch，不纳入此目录或提交。

## 对比原生配置和额外资源

[GSM8K Pi 基线](gsm8k/gsm8k-pi-ray.yaml)和 [Pi + Skill](gsm8k/gsm8k-pi-with-skill-ray.yaml)使用相同的两题配置。后者通过 `resources.skills` 提供 [check-units](resources/arithmetic/skills/check-units/SKILL.md)。两者都不需要设置 `PI_RESOURCES`。

DSH 示例使用原生 Profile，WorkBuddy Office 的 Pi 示例使用默认设置，GSM8K 的 DeepAgents 示例使用内置图。自定义实验可按 [Solver 指南](../docs/users/solvers.zh-CN.md)显式选择资源。[Dify 配置示例](workbuddy/workbuddy-office-dify.yaml)中的 `DIFY_RESOURCES` 提供工作流本身。
