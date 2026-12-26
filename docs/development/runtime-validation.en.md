# Runtime and Concurrency Validation

> English | [中文](./runtime-validation.md)

When changing Evaluator, record controlled runtime tests separately from manual capacity measurements. The fixtures use test-specific settings that differ from user defaults. Run all commands from the repository root.

[Developer guides](README.en.md) · [Concurrency](../users/concurrency.md)

## Check shared behavior and domain boundaries

After building, run these controlled tests at the repository root.

```bash
pnpm exec vitest run tests/integration/domain-protocol.test.ts tests/integration/operator-protocol.test.ts tests/integration/inference-workload.test.ts tests/integration/benchmark-examples.test.ts
```

These cover the [external memory protocol](add-domain.en.md), operator evaluations, inference workloads and Harness benchmarks. Check unit dispatch, reading results after stopping services and rejection of resume for single-run protocols. Real inference services, NPUs and cross-machine networking need separate validation.

## SimpleAgent Controlled Integration Tests

After building, run:

```bash
pnpm test --run tests/integration/simpleagent.test.ts --maxWorkers=1
```

Suite setup installs packaged Pi and dependencies using the runtime lock. Cases reuse content-addressed local caches and run the runner in real subprocesses. Initial setup requires npm cache or download access and has a separate installation budget. For source on Windows-mounted WSL paths, runtime dependencies still load from host cache.

Model requests go to a test-local mock service. Cases cover output truncation, context compaction, missing usage, cancellation, trajectory write failure, and extension loading. Existing execution/cancellation timeouts and behavioral assertions remain enforced; setup installation time is not model processing time. These tests do not use the high-level SDK. See [sdk.test.ts](../../tests/integration/sdk.test.ts) for SDK regression coverage.

Pi readiness resolves dependencies through ESM, supports package-local and parent `node_modules`, and checks pinned versions. See [pi-runtime-probe.test.ts](../../tests/integration/pi-runtime-probe.test.ts) for nested, hoisted, and mismatched versions.

## Manual Office Ray Multi-Slot Checks

The regular [Office Ray Playbook](../../playbook/workbuddy/workbuddy-office-ray.yaml) retains main-repository defaults: concurrency 2, four tasks, and 4500 seconds per task. Default Ray Compose provides one slot per worker across two workers. The separate [test YAML](../../tests/fixtures/workbuddy-office-ray-20/experiment.yaml) uses 20 tasks, concurrency 20, build budget multiplier 20, and 9000 seconds per task. Configuration unit tests load this fixture without starting a real evaluation.

For a manual test with 20 concurrent tasks, set all six variables below in the shell that submits the job. The fixture uses separate services for the solver and the judge.

| Solver | Judge | Required value |
| --- | --- | --- |
| `MODEL_NAME` | `JUDGE_MODEL_NAME` | Model ID accepted by the corresponding service |
| `MODEL_ENDPOINT` | `JUDGE_MODEL_ENDPOINT` | OpenAI-compatible API base URL reachable by the workers, such as `https://inference.example.org/v1` |
| `MODEL_API_KEY` | `JUDGE_MODEL_API_KEY` | API key issued by the service provider, supplied through your secret manager or shell environment |

Run the following commands from the repository root.

```bash
arsi-evaluator run tests/fixtures/workbuddy-office-ray-20/experiment.yaml --dry-run
pnpm ray:ensure
docker compose -f scripts/ray-smoke/compose.yaml -f scripts/ray-smoke/jobs.yaml -f tests/fixtures/workbuddy-office-ray-20/compose.yaml up -d --no-deps --no-build worker-a worker-b
arsi-evaluator run tests/fixtures/workbuddy-office-ray-20/experiment.yaml
```

The [slot override](../../tests/fixtures/workbuddy-office-ray-20/compose.yaml) sets each worker to 10 slots. Test YAML uses `managedLocal: false` to reuse the explicitly prepared cluster rather than resetting slots through runtime setup. Wait for existing evaluations before changing workers. Restore defaults by omitting the override after testing:

```bash
docker compose -f scripts/ray-smoke/compose.yaml -f scripts/ray-smoke/jobs.yaml up -d --no-deps --no-build worker-a worker-b
```

## AgentX Bridge and Metrics Checks

Set `AGENTX_TEST_PYTHON` to an isolated Python with the harness/bridge installed, then run `pnpm test --run tests/integration/agentx-bridge.test.ts`. This uses controlled SSE/Prometheus services and covers counter resets. Default `agentx-telemetry.test.ts` tests configuration, reports, device queries, stale snapshots, and exit behavior without NPUs.

## Recording Validation Results

Formal experiments belong in `docs/experiment/`; temporary logs/probes go in `.scratch/`, outside user guides.
