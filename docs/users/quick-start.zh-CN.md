<a id="快速上手先跑两道题"></a>

# 用 GSM8K 跑两道题并核对判分

> [English](./quick-start.md) | 中文

**只想检查安装**，完成前两步即可。无需真实模型、密钥、Docker 或 Ray。
**需要真实报告**，继续完成第 3 至 5 步。运行时会下载所需数据、调用模型，可能产生费用。
示例允许 SimpleAgent 在本机执行工具，请在允许执行的环境中运行。

<a id="1-安装和构建"></a>

## 1. 安装并确认入口

按[安装指南](installation.zh-CN.md#直接安装)安装 CLI，在同一版本的仓库根目录执行后续命令。
确认 `arsi-evaluator --help` 列出了 `inspect` 和 `run`。
直接使用[现成的 GSM8K 配置](../../playbook/gsm8k/gsm8k-quick-start.yaml)，无需生成或覆盖文件。

<a id="2-选择题库并生成配置"></a>

## 2. 离线检查示例

以下命令在 Linux 的 Bash 中执行。
示例中的模型名和地址只对这一次配置检查生效，无需设置 API key。

```bash
MODEL_NAME="docs-probe" MODEL_ENDPOINT="https://model.example.invalid/v1" \
  arsi-evaluator inspect playbook/gsm8k/gsm8k-quick-start.yaml
```

核对输出中的 `gsm8k`、`simpleagent`、`local`、`maxUnits: 2` 和 `concurrency: 1`。
如果提示 `missing environment variable`，请检查是否复制了完整命令，包括第一行末尾的反斜杠。
这条命令只解析内置示例的配置。只想确认安装时，到这里就可以结束。

## 3. 设置模型变量

选择支持 OpenAI Chat Completions 和工具调用的模型服务。
把 `MODEL_NAME` 换成服务支持的模型 ID，把 `MODEL_ENDPOINT` 换成 API 地址，例如以 `/v1` 结尾的地址。

```bash
export MODEL_NAME="your-model-id"
export MODEL_ENDPOINT="https://your-model-service.example/v1"
read -rsp '模型 API key: ' MODEL_API_KEY
printf '\n'
export MODEL_API_KEY
```

按提示输入 API key，保留 YAML 中的 `${MODEL_API_KEY}` 占位符。
后续命令请在同一个终端执行。

未设置 `maxTokens` 时，显式 Chat Completions 服务的 SimpleAgent 不发送客户端回复上限，由服务端决定。服务仍可能因自身输出或上下文限制截断，详见[模型配置](solvers.zh-CN.md#模型服务与独立裁判)。

## 4. 先检查，再运行

```bash
arsi-evaluator doctor playbook/gsm8k/gsm8k-quick-start.yaml
```

`doctor` 可能联网探测或临时下载，不发题，也不验证真实模型能否作答。
看到 `not-checked` 时仍需核实对应条件。遇到失败先看[网络排查](faq/network.zh-CN.md)和[错误码](reference/errors.zh-CN.md)。

确认使用真实服务且允许调用后，再执行下面的命令。

```bash
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml
```

## 5. 打开报告

以 CLI 打印的运行目录为准。此示例默认写入 `results/gsm8k/gsm8k-quick-start/<RUN_ID>/`。
首次下载数据和准备环境需要时间，示例的 `timeoutSeconds: 300` 是每题预算。

| 在哪里看 | 核对什么 |
| --- | --- |
| `report.md` | 是否有两题获得有效判分。即使两题都答错，评测流程也可以正常完成 |
| `manifest.json` | 从 `units` 确认选中的两题，记录 `runId` |
| `results.jsonl` → 每题选中的 `result.json` | `assessment.status` 为 `valid` 表示判分有效，`assessment.passed` 为 `true` 表示答对 |

不足两题有效时，从[结果指南](reference/results.zh-CN.md)定位失败尝试和证据。
需要重建报告时保留完整目录，执行 [`report`](usage.zh-CN.md#续跑与重建报告)，无需再次调用模型。

## 6. 中断后怎么办

保留原配置和模型变量，把 `RUN_ID` 换成 `manifest.json` 里的 `runId`。
续跑可能再次调用模型。

```bash
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml --resume RUN_ID
```

已有效判分的题会跳过。更换模型、题目或并发时请[新建运行](usage.zh-CN.md#续跑与重建报告)。

## 下一步

- [日常操作](usage.zh-CN.md)：抽题、并发、超时、结果文件、错误和 CLI 命令。
- [选择 Solver 和模型服务](solvers.zh-CN.md)：DSH、独立 Judge、Dify 和 AgentX。
- [Terminal-Bench 4.0 入门](quick-start/terminalbench.zh-CN.md)：用现有 YAML 运行 Docker 终端任务；更多 Office、Code、Web、Security、DeepSWE 场景见 [Harbor 指南](benchmarks/harbor.zh-CN.md)。
- [AgentX 性能入门](quick-start/agentx.zh-CN.md)：配置长上下文模型服务、tokenizer 和指标采集，执行配置检查后开始正式测评。
- [返回用户手册](README.zh-CN.md)：查看所有功能和专项指南。
