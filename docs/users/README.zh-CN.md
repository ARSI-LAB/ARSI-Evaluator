# Evaluator 用户文档

> [English](./README.md) | 中文

首次使用先[安装 CLI](installation.zh-CN.md)，然后按评测目标选择示例。

| 想知道什么 | 评测方式 | 从这里开始 |
| --- | --- | --- |
| 模型或智能体能不能完成任务 | `harness` | [两道数学题](quick-start.zh-CN.md) · [终端操作](quick-start/terminalbench.zh-CN.md) · [图片与 PDF](multimodal.zh-CN.md) |
| 推理服务能处理多少请求、响应有多快 | `infer-engine` | [AgentX](quick-start/agentx.zh-CN.md) · [AISBench](benchmarks/aisbench.zh-CN.md) · [推荐](benchmarks/recommendation.zh-CN.md) |
| 一个算子算得对不对、在 NPU 上跑多快 | `operator` | [测量已有算子](benchmarks/kernel-npu.zh-CN.md) |

用 `arsi-evaluator run <yaml>` 启动实验。`benchmark` 选择评测来源，`protocol` 决定怎样执行和判定结果。通常可以沿用 Benchmark 预设的协议，按[配置指南](config.zh-CN.md)填写 `evaluation`。

## 已有配置或结果

| 当前情况 | 下一步 | 如何确认 |
| --- | --- | --- |
| 检查内置配置，不调用模型 | [检查实际配置](usage.zh-CN.md#查看实际配置) | 核对模型、环境、样本数和输出目录 |
| 加载数据或镜像失败 | [下载问题](faq/downloads.zh-CN.md) · [网络排查](faq/network.zh-CN.md) | 根据失败的地址与阶段区分数据源、代理和容器问题 |
| 运行中断 | [续跑与重建报告](usage.zh-CN.md#续跑与重建报告) | 核对原运行 ID、配置和恢复策略 |
| 报告显示零分 | [逐题结果](reference/results.zh-CN.md) · [评分口径](reference/scoring.zh-CN.md) | 先看是否有效判分，再看答案和得分 |

## 评测流程

![调度器分配评测对象，内置或自定义协议执行每次尝试，框架保存结果并生成指标和报告](../../imgs/01-framework-project-overview-v2.png)

图中的 `Custom` 表示插件提供的评测领域。确认插件可信后，可用 `arsi-evaluator run <yaml> --patch <patch.yaml>` 加载。要自行定义流程和指标，请看[新增评测领域](../development/add-domain.md)。

[本地数据集](local-datasets.zh-CN.md) · [Node.js SDK](sdk.zh-CN.md) · [让 Agent 运行评测](../../skills/arsi-evaluator/SKILL.md) · [通过问答生成配置](../../skills/arsi-evaluator-setup/SKILL.md)

[项目主页](../../README.zh-CN.md) · [Benchmark 指南](benchmarks/README.zh-CN.md) · [FAQ](faq/README.zh-CN.md) · [开发文档](../development/README.md)

## 通用操作

| 操作目标 | 文档 |
| --- | --- |
| 官方订阅认证 | [原生登录](native-auth.zh-CN.md) |
| 指定资源是否生效 | [检查资源加载](resource-activation.zh-CN.md) |
| YAML、Profile、默认值与环境变量 | [配置指南](config.zh-CN.md) |
| 共享模型网关与直连混用 | [Magpie 接入](gateways.zh-CN.md) |
| 模型、Judge、SimpleAgent、DSH 与 Dify | [Solver 与模型服务](solvers.zh-CN.md) |
| 独立使用发布版和指定资源 | [Codex 评测](deployment/codex-home.zh-CN.md) |
| 抽题、续跑、报告、轨迹与 DSH 完整工具输出 | [日常操作](usage.zh-CN.md) |
| 在浏览器查看 Attempt 轨迹、性能指标和反馈 | [Tracer](tracer.zh-CN.md) |
| 任务并发、环境准备、流水线与超时 | [并发指南](concurrency.zh-CN.md) |
| 下载、代理与镜像来源 | [网络设置](network.zh-CN.md) · [镜像下载](image-downloads.zh-CN.md) |
| 对可恢复的运行补测网络失败任务 | [网络故障补测](network-retry.zh-CN.md) |

## 按主题查阅

| 主题 | 入口与范围 |
| --- | --- |
| Benchmark | [场景目录](benchmarks/README.zh-CN.md)：[Harbor](benchmarks/harbor.zh-CN.md)、[WorkBuddy](benchmarks/workbuddy.zh-CN.md)、[DeepSWE](benchmarks/deepswe.zh-CN.md)、[Terminal-Bench](benchmarks/terminalbench.zh-CN.md)、[AgentX](benchmarks/agentx.zh-CN.md) |
| 部署 | [管理容器](deployment/container-toolbox.zh-CN.md)、[Docker 平台](deployment/docker-platform.zh-CN.md)；Ray 连接见[配置指南](config.zh-CN.md#ray-与执行节点) |
| FAQ | [常见问题](faq/README.zh-CN.md)、[下载与镜像](faq/downloads.zh-CN.md)、[Docker 与跨架构](faq/docker.zh-CN.md) |
| 参考 | [CLI 命令](reference/cli.zh-CN.md)、[实验 YAML 字段](reference/experiment-yaml.zh-CN.md)、[评分口径](reference/scoring.zh-CN.md)、[错误码与退出码](reference/errors.zh-CN.md) |
| 结果 | [找到文件，判断一次评测是否有效](reference/results.zh-CN.md) |
| 产物规范 | [按对象读取结果、指标和原始证据](reference/artifacts.zh-CN.md) |
| 开发 | [源码架构和执行流程](../development/architecture.md) · [开发指南](../development/README.md) |

## 现在能测哪些 Benchmark

下表中的名称用于 `benchmark info`、`init --benchmark` 和 YAML。安装外部插件后可能增加其他名称，以 `benchmark list` 输出为准。

| 类型 | 配置名称 | 内容与使用条件 |
| --- | --- | --- |
| 数学 | `gsm8k`、`math500`、`mgsm` | 数学题；MGSM 覆盖多种语言，首次建议 GSM8K |
| 学科知识 | `mmlu`、`mmlu_pro` | MMLU 使用 5-shot 和候选概率评分，服务须返回 logprobs/top_logprobs；MMLU-Pro 使用生成式回答，配置名为 `mmlu_pro` |
| 高难知识 | `gpqa` | [全量配置](../../playbook/gpqa/gpqa-simpleagent.yaml)显式配置 `hfToken: ${HF_TOKEN}`，需先获数据集访问权限 |
| 阅读与事实问答 | `drop`、`triviaqa` | 答案提取、归一化与匹配；DROP 的当前口径见[评分说明](reference/scoring.zh-CN.md) |
| 文档检索与财政问答 | `officeqa-pro-v2` | [OfficeQA Pro V2](benchmarks/officeqa-pro-v2.zh-CN.md)：默认可搜索的解析 JSON，也支持原始 PDF；不含纯图片测评协议，需授权 HF token |
| 代码生成 | `humaneval` | 用 Docker 运行 Python 测试；即使 Solver 用 local，验证仍需要 Docker |
| 模型裁判问答 | `simpleqa` | 需要显式配置 Judge 服务，输出三类答案判定 |
| 医疗对话质量 | `healthbench` | 需要 Judge 服务，逐项 rubric 评分，可只有连续分数而没有通过率 |
| 软件工程 | `deepswe`、`swebench`、[`swebench-pro`](benchmarks/swebench-pro.zh-CN.md) | DeepSWE 1.1、Verified 1.0 和 Public V2 均需 Docker 和任务镜像 |
| 终端任务 | `terminalbench` | 默认版本 2.0，使用 Docker 和任务内验证器 |
| 办公、代码、网页、安全任务 | `workbuddy` | `scenario` 选 `office`、`code`、`web`、`security`，默认 `code`；使用 Docker |
| 自有 Harbor 任务包 | `harbor` | 配置本地目录、固定归档、GitHub 或 Harbor registry 来源；按任务协议执行 |
| 文档操作 | `docops` | [随包提供的插件与示例](../../plugins/docops/README.md)，使用 Docker |
| 推理引擎 | `agentx`、`aisbench`、`recommendation` | [AgentX](benchmarks/agentx.zh-CN.md)、[AISBench](benchmarks/aisbench.zh-CN.md)、[推荐](benchmarks/recommendation.zh-CN.md)。按负载查看吞吐、延迟等指标 |
| 算子 | `kernel` | [已有 kernel 的正确性与 NPU 性能评测](benchmarks/kernel-npu.zh-CN.md)；本地串行，不调用模型 |

```bash
arsi-evaluator benchmark list
arsi-evaluator benchmark info workbuddy
arsi-evaluator init --benchmark workbuddy --output workbuddy.yaml
```

WorkBuddy Web 需要裁判模型，Office 的模型评分可选。Security 数据和结果应放在 Linux 原生文件系统，不在 Windows 或 WSL 的 `/mnt/c`、`/mnt/d` 解压。具体限制见 [WorkBuddy 指南](benchmarks/workbuddy.zh-CN.md)。

先限制样本实际运行，再增加题数、并发或节点。安装、评分、续跑和资源问题的说明见 [FAQ](faq/README.zh-CN.md)。
