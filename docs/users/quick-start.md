<a id="quick-start-run-two-questions"></a>

# Running and scoring two GSM8K questions

> English | [中文](./quick-start.zh-CN.md)

**Checking installation?** Stop after step 2. You need no model, API key, Docker or Ray.
**Want a real report?** Continue through step 5. The run downloads data as needed and makes potentially billable model calls.
Use an environment where SimpleAgent has permission to run tools locally.

<a id="1-install-and-build"></a>

## 1. Install and check the CLI

[Install the CLI](installation.md#install-from-source) and work from the repository root of the same revision.
Check that `arsi-evaluator --help` lists `inspect` and `run`.
Use the [existing GSM8K playbook](../../playbook/gsm8k/gsm8k-quick-start.yaml) directly.

<a id="2-choose-a-benchmark-and-generate-configuration"></a>

## 2. Inspect the example offline

Run the following commands in Bash on Linux.
The placeholder model name and endpoint apply only to this check. No API key is needed.

```bash
MODEL_NAME="docs-probe" MODEL_ENDPOINT="https://model.example.invalid/v1" \
  arsi-evaluator inspect playbook/gsm8k/gsm8k-quick-start.yaml
```

Look for `gsm8k`, `simpleagent`, `local`, `maxUnits: 2` and `concurrency: 1` in the output.
If you see `missing environment variable`, copy the entire command, including the trailing backslash on the first line.
This command only resolves the built-in example’s configuration. Stop here if you only wanted to verify installation.

## 3. Set Model Variables

Choose a service that supports OpenAI Chat Completions and tool calling.
Replace `MODEL_NAME` with a model ID the service accepts and `MODEL_ENDPOINT` with its API base URL, such as one ending in `/v1`.

```bash
export MODEL_NAME="your-model-id"
export MODEL_ENDPOINT="https://your-model-service.example/v1"
read -rsp 'Model API key: ' MODEL_API_KEY
printf '\n'
export MODEL_API_KEY
```

Enter the API key at the prompt and leave `${MODEL_API_KEY}` in the YAML.
Run the remaining commands in the same terminal.

Without `maxTokens`, SimpleAgent using an explicit Chat Completions service sends no client output limit; the server decides. Server output or context limits may still truncate responses. See [model configuration](solvers.md#model-services-and-independent-judges).

## 4. Check, Then Run

```bash
arsi-evaluator doctor playbook/gsm8k/gsm8k-quick-start.yaml
```

`doctor` can probe the network or download temporary files. It does not send questions or establish model access.
Review any `not-checked` items. For failures, see [network troubleshooting](faq/network.md) and [error codes](reference/errors.md).

Once the endpoint is correct and you are ready to make real requests, run the following command.

```bash
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml
```

## 5. Open the Report

Use the run directory printed by the CLI. The example defaults to `results/gsm8k/gsm8k-quick-start/<RUN_ID>/`.
Initial downloads and setup take time. The `timeoutSeconds: 300` budget applies to each question.

| Where to look | What to verify |
| --- | --- |
| `report.md` | Both questions received valid assessments. Both can be wrong in a successful evaluation |
| `manifest.json` | Check the two selected `units` and note the `runId` |
| `results.jsonl` → the selected `result.json` for each question | `assessment.status` of `valid` means it was graded. `assessment.passed` of `true` means the answer was correct |

If fewer than two were graded, use the [results guide](reference/results.md) to locate the failed attempt and evidence.
Keep the entire directory to [rebuild the report](usage.md#resume-and-rebuild-reports) without model requests.

## 6. Resume After Interruption

Keep the original configuration and model settings. Replace `RUN_ID` with the `runId` from `manifest.json`.
Resuming can make additional model calls.

```bash
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml --resume RUN_ID
```

Valid assessments are skipped. [Start a new run](usage.md#resume-and-rebuild-reports) if you change the model, questions or concurrency.

## Next Steps

- [Daily operations](usage.md): task selection, concurrency, timeouts, result files, errors, and CLI commands.
- [Solvers and model services](solvers.md): DSH, independent judges, Dify, and AgentX.
- [Terminal-Bench 4.0](quick-start/terminalbench.md): run Docker terminal tasks with existing YAML. See [Harbor](benchmarks/harbor.md) for Office, Code, Web, Security, and DeepSWE.
- [AgentX performance](quick-start/agentx.md): configure long-context services, tokenizer, and collection, then check configuration and run a formal measurement.
- [User guide](README.md): all capabilities and dedicated guides.
