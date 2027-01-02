# CLI Reference

> English | [中文](cli.zh-CN.md)

> With `--patch`, even listing benchmarks, generating configuration or running `inspect` can execute plugin code. Load only trusted plugins. If the source is unknown, read the patch and referenced modules as text first.

Each row shows the full command. Replace placeholders such as `<yaml>` with actual values. Square brackets mark optional arguments or values.

## Get help

| Full command | What it does | Optional flags |
| --- | --- | --- |
| `arsi-evaluator --help` | Show the commands available in this installation. `-h` is shorthand for `--help`. | — |
| `arsi-evaluator <command> --help` | Show help for a command or subcommand, for example `arsi-evaluator run --help`. | — |
| `arsi-evaluator help [command]` | Show help for a top-level command. Running `arsi-evaluator` or `arsi-evaluator help` displays top-level help. | — |

## Choose a Benchmark and configure an experiment

| Full command | What it does | Optional flags |
| --- | --- | --- |
| `arsi-evaluator benchmark list` | List registered benchmark versions, defaults, and scenarios. Use `--json` for structured output. | `--json`, `--patch <path>` |
| `arsi-evaluator benchmark info <name>` | Show details and resolved settings for each version of the named benchmark. | `--patch <path>` |
| `arsi-evaluator init --benchmark <name> --output <yaml>` | Generate an experiment YAML from benchmark defaults. Existing destination files are preserved. | `--patch <path>` |
| `arsi-evaluator inspect <yaml>` | Print resolved experiment and network settings and the `solverRuntime` inspection. Unavailable sources produce a diagnostic and exit code `2`. Offline inspection reports `latest` by default. Warmup and new runs each resolve the release independently. | `--patch <path>`, `--network <yaml>` |

## Prepare the environment and clean up images

| Full command | What it does | Optional flags |
| --- | --- | --- |
| `arsi-evaluator doctor <yaml>` | Check experiment configuration, runtime prerequisites, and network connectivity. | `--patch <path>`, `--network <yaml>` |
| `arsi-evaluator warmup <yaml>` | Prepare images and runtime dependencies for selected tasks. Solving and scoring take place during the evaluation. | `--patch <path>`, `--network <yaml>`, `--progress <mode>`, `--unit-ids-file <json>` |
| `arsi-evaluator cleanup images [yaml]` | Preview evaluator image references by default. Pass `--yes` to remove them. Omitting the experiment YAML requires `--all`, and using `--patch` requires the YAML. | `--all`, `--yes`, `--patch <path>` |

## Run evaluations, retry tasks, and rebuild reports

| Full command | What it does | Optional flags |
| --- | --- | --- |
| `arsi-evaluator login <harness>` | Reuse or start [official login](../native-auth.md). | `--source system\|managed`, `--environment local\|docker` |
| `arsi-evaluator auth status [harness]` | Check CLI versions and available sources for Local and Docker. | `--json` |
| `arsi-evaluator logout <harness>` | Remove local managed credentials only. | — |
| `arsi-evaluator run <yaml>` | Run an evaluation and save the results. | `--patch <path>`, `--network <yaml>`, `--progress <mode>`, `--unit-ids-file <json>`, `--model <name>`, `--endpoint <url>`, `--api-key <key>`, `--api-key-env <name>`, `--allow-native-auth-in-docker` |
| `arsi-evaluator run <yaml> --dry-run` | Resolve the dataset and list the selected task IDs. The CLI may download the dataset as needed. | See the `run` row |
| `arsi-evaluator run <yaml> --resume [run-id]` | Restart incomplete or invalid tasks in a run that supports resume. | See `run` |
| `arsi-evaluator run <yaml> --tracer [url]` | Run an evaluation and mirror attempt evidence to Tracer. Pass a URL to use another Collector endpoint. | See the `run` row |
| `arsi-evaluator retry --run <id-or-directory>` | Retry network failures by default. Repeat `--unit-id` to select units, including [two additional failure types](../network-retry.md#eligible-failures). Use `--request-id` to deduplicate submissions, and record the reason with `--reason`. | `--unit-id <id>`, `--request-id <id>`, `--reason <text>`, `--network <yaml>`, `--progress <mode>` |
| `arsi-evaluator report <run-dir>` | Rebuild a report from saved results and reporting plugins without model credentials. | — |
| `arsi-evaluator compare-recommendation <base-run-dir> <fast-run-dir>` | [Compare recommendation candidates and scores](../benchmarks/recommendation.md) per request and write JSON. | — |

`--dry-run` and `--resume` are mutually exclusive. Pass a run ID to `--resume`. Omit the ID only when the output directory contains exactly one run. `retry --run` also accepts a run directory. Neither recovery mode is available when `protocol.recovery` in `manifest.json` is `single-run`. See [results](results.md) and [retry eligibility](../network-retry.md#commands).

`inspect` and `run --dry-run` check explicit sources offline without running custom builds. `protocol: pending` means installation checks are still required. Use `warmup` when supported by the benchmark. `run --resume` checks the current source. On `SOURCE_CHANGED` restore the original input or start a new run. `retry` reuses retained snapshots and locks for eligible failures. See [Solver configuration](../solvers.md).

## Tracer

From the repository root, use the model settings from the [GSM8K quick start](../quick-start.md). The first command runs the evaluation and starts or reuses the local Collector as needed. Run the second command in a separate terminal to check Collector status.

```bash
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml --tracer
arsi-evaluator tracer status
```

Use `arsi-evaluator tracer serve` to start the Collector independently. Open `http://127.0.0.1:8787` to view the captured evidence. [Tracer configuration](../tracer.md#collector-configuration)

| Full command | What it does | Optional flags |
| --- | --- | --- |
| `arsi-evaluator tracer serve` | Start the Collector or reuse a healthy instance. The startup timeout defaults to `30000` ms. | `--url <url>`, `--db <path>`, `--spool <path>`, `--port <n>`, `--timeout <ms>` |
| `arsi-evaluator tracer status` | Print Collector status as JSON. Exit nonzero when the Collector is unhealthy. | `--url <url>`, `--db <path>`, `--spool <path>`, `--port <n>` |
| `arsi-evaluator tracer logs` | Read the Collector log. It prints the last `200` lines by default. Use `--follow` or `-f` to follow new entries. | `--url <url>`, `--db <path>`, `--spool <path>`, `--log <path>`, `--lines <n>`, `--follow`, `-f` |
| `arsi-evaluator tracer stop` | Stop the Collector process recorded in `tracer.pid`. | `--url <url>`, `--db <path>`, `--spool <path>`, `--port <n>` |

For Collector management, `--url` selects the endpoint, `--port` overrides its port, and `--db` and `--spool` select the database and spool directory. `--log` selects the log to read.

## Measure kernels

Use the same `run` command. Supply a candidate manifest in the [kernel experiment](../../../playbook/kernel/existing.yaml) and set `benchmark.config.operation` to `evaluate`, `precision`, `bench`, `profile` or `full-call`. See [choosing an operation](../benchmarks/kernel-npu.md#choosing-an-operation).

```bash
arsi-evaluator inspect playbook/kernel/existing.yaml
arsi-evaluator run playbook/kernel/existing.yaml
```

Set `KERNEL_MANIFEST` and `KERNEL_EVAL_PYTHON` first. Use `arsi-evaluator report <run-dir>` to rebuild a saved report without executing kernels again.

## Options used by multiple commands

- `--patch <path>` loads an explicit plugin patch. The CLI resolves the patch path from the current working directory. Installed extensions and explicit patches can add commands or `run` flags. Plugin commands also accept `--patch` for discovery. [External plugin loading](../../development/add-external-plugin.en.md)
- `--network <yaml>` selects a network configuration for the invocation. `--progress <mode>` accepts `auto` (default), `tty`, or `plain`. [Network configuration](../network.md) · [Live execution previews](../usage.md#live-execution-previews)
- `--unit-ids-file <json>` reads `unitIds` from JSON, replacing configured IDs and clearing sampling, offset and task limits. Select inference requests through the workload. See [task selection](../usage.md).
- `run --model` and `run --endpoint` override the Solver model and API endpoint. Supply the key through `--api-key-env <name>` or `--api-key <key>`, which are mutually exclusive. The environment variable form keeps the key out of the command line. [Model services](../solvers.md)

See [exit codes](errors.md) for command failures.

[Artifact specification](artifacts.md)
