# Development Documentation

> English | [中文](./README.md)

These guides are for developers modifying Evaluator or writing plugins. For installation, experiment execution, and troubleshooting, see the [user documentation](../users/README.md).

## Changing existing code

Trace an evaluation through the [architecture guide](architecture.en.md) and [resource lifecycle](resource-lifecycle.en.md).
Check [evaluation integrity](evaluation-integrity.md) for changes that could affect scores, isolation or usage. Choose a test and report its limits with the [verification guide](verification.md). Both guides are in Chinese.

For repository rules in Chinese, see the [architecture decisions and source map](../../ARCHITECTURE.md), [component](component-rules.md), [runtime](runtime-rules.md) and [accounting](result-rules.md) requirements, and [PR checklist](../../CONTRIBUTING.md).

## Add your first component

| What you want to do | Start here | Further reading |
| --- | --- | --- |
| Add a dataset to an existing protocol | [Benchmark development](benchmarks.en.md) | [Requirements and acceptance](benchmark-evaluation-requirements.en.md) |
| Define units, workflows, and metrics for a new domain | [Run the memory example](add-domain.en.md) | [Domain and framework responsibilities](architecture.en.md#how-domains-and-the-framework-work-together) |
| Add a way to answer tasks in `harness` | [Add a Solver](add-solver.en.md) | [Models, runtimes and cleanup](solver-development.en.md) |
| Implement an existing shared role | [Choose an extension point](add-built-in-plugin.en.md) | [Add a metric step by step](built-in-role-development.en.md) |
| Load a file you wrote through `--patch` | [Add an external plugin](add-external-plugin.en.md) | [TypeScript, package loading, and Ray](external-plugins.en.md) |

## Other development guides

| Goal | Guide |
| --- | --- |
| Register shared components, protocols and their components | [Plugin development and loading](plugins.en.md) |
| Integrate datasets: check official requirements, configure images, platforms, resources, and timeouts, and verify acceptance | [Benchmark requirements and acceptance](benchmark-evaluation-requirements.en.md) |
| Write plugins: implement contracts, register profiles, manage resources, and run regression tests | [Benchmark development](benchmarks.en.md) |
| Pass images or PDFs to a model | [Attachments and model inputs](multimodal.en.md) |
| Prepare and verify task images | [Image archives](image-archives.md) (Chinese) |
| Understand repository synchronization | [GitCode sync](gitcode-sync.md) (Chinese) |
| Throw structured errors and preserve diagnostics | [Plugin error handling](diagnostics.en.md) |
| Check Office Ray slots and the AgentX bridge protocol | [Runtime and concurrency validation](runtime-validation.en.md) |
| Find directory responsibilities, dependency rules, execution order, and resource ownership | [Source architecture and execution flow](architecture.en.md) |

Store intermediate designs and implementation records in `docs/design/` and `docs/tasks/` under the [documentation rules](../AGENTS.md). Keep fixture usage and controlled validation here; user guides describe current operations, results, and limitations.
