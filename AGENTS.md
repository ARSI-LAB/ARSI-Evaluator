# 仓库开发规范

本文件适用于整个仓库。模块调用关系、依赖检查范围和资源所有权见[源码架构与执行流程](docs/development/architecture.md)，文档的目录分工和维护规则见 [docs/AGENTS.md](docs/AGENTS.md)。

## 仓库目录结构

```text
src/
├── index.ts                # 包根公开类型与 API
├── cli.ts                  # 进程入口、信号和退出码
├── cli/                    # 命令参数、终端输出与进度展示
├── application/            # SDK、配置/插件装配、运行、报告、预热、补测与诊断
│   ├── plugins/            # Cordis 注册表、显式插件加载与组件创建
│   ├── retry-control/      # 请求文件事务、认领与 IPC 接入
│   └── ray/                # Jobs、结果下载、worker 装配和进程入口
├── config/                 # YAML/patch 读取、展开、校验和脱敏
├── core/                   # 不依赖具体组件的公共契约和评测流程
│   ├── contracts/          # 评测单元、协议、资源、运行事实、结论和通用组件接口
│   ├── resources/         # 资源范围、所有权、动作依赖和清理预算
│   ├── execution/          # run 编排、attempt 执行与队列
│   ├── preparation/        # 准备轮次、依赖物化、时限和验证环境
│   ├── selection/          # 选题、采样
│   ├── recovery/           # 续跑、自动重试与补测资格
│   ├── results/            # manifest、结果判定、来源与版本比较
│   ├── artifacts/          # 文件清单、轨迹写入与产物收集
│   ├── progress/           # 进度事件、操作状态与跨进程消息
│   ├── policies/           # 超时、硬件、网络与错误处理规则
│   ├── validation/         # 输入类型与字段校验
│   └── errors/             # 错误码、错误归类与诊断
├── domains/                # 各领域协议、任务和结果解释
│   ├── harness/            # contracts、benchmarks、solvers、verifiers、execution 和指标
│   ├── inference-engine/   # benchmarks、drivers、指标和报告
│   ├── operator/           # 候选校验、后端执行、指标和报告
│   └── shared/             # 已有跨领域复用的准备和执行逻辑
├── plugins/                # 组合入口与通用组件
│   ├── benchmarks/        # 组合三个内置领域的注册入口
│   ├── environments/      # local、Docker 准备和会话、共用环境逻辑
│   ├── schedulers/        # local、Ray 与准备队列
│   ├── stores/             # 保存运行、任务结果和产物
│   ├── metrics/            # 根据已保存的结果计算指标
│   └── reporters/          # 将结果和指标渲染为报告
├── runtimes/               # Pi、DSH、Hermes 等原生适配、安装描述与资源
└── infrastructure/         # 进程、Shell、容器、网络、数据、文件、IPC、传输与摘要
    ├── datasets/          # 来源下载、缓存和记录读取；不解析 Harbor 任务语义
    ├── containers/        # Docker 命令、镜像、构建、进程和传输工具
    ├── provenance/        # 包文件扫描和摘要验证
    └── ray/               # Ray 客户端、编码和 Python driver
tests/
├── unit/                   # 配置、算法、契约等单元测试
├── integration/            # 组件协作、CLI、持久化与运行时集成测试
└── fixtures/               # 测试数据、受控插件和可复用环境夹具
    └── harness-resources/  # Harness 测试专用资源，如模拟 Agent、空工作流和占位插件
playbook/                   # 真实 Benchmark 的实验 YAML 和配套配置
└── resources/              # 实验 YAML 直接引用的原生 Harness 示例资源
scripts/                    # 构建、运行时打包等仓库维护脚本
docs/                       # 用户指南、设计、任务与经验记录，分工见 docs/AGENTS.md
└── imgs/                   # 文档引用的图片素材
```

根目录文件及生成目录：

| 路径 | 用途 |
| --- | --- |
| `README.md` | 项目介绍、快速开始与插件使用入口 |
| `package.json` / `pnpm-lock.yaml` / `pnpm-workspace.yaml` | 包信息、命令、本地依赖锁定及 pnpm 配置 |
| `package-lock.json` | 容器运行时 npm ci 的依赖锁；构建时保留为 runtime-lock.json |
| `tsconfig.json` | 全仓库 TypeScript 严格类型检查 |
| `tsconfig.build.json` | 生产代码编译与声明文件输出 |
| `vitest.config.ts` | 默认单元与集成测试 |
| `.gitignore` | 排除依赖、构建产物、缓存和本地实验输出 |
| `dist/` / `node_modules/` | 生成代码与安装依赖，不直接修改或提交 |
| `.scratch/` / `.superpowers/` | 本地临时材料和工具工作文件，不提交 |
| `.cache/` / `results/` / `coverage/` | 本地缓存、默认示例结果和覆盖率输出，不提交；实际结果路径由配置决定 |

公共契约放 `core/contracts`，领域组件放 `domains`，通用组件放 `plugins`，运行时安装与桥接放 `runtimes`，共用 I/O 工具放 `infrastructure`。应用层装配配置和插件；application/plugins/load-module.ts 负责插件模块定位、版本读取和导入，open-registry.ts 负责注册表创建与注册。config/plugin-patch.ts 只读取和校验 patch，不导入插件。CLI 处理用户交互。core 只依赖 core；config 不导入 application、plugins、runtimes 或 infrastructure；infrastructure/runtimes/plugins 只能使用 config 中明确列出的纯解析模块。通过 `pnpm check:dependencies` 检查静态、类型、动态导入、再导出及执行循环，违规清单必须为空。核心执行流程不增加按 Benchmark 名称或类别分支的业务逻辑。领域实现只能引用本领域及 domains/shared 中的领域代码。运行时桥接可以纯类型引用 domains/harness/contracts，不能加载领域实现。

## 代码开发规范

### 资源与扩展

- 参见[资源生命周期](docs/development/resource-lifecycle.md)。通过 `runStage` 和 `resources.acquire` 托管资源，声明所有权和停止条件。只封存已确认稳定的文件。公共执行层不通过领域名选择权限或清理动作。
- 配置用 `configCatalog()`。领域定义分开声明配置、组件、执行和结果，报告和诊断在装配时按选择收集。新增 AISBench 负载沿用同一名称和指标组件。

### 开发流程

1. **大的功能遵循 design → task → implement → 验收。** 新增重要能力、跨模块重构、共享接口或持久化格式变化，先确认设计和影响范围；已有设计覆盖时直接引用，缺少时新增当日设计，再拆分任务并实施。
2. **任务写清目标、实现路径和验收标准。** 本次实施在新建的当日任务文档记录进展和结果；后续工作新增续篇，不更新之前的文档，不另建重复的 plan、progress、result 文档。
3. **小 bug 和局部改动可以 ad hoc。** 范围清楚、影响有限的修复、文字调整和小重构可以直接修改并验证，不要求每次都创建或更新 `docs` 记录。发现涉及架构或共享契约时再升级为设计与任务流程。
4. **修改前确认当前状态。** 阅读相关实现、契约和已有测试，保留工作区中其他人的修改；避免顺带整理无关文件或扩大改动范围。
5. **按影响范围验证。** 功能和 bug 修复应验证可观察行为，必要时补回归测试；纯文字和格式修改检查内容、链接和示例即可。不要仅为复述实现而增加测试。
6. **交付说明实际结果。** 说明改动、验证命令与结果、剩余限制。未执行的测试和用户负责的手工验收明确标注待验收，不记为通过。影响用户操作的变化同步更新相关指南或 Playbook。

Harness 运行时由已注册的 Solver 管理。通过 `inspectHarnessRuntime` 离线检查，`lockHarnessRuntime` 固定或校验程序，`exportHarnessRuntime` 生成相对路径和回放依赖说明。使用现有原生 CLI、项目发现及快照工具，保留单次评测的准备、分发、安装和来源校验。禁止在公共 SDK 里维护按名称分派的第二份清单或强制的运行时分类。SDK 和执行层共用 Profile 的环境默认值。应用负责源码编辑授权和候选，发现本机程序不能自动授予源码修改权限。TRAE 和 ZCode 从可变渠道解析出的发布文件校验信息或源码提交随 `runtime.releaseLock` 保存，续跑和回放不得重新选择最新发布。

首次快照按 Solver 的 Git 文件范围、声明的预构建文件和二进制配套清单收集。检查长短路径、失败重试和已有快照保护。先检查候选构建与入口声明，绑定源码后再检查文件。动态发布回放必须携带发布锁。JiuwenSwarm 本机源码不复制 .venv，锁定前确认外部环境可重用，续跑校验启动器和 Python，导出说明接收端依赖。

Hermes 分别验证进程内和使用原生 Gateway 的单次调用。按入口能力选择接入路径，凭据仅通过进程内参数或认证环境传递。只读取本次会话的记录，实时工具事件与会话记录按调用 ID 去重。只回收本次启动的会话进程，检查正常结束和取消后均无残留。

跨轮实验的锁只保存程序配置、身份和必要的验证状态，不保存服务、凭据或资源内容。续跑同时校验原选择和程序身份，只接受完整的当前程序锁，拒绝用旧记录重新选择浮动版本。候选比较保留独立的构建、平台及依赖事实。验证单文件、工程、需构建和 portable 程序，覆盖运行时被修改、未授权文件、迁移回放及本地依赖缺失。用量、模型和工具行为的结论须区分真实 CLI、受控端点和真实模型。

基线 Playbook 使用所选 Harness 的原生配置，不额外加载 Skill、插件或场景提示，也不要求用户提供扩展目录。遵循题库公开指令和原生提交、收集规则，不代替 Agent 完成提交。资源对照实验单独命名，在 YAML 和说明中标明与基线的差异。

`playbook/` 随包分发。`playbook/resources/` 只收录资源示例 YAML 直接引用的文件，在[资源说明](playbook/resources/README.md)中列出对应基线和加载方式。仅用于模拟行为、返回固定结果或验证加载流程的资源放入 `tests/fixtures/harness-resources/`，正式实验不能依赖 `tests/fixtures/`。

使用 `package.json` 指定的 Node.js 和 pnpm 版本，通过 `pnpm install --frozen-lockfile` 安装本地依赖。Docker 内的 npm 和 `npm ci` 流程保持不变。常用验证命令：

```bash
pnpm check:dependencies
pnpm typecheck
pnpm build
pnpm test --run
```

小改动可以先运行受影响的测试文件；跨模块改动运行默认测试集。临时测试输出放 `.scratch/`，正式且可复用的测试数据放 `tests/fixtures/`。

### TypeScript 代码风格

- 使用 ESM 和现有 `NodeNext` 配置；本地相对导入写 `.js` 扩展名，Node 内置模块使用 `node:` 前缀，纯类型使用 `import type` / `export type`。
- 保持 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes` 等检查，不通过关闭规则规避类型问题。外部输入先用 `unknown` 接收并收窄，避免无依据的 `any`、类型断言和非空断言。
- 使用两个空格缩进、双引号和分号；文件为 UTF-8、LF，并以换行结束。遵循邻近代码，避免把无关格式化混入功能提交。
- 文件名使用 `kebab-case`，变量与函数使用 `camelCase`，类型与类使用 `PascalCase`；固定常量可用 `UPPER_SNAKE_CASE`。名称说明职责，避免含糊缩写。
- 对外接口和协议声明清晰的参数、返回类型；内部局部变量优先使用类型推断。区分字段缺省、`undefined` 和 `null`，遵循现有契约，不随意互换。
- 函数保持单一职责，按模块划分职责；共享逻辑在出现明确复用时抽取，避免为假设的扩展增加抽象。
- 异步工作使用 `async` / `await`；I/O 和长任务遵循接口传递 `AbortSignal`，取消时停止子进程或远端工作。资源通过 `try/finally`、`dispose()` 或 Cordis 生命周期释放。
- 异常包含可定位的上下文，包装异常时保留 `cause`；不吞掉异常或把失败伪装为成功。输出日志、配置、结果和轨迹时不得泄露 API key 等认证信息。
- 预热失败的调试信息只显示脱敏后的步骤和结构化错误原因，限制长度并保留末端原因。验证普通输出、错误分类和退出码不受调试开关影响。
- 使用 `node:path` 处理宿主路径；容器内路径明确使用 POSIX 语义。执行程序优先传独立的 executable / args，不把未经处理的输入拼成 shell 命令。
- 注释解释约束、原因和非显然的边界，不重复代码字面含义。变更公共类型、协议或结果结构时，同时检查序列化、续跑兼容和相关消费者。

### 插件开发规范

- 公共组件通过 `ctx.evaluator.register(role, name, validate, factory)` 注册。六类公共角色为 `benchmark`、`environment`、`scheduler`、`store`、`metrics`、`reporter`，同一角色下名称唯一。Cordis 模块声明 `inject = ["evaluator"]`，在 `apply(ctx)` 内注册。第三方从包根 `arsi-evaluator` 导入公共接口。
- 领域协议通过 `registerDomain` 声明组件槽、配置解析、结果校验和执行工厂。领域组件用 `registerComponent` 按版本化契约及名称注册，Harness 使用 solverContract、verifierContract，推理使用 driverContract。新增领域或执行能力应先复用公共角色。实验用 `benchmark` 选择来源。评测方式由 Profile 默认的 `protocol` 或允许的显式选择确定，`evaluation` 配置该方式的参数。`components` 和 `protocolOptions` 只用于内部配置。
- 插件默认配置通过 `ctx.evaluator.registerProfile()` 注册声明式 Profile，类型从包根导入。Profile 属于配置元数据，不增加执行组件类别；继承、版本和场景由解析层展开，避免在 Loader 或 Engine 中新增按 Benchmark 名称分支的默认值。内置 Harbor Profile YAML 随构建发布并纳入摘要，外部 Profile 随显式 patch 插件发布。
- 配置校验与实例创建分开。`validate` 校验类型、范围和未知字段，并给出明确错误；校验阶段不启动进程、访问模型或分配运行资源。模块导入和注册阶段也不启动评测工作。
- 执行组件工厂通过 `(config, runtime)` 获取组件参数及所需的模型和运行时认证。Metrics、Reporter 工厂仅接收报告所需的目录和路径解析能力，使用 `runtime.resolvePath()` 解析相对实验目录的路径。不要硬编码模型、key、用户目录或机器地址，也不要用全局可变状态串联实验。
- 内置组件在对应角色的 index.ts 注册，Metrics 和 Reporter 分别在 metrics/index.ts 和 reporters/index.ts 注册；内置 Protocol 与 Benchmark 在 src/domains/<领域>/benchmarks/index.ts 注册，src/plugins/index.ts 只组合注册入口。构建将仓库插件入口汇总到 dist/bundled-plugins.patch.yaml，注册表默认加载这份列表。其他外部插件由 `run --patch <path>` 显式追加，`--dry-run` 也使用相同参数。CLI 的 patch 路径相对当前工作目录解析；patch 的本地 JavaScript 模块路径和 npm 包从 patch 文件目录解析。当前 patch 仅支持 insert，条目使用 id 和 name；TypeScript 入口必须先编译。
- Ray 节点不接收协调端的本机 patch 路径；节点配置通过 EVALUATOR_NODE_CONFIG 的 pluginPatchPath 指向节点本地预装 patch，并以 patch 内容摘要和插件版本校验一致性。Ray Jobs 协调端通过部署环境变量 EVALUATOR_PLUGIN_PATCH_PATH 加载容器内预装 patch。
- 区分 patch 模块标识与组件注册名：patch 的 `id` 用于标识模块，patch 的 `name` 用于定位模块；实验中的 `{ name, config }` 选择组件并提供参数。不要为每个新插件增加专属 CLI 加载逻辑。
- Harness 遵循求解与验证边界：Solver 只接收公开任务和执行环境，不能读取答案、隐藏测试或 verifier 私有材料；Benchmark 负责准备与验证，Scheduler 负责调度，Store 负责持久化，Metrics/Reporter 基于已保存结果工作。
- 运行使用 Run、EvaluationUnit、Attempt 三层。内部步骤归领域。使用宿主提供的取消信号、资源租约和证据写入接口。跨尝试共享资源须声明作用域、并发策略和重建能力。Store 只接受当前版本。执行事实、assessment 和领域 result 分开记录。离线重建使用同一结果编解码器，不需要模型认证或重新运行评测。
- 执行过程通过 `runStage` 和 `resources.acquire` 声明范围与所有权。外部服务只能归还使用权，服务上的操作需要可核实的控制权。用 `resources.plan` 分开声明顺序和成功条件。清理超时后保留节点隔离记录，不能用迟到写入补改结果。详见[资源归属和清理](docs/development/resource-lifecycle.md)。
- 领域通过 `registerDomain` 注册，配置使用 `configCatalog()`。报告和只读诊断由贡献者声明。默认报告器和网络诊断不能导入领域实现。
- 安装运行时应验证发布包的平台、大小和摘要，只解包需要的文件。构建生成的元数据不得改写锁定的资源。用实际任务镜像核对动态库、配套程序及文件读写，确认主 Agent、子 Agent 与验证器能看到预期的工作区。Docker 的工具权限不自动扩展到宿主。
- 有资源的组件接入 Cordis effect 或相应的 `dispose` / `close` 生命周期，验证正常完成、失败和取消时都能释放资源。分布式组件不能假定其他节点共享本机文件路径。
- 插件改动检查配置校验、注册加载、契约行为及相关失败路径；涉及持久化或执行时还需检查产物和续跑。保持插件来源、版本记录和 Ray 节点部署一致，不绕过已有版本校验。

可运行的外部插件和 patch 示例见 [插件开发与加载说明](docs/development/plugins.md)和[独立评测方式示例](docs/development/add-domain.md)，配置与结果分别见[配置指南](docs/users/config.zh-CN.md)和[结果指南](docs/users/reference/results.zh-CN.md)。

### 评测产物

- Harness 默认以本次求解内置网关观察到的完整用量为准。覆盖不足时参考原生统计，保留一份有依据的总量并标明来源和完整性。网关只转发并观察，禁止为了采集用量而注入 `include_usage`、改写生成参数、切换认证方式或重试。工具限制、搜索补充和生成限额由独立评测策略处理。验证转发时比较原始请求与响应字节、首块到达时机和取消行为。
- ATIF 逐步用量仅归属到可识别的单次响应，按消息 ID 去重。供应商缺省的缓存、推理和费用保持未知。报告分别核对最终结果与含重试的运行累计，未收集的记录也计入完整率分母。
- 以 [产物规范](docs/users/reference/artifacts.zh-CN.md) 为准。SDK、CLI、YAML、进度和跨节点消息使用 unit。Harness 的题面、答案和外部标准字段保留原生含义。
- Harbor 产物按声明的服务和路径收集。确认可选产物缺失时保留归档索引、记录告警并继续判分，禁止用 main 中的同名文件补齐。必需产物缺失、Docker 故障、权限错误与取消分别处理。改动收集逻辑时验证部分缺失、全部缺失、同名路径、超时收尾和真实服务故障。
- 协议声明公开名称、领域输出和恢复策略。协调端锁定 manifest.units，各节点使用已分配的映射。按登记用途查找证据，不猜测路径。
- 指标组件返回 value 和 files，独立对象报告按对象重新计算。存储根据同一快照发布 results.jsonl、metrics/index.json、分类文件和报告。执行事实只从原始记录恢复。
- 模型网关在正常收尾时只对已发请求限时读取用量，不重发、不更改原生生成参数。明确取消时及时释放连接。用独立请求记录核对实际运行模型的进程和子进程是否经过网关，原生回退遵循字段口径，定价依据未知时不记录估算费用。
- 原生会话按顺序保留脱敏事件。ATIF 合并同一消息的流式片段，保留工具失败结果和诊断，进度更新不单独生成步骤。只有能唯一归属的请求可写步骤用量。失败轨迹与 accounting 使用同一份可恢复计数，保留失败状态和不完整标识。遇到时间戳回退时给出警告，按原始步骤顺序回放。
- 报告区分无有效判分与已判分但全部答错，提示仍在分母内的待运行题目。UTC 起止时间与记录耗时有明显差异时保留两者，不根据墙钟差值重算时长。
- Harness 以单次求解内的模型请求核算 Token，覆盖主 Agent、并行和嵌套子 Agent、重试及辅助调用。按供应商语义处理缓存和推理 Token。按请求覆盖累计帧，禁止叠加会话、工具与 ATIF 中的同一份用量。失败响应有用量时保留，未确认终态或任一步缺少计数时标记不完整。
- 缓存读取和写入是输入的子集，推理是输出的子集。保留明确上报的零，未提供的明细保持未知。仅凭可靠美元计费依据记录费用，按模型拆分与整体统计不得相加。最终结果与运行累计分别核算，命中率用相同记录的缓存读取合计除以输入合计。完整率检查三项基础计数，分母分别为选中题数、全部尝试数。
- ATIF `steps[].metrics` 只记录能由消息 ID、单次模型响应或明确调用边界归属到一个 Agent 步骤的用量。重复快照只计一次，工具结果和回放不重复记账。无法归属时省略对应字段，不填零，不把整轮、会话或代理合计分摊给步骤。流式消息优先按响应 ID 匹配最终计数。测试同时核对步骤归属和最终汇总，允许步骤合计小于完整求解用量。缓存汇总优先使用包含子调用的整次求解计数。
- 原生 CLI 的求解时限取当前阶段和整题的剩余预算，显式原生上限只能缩短时间。求解超时后仍可独立评分，报告分别按题统计求解超时、超时后完成评分和最终判分。外层超时、原生超时和普通失败都应在返回错误前保留已知用量，核对 ATIF、求解结果、模型明细和检查点，保留不完整标记。测试覆盖超时后继续评分和跳过评分。模型明细与已知总量的差额单列为未归属。
- 在交出用量帧前保存可恢复的计数，检查点只含数字。控制记录的解析应独立于日志截断。超时后继续评分也要恢复已知用量。修改统计逻辑时用独立计数核对输入、输出、合计和覆盖状态，覆盖并发、重复帧、失败重试、断流、取消、超时和日志截断。区分真实模型、真实运行时与受控回放。
- JiuwenSwarm 省略 runtime 与显式 latest 共用版本解析。提交端从配置的 Python 索引选择最新未撤回的正式版 workswarm wheel，最低支持 0.2.11。版本发现要验证 Simple API 的 JSON 和 HTML 响应，覆盖引号内的比较符与空撤回原因。归档精确版本，所有并发任务和续跑复用该版本。指定版本时跳过发现，查询或安装失败时不得静默降级。发布包、源码和本地解释器分别验证。先在尝试私有目录配置 SDK 绝对日志路径，再通过 JSONL 请求的 `workspace.cwd` 指定题目目录。禁止通过退出时删除题目文件清理日志。对照真实请求检查主 Agent、子 Agent、能力探测和后台建议，保留原生请求行为。仅该运行时对已发出的非流式请求留出最多 30 秒读取用量，不延长求解时限。验证迟到用量只记一次，超出窗口保留不完整状态，显式取消及时终止。
- JiuwenSwarm 按行校验 JSONL 请求、会话和序号。JSONL 按帧限长，旧 JSON 按整包限长。大规模会话分批写入脱敏原生事件，ATIF 通过相对路径和事件数引用，合并多步轨迹时同步调整路径。核对跨帧累计超限后的终帧、用量和失败前缀。中断时保存已验证的事件，缺失或损坏的终帧不能判为成功。兼容空载荷与空输出。工具调用前已记录的正文不能通过累计的 `result.output` 再写入最后一步。
- 新领域的验收应覆盖自定义根目录、证据用途、分类指标、独立报告、续跑、离线重建和路径安全。

## 本地多轮评测

- Docker 仅复用安装镜像。安装输入决定镜像身份，动态候选摘要参与实验锁定、续跑和回放。适配器从已核验的快照向新建私有目录交付，容器端验证实际内容。自定义构建确实读取的文件、依赖和安装脚本仍需进入安装身份。验证候选 A、B、C 和空基线在安装输入不变时复用同一最终镜像，内容各自正确。
- 每次 Attempt 新建容器、工作区和私有原生状态。保留原生 HOME、XDG、临时目录和工具变量的隔离。仅按协议延续同题步骤。同一用户的初始记忆只导入一次，切换执行用户时按实际 UID 隔离，复用目录前核对类型和归属。按资源用途和原生目标路径拒绝历史会话、日志、锁、未声明的数据库和登录材料。只允许显式声明并锁定的初始记忆，保留合法源码和 Skill 样例。Local 显式持久目录仍由使用方管理。
- Docker 安装与探测使用临时用户目录，默认探测工作目录独立。发布前检查受管状态目录，禁止通过 `docker commit` 固化求解状态。可选 tmpfs 只挂私有原生目录，日志、检查点、候选交付目录与题目工作区留在磁盘。验证并发、异常重试、超时判分和续跑，区分真实模型、真实容器与受控替身。
- 隔离网络的 Docker 求解容器按任务用户运行转发进程。仅在本次 Attempt 的数据卷内允许不同 UID 连接模型套接字，不挂载网关控制套接字。验证非 root 用户发出的 HTTP 请求真正到达网关，不能只探测本地转发端口。
- 续跑前区分结果复用和重新执行。依赖未完全锁定时只允许已完成且无待清理资源的结果复用，保留候选、运行时、配置、协议与来源校验。验证候选变化和需要新 Attempt 时仍拒绝续跑。
- 释放容器时一起删除从属匿名卷。保留具名卷和宿主挂载，禁止全局 prune。显式清理镜像时拒绝未知筛选条件，只有传入 `--yes` 才执行删除。
- 共享网络服务退出时保存退出证据，严格区分日志恢复与判分能力。已封存的日志无需重复停启，未确认清理仍须保留错误和停止派发。
- JiuwenSwarm 仅在 Docker 运行 0.2.11 时对私有目录的 `projects.json` 加锁超时最多重试两次。不能重放持锁操作。
- 供应商缺少用量时保留请求覆盖和不完整状态。相同账本的控制帧和检查点仅在请求范围和计数一致时互补缺失细分，不能将两个累计值相加。

## Git Commit 规范

提交信息采用以下格式，方括号内只选一个类型：

```text
[feature] 简短中文说明
[bug] 简短中文说明
[docs] 简短中文说明
```

- `feature`：新增或调整功能；代码重构按实际目的选择 `feature` 或 `bug`。
- `bug`：修复问题。
- `docs`：修改文档。
- message 保持简短，用一行概括主要改动，不展开实施过程或验证细节。
- message 不写作者信息，不添加 `Author`、`Co-authored-by` 或其他署名。
- 每个提交围绕一个明确目的；提交前检查 diff 和暂存区，只提交本次任务相关改动，不覆盖或夹带其他人的工作。
- 依赖变更同步更新 `package.json`、本地 `pnpm-lock.yaml` 和容器运行时 `package-lock.json`；使用 `npm install --package-lock-only --ignore-scripts` 更新容器锁，不用 npm 重装本地依赖。构建会检查容器锁与依赖声明的一致性。不提交 key、真实认证配置、依赖目录、构建产物、缓存或临时测试输出；不强制加入被忽略的临时文件。

示例：

```text
[feature] 支持固定种子的随机采样
[bug] 修复取消任务后的产物收集
[docs] 补充插件开发与加载说明
```

## 文档保留与只新增规则

- `docs/design/` 只保留文档日期距整理日不超过 14 天的设计；`docs/tasks/` 只保留不超过 5 天的任务记录，边界日期保留。按文档日期判断，不用文件修改时间延长保留期；无日期的旧文件以 Git 首次纳入日期为准。
- 同一天的文档分别集中到 `docs/design/YYYY-MM-DD/`、`docs/tasks/YYYY-MM-DD/`；保留独立文件，不将不同主题拼成一篇。新文件使用 `YYYY-MM-DD-<主题>.md` 或 `YYYY-MM-DD-<类型>-<主题>.md`，需要区分时加入当日序号。
- 历史 design/task **只新增，不回改**：后续设计修订、任务进展、验收与纠错新建当日文档，引用前文并说明补充或替代范围；不要把新结论追加到之前的文档，也不要回写其状态或结果。本次新建、尚未交付的记录可在本次工作中完成。
- 保留期清理、日期目录搬迁和必要的链接修正按本规则执行，历史正文不改写。过期文档从工作树移除，历史可从 Git 查询；需要继续引用时使用具体提交的历史链接，不保留失效的本地链接。
- 本规则取代此前“在原设计/原任务中持续追加”的要求；README、导航及 AGENTS.md 等入口与规则文件可按实际结构维护。

## 资源恢复和报告扩展

环境在准备与启动时都校验 `EnvironmentAccess`。公共 `phase` 与领域 `stage` 分开记录。跨进程资源在执行节点登记最小身份，禁止把控制凭据、工作目录、私有材料写入回传记录。插件用 `recoverResource` 检查归属。报告区块通过 `ReportBlock` 返回文字、表格和运行目录相对路径，由渲染器统一转义和定位。
