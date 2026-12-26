# Add a custom evaluation domain

> English | [中文](./add-domain.md)

Register a domain protocol when existing protocols cannot describe your evaluation units, workflow or results. Use the memory plugin below to see how a conversation becomes a unit of evaluation and how the protocol measures and reports recall.

For a new dataset, [add a benchmark](benchmarks.en.md). If saved results already contain the data needed for a new metric, [add a metric component](built-in-role-development.en.md).

The [memory evaluation plugin](../../tests/fixtures/memory/plugin.mjs) stores “the city is Shanghai” and asks for the city later. Retrying the question alone would lose the context, so **one conversation** is the unit of evaluation.

- **Workflow.** The protocol writes, retrieves, and evaluates within one attempt. It records whether the retrieved answer was correct in `recalled`.
- **Metrics.** The `recall` metric divides correct retrievals by conversations with valid assessments. With no valid assessments, its value is `null` and its status is `unavailable`.

The framework schedules conversations, manages resources and cleanup, saves attempts, and publishes reports. See [how domains and the framework work together](architecture.en.md#how-domains-and-the-framework-work-together).

## Run the example

[Build the repository](../users/installation.md) and use Bash at the repository root. The example starts a temporary service on loopback and requires no model credentials. Use an empty working directory to keep generated files out of the fixture.

```bash
mkdir -p .scratch/memory-guide
cp tests/fixtures/memory/{experiment.yaml,patch.yaml,plugin.mjs} .scratch/memory-guide/
cd .scratch/memory-guide
node ../../dist/cli.js run experiment.yaml --patch patch.yaml --dry-run
node ../../dist/cli.js run experiment.yaml --patch patch.yaml
node ../../dist/cli.js run experiment.yaml --patch patch.yaml --resume
```

The preview selects `conversation/1`. The invocation with `--resume` reuses the completed conversation. Substitute the directory name printed by the command for `<run-id>` below.

```bash
node ../../dist/cli.js report results/<run-id>
cd ../..
pnpm exec vitest run tests/integration/domain-protocol.test.ts
```

The report should show `Memory recall` equal to `1`. This local example checks the integration by reading back one stored value. It provides no evidence about a production memory system.

## Follow the code

| Decision | Implementation in the example | What the host handles |
| --- | --- | --- |
| What to select | `register("benchmark", …)` exposes the source. `enumerate` lists conversations and `prepare` returns a history and query with the same `id` | Selection, placement and attempt tracking |
| How to configure it | `registerProfile` sets `memory` as the default and permits `memory-once`. `normalize` checks `evaluation.namespace` and selects `loopback` | Applying defaults and validating overrides and components |
| Who provides memory | `registerComponent` uses `memory.backend@1` to require a backend that can start a listener. `components.backend` binds that contract | Constructing and checking components, resolving names within each contract |
| What to do | `execution.create` in `registerDomain` returns the protocol. `parseTask` checks input. `execute` gets the backend via `context.component` and runs write, retrieve and evaluate via `runStage` | Deadlines, cancellation, stage timings and cleanup |
| What to save | `evidence.write` saves `observations/answer.json`. `codec.parse` accepts only a boolean `recalled` and `assess` returns the conclusion | Writing to `memories/`, recording execution facts and listing files |
| How to summarize it | The `recall` metric counts hits among valid conversations. `markdown` renders the ratio | Reloading and checking saved results without starting the backend |

The plugin owns `evaluation.namespace`. Adding memory evaluation requires no public top-level `backend` option or changes to scheduling and core execution.

Before running the example, use the benchmark's `doctor` check to see when the service starts. After the run, read the recall rate from `metrics/quality/recall.json`. The metric uses saved results and requires no agent trajectory. The plugin declares report sections with `reporting.sections` and requests individual reports with `unitReports`, so the default Markdown reporter can combine domain and benchmark content.

## Resources and recovery

Use `context.resources.acquire` with `ownership: "owned"`, `create` and `cleanup.release` for an attempt-private resource by default. For sharing, declare a key, scope (`run` or `worker`), access (`shared` or `exclusive`) and state in `resources`. Acquire multiple exclusive resources in declaration order. Pass the cancellation signal into long operations.

The example shares a listener across the run and gives each conversation exclusive access. `memory` can rebuild the service and replay the history. Setting top-level `protocol: memory-once` declares a `stateful` resource. This forces `protocol.recovery` to `single-run`. Start a fresh run to repeat it. A scheduler that cannot retain resources across attempts will reject shared declarations.

## Check your own protocol

1. Check enumeration, stable task IDs and result validation with both valid and invalid inputs. `--dry-run` checks configuration and selection only.
2. Exercise failure and cancellation. Confirm resources are released and partial evidence cannot turn a failure into a success.
3. Stop the backend and rebuild the report. Check that corrupt results are rejected and valid inputs reproduce the original metrics.
4. Test resume or its rejection according to the declared policy. Keep runs separate when shared state affects scoring.

[Plugin registration](plugins.en.md) · [Architecture](architecture.en.md) · [Result files](../users/reference/results.md) · [Complete tests](../../tests/integration/domain-protocol.test.ts)

[Resource lifecycle and extension points](resource-lifecycle.en.md)

## Contributing report content

Return sections with stable IDs. Use headings, text, lists, notices, tables and evidence links in `blocks`. Each row must match the header width. Provide plain text and run-relative paths. The renderer escapes values, validates paths and resolves links for unit reports. Offline rebuilding uses only the snapshot and metrics.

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
