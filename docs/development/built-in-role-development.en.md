# Add a metric to an existing role

> English | [中文](./built-in-role-development.md)

This example implements `assessed-count`. Suppose two tasks were selected. One answer was wrong and the other task's verifier never started. We want “2 selected, 1 assessed.” The wrong answer has a definite outcome. Accuracy is a separate metric.

The example name becomes available after you add the code and rebuild. To try an existing metric, see [extension points](add-built-in-plugin.en.md).

## 1. Read saved results

Create `src/plugins/metrics/assessed-count.ts`. `selectedRecords` checks the currently selected records. `isEvaluationComplete` uses both execution status and assessment. Superseded attempts stay in history without counting twice.

```ts
import type { Metrics } from "../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../core/contracts/result.js";
import { isEvaluationComplete } from "../../core/results/evaluation-outcome.js";
import { selectedRecords } from "./records.js";

export class AssessedCountMetrics implements Metrics {
  readonly name = "assessed-count";

  async compute(snapshot: ResultSnapshot): ReturnType<Metrics["compute"]> {
    const current = selectedRecords(snapshot);
    // Keep pending units in selected. Only valid assessments contribute to assessed.
    const value = {
      selected: snapshot.run.units.length,
      assessed: current.filter(isEvaluationComplete).length,
    };
    // The category and group determine the output path. The sample count covers the full selection.
    return { value, files: [{ category: "quality", group: "assessed-count",
      version: 1, status: "complete", scope: "selected-results",
      definitions: [{ id: "assessed-count", version: 1, unit: "count", population: "selected-units",
        aggregation: "count", samples: snapshot.run.units.length }], data: value }] };
  }
}
```

`selected` includes pending tasks. `assessed` includes valid wrong answers, valid zeros from agent deadlines and valid unscored measurements. It preserves missing judgements as missing and does not require `passed`.

## 2. Register the implementation

Add this import to the [metrics entry point](../../src/plugins/metrics/index.ts).

```ts
import { AssessedCountMetrics } from "./assessed-count.js";
```

Add this line in `apply(ctx)` after the `empty` validator in that file. `empty` rejects unknown configuration fields.

```ts
ctx.evaluator.register("metrics", "assessed-count", empty, () => new AssessedCountMetrics());
```

This uses the existing `metrics` role and experiment field. The calculation only needs the snapshot, so rebuilding a report requires no model, container or accelerator.

## 3. Select the metric

At the repository root, copy the experiment and append the YAML fragment to the copy. Merge into an existing `metrics` list to avoid duplicate keys.

```bash
mkdir -p .scratch/metric-example
cp playbook/gsm8k/gsm8k-quick-start.yaml .scratch/metric-example/experiment.yaml
```

```yaml
metrics:
  - name: success-rate
  - name: assessed-count
```

Configure the model as in the [quick start](../users/quick-start.md). Check types, build, run the existing regression tests and try the example. The last command sends requests to the model.

```bash
pnpm typecheck
pnpm build
pnpm exec vitest run tests/unit/metrics.test.ts tests/integration/plugin-loading.test.ts
node dist/cli.js inspect .scratch/metric-example/experiment.yaml
node dist/cli.js run .scratch/metric-example/experiment.yaml
```

## 4. Verify the counts

- Look for `assessed-count` in `experiment.metrics` in the inspection output. Check `metrics/quality/assessed-count.json` in the run directory. Both counts should be 2 when both answers are graded, even if an answer was wrong.
- Recompute with `node dist/cli.js report <run-dir>`. The counts should be identical with the model offline.
- Add tests for a valid zero, unavailable verification, multiple attempts for one task, no records and a corrupt snapshot. Existing tests only cover existing implementations.

Keep domain metrics in `src/domains/<domain>/metrics/` and use the domain decoder for observations. See [Artifact specification](../users/reference/artifacts.md) for categories and versions.
