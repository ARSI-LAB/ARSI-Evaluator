# AISBench SSH 插件

通过 SSH 在远端 Linux 已有 Python 环境中运行 AISBench，获取吞吐、延迟和 Prefix Cache 测量结果。模型服务、AISBench 和 tokenizer 由使用者提前准备；插件不部署模型或安装远端依赖。

本插件随 Evaluator 构建和发布，由 CLI 和 SDK 默认注册。插件只依赖 `arsi-evaluator` 包根公开 API。

## 选择场景

选择顶层 `protocol: infer-engine`。用 `evaluation.workload.type` 选择 `dataset`、`synthetic-text`、`synthetic-multimodal` 或 `native`。服务写在 `evaluation.target.service`，发压机和安装信息写在 `evaluation.target.load`。[TextVQA 示例](playbook/02-native-textvqa.yaml) · [原生压测配置](../../docs/users/benchmarks/aisbench.zh-CN.md#用-yaml-运行原生压测)

[原生多模态制数示例](playbook/03-generated-multimodal.yaml)组合单图 1080p、五图 720p 与并发 1、8。报告按四个组合展示，支持在正式压测前单独生成、保存并校验请求清单。

[服务端 profiling 示例](playbook/04-service-profiling.yaml)通过共享 profiler 采集同一服务上并发 1 和 8 的正式成绩及诊断证据。[产物目录说明](../../docs/users/benchmarks/inference-workloads.zh-CN.md#产物目录树)

## 安装和构建

需要按图片规格、文本长度和请求数生成负载时，使用[生成多模态数据示例](playbook/03-generated-multimodal.yaml)。发压机安装 AISBench 官方 Prefix Cache 插件后，Evaluator 会在同一次测评中生成一次数据，再逐档测量。[制数配置说明](../../docs/users/benchmarks/aisbench.zh-CN.md#按图片规格生成数据)

需要 Node.js 24.22.1（24.x）及 pnpm 11.22.0，宿主版本 `0.1.0`。在仓库根目录执行：

```bash
pnpm install --frozen-lockfile
pnpm build
```

插件有独立的 package、lockfile、workspace、TypeScript 和 Vitest 配置；根目录构建会自动构建插件。独立插件测试可用 `pnpm --dir plugins/aisbench test`。`dist/index.js` 是单文件入口，`dist/profiles/` 和 `dist/runtime/` 是随包资源。构建将资源哈希写入入口，加载时检查完整性；修改 Python、上游脚本或 profile 后必须重新 build。不要手工修改 `dist`。

使用 `pnpm --dir plugins/aisbench pack --out <plugin.tgz>` 创建独立插件包。宿主和节点必须支持该版本的 `driverContract`。

## 准备和执行

编辑 [playbook/01-ssh.yaml](playbook/01-ssh.yaml)，填写远端服务器、AISBench 精确安装版本、Python、AISBench 目录、tokenizer 和工作目录。Conda/venv 直接指定环境中的 Python 绝对路径，无需 `activate`。

Evaluator 以 `pythonExecutable` 所属环境为准，通过该解释器加载 AISBench 包声明的 console entry point，不直接执行同目录的 `ais_bench` 包装脚本。这样即使包装脚本的 shebang 指向镜像制作时的另一个 Python，也不会在发压机上误报 `No such file or directory`。Synthetic 和固定 GSM8K 共用同一个解析结果，用户无需导出 PATH 或手工设置模块路径，PATH 中的其他 AISBench 环境也不会被误选。固定 GSM8K 必须从 `aisbenchWorkPath/plugins/prefix_cache/ais_bench_prefix_cache/generation.py` 找到生成器，并会优先使用该源码，避免 Editable install 的 `.pth` 未加载时回退到不同安装；缺少该文件时任务会直接失败。环境中仍需安装所声明的 AISBench 版本和运行依赖。

本机需要 OpenSSH，使用密钥或 ssh-agent。`identityFile`、`knownHostsFile` 和 `sshConfigFile` 都是本机路径，相对实验 YAML 目录解析；其他目录是远端 POSIX 绝对路径。提供 `knownHostsFile` 时仍启用 `StrictHostKeyChecking=yes`，但只信任该受管文件，不读取用户或系统级 known_hosts。提供 `identityFile` 时只允许该任务私钥进行公钥认证，不使用 ssh-agent、默认身份或交互认证；未提供时保留 ssh-agent 用法。

示例中的 `MODEL_NAME`、`MODEL_ENDPOINT`、`MODEL_API_KEY`、`AISBENCH_VERSION`、`SSH_IDENTITY_FILE` 从环境变量读取。使用 ssh-agent 时可删除 `identityFile`。模型地址从远端视角解释，远端 `127.0.0.1` 不指本机。无认证模型可设 `MODEL_API_KEY=EMPTY`。GSM8K 定长压测要求服务支持 Completions 和 `ignore_eos`。原生题库和多模态负载按所选后端使用相应接口。

以下命令在仓库根目录运行：

```bash
arsi-evaluator benchmark list
arsi-evaluator benchmark info aisbench
arsi-evaluator doctor plugins/aisbench/playbook/01-ssh.yaml
arsi-evaluator run plugins/aisbench/playbook/01-ssh.yaml --dry-run
arsi-evaluator run plugins/aisbench/playbook/01-ssh.yaml
```

`run --dry-run` 展开本地配置和并发档位；`doctor` 检查发压机的环境、数据和模型端点，诊断模式还检查服务节点。

## 负载与 Prefix Cache

选 `type: dataset`、`dataset: gsm8k_gen` 可以按原题发压。在同一层填写 `inputTokens` 后，Evaluator 用 AISBench 官方 Prefix Cache 生成器把 GSM8K 题目拼成定长文本，直接发送到 `/v1/completions`。[安装说明与 4096/512 示例](../../docs/users/benchmarks/aisbench.zh-CN.md#固定长度合成工作负载)

在 `evaluation.concurrency` 中指定请求并发档位，取值为非空且元素不重复的正整数列表。例如，设置为 `[1, 8]` 时，Evaluator 先以并发 1 发压，再以并发 8 发压。仅制数或校验数据时不设置该字段。

下表列出 `evaluation.workload` 下的常用负载选项。默认值适用于 `synthetic-text`。使用 `dataset` 时，省略 `inputTokens` 会保留原生数据集模板，定长 GSM8K 负载使用 `inputTokens` 指定输入长度，输出长度和请求数的默认值与合成文本相同。

| 配置 | 类型与取值 | 默认值与说明 |
| --- | --- | --- |
| `corpus` | 字符串，`synthetic` 或 `gsm8k` | 默认生成合成字符串。启用公共前缀后默认使用 GSM8K 题目制数。`dataset` 负载直接按数据集名称选择语料 |
| `inputTokens` | 正整数，单位为 token | 默认 2048。定长 GSM8K 按发压机重新编码后的完整 prompt 计算输入长度 |
| `outputTokens` | 正整数，单位为 token | 默认 512，指定每次请求的输出长度上限 |
| `requests` | 正整数或正整数列表 | 默认 160。单个值用于所有并发档位，列表按顺序为每档指定正式请求数，不含预热 |
| `warmups` | 非负整数 | 默认 0，指定定长 GSM8K 或纯合成文本每档正式轮的预热请求数 |
| `requestRate` | 非负数，单位为请求数/秒 | 默认 0，沿用上游不限速行为 |
| `testType` | 字符串，`stream` 或 `text` | 默认 `stream`。纯合成字符串仅支持流式请求 |
| `prefixCache.enabled` | 布尔值 | 默认 `false`。设为 `true` 时生成公共前缀数据 |
| `prefixCache.prefixCount` | 正整数 | 默认 1，指定公共前缀种类数 |
| `prefixCache.prefixRatio` | 数值，启用时大于 0 且不超过 1 | 公共前缀占输入长度的比例。启用时默认 0.5，关闭时须省略或设为 0。公共前缀至少占 1 个 token，比例小于 1 时还须为后缀留出至少 4 个 token |
| `prefixCache.warmup` | 布尔值 | 默认 `false`。启用公共前缀后，可设为 `true` 在测量前预热 |
| `prefixCache.dp` | 正整数 | 默认 1，指定预热使用的数据并行域数量 |
| `prefixCache.seed` | 非负整数 | 默认 42，指定数据生成随机种子 |

这些参数控制负载，不会打开服务端缓存，也不保证实际命中率。测量命中率时填写 `evaluation.target.load.aisbench.podInfo`，其值为远端可访问的 vLLM 指标节点 `host:port`，与模型 API 地址分开。缺少指标不会伪造结果。不启用公共前缀时将 `enabled`、`warmup` 设为 false，并删除 `prefixRatio` 或设为 0。使用原生题库时选择 `evaluation.workload.type: dataset`。

## 中断处理、产物和离线报告

用 `evaluation.target.service` 连接服务测量时，每次压测独立保存。遇到中断先检查远端进程，再开始新运行，不使用 `--resume` 或 `retry`。单独执行 `prepare` 或 `validate` 支持续跑。下文用 `cN` 表示显式指定的并发档。由原生配置决定并发时，目录名为 `configured`。详见[结果说明](../../docs/users/reference/results.zh-CN.md)。

每档并发的 `measurements/cN/attempts/<attemptId>/performance/driver/session.jsonl` 记录 SSH 作业的配置指纹、启动确认、轮询观察到的状态变化和退出码。同目录下的 `trajectory.json` 记录发压程序的开始时间，以及成功下载并解析性能结果后的结束时间。中断时可结合同目录下的 `remote.log` 定位最后执行的阶段。请求时延和整组吞吐见 AISBench 性能产物。

远端 supervisor 独立于单次 SSH 连接，Evaluator 轮询阶段、心跳和增量日志。同一次执行重连时核对配置指纹。需要重新压测时启动一个新 run，各次测量分别保留。`supervisor-lost` 不自动重启，需先确认远端是否仍有压测进程。

取消或超时会尝试终止对应远端进程组。SSH 不可用时无法确认取消，应检查日志和服务器；Evaluator 意外退出也可能留下远端任务。每项任务使用独立目录，不修改共享 AISBench 安装。

下载时验证原始输出、脱敏日志和执行元数据的大小与 SHA-256。每档的正式测量写入 `measurements/cN/attempts/<attemptId>/performance/`，同一尝试的 `profiling/` 保存诊断证据。请求时延、吞吐和服务指标按来源汇总到运行目录的 `metrics/`。

```bash
arsi-evaluator report <run-directory>
```

`report` 从已保存的记录中找到当时使用的插件，不需要模型密钥、SSH 或新的测量。内置 AISBench 无需 `--patch`。如果实验还加载了外部插件，请保留当时的插件位置和版本。报告重建遇到插件缺失、版本变化或资源损坏时会报错。

离线报告只读取当前运行格式。旧版本生成的结果请使用对应版本的 Evaluator 和插件查看。

## 目录与开发检查

```text
plugins/aisbench/
├── index.ts, cordis.patch.yaml      # 四类组件注册、显式加载
├── config.ts, validation.ts        # 插件配置校验
├── benchmark.ts, driver.ts         # 测量点、SSH 生命周期
├── evidence.ts, metrics.ts, native-results.ts
├── ssh/{client,csv,bundle}.ts       # 传输、解析、资源完整性
├── profiles/aisbench.yaml          # 默认组合
├── runtime/remote.py               # 远端 supervisor
├── runtime/upstream/               # 锁定脚本和数据
├── resources.json                 # 有序资源与上游 revision
├── playbook/01-ssh.yaml
├── scripts/{build,check-package}.mjs
├── tests/{unit,integration,fixtures}/
├── package.json, pnpm-lock.yaml, pnpm-workspace.yaml
├── tsconfig.json, vitest.config.ts
└── README.md
```

`pnpm --dir plugins/aisbench check` 执行独立构建和测试。Python supervisor 测试需将 `AISBENCH_TEST_PYTHON` 设为支持 POSIX 进程组的 Python 3；未设置时明确跳过。Windows 可在 WSL 内执行 `tests/fixtures/check-remote.py dist/runtime/remote.py`，不连接真实服务器。

`pnpm --dir plugins/aisbench check:package` 打包已构建的宿主和插件，在源码目录外新建消费者安装 tarball，验证加载隔离、doctor、dry-run、provider 版本和无凭据离线报告。需能安装宿主依赖；私有依赖不可访问时可用 `--dependency-overrides <json-file>` 显式提供本地 `.tgz`，结果会记录替代项。

上游 [aisbench_auto_tools_prefix](https://github.com/rayn-zzz/aisbench_auto_tools_prefix/tree/ac06bd619726663ac8c7b0c84c9b3cdbb041b062) 固定 revision 为 `ac06bd619726663ac8c7b0c84c9b3cdbb041b062`。

## 作业中断后的检查

同一 SSH 作业由服务端锁保护。开始请求的响应丢失时，Driver 仍可用本次尝试身份查询并取消作业。远端按作业指纹和重试令牌核对归属，发送停止信号和升级强制停止前都要验证进程身份。无法确认时，保留远端目录并停止后续调度。只在得到终态后下载证据。用户提供的输入目录、tokenizer 和持久化制数结果由用户管理。详见[恢复流程](../../docs/development/resource-lifecycle.md)。
