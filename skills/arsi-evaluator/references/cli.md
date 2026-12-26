# CLI 速查

先运行 `arsi-evaluator --help`，用 `arsi-evaluator <命令> --help` 核对当前版本参数。嵌套命令也可直接查看帮助，例如 `arsi-evaluator benchmark info --help`。

| 用途 | 示例 | 行为 |
| --- | --- | --- |
| 查 Benchmark | `arsi-evaluator benchmark list` | 列出注册的 Benchmark、版本与场景。 |
| 查 Benchmark 细节 | `arsi-evaluator benchmark info <name>` | 查看评测类型、版本、可用负载和解析后的设置。 |
| 生成 YAML | `arsi-evaluator init --benchmark <name> --output experiment.yaml` | 从默认配置生成文件，已有文件会保留。 |
| 解析配置 | `arsi-evaluator inspect experiment.yaml` | 展示生效配置，无下载探测。 |
| 检查环境 | `arsi-evaluator doctor experiment.yaml` | 检查配置、运行前置条件与网络。 |
| 枚举选题 | `arsi-evaluator run experiment.yaml --dry-run` | 解析数据集，可下载数据，输出所选任务 ID。 |
| 预热 | `arsi-evaluator warmup experiment.yaml` | 准备镜像和运行时，跳过求解。 |
| 正式评测 | `arsi-evaluator run experiment.yaml` | 执行选题并保存结果。 |
| 续跑 | `arsi-evaluator run experiment.yaml --resume <run-id>` | 在原 run 执行未完成或无效任务。 |
| 网络补测 | `arsi-evaluator retry --run <run-id-or-directory>` | 在原 run 定向补测有明确网络故障证据的无效题。 |
| 重建报告 | `arsi-evaluator report <run-dir>` | 从保存的结果重建指标和 Markdown 报告，无需模型 API key。 |
| 清理镜像 | `arsi-evaluator cleanup images experiment.yaml` | 默认预览，`--yes` 执行删除。仅在用户要求清理时执行删除。 |
| Kernel 性能 | `arsi-evaluator run experiment.yaml` | 设置 `benchmark.config.operation: bench`，只测候选 Triton 耗时，无正确性分数。 |
| Kernel 精度 | `arsi-evaluator run experiment.yaml` | 设置 `benchmark.config.operation: precision`，只验证正确性。 |
| Kernel Profiling | `arsi-evaluator run experiment.yaml` | 设置 `benchmark.config.operation: profile`，独立采集性能数据。 |
| Kernel 完整调用 | `arsi-evaluator run experiment.yaml` | 设置 `benchmark.config.operation: full-call`，检查输出缓冲区并测整轮耗时。 |
| 对比推荐负载 | `arsi-evaluator compare-recommendation BASE_RUN FAST_RUN` | 比较两次已保存的推荐负载测量。 |

先用 `benchmark info` 查看 `protocol`。做题和测算子通常可以续跑，但 AgentX、AISBench 和推荐负载一旦连接模型服务开始测量，就必须新开运行。AISBench 单独准备或校验数据时仍可续跑。具体以[结果目录](../../../docs/users/reference/results.zh-CN.md)下 `manifest.json` 中的 `protocol.recovery` 为准。

`--patch` 和 `--network` 都接受 YAML 文件路径，相对路径从执行命令时的工作目录解析。

- `--patch cordis.patch.yaml` 在随包插件之外加载指定插件。支持 `benchmark list`、`benchmark info`、`init`、`inspect`、`doctor`、`warmup`、`run` 和指定了实验 YAML 的 `cleanup images`。省略该选项时不追加插件。
- `--network network.yaml` 指定下载源、代理等网络设置。支持 `inspect`、`doctor`、`warmup`、`run` 和 `retry`。新实验未指定时，先查 `EVALUATOR_NETWORK_CONFIG`，再查 `~/.arsi-evaluator/network.yaml`。

`retry` 从已保存的运行中恢复插件，不接受 `--patch`。用 `report` 重建报告时，需确保原运行记录的外部报告插件仍可访问。

参阅 [CLI 使用指南](../../../docs/users/usage.zh-CN.md)。
