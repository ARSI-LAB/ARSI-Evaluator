# 组件注册与验收

先用[组件选择表](README.md#第一次新增组件)确定扩展点。
变更涉及执行或结果时，还要核对[资源生命周期](resource-lifecycle.md)和[结果验收](result-rules.md)。

## 角色与协议

公共组件通过 `ctx.evaluator.register(role, name, validate, factory)` 注册。
六类公共角色为 `benchmark`、`environment`、`scheduler`、`store`、`metrics`、`reporter`，同一角色下名称唯一。
Cordis 模块声明 `inject = ["evaluator"]`，在 `apply(ctx)` 内注册。
第三方从包根 `arsi-evaluator` 导入公共接口。

领域协议通过 `registerDomain` 声明组件槽、配置解析、结果校验和执行工厂。
领域组件用 `registerComponent` 按版本化契约及名称注册，Harness 使用 solverContract、verifierContract，推理使用 driverContract。
新增领域或执行能力应先复用公共角色。
实验用 `benchmark` 选择来源。
评测方式由 Profile 默认的 `protocol` 或允许的显式选择确定，`evaluation` 配置该方式的参数。
`components` 和 `protocolOptions` 只用于内部配置。

插件默认配置通过 `ctx.evaluator.registerProfile()` 注册声明式 Profile，类型从包根导入。
Profile 属于配置元数据，不增加执行组件类别；继承、版本和场景由解析层展开，避免在 Loader 或 Engine 中新增按 Benchmark 名称分支的默认值。
内置 Harbor Profile YAML 随构建发布并纳入摘要，外部 Profile 随显式 patch 插件发布。

配置使用 `configCatalog()`。领域定义分开声明配置、组件、执行和结果，报告和诊断在装配时按选择收集。
报告和只读诊断由贡献者声明。
默认报告器和网络诊断不能导入领域实现。

新增 AISBench 负载沿用同一名称和指标组件。
预热时外部插件实现 `benchmark.planRun()` 和 `scheduler.prepareUnits()`，本机环境提供 `environment.materialize()`，远端 Scheduler 还需提供 `setupPreparation()`。

## 校验与创建

配置校验与实例创建分开。
`validate` 校验类型、范围和未知字段，并给出明确错误；校验阶段不启动进程、访问模型或分配运行资源。
模块导入和注册阶段也不启动评测工作。

执行组件工厂通过 `(config, runtime)` 获取组件参数及所需的模型和运行时认证。
Metrics、Reporter 工厂仅接收报告所需的目录和路径解析能力，使用 `runtime.resolvePath()` 解析相对实验目录的路径。
不要硬编码模型、key、用户目录或机器地址，也不要用全局可变状态串联实验。

## 插件加载与分发

内置组件在对应角色的 `index.ts` 注册，见 [Metrics](../../src/plugins/metrics/index.ts) 和 [Reporter](../../src/plugins/reporters/index.ts)。
内置 Protocol 与 Benchmark 在 `src/domains/<领域>/benchmarks/index.ts` 注册，[组合入口](../../src/plugins/index.ts)只汇总注册。
构建将仓库插件入口汇总到 dist/bundled-plugins.patch.yaml，注册表默认加载这份列表。
[加载模块](../../src/application/plugins/load-module.ts)时会执行模块代码。对来源未知的 patch 和依赖先做静态审查，确认可信后再用于命令。
其他外部插件由 `run --patch <path>` 显式追加，`--dry-run` 也使用相同参数。
CLI 的 patch 路径相对当前工作目录解析；patch 的本地 JavaScript 模块路径和 npm 包从 patch 文件目录解析。
当前 patch 仅支持 insert，条目使用 id 和 name；TypeScript 入口必须先编译。

区分 patch 模块标识与组件注册名：patch 的 `id` 用于标识模块，patch 的 `name` 用于定位模块；实验中的 `{ name, config }` 选择组件并提供参数。
不要为每个新插件增加专属 CLI 加载逻辑。

Ray 节点不接收协调端的本机 patch 路径；节点配置通过 EVALUATOR_NODE_CONFIG 的 pluginPatchPath 指向节点本地预装 patch，并以 patch 内容摘要和插件版本校验一致性。
Ray Jobs 协调端通过部署环境变量 EVALUATOR_PLUGIN_PATCH_PATH 加载容器内预装 patch。

可运行的外部插件和 patch 示例见 [插件开发与加载说明](plugins.md)和[独立评测方式示例](add-domain.md)，配置与结果分别见[配置指南](../users/config.zh-CN.md)和[结果指南](../users/reference/results.zh-CN.md)。

## 执行与验收

先按[评测可信度](evaluation-integrity.md)检查公开输入、验证材料和结果语义。
Benchmark 负责准备与验证，Scheduler 负责调度，Store 负责持久化，Metrics 和 Reporter 基于已保存结果工作。
Store 只接受当前版本。离线重建使用同一结果编解码器，无需模型认证或重新运行评测。

执行时使用宿主提供的取消信号、资源租约和证据写入接口。
跨尝试共享资源须声明作用域、并发策略和重建能力。
按[资源归属和清理](resource-lifecycle.md)分别声明 `resources.plan` 的顺序和成功条件，区分外部服务使用权和操作控制权。

有资源的组件接入 Cordis effect 或相应的 `dispose` / `close` 生命周期，验证正常完成、失败和取消时都能释放资源。
分布式组件不能假定其他节点共享本机文件路径。

按[验收指南](verification.md)检查配置校验、注册加载、契约行为及相关失败路径；涉及持久化或执行时还需检查产物和续跑。
保持插件来源、版本记录和 Ray 节点部署一致，不绕过已有版本校验。

新领域的验收应覆盖自定义根目录、证据用途、分类指标、独立报告、续跑、离线重建和路径安全。

## 实验基线

基线 Playbook 使用所选 Harness 的原生配置，不额外加载 Skill、插件或场景提示，也不要求用户提供扩展目录。
遵循题库公开指令和原生提交、收集规则，不代替 Agent 完成提交。
资源对照实验单独命名，在 YAML 和说明中标明与基线的差异。

`playbook/` 随包分发。
`playbook/resources/` 只收录资源示例 YAML 直接引用的文件，在[资源说明](../../playbook/resources/README.md)中列出对应基线和加载方式。
仅用于模拟行为、返回固定结果或验证加载流程的资源放入 `tests/fixtures/harness-resources/`，正式实验不能依赖 `tests/fixtures/`。

[开发入口](../../AGENTS.md) · [验证与提交](../../CONTRIBUTING.md)
