# 在已有角色下添加一个指标

> [English](./built-in-role-development.en.md) | 中文

这里实现一个示例指标 `assessed-count`。假设选了两题，一题答错，另一题的验证器没有启动。我们希望报告“选了 2 题，有效评测 1 题”。答错的那一题有明确结论。这和计算正确率是两件事。

下面的名称需要在完成示例代码并重新构建后才能使用。若想先试现有指标，见[选择插件入口](add-built-in-plugin.md)。

## 1. 读取已保存的结果

在 `src/plugins/metrics/assessed-count.ts` 新建以下实现。`selectedRecords` 校验当前选中的记录，`isEvaluationComplete` 结合执行状态与评测结论判断是否有效。补测前的记录保留在历史中，不会重复计数。

```ts
import type { Metrics } from "../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../core/contracts/result.js";
import { isEvaluationComplete } from "../../core/results/evaluation-outcome.js";
import { selectedRecords } from "./records.js";

export class AssessedCountMetrics implements Metrics {
  readonly name = "assessed-count";

  async compute(snapshot: ResultSnapshot): ReturnType<Metrics["compute"]> {
    const current = selectedRecords(snapshot);
    // selected 包含待执行的评测单元，assessed 只统计已有有效结论的单元。
    const value = {
      selected: snapshot.run.units.length,
      assessed: current.filter(isEvaluationComplete).length,
    };
    // category 和 group 决定指标文件路径，samples 按全部选中的评测单元计数。
    return { value, files: [{ category: "quality", group: "assessed-count",
      version: 1, status: "complete", scope: "selected-results",
      definitions: [{ id: "assessed-count", version: 1, unit: "count", population: "selected-units",
        aggregation: "count", samples: snapshot.run.units.length }], data: value }] };
  }
}
```

`selected` 包含尚未完成的任务。`assessed` 包含判错的有效结果、合法的智能体超时零分和有效但没有分数的测量。它不会把缺失的判定当作零分，也不要求每条记录有 `passed`。

## 2. 在现有入口注册

在[指标入口](../../src/plugins/metrics/index.ts)的导入区加入以下代码。

```ts
import { AssessedCountMetrics } from "./assessed-count.js";
```

在同一文件的 `apply(ctx)` 中，紧接 `empty` 校验函数之后加入以下注册。`empty` 会拒绝未知配置字段。

```ts
ctx.evaluator.register("metrics", "assessed-count", empty, () => new AssessedCountMetrics());
```

公共角色和实验字段沿用 `metrics`。指标只用快照即可计算，离线生成报告时不需要模型、容器或设备。

## 3. 选用新指标

在仓库根目录复制实验，把 YAML 片段追加到副本。已有 `metrics` 时合并列表，避免产生重复键。

```bash
mkdir -p .scratch/metric-example
cp playbook/gsm8k/gsm8k-quick-start.yaml .scratch/metric-example/experiment.yaml
```

```yaml
metrics:
  - name: success-rate
  - name: assessed-count
```

按[快速入门](../users/quick-start.zh-CN.md)设置模型服务，再检查类型、构建、运行已有回归测试和示例。最后一条命令会请求模型。

```bash
pnpm typecheck
pnpm build
pnpm exec vitest run tests/unit/metrics.test.ts tests/integration/plugin-loading.test.ts
node dist/cli.js inspect .scratch/metric-example/experiment.yaml
node dist/cli.js run .scratch/metric-example/experiment.yaml
```

## 4. 检查数字

- 在 `inspect` 中确认 `experiment.metrics` 包含 `assessed-count`。检查运行目录的 `metrics/quality/assessed-count.json`，两题都正常判完时两个计数都为 2，即便有题答错。
- 用 `node dist/cli.js report <run-dir>` 从保存的记录重算。无论是否能连接模型，计数应一致。
- 给新代码补测试，覆盖一条有效零分、一条验证不可用、同一题多次尝试、无记录和损坏的快照。现有测试只覆盖已有实现。

领域指标实现放在 `src/domains/<领域>/metrics/`，统计所需业务数据由领域解码器读取。分类和版本见 [产物规范](../users/reference/artifacts.zh-CN.md)。
