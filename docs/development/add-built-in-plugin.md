# 在仓库里增加插件

> [English](./add-built-in-plugin.en.md) | 中文

在仓库中增加内置插件时，先按职责选择注册入口。根据已保存的结果计算指标，用 `register` 注册公共角色。为 `harness` 增加作答方式，用 `registerComponent` 注册 Solver。需要定义新的评测协议时，用 `registerDomain` 注册领域。

```mermaid
flowchart LR
  P[Cordis] --> R[register] --> C[Benchmark · Environment · Scheduler · Store · Metrics · Reporter]
  P --> D[registerDomain] --> H[Configuration · Execution · Results · Reporting · Diagnostics]
  P --> S[registerComponent] --> X[Solver · Verifier · Driver · Custom contract]
```

## 选择入口

| 需要改变的行为 | 从哪里开始 | 注册方法 |
| --- | --- | --- |
| 解析题库、列出压测组合、读取候选算子 | [对应领域的 Benchmark](benchmarks.md) | `register("benchmark", …)` 和 `registerProfile` |
| 启动运行环境、分配工作、保存结果 | [公共插件目录](../../src/plugins/)下的 `environments`、`schedulers`、`stores` | `register`，角色名分别为 `environment`、`scheduler`、`store` |
| 从结果计算指标或排版报告 | [指标入口](../../src/plugins/metrics/index.ts)或[报告入口](../../src/plugins/reporters/index.ts) | `register("metrics", …)` 或 `register("reporter", …)` |
| 更换作答工具、私有验证器或发压工具 | [作答和验证](../../src/domains/harness/)或[推理引擎](../../src/domains/inference-engine/) | `registerComponent`，指定 `solverContract`、`verifierContract` 或 `driverContract` |
| 改变评测对象、执行过程和结果的含义 | [新增评测方式](add-domain.md) | `registerDomain`，按需声明自己的组件 |

`benchmark`、`environment`、`scheduler`、`store`、`metrics`、`reporter` 是六类公共角色。角色只说明组件负责哪一步。例如算子指标可以只在算子评测中使用。把具体算法放到相应领域，公共注册入口负责把它接进来。

## 跟着现有实现看一次

以耗时指标为例，先读 [duration.ts](../../src/plugins/metrics/duration.ts) 的 `compute`，再看 [index.ts](../../src/plugins/metrics/index.ts) 如何用名称 `duration` 注册。在一份有效实验 YAML 中，把以下内容合入顶层 `metrics`，保留仍要计算的其他指标。

```yaml
metrics:
  - name: duration
```

从 [完整示例](built-in-role-development.md) 学习怎样写一个新指标。若想单独发布或验证自己的模块，可以[用 patch 加载外部插件](add-external-plugin.md)。注册、传输与清理的详细要求见[插件开发与加载](plugins.md)。

[资源生命周期和扩展接口](resource-lifecycle.md)
