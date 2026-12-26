# 接入自定义评测领域

> [English](./add-domain.en.md) | 中文

当现有协议无法表达评测单元、执行步骤或结果含义时，需要注册新的领域协议。下面通过记忆评测插件，演示如何定义一段对话、执行记忆查询并汇总命中率。

如果只是增加题目，可以[接入新的基准](benchmarks.md)。如果已有记录足以计算新指标，可以[添加指标组件](built-in-role-development.md)。

以[记忆评测插件](../../tests/fixtures/memory/plugin.mjs)为例。先存入“城市是上海”，再询问城市名称。单独重跑最后一个问题会丢失上下文，因此把**一段对话**作为一个评测单元。

- **执行流程**由协议定义。一次尝试内依次写入、查询、评估，保存是否正确读回的结果 `recalled`。
- **评测指标**由指标组件计算。`recall` 用正确读回的对话数除以有效判分的对话数。没有有效判分时，指标值为 `null`，状态为 `unavailable`。

框架按对话调度，管理资源和清理，保存每次尝试并发布报告。详见[领域与公共框架如何分工](architecture.md#领域与公共框架如何分工)。

## 先跑一遍

在仓库根目录完成[构建](../users/installation.zh-CN.md)后，用 Bash 执行。示例只在本机回环地址启动一个临时服务，无需模型密钥。将文件复制到空目录，避免修改测试输入。

```bash
mkdir -p .scratch/memory-guide
cp tests/fixtures/memory/{experiment.yaml,patch.yaml,plugin.mjs} .scratch/memory-guide/
cd .scratch/memory-guide
node ../../dist/cli.js run experiment.yaml --patch patch.yaml --dry-run
node ../../dist/cli.js run experiment.yaml --patch patch.yaml
node ../../dist/cli.js run experiment.yaml --patch patch.yaml --resume
```

预览会选出 `conversation/1`。第二次执行带 `--resume`，已完成的对话不会再跑。将下面的 `<run-id>` 换成上一步打印的目录名。

```bash
node ../../dist/cli.js report results/<run-id>
cd ../..
pnpm exec vitest run tests/integration/domain-protocol.test.ts
```

报告中的 `Memory recall` 应为 `1`。这是检查接入方法的本地示例。它只验证读回了刚才写入的值，无法衡量真实记忆系统的能力。

## 顺着示例读代码

| 要决定的事 | 示例怎样做 | 哪些工作可以交给框架 |
| --- | --- | --- |
| 选什么 | `register("benchmark", …)` 提供来源。`enumerate` 列出对话，`prepare` 返回同一 `id` 的历史和问题 | 按 ID 选取、分配执行位置、记录每次尝试 |
| 怎样配置 | `registerProfile` 声明默认 `memory` 和可选 `memory-once`。`normalize` 检查 `evaluation.namespace`，选用 `loopback` | 合并默认值、检查覆盖范围和组件配置 |
| 谁提供记忆 | `registerComponent` 用 `memory.backend@1` 声明必须能启动监听的后端。`components.backend` 选择这个约定 | 创建组件并检查类型，同名实现按契约区分 |
| 怎样测 | `registerDomain` 的 `execution.create` 返回协议。`parseTask` 检查输入，`execute` 通过 `context.component` 取到后端，再用 `runStage` 执行写入、查询和评估 | 超时、取消、阶段耗时和资源清理 |
| 保存什么 | `evidence.write` 保存 `observations/answer.json`。`codec.parse` 只接受一个布尔字段 `recalled`，`assess` 给出结论 | 写入 `memories/`、记录执行状态、保存文件清单 |
| 怎样汇总 | 指标 `recall` 统计有效对话中的命中比例。`markdown` 展示它 | 重读保存的结果并校验，不再启动后端 |

`evaluation.namespace` 只用于记忆评测，因此由插件解析和校验。新增这种评测不需要在公共配置里增加 `backend` 字段，也不需要修改调度器或主执行流程。

例子用 `reporting.sections` 提供业务内容，通过 `unitReports` 申请独立报告。默认 Markdown 报告器合并领域和基准的内容。基准的 `doctor` 检查会说明服务的启动时机。命中率保存在 `metrics/quality/recall.json`，不需要生成 Agent 轨迹。

## 资源和续跑

默认用 `context.resources.acquire` 为单次尝试创建资源，声明 `ownership: "owned"`、`create` 和 `cleanup.release`。需要共享时，在协议的 `resources` 中声明键、范围（`run` 或 `worker`）、访问方式（`shared` 或 `exclusive`）及状态。多个独占资源按声明顺序获取。长操作使用传入的取消信号。

这里的服务按运行共享，执行对话时独占。`memory` 可以从头重建服务并重新写入历史。把实验顶层设为 `protocol: memory-once` 后，资源声明变为 `stateful`，最终的 `protocol.recovery` 会是 `single-run`，必须重新开始。无法在多次尝试间保留资源的调度器会拒绝这类共享声明。

## 给自己的协议做检查

1. 用正常输入和错误输入分别检查枚举、任务 ID 和结果格式。`--dry-run` 只检查配置和选取，不会验证实际执行。
2. 试一次失败和取消，确认已分配的资源会释放，部分证据不会被算作成功。
3. 停掉服务后重建报告。检查损坏的结果会被拒绝，重新计算的指标与原报告一致。
4. 按协议声明测试续跑或拒绝续跑。共享资源的状态会影响成绩时，禁止把两次独立运行拼在一起。

[插件注册接口](plugins.md) · [源码架构](architecture.md) · [结果文件](../users/reference/results.zh-CN.md) · [完整测试](../../tests/integration/domain-protocol.test.ts)

[资源生命周期和扩展接口](resource-lifecycle.md)

## 提供可复用的报告内容

`sections` 返回有稳定 ID 的区块。`blocks` 支持标题、文字、列表、提示、表格和证据链接。表格行与列宽度必须相同。组件提交原始文字和相对运行目录的路径，渲染器负责转义、路径校验与独立报告的链接前缀。离线重建只读取快照和指标。

```ts
const reporting: ReportContributor = {
  id: "memory",
  sections({ snapshot }) {
    return [{ id: "coverage", blocks: [
      { type: "heading", level: 2, text: "Memory Evaluation" },
      { type: "table", columns: ["Selected", "Recorded"],
        rows: [[snapshot.run.units.length, snapshot.records.length]] },
      { type: "evidence", label: "Results", path: "results.jsonl" },
    ] }];
  },
};
```
