# 用 SGLang-GR 和 vLLM-GR 评测推荐负载

> 调用全局采集接口前，请先为本轮评测独占采集窗口，再设置 `evaluation.profiling.exclusive: true`。所有控制端须共用同一个采集根目录。详见[独占控制与异常恢复](../../development/resource-lifecycle.md)。

[English](recommendation.md) · [实验配置](../../../playbook/recommendation/)

先启动 SGLang-GR 或 vLLM-GR 服务，在 `evaluation.target.service` 中填写地址，再用 `evaluation.workload` 选择 `north-star` 或 `custom`。每组输入长度和并发数对应一个测量点。要重新测量，请新建运行，这类压测不支持 `--resume` 或 `retry`。已保存的[结果](../reference/results.zh-CN.md)可以离线查看。

## SGLang-GR

选择 `protocol: infer-engine`、`benchmark.name: recommendation` 和运行中的 SGLang-GR 服务根地址。服务需提供 `/v1/gr/catalog`、`/v1/gr/beam_search`、GR 计数器及诊断所需的 profiler 控制接口。压测客户端在 evaluator 本地运行，catalog 的绝对路径须同时对客户端和服务可读。正式轮和诊断轮复用同一个服务。

SGLang-GR 一次测多个点且只采集性能时，请让本轮评测独占同一服务。运行期间不要重启服务，也不要让其他客户端替换 catalog。发压端在本轮内复用一个 Python 进程、已解析的前缀表和本地分词器。只有服务确认安装成功、返回摘要，且 `/server_info` 的启动耗时保持一致时，才会跳过重复安装。启动耗时可辅助发现服务变化，无法唯一标识实例。缺少这些信息时，客户端逐点安装。检测到重启或输入文件变化时，受影响的测量点会失败。

每个点独立校验输入和前缀文件、预热、重置计数器并检查响应。计时窗口只包含正式请求。单点、诊断、混合采集和 vLLM-GR 仍按原流程执行。

## 运行北极星五档

用 gr-a2 的 NPU eager 路径做双卡测量时，在服务启动命令中指定两张空闲卡及 `--tp-size 2 --disable-decode-cuda-graph`，在 YAML 的 `evaluation.target.service.devices` 填相同的物理卡号。例如服务使用 `ASCEND_RT_VISIBLE_DEVICES=6,7` 时填 `[6, 7]`。在服务端设置 `SGLANG_NPU_PROFILE_AUTO_EXPORT=0`，让 evaluator 调用 `/start_profile` 和 `/stop_profile` 后用 `torch_npu` 解析各 rank 的原始 trace。这样可避免多个 scheduler 同时解析同一个输出目录。采集端的解析环境须能导入与服务兼容的 `torch_npu`。

gr-a2 的前缀文件接口要求 `prefix1.json` 为 tokenizer 中每个 `s_a` 分量提供至少一个合法的 `s_b`。在有 8,192 个 `s_a` 分量的 OneRec 词表上，缺少任何一个首层键都会使 `/v1/gr/catalog` 返回 HTTP 400。做跨引擎对比时，应使用两端都能载入的同一份 catalog。

在服务所在的 Linux 主机或共享挂载的容器中，按实际模型、输入、物理设备修改 [north-star.yaml](../../../playbook/recommendation/north-star.yaml)。本机服务地址预设为 `127.0.0.1:30000`。执行命令的 Python 需要能导入模型的 tokenizer；可在 `evaluation.target.load.recommendation.pythonExecutable` 指定解释器绝对路径。服务端和采集端须能读写同一路径的 trace 目录；远程服务可在 `evaluation.target.service.ssh` 指定已有的 SSH 别名，由 evaluator 回收 trace。使用 `full` 预设并指定 `evaluation.target.service.devices` 时，节点采样器使用 CANN 环境中的 `msprof` 和 `npu-smi`。

请替换实际路径。以下示例假设服务无需认证。

```bash
export GR_TOKENIZER_DIR=/example/Qwen3-0.6B-OneRecVocab
export GR_PROMPT_DIR=/example/data/prompts
export GR_PREFIX1_FILE=/example/data/catalog/prefix1.json
export GR_PREFIX2_FILE=/example/data/catalog/prefix2.json
export GR_TRACE_DIR=/example/data/traces
export MODEL_API_KEY=EMPTY
arsi-evaluator run playbook/recommendation/north-star.yaml
```

`north-star` 固定输入长度 128、512、1024、5120、10240，并发 1、beam 128、3 步 decode。每档 2 次预热、8 次正式请求；每次发送一条 prompt，循环使用该档文件中的字符串。示例每档再发 1 条诊断请求。`collect: performance | profiling | all` 分别选择正式轮、诊断轮、先正式后诊断。仅测正式性能时移除 `evaluation.profiling`。诊断请求数可在 `evaluation.profiling.requests` 调整，集中于一档的短诊断可能无法取得足够硬件采样。停止采集未确认时，检查服务后再开始新一轮。

## 输入与对比

- [custom.yaml](../../../playbook/recommendation/custom.yaml) 显式选择每档 JSON 字符串数组和并发列表。可调整 `evaluation.workload.requests`、`warmup`、`beamWidth` 和 `decodeSteps`。两级 catalog 支持 1 至 3 步。
  启用正式轮时，`evaluation.workload.requests` 至少要等于所选的最大并发数，预热请求单独计数。启用诊断轮时，省略 `evaluation.profiling.requests` 会按各档并发数发起诊断请求；显式设置时也须覆盖最大并发数。例如并发为 `[1, 4]` 且两轮都启用时，正式请求数至少为 4，诊断请求数可省略或设为 4 及以上。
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
| 可选设备遥测 | 正式轮支持与 AgentX 相同的 evaluation.target.service.telemetry.ascend 本机或 exporter 选择。利用率、HBM、功耗、温度按 device/chip 标签保存。 |

每点目录为 `measurements/L128-c1/attempts/<attemptId>/` 等，包含 `performance/` 和/或 `profiling/`。总报告见 `report.md`，分类文件从 `metrics/index.json` 进入。推荐专属证据位于 `metrics/recommendation/`。硬件覆盖按实际导出标记，诊断失败时仍可读取已完成的正式轮。停止服务后可执行 `arsi-evaluator report RUN_DIRECTORY` 离线重建。

使用 `collect: all` 时，任一轮归档失败都会使整档无效。正式轮的 `session.jsonl` 缺失时不会启动诊断轮。模型服务拒绝认证时，框架停止后续档位，详见[错误码](../reference/errors.zh-CN.md)。

## vLLM-GR 单卡五档

此处固定版本的 GR 引擎要求异步调度，张量并行、流水线并行、数据并行和上下文并行的规模都必须为 1。因此单卡五档的跨 rank 通信与链路指标显示为不可用。[上游启动校验](https://github.com/vllm-project/vllm-gr/blob/c4733c62142fd168455b1f45dc57cadc0fbab771/vllm_gr/config/execution.py#L23-L38)

使用 [vLLM-GR 北极星配置](../../../playbook/recommendation/north-star-vllm.yaml)。在 Ascend 容器中安装固定版本的 vLLM-GR、xllm-ops 和模型，给该容器分配一张空闲卡。启动参数对应上游提交 `c4733c62142fd168455b1f45dc57cadc0fbab771`、ModelRunner V1 和单 Trie 表。安装及 CLI 补丁见[上游 Ascend 指南](https://github.com/vllm-project/vllm-gr/blob/c4733c62142fd168455b1f45dc57cadc0fbab771/docs/getting_started/installation/npu.md)。

准备时指定实际模型目录（含权重和同版本 tokenizer）、上游源码和输入路径。下列命令从构建后的 evaluator 仓库根目录运行。GR_SERVING 和 GR_TRACE_DIR 使用服务端与 evaluator 共同可见的绝对路径。

```bash
export GR_TOKENIZER_DIR=/models/OneRec-1.7B
export GR_UPSTREAM=/workspace/vllm-gr
export GR_PROMPT_DIR=/data/prompts
export GR_PREFIX1_FILE=/data/catalog/prefix1.json GR_PREFIX2_FILE=/data/catalog/prefix2.json
export GR_SERVING=/data/onerec-serving GR_TRACE_DIR=/data/onerec-traces MODEL_API_KEY=EMPTY
export GR_CONSTRAINT_MANIFEST="$GR_SERVING/catalog-manifest.json"
python -B dist/runtimes/sglang-gr/assets/prepare_vllm_catalog.py --prefix1 "$GR_PREFIX1_FILE" --prefix2 "$GR_PREFIX2_FILE" --upstream "$GR_UPSTREAM" --model "$GR_TOKENIZER_DIR" --output "$GR_SERVING"
```

表构建器从所有合法三元组编译 NPU 约束表。清单包含两级 catalog 的 SHA-256、上游表与 tokenizer 摘要、文件 SHA-256。示例在 dry-run 与 run 核对源 catalog。服务操作方使用同一次构建产生的 `vllm_gr_config.yaml` 启动服务。更换模型、词表或 catalog 时重新建表并重启该服务。

在已加载 CANN 和 xllm-ops 环境的服务终端启动一个实例。

```bash
VLLM_USE_V2_MODEL_RUNNER=0 vllm serve "$GR_TOKENIZER_DIR" --gr --config "$GR_SERVING/vllm_gr_config.yaml" --served-model-name onerec --host 127.0.0.1 --port 8000 --dtype bfloat16 --max-logprobs 128 --max-num-seqs 128 --max-model-len 12288 --max-num-batched-tokens 12288 --async-scheduling --no-enable-chunked-prefill --enforce-eager --profiler-config "{\"profiler\":\"torch\",\"torch_profiler_dir\":\"$GR_TRACE_DIR\",\"torch_profiler_record_shapes\":true,\"torch_profiler_with_memory\":true}"
```

在第二个终端中设置相同的环境变量，在 YAML 的 `evaluation.target.service.devices` 填写实际物理卡号，然后运行评测。

```bash
arsi-evaluator run playbook/recommendation/north-star-vllm.yaml
```

HTTP 客户端检查 `/v1/models` 声明的模型名。每次 `/v1/completions` 请求的 `n=128` 控制搜索宽度，`result_width=1` 控制回包宽度，`max_tokens=5` 覆盖三个业务分量和两个边界标记。逐请求记录保留完整 SID、实际输入 token 数、HTTP token 预算、SID 分量数和服务原始 usage。输出 token 吞吐按业务分量计算。公开模型的结果只评判样本完整性；历史 0.6B 预算保留作参考。

[产物规范](../reference/artifacts.zh-CN.md)
