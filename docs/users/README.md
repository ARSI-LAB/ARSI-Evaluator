# Evaluator User Documentation

Choose a task, a service load test, or a kernel benchmark. Each guide shows how to configure the experiment, run it, and interpret the results.

See [Native subscription login](native-auth.md) for Codex, Claude Code, Kimi Code and BigModel on Local and local Docker.

> English | [中文](./README.zh-CN.md)

Start with [installation](installation.md), then choose an example from the three built-in domains.

| Question | Protocol | Try it |
| --- | --- | --- |
| Can a model or agent complete a task? | `harness` | [Two math questions](quick-start.md) · [Terminal tasks](quick-start/terminalbench.md) · [Images and PDFs](multimodal.md) |
| How much traffic can a service handle and how fast does it respond? | `infer-engine` | [AgentX](quick-start/agentx.md) · [AISBench](benchmarks/aisbench.md) · [Recommendation](benchmarks/recommendation.md) |
| Is a kernel correct and how fast is it on an NPU? | `operator` | [Measure an existing kernel](benchmarks/kernel-npu.md) |

Start a run with `arsi-evaluator run <yaml>`. The `benchmark` selects the source of evaluation units. The `protocol` determines how to run each unit and assess its result. You can usually keep the benchmark’s default protocol and follow the [configuration guide](config.md) to fill in `evaluation`.

![How Evaluator schedules units, runs attempts, and reports results](../../imgs/01-framework-project-overview-v2.png)

`Custom` represents a domain supplied by a plugin. To load an external plugin, run `arsi-evaluator run <yaml> --patch <patch.yaml>`. To define your own workflow and metrics, see [Add an evaluation domain](../development/add-domain.en.md).

[Local datasets](local-datasets.md) · [Node.js SDK](sdk.md) · [Run with an agent](../../skills/arsi-evaluator/SKILL.md) · [Generate YAML interactively](../../skills/arsi-evaluator-setup/SKILL.md)

[Project home](../../README.md) · [Benchmark guides](benchmarks/README.md) · [FAQ](faq/README.md) · [Development documentation](../development/README.en.md)

## Common Operations

| Goal | Guide |
| --- | --- |
| YAML, profiles, defaults, and environment variables | [Configuration](config.md) |
| Shared model gateways and direct services | [Magpie setup](gateways.md) |
| Models, judges, SimpleAgent, DSH, and Dify | [Solvers and model services](solvers.md) |
| Run with optional resource inputs | [Codex evaluation](deployment/codex-home.md) |
| Task selection, resume, reports, trajectories, and full DSH tool output | [Daily operations](usage.md) |
| Inspect attempt trajectories, performance metrics, and feedback in the browser | [Tracer](tracer.md) |
| Task concurrency, preparation, pipelines, and timeouts | [Concurrency](concurrency.md) |
| Downloads, proxies and image sources | [Network settings](network.md) · [Image downloads](image-downloads.md) |
| Retry eligible network failures in a resumable run | [Network recovery](network-retry.md) |

## Browse by Topic

| Topic | Entry points and scope |
| --- | --- |
| Benchmark | [Scenario index](benchmarks/README.md): [Harbor](benchmarks/harbor.md), [WorkBuddy](benchmarks/workbuddy.md), [DeepSWE](benchmarks/deepswe.md), [Terminal-Bench](benchmarks/terminalbench.md), [AgentX](benchmarks/agentx.md) |
| Deployment | [Management container](deployment/container-toolbox.md), [Docker platforms](deployment/docker-platform.md); see [configuration](config.md#ray-and-execution-nodes) for Ray |
| FAQ | [Common questions](faq/README.md), [downloads and mirrors](faq/downloads.md), [Docker and cross-architecture execution](faq/docker.md) |
| Reference | [CLI commands](reference/cli.md), [experiment YAML fields](reference/experiment-yaml.md), [scoring](reference/scoring.md), [error and exit codes](reference/errors.md) |
| Results | [Find the files and check whether an evaluation is valid](reference/results.md) |
| Artifact format | [Read unit results, metrics and evidence](reference/artifacts.md) |
| Development | [Architecture and execution](../development/architecture.en.md) · [Developer guides](../development/README.en.md) |

## Supported Benchmarks

These names are used by `benchmark info`, `init --benchmark`, and YAML. External plugins may add names; use `benchmark list` as the authoritative list.

| Category | Configuration name | Content and requirements |
| --- | --- | --- |
| Math | `gsm8k`, `math500`, `mgsm` | Math questions; MGSM covers multiple languages. Start with GSM8K |
| Subject knowledge | `mmlu`, `mmlu_pro` | MMLU uses 5-shot candidate probability scoring and requires logprobs/top_logprobs; MMLU-Pro generates answers and uses configuration name `mmlu_pro` |
| Difficult knowledge | `gpqa` | The [full configuration](../../playbook/gpqa/gpqa-simpleagent.yaml) explicitly uses `hfToken: ${HF_TOKEN}`; obtain dataset access first |
| Reading and factual QA | `drop`, `triviaqa` | Answer extraction, normalization, and matching; see [scoring](reference/scoring.md) for current DROP rules |
| Document retrieval and fiscal QA | `officeqa-pro-v2` | [OfficeQA Pro V2](benchmarks/officeqa-pro-v2.md): searchable parsed JSON by default, with original PDFs supported; no image-only protocol; authorized HF token required |
| Code generation | `humaneval` | Python tests in Docker; verification requires Docker even with a local solver |
| Model-judged QA | `simpleqa` | Explicit judge service required; three answer classes |
| Medical conversation quality | `healthbench` | Judge service and item-level rubric scoring; continuous scores may have no pass rate |
| Software engineering | `deepswe`, `swebench`, [`swebench-pro`](benchmarks/swebench-pro.md) | DeepSWE 1.1, Verified 1.0 and Public V2 require Docker and task images |
| Terminal tasks | `terminalbench` | Version 2.0 by default; Docker and task verifiers |
| Office, `code`, `web`, and `security` | `workbuddy` | `scenario`: `office`, `code`, `web`, or `security`; defaults to `code`; Docker required |
| Custom Harbor task packages | `harbor` | Local directories, pinned archives, GitHub, or Harbor registry sources; executes the task protocol |
| Document tasks | `docops` | [Bundled plugin and sample](../../plugins/docops/README.md). Requires Docker. |
| Inference engines | `agentx`, `aisbench`, `recommendation` | [AgentX](benchmarks/agentx.md), [AISBench](benchmarks/aisbench.md), [recommendation](benchmarks/recommendation.md). Interpret throughput and latency by workload. |
| Operators | `kernel` | [Correctness and NPU performance of existing kernels](benchmarks/kernel-npu.md); local serial execution without model calls |

```bash
arsi-evaluator benchmark list
arsi-evaluator benchmark info workbuddy
arsi-evaluator init --benchmark workbuddy --output workbuddy.yaml
```

WorkBuddy Web requires a judge; Office model scoring is optional. Store Security data and results on a native Linux filesystem. Do not extract under Windows or WSL `/mnt/c` or `/mnt/d`. See [WorkBuddy](benchmarks/workbuddy.md).

Run a small sample before increasing tasks, concurrency, or nodes. See the [FAQ](faq/README.md) for installation, scoring, resume, and resource issues.
