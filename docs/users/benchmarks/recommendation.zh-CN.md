# 推理引擎推荐负载

[English](recommendation.md) · [实验配置](../../../playbook/recommendation/)

选择 `mode: infer-engine`、`benchmark.name: recommendation` 和运行中的 SGLang-GR 服务根地址。服务需提供 `/v1/gr/catalog`、`/v1/gr/beam_search`、GR 计数器及诊断所需的 profiler 控制接口。压测客户端在 evaluator 本地运行，catalog 的绝对路径须同时对客户端和服务可读。正式轮和诊断轮复用同一个服务。

## 运行北极星五档

用 gr-a2 的 NPU eager 路径做双卡测量时，在服务启动命令中指定两张空闲卡及 `--tp-size 2 --disable-decode-cuda-graph`，在 YAML 的 `target.service.devices` 填相同的物理卡号。例如服务使用 `ASCEND_RT_VISIBLE_DEVICES=6,7` 时填 `[6, 7]`。在服务端设置 `SGLANG_NPU_PROFILE_AUTO_EXPORT=0`，让 evaluator 调用 `/start_profile` 和 `/stop_profile` 后用 `torch_npu` 解析各 rank 的原始 trace。这样可避免多个 scheduler 同时解析同一个输出目录。采集端的解析环境须能导入与服务兼容的 `torch_npu`。

gr-a2 的前缀文件接口要求 `prefix1.json` 为 tokenizer 中每个 `s_a` 分量提供至少一个合法的 `s_b`。在有 8,192 个 `s_a` 分量的 OneRec 词表上，缺少任何一个首层键都会使 `/v1/gr/catalog` 返回 HTTP 400。做跨引擎对比时，应使用两端都能载入的同一份 catalog。

在服务所在的 Linux 主机或共享挂载的容器中，按实际模型、输入、物理设备修改 [north-star.yaml](../../../playbook/recommendation/north-star.yaml)。本机服务地址预设为 `127.0.0.1:30000`。执行命令的 Python 需要能导入模型的 tokenizer；可在 `target.load.recommendation.pythonExecutable` 指定解释器绝对路径。服务端和采集端须能读写同一路径的 trace 目录；远程服务可在 `target.service.ssh` 指定已有的 SSH 别名，由 evaluator 回收 trace。使用 `full` 预设并指定 `target.service.devices` 时，节点采样器使用 CANN 环境中的 `msprof` 和 `npu-smi`。

```bash
export GR_TOKENIZER_DIR=/home/xxx/Qwen3-0.6B-OneRecVocab
export GR_PROMPT_DIR=/home/xxx/data/prompts
export GR_PREFIX1_FILE=/home/xxx/data/catalog/prefix1.json
export GR_PREFIX2_FILE=/home/xxx/data/catalog/prefix2.json
export GR_TRACE_DIR=/home/xxx/data/traces
export MODEL_API_KEY=EMPTY
arsi-evaluator run playbook/recommendation/north-star.yaml
```

`north-star` 固定输入长度 128、512、1024、5120、10240，并发 1、beam 128、3 步 decode。每档 2 次预热、8 次正式请求；每次发送一条 prompt，循环使用该档文件中的字符串。示例每档再发 1 条诊断请求。`collect: performance | profiling | all` 分别选择正式轮、诊断轮、先正式后诊断。仅测正式性能时移除 `benchmark.profiling`。诊断请求数可在 `benchmark.profiling.requests` 调整，集中于一档的短诊断可能无法取得足够硬件采样。停止采集未确认时，检查服务后再开始新一轮。

## 输入与对比

- [custom.yaml](../../../playbook/recommendation/custom.yaml) 显式选择每档 JSON 字符串数组和并发列表。可调整 `workload.requests`、`warmup`、`beamWidth` 和 `decodeSteps`。两级 catalog 支持 1 至 3 步。
- [generated.yaml](../../../playbook/recommendation/generated.yaml) 从相同 catalog 抽取完整 SID，用本地 tokenizer 校验长度。`samplesPerLength` 控制造数，`requests` 控制发压。`datasets/<摘要>/dataset.json` 记录种子、token 长度和输入摘要。生成的 JSON 也可在 files 模式重放。加 `--dry-run` 可准备数据并列出测量点。
- `benchmark.config.tag` 标记 base 或 fast。服务端自行设置快路开关；fast 需要在服务启动前设置 `SGLANG_NPU_SHARED_PREFIX_DECODE=1 SGLANG_NPU_SHARED_PREFIX_MIN_LEN=32`。快路命中依据重置后的真实 forward 计数。使用 `arsi-evaluator compare-recommendation BASE_RUN FAST_RUN` 离线逐请求比对有序候选 SID 和分数。
- 北极星版本化预算与同机实测基线分别展示。默认 `gr-a2-2026-11-23` 的 graph 预算来自历史推理段，在客户端 E2E 上评判；原 `legacy-eager` 可用 `benchmark.config.budgetVersion` 选择。需要同条件对照时提供 `benchmark.config.comparison`（session、machine、devices、modelRevision、tokenizerRevision），并在 recommendation-performance Metrics 的 `eagerBaseline` 中按 length、comparisonKey、p50Ms 匹配。

## 指标与产物

| 来源 | 指标与口径 |
| --- | --- |
| performance/outputs/session.jsonl | 完整响应 E2E、最近秩 p50/p90/p95/p99、有效请求、QPS、成功请求/s、token/s。输入 token 吞吐依赖 tokenizer。非流式接口只在请求结束返回候选。逐请求历史字段 `ttftMs = e2eMs` 沿用原脚本对完整响应的计时，`ttftBasis: non_streaming_complete_response` 标识此口径，tpotMs 是 E2E 均摊；流式首 token、ITL、TPOT 单列为空。 |
| 服务 /metrics | 测量窗边界快照及窗口内约每秒采样。默认记录 token 使用率、运行与排队请求；可用 benchmark.config.engineMetrics 指定 Prometheus 指标。 |
| GR counters 和响应 | 服务端 Prefill/Decode 分段、admission/commit、overshoot、快路命中/未命中/未验证及候选合法性、分数。 |
| profiling/trace | 共享服务采集器的算子、Shape、Runtime、Memcpy、Kernel 与等待、Host 同步、短 Kernel、EXTEND/DECODE、ATB，以及可用的 HBM、PMU、L2、HCCL 与计算通信重叠。full、timeline、compute、bandwidth、cache 预设行为见 [服务诊断指南](agentx.zh-CN.md)。 |
| 可选设备遥测 | 正式轮支持与 AgentX 相同的 target.service.telemetry.ascend 本机或 exporter 选择。利用率、HBM、功耗、温度按 device/chip 标签保存。 |

每点目录为 `L128-c1/` 等，包含 `performance/` 和/或 `profiling/`。总报告见 `report.md`，分类文件从 `metrics/index.json` 进入。推荐专属证据位于 `metrics/recommendation/`。硬件覆盖按实际导出标记，诊断失败时仍可读取已完成的正式轮。停止服务后可执行 `arsi-evaluator report RUN_DIRECTORY` 离线重建。
