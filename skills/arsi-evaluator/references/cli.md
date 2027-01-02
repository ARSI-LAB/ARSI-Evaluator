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
| 定向补测 | `arsi-evaluator retry --run <run-id-or-directory>` | 默认选择网络故障。显式传 `--unit-id` 时还可补测[两类指定错误](../../../docs/users/network-retry.zh-CN.md#哪些失败可以补测)。 |
| 重建报告 | `arsi-evaluator report <run-dir>` | 从保存的结果重建指标和 Markdown 报告，无需模型 API key。 |
| 清理镜像 | `arsi-evaluator cleanup images experiment.yaml` | 默认预览，`--yes` 执行删除。仅在用户要求清理时执行删除。 |
| Kernel 性能 | `arsi-evaluator run experiment.yaml` | 设置 `benchmark.config.operation: bench`，只测候选 Triton 耗时，无正确性分数。 |
| Kernel 精度 | `arsi-evaluator run experiment.yaml` | 设置 `benchmark.config.operation: precision`，只验证正确性。 |
| Kernel Profiling | `arsi-evaluator run experiment.yaml` | 设置 `benchmark.config.operation: profile`，独立采集性能数据。 |
| Kernel 完整调用 | `arsi-evaluator run experiment.yaml` | 设置 `benchmark.config.operation: full-call`，检查输出缓冲区并测整轮耗时。 |
| 对比推荐服务 | `arsi-evaluator compare-recommendation BASE_RUN FAST_RUN` | 比较两次已保存的推荐负载测量。 |

先用 `benchmark info` 查 `protocol`。做题和测算子可以按规则续跑。AgentX、AISBench 和推荐负载一旦连接模型服务测量，必须新开运行。AISBench 单独准备或校验数据时支持续跑。以[结果目录](../../../docs/users/reference/results.zh-CN.md)下 `manifest.json` 中的 `protocol.recovery` 为准。

`benchmark list/info`、`init`、`inspect`、`doctor`、`warmup` 和 `run` 支持显式 `--patch`。inspect、doctor、warmup、run 和 retry 支持 `--network`。retry 从保存的 run 恢复插件，传参时省略 `--patch`。report 重建时仍需要能访问 run 记录的外部报告插件。

参阅 [CLI 使用指南](../../../docs/users/usage.zh-CN.md)。
