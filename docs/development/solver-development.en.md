# Solver Development Reference

> English | [中文](./solver-development.md)

[Add a Solver](add-solver.en.md) walks through your first controlled run. Use this reference when adding model calls, runtime requirements, or processes.

## Choose the Solver methods

Implement `requirements()` and `solve(input, session, context)` from the [Solver contract](../../src/domains/harness/contracts/solver.ts). Declare required runtimes in `requirements()`. Return `finalText` and token usage from `solve()`. Use `null` for unknown usage. Use `0` when the Solver made no model calls.

To bind a process or initialize state at attempt startup, implement `prepare(session, context)` and return a `PreparedSolver`. Evaluator invokes its `solve()`, and `dispose(signal)` releases its resources. Pass `context.signal` to operations and cover normal completion, failure, and cancellation. Attach resources shared across attempts to the Cordis plugin lifecycle.

Implement `provenance()` when resume requires a stable model or runtime identity. Return identifiers that can be saved without credentials, temporary directories, or host paths.

## Bind services and save evidence

Use `bindComponentService(runtime)` for the model and credentials selected by `evaluation.solver.service`. Pass `context.signal` to model requests. See [`choice-logprobs`](../../src/domains/harness/solvers/choice-logprobs.ts) and its [registration factory](../../src/domains/harness/solvers/index.ts). The Solver consumes public task input and the execution environment. The Benchmark or Verifier handles scoring. See [Solver in a standalone project](external-plugins.en.md#solver-in-a-standalone-project) for compiling and loading an external Solver.

Write an ATIF-v1.7 `trajectory.json` and a backend-specific `session.jsonl` under `context.paths.execution`. External plugins can import `TrajectoryWriter` from the package root. Supply redacted inputs, messages, tool calls and results in order, then close the writer. Step IDs start at 1 and `extra.complete` records receipt of the terminal event. See the [minimal example](add-solver.en.md#minimal-example).

For CLI integrations, use a test service that independently logs requests from the main process, delegates and auxiliary calls. Workers may reload configuration in a fresh process. Bind the attempt relay before startup and allow a bounded interval for already dispatched requests on normal exit. Select one reliable aggregate when relay and native session records overlap. See [usage and fallback rules](../users/reference/results.md#harness-token-usage).

Keep native progress events in the session log. Assemble ATIF fragments by message and match tool results, including errors, by call ID. Write `steps[].metrics` only when the request belongs to one identifiable assistant step. On CLI failure, stop producers and recover known counters before recording the error and sealing the incomplete trajectory. Check original events, the trajectory and the final result against an independent count.

## Declare runtime installation

When Solver `runtimeInstallation()` returns `RuntimeInstallation`, it may set `cacheName`, e.g. example-agent-1.0.0. Local paths are `<root>/<cacheName>/<12-char-hash>`; the default name is runtime. Names accept 1–48 lowercase ASCII letters/digits/dots/hyphens, with alphanumeric ends, excluding Windows reserved devices. Names affect local paths only; the digest still covers id/platform/files/commands, leaving Docker identity unchanged. Install directly in final directories so commands may persist absolute {root}. See [runtime caches](../users/installation.md#local-runtime-cache-and-windows-path-length).

Use `runtimeInstallation()` to describe files, commands, and probes. Let the Environment perform installation on the target. Keep installation out of registration and configuration validation.

The Docker builder runs only `commands`. After copying the installation to the task image and restoring the task user, Docker runs `probes`. This lets a dynamically linked CLI use libraries supplied by the task image. Probe the real entry point to check its version and dependencies. A failed probe prevents image publication. Changing the probes invalidates the cached image. Ray workers running Docker follow the same process.

## Verify the implementation

- Use `inspect` to check the registered name, configuration types, unknown fields, and service binding.
- Run a controlled experiment and check `finalText`, usage, scoring, and artifacts. For a Solver that calls a model or starts tools, cover exit and cleanup after failure, timeout, and cancellation.
- If the implementation declares additional runtimes or requires Docker or Ray, verify installation and execution in the corresponding environment. The local example covers local execution.

## Image and PDF inputs

An optional `inputModalities` on a Solver or PreparedSolver declares supported inputs. The default is text only. See [multimodal development](multimodal.en.md) for message conversion, capability checks and examples.
