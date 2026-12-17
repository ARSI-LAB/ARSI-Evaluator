# Add a built-in plugin

> English | [中文](./add-built-in-plugin.md)

Identify the behavior that needs to change. Counting selected tasks and usable outcomes only requires a metric over saved results. Changing how an agent solves a task belongs in a `harness` component.

```mermaid
flowchart LR
  P[Cordis] --> R[register] --> C[Benchmark · Environment · Scheduler · Store · Metrics · Reporter]
  P --> D[registerDomain] --> H[Configuration · Execution · Results · Reporting · Diagnostics]
  P --> S[registerComponent] --> X[Solver · Verifier · Driver · Custom contract]
```

## Choose an extension point

| Change | Starting point | Registration |
| --- | --- | --- |
| Read a dataset, list load points or enumerate kernels | [Benchmarks in the relevant domain](benchmarks.en.md) | `register("benchmark", …)` and `registerProfile` |
| Start environments, schedule work or persist results | `environments`, `schedulers` or `stores` under [shared plugins](../../src/plugins/) | `register` with `environment`, `scheduler` or `store` |
| Compute metrics or render reports | [Metrics](../../src/plugins/metrics/index.ts) or [reporters](../../src/plugins/reporters/index.ts) | `register("metrics", …)` or `register("reporter", …)` |
| Replace an agent, private verifier or load generator | [Harness](../../src/domains/harness/) or [inference](../../src/domains/inference-engine/) | `registerComponent` with `solverContract`, `verifierContract` or `driverContract` |
| Define different units, execution and outcome semantics | [Add an evaluation protocol](add-domain.en.md) | `registerDomain` with any required domain components |

The six shared roles are `benchmark`, `environment`, `scheduler`, `store`, `metrics` and `reporter`. A role describes a component's job. A kernel metric, for instance, can apply only to operator evaluations. Keep the calculation in its domain and connect it through the shared registration entry point.

## Trace an existing implementation

Read `compute` in [duration.ts](../../src/plugins/metrics/duration.ts), then find the `duration` registration in [index.ts](../../src/plugins/metrics/index.ts). Merge the following entry into the top-level `metrics` list in an existing experiment. Keep the other metrics you want to compute.

```yaml
metrics:
  - name: duration
```

Follow the [worked example](built-in-role-development.en.md) to implement a new metric. For a separately published module, [load an external plugin with a patch](add-external-plugin.en.md). See [plugin development and loading](plugins.en.md) for registration, transport and cleanup.

[Resource lifecycle and extension points](resource-lifecycle.en.md)
