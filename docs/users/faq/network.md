# Check network and download failures

When a download fails, use `inspect` to check the effective settings and `doctor` to identify which node and destination are affected. For task images and build dependencies, run `warmup` to test the actual download.

> English | [中文](network.zh-CN.md)

[Network configuration](../network.md)

Use the same experiment and network file as evaluation:

```bash
# Show effective settings without downloading
arsi-evaluator inspect experiment.yaml --network network.yaml
# Check tools and connectivity, including temporary downloads
arsi-evaluator doctor experiment.yaml --network network.yaml
```

## Read diagnostic results

`inspect` shows the network file path and settings after environment overrides. If editing YAML has no effect, check these effective values first.

`doctor` selects download sources it can identify from the resolved experiment and shows each check's location, destination, duration, and failure cause. For example, local SimpleAgent on public GSM8K only probes Hugging Face. Package source probes query the indexes directly, without requiring extra package managers on the host. Ray experiments send the same probe selection to the execution nodes.

Use `warmup` below to check task images, build downloads and external dependencies. While `doctor` does not run inference, load test checks can read the model list and probe collection endpoints. Check connectivity from the load host as described in [inference workloads](../benchmarks/inference-workloads.md).

| Status | Meaning |
| --- | --- |
| `passed` | This check passed |
| `failed` | This check failed; follow the reported cause |
| `not-checked` | This check is incomplete and needs follow-up |
| `not-applicable` | This experiment does not need the check |

Reading cached content without completing an actual download check does not count as a download pass. Incomplete checks exit with code `1`.

## Address failures

1. Check `network.configPath` to confirm which file to edit.
2. Use `guidance.yamlFields` to locate settings and `guidance.action` for the next step. Missing tools, authentication failures, and Docker connectivity need their own fixes; changing mirrors cannot solve every failure.
3. Recheck with the reported `retryCommand`. If using the mirror configuration in `recommendedCommand`, first confirm its addresses suit your environment. Evaluator does not change sources automatically.

For Docker proxy and daemon connection issues, see [deployment networking](../deployment/network.md).

## Prepare real tasks

`doctor` checks a selection of downloads and builds; it does not establish that every task image, dependency, or model call will work. Prepare the selected tasks next:

```bash
arsi-evaluator warmup experiment.yaml --network network.yaml
```

For agent tasks, `warmup` prepares images and dependencies. See [image warmup](../usage.md#warm-images-without-evaluation). For resumable runs, retry only tasks that meet the [network recovery criteria](../network-retry.md). After a live load test is interrupted, check for leftover work on the load host before starting another run.
