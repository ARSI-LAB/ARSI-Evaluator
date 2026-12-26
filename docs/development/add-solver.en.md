# Add a Solver

> English | [中文](./add-solver.md)

This example adds a built-in Solver called `fixed-answer`. It returns an answer from YAML and runs the full evaluation on one local multiple-choice question.

You will edit two source files. Create `src/domains/harness/solvers/fixed-answer.ts` and register it in `src/domains/harness/solvers/index.ts`. Put the test CSV and YAML under `.scratch/solver-example/`. Follow the [installation guide](../users/installation.md) to install dependencies, then run the commands below from the repository root in Bash or WSL.

This is a `harness` component. Register it with `registerComponent(solverContract, …)` and select it via `evaluation.solver.name`. For load generators or existing kernels, see [extension points](add-built-in-plugin.en.md).

![Implement fixed-answer, register it with solverContract and select it with evaluation.solver.name](imgs/03-flowchart-add-solver.png)

## Minimal example

### 1. Write the Solver

Create `src/domains/harness/solvers/fixed-answer.ts`. `parseFixedAnswerConfig()` accepts one non-empty `answer` string. `solve()` returns that text and saves two files that record this execution.

```ts
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TrajectoryWriter } from "../../../core/artifacts/trajectory.js";
import type { Solver } from "../contracts/solver.js";

export function parseFixedAnswerConfig(value: unknown): { answer: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("fixed-answer config must be an object");
  }
  if (!("answer" in value) || typeof value.answer !== "string" || value.answer.trim() === "" ||
      Object.keys(value).some(key => key !== "answer")) {
    throw new TypeError("fixed-answer config requires only a non-empty answer string");
  }
  return { answer: value.answer };
}

export function createFixedAnswerSolver(config: { answer: string }): Solver {
  return {
    requirements() { return []; },
    async solve(input, _session, context) {
      const { key, paths, signal } = context;
      signal.throwIfAborted();
      // The answer comes from the config, so no model tokens are consumed.
      const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      // Keep the task ID and answer in the session log for this attempt.
      await writeFile(join(paths.execution, "session.jsonl"), JSON.stringify({ unitId: input.id, answer: config.answer }) + "\n",
        { encoding: "utf8", mode: 0o600, signal });
      // Record the prompt, usage and final answer in order, and close the writer even on failure.
      const writer = new TrajectoryWriter(join(paths.execution, "trajectory.json"), key);
      try {
        await writer.append("start", { solver: "fixed-answer", prompt: input.prompt });
        await writer.append("usage", usage);
        await writer.append("end", { status: "completed", finalText: config.answer });
      } finally { await writer.close(); }
      return { finalText: config.answer, usage };
    },
  };
}
```

### 2. Register the name `fixed-answer`

Add this import at the top of [`src/domains/harness/solvers/index.ts`](../../src/domains/harness/solvers/index.ts).

```ts
import { createFixedAnswerSolver, parseFixedAnswerConfig } from "./fixed-answer.js";
```

Add this line inside the existing `apply(ctx)` function in the same file. The second argument, `fixed-answer`, is the name you will use in YAML.

```ts
ctx.evaluator.registerComponent(solverContract, "fixed-answer", parseFixedAnswerConfig, createFixedAnswerSolver);
```

### 3. Add one local question and an experiment file

Run `mkdir -p .scratch/solver-example`. Create `gpqa.csv` in that directory with these two lines.

```csv
Question,Correct Answer,Incorrect Answer 1,Incorrect Answer 2,Incorrect Answer 3
What is 6 times 7?,42,36,40,49
```

Create `experiment.yaml` in the same directory. `benchmark.config.localPath` points to the CSV. `evaluation.solver.name` selects the Solver you registered, and `evaluation.solver.config.answer` is the text it will return.

```yaml
services:
  default:
    model: unused-example
    base_url: http://127.0.0.1:1/v1
    api_key: ${EXAMPLE_SOLVER_KEY}
benchmark:
  name: gpqa
  config:
    localPath: ./gpqa.csv
environment: local
run:
  maxUnits: 1
output:
  directory: ./results
evaluation:
  solver:
    name: fixed-answer
    service: default
    config:
      answer: "Answer: A"
```

### 4. Check the configuration and run one question

The commands use placeholder model settings and credentials. This Solver returns the fixed answer without making a model request.

```bash
export EXAMPLE_SOLVER_KEY=fixture-only
pnpm typecheck
pnpm build
node dist/cli.js inspect .scratch/solver-example/experiment.yaml
node dist/cli.js run .scratch/solver-example/experiment.yaml
```

Check these results.

- The `inspect` output shows `fixed-answer` at `experiment.evaluation.solver.name`.
- `run` prints the results directory. Find the attempt's `result.json` there and check that `result.payload.solve.finalText` is `Answer: A`, `executionStatus` is `completed`, and `assessment.status` is `valid`. GPQA shuffles the choices, so a score of zero is fine for this check.
- The same attempt directory contains `agent/trajectory.json` and `agent/session.jsonl`.

To check that validation works, set `answer` to a number and rerun `inspect`. It should report an error.

## Next steps

See the [Solver development reference](solver-development.en.md) to call a model, install a runtime, or start a child process.
