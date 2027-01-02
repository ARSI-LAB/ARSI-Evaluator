# Progressive Experiment Configuration

> English | [中文](./config.zh-CN.md)

Choose a `benchmark`, then supply the settings for its protocol. The table shows the three built-in domains. Start a run with `arsi-evaluator run <experiment.yaml>`.

| Goal | Inputs | Scale |
| --- | --- | --- |
| Answer questions or use tools (`harness`) | A benchmark and `services`. Use `evaluation.solver` to change agents | `run.maxUnits` limits tasks and `scheduler.concurrency` limits tasks running together |
| Test inference (`infer-engine`) | `evaluation.target` and `evaluation.workload` | Set requests or traces in the workload and select load levels with `evaluation.concurrency` |
| Evaluate existing kernels (`operator`) | Point `benchmark.config.manifest` at the candidates | Select candidates and an operation for serial local execution |

[Examples by protocol](#choose-an-experiment-mode) · [Fields, types and defaults](reference/experiment-yaml.md) · [Result files](reference/results.md)

For a first run, use the [two-question example](quick-start.md). If you have YAML, [inspect the resolved configuration](#inspect-effective-configuration) before adjusting defaults.

With `services.<name>.auth: native`, the solver uses the official login. Omit `base_url`, `api_key`, `api`, `provider` and `gateway`. See [Native subscription login](native-auth.md).

[SWE-bench Pro Public V2](benchmarks/swebench-pro.md) defaults to `harness`. To replay a saved run use `protocol: patch-replay` and `evaluation.sourceRun` without services or a solver.

For example, WorkBuddy Office supplies its verification method and environment. Provide the model service and scenario.

Harness experiments can declare shared gateways under `gateways` and reference them with `services.<name>.gateway`. The solver determines the default gateway protocol. See [Magpie setup and examples](gateways.md) for mixing gateway services with direct API keys.

Experiment YAML can declare only model services and a benchmark; plugin profiles fill remaining fields:

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}

benchmark:
  name: workbuddy
  scenario: office
```

Use the [Office](../../playbook/workbuddy/workbuddy-office.yaml) or [DeepSWE](../../playbook/deepswe/deepswe.yaml) examples. DeepSWE defaults to 1.1; WorkBuddy defaults to code and supports code/office/web/security. Sources are pinned to existing Git revisions/archive digests. Unknown versions/scenarios fail.

See [Playbook](../../playbook/README.md) for production YAML and [benchmark guides](benchmarks/README.md) for versions, scoring, and requirements.

Use `benchmark.name: terminalbench` for Terminal-Bench (default `2.0`) and `benchmark.name: swebench` for SWE-bench Verified (default `1.0`). GSM8K, HumanEval and MMLU have default cache settings too. Set model budgets, task selection, judges and custom solvers in the experiment. Ray examples usually need only `scheduler.name: ray` and concurrency. With no address, the run prepares a managed local cluster.

See [Terminal-Bench](benchmarks/terminalbench.md) for versions, task images, and requirements.

## Choose an experiment mode

A benchmark profile can supply the default `protocol` directly or inherit it. If it supplies no default, set `protocol` in your experiment. Choose from the profile's supported protocols when it lists them. Use `benchmark` for the source, version, scenario and benchmark settings. Use `evaluation` for the selected protocol's options. `run.preparation.mode` controls preparation.

For an existing experiment, put the solver and verifier under `evaluation.solver` and `evaluation.verifier`. Inference targets, workloads, concurrency and collection settings belong under `evaluation`. Keep internal `components` and `protocolOptions` out of experiment YAML. Check the selection with `arsi-evaluator inspect <experiment.yaml>`. Read older run formats with the version that wrote them.

This Harness example runs one GSM8K question.

```yaml
services:
  default:
    model: "${MODEL_NAME}"
    base_url: "${MODEL_ENDPOINT}"
    api_key: "${MODEL_API_KEY}"
benchmark: gsm8k
run:
  maxUnits: 1
```

This AISBench configuration sends 100 TextVQA inputs per concurrency level, then collects diagnostics. Save the file alongside [targets.yaml](../../plugins/aisbench/playbook/targets.yaml). Update `vllm-tp2` for the actual service, load host and installation paths. You can also [inline a target](benchmarks/inference-workloads.md).

```yaml
protocol: infer-engine
benchmark:
  name: aisbench
evaluation:
  target: vllm-tp2
  workload:
    type: dataset
    dataset: textvqa_gen_base64
    requests: 100
  concurrency: [ 1, 8 ]
  collect: all
```

Kernel evaluation reads candidates and reference implementations from a manifest. The default operation is `evaluate`. Set `benchmark.config.operation` to `precision`, `bench`, `profile` or `full-call` for a specific check. Omit `services`, `benchmark.scenario` and `evaluation`. Prepare the manifest and device using the [kernel guide](benchmarks/kernel-npu.md).

```yaml
protocol: operator
benchmark:
  name: kernel
  config:
    manifest: ./kernels.json
```

## NPU and GPU Selection

Select hardware at the experiment YAML root:

```yaml
hardware: npu # npu or gpu; defaults to npu
```

User YAML overrides profile defaults; the framework default is NPU. `inspect`, saved configurations, and Ray workers carry the effective choice. This setting does not detect devices, start or switch remote model servers, or port CUDA tasks to NPU. Tasks without accelerator requirements behave the same under either choice.

| Scenario | `npu` | `gpu` |
| --- | --- | --- |
| AgentX API replay and vLLM metrics | Supported | Supported |
| AgentX `telemetry.ascend` | Ascend collection | Configuration conflict before execution |
| Kernel precision, timing, profiling | NPU implementation | GPU backend not implemented; rejected before execution |
| Harbor task requiring GPU | Hardware mismatch | GPU task execution not implemented |

Model API calls do not require accelerators on the Evaluator host. GPU hardware telemetry and task device mounting are not supported. Incompatible tasks fail according to `run.onError`; their requirements are neither silently skipped nor rewritten.

Omitting `hardware` in public YAML selects `npu`. The saved configuration always records the resolved value. Change hardware by starting a new run. Offline `report` never probes devices.

## Names and Defaults

| Name | Decision | Examples |
| --- | --- | --- |
| `benchmark` | Select a dataset, load tool or candidate source | `gsm8k`, `aisbench`, `kernel` |
| `protocol` | Choose the evaluation method | `harness`, `infer-engine`, `operator`, or a [plugin-defined protocol](../development/add-domain.en.md) supported by the benchmark |
| `evaluation` | Configure that method | A solver and verifier, or a load target and workload |
| `services` | Model endpoints and credential references for Harness | `services.default`, `services.judge` |
| `environment` | Where to execute | Host `local` or container `docker` |
| `scheduler` | How to distribute work | `local` or `ray` where supported by the benchmark |

A benchmark profile supplies defaults. WorkBuddy `office`, for example, supplies sources, verifiers, and budgets. Start with defaults and override as needed; `inspect` shows final values.

Framework defaults are Docker, local scheduling with concurrency 1, local storage and Markdown reports. Profiles can change them. For example, `kernel` runs locally. Without `output.directory`, each run goes under `results/<benchmark>/<YAML filename without extension>/` in the installation directory. Check the resolved location with `inspect`.

Explicit `output.directory` overrides the location; relative values use the YAML directory. Keep original output settings for resume. Resolved/saved configurations record actual output paths, so file renaming does not regenerate them. Harbor defaults to system user cache, overridable by EVALUATOR_CACHE_DIR or benchmark.config.cacheDir. Security needs native Linux paths, not Windows or /mnt/c,/mnt/d.

For local agent tasks with a preparation plan and no specified mode, ready tasks can start as slots become available. Set `run.preparation.mode: batch` to wait for the whole batch. Tasks without a plan prepare on demand. Built-in service measurements default to serial preparation. See [concurrency](concurrency.md) for limits and defaults.

Components accept strings such as `reporter: markdown`, `metrics: [harbor-score, success-rate, duration, usage]`, or full `{ name, config }`. Environment platform and Scheduler concurrency/nodes may be flattened; duplicating fields in config fails. Changing plugin names clears previous implementation-specific settings.

All tasks are selected by default and `run.onError: continue` allows work to proceed after a task failure. See [result files](reference/results.md) for how the saved `protocol.recovery` determines whether resume is allowed.

## Add Options as Needed

```yaml
benchmark:
  name: deepswe
  version: "1.1"

environment:
  platform: linux/amd64

scheduler:
  concurrency: 8

run:
  unitIds:
    - fastapi-deprecation-response-headers
  timeoutSeconds: 18000

output:
  directory: ./results/my-experiment
evaluation:
  solver:
    name: dsh
    # service: default
```

Combine the fragment above with `services`. Harness uses `simpleagent` by default. DSH uses its native profile by default. Set `evaluation.solver.config.resources.path` only when adding your own resources. When `evaluation.solver.service` is omitted, Harness uses `services.default` or the only declared service. Choose explicitly when several services exist without a default. Direct services default to openai-completions. Gateway services use the solver’s default protocol. The harness and services manage budgets.

### Whole-Task and Phase Timeouts

```yaml
run:
  timeoutSeconds: 7200        # Whole-task cap in seconds
evaluation:
  solveTimeoutSeconds: 3600   # Optional solve-phase cap
  verifyTimeoutSeconds: 600   # Optional verification-phase cap
  # scoreAfterSolveTimeout: false   # Count a solve timeout as a valid zero
```

`run.timeoutSeconds` is the whole-attempt cap, defaulting to 7200 seconds (two hours). Explicit profile/YAML values take precedence; existing explicit example values are not rewritten.

Solving/scoring use explicit `evaluation.solveTimeoutSeconds`/`evaluation.verifyTimeoutSeconds`, then task `agent.timeout_sec`/`verifier.timeout_sec`. If both corresponding values are absent, only the whole-task cap applies. New fields are optional positive integers; omission retains task declarations. `0`, `null`, and negatives do not disable limits.

A phase timer starts when its phase begins and stops that phase when it expires. The whole-task timer remains active throughout the attempt and ends the evaluation when it expires. Early preparation and cleanup use separate budgets.

`evaluation.scoreAfterSolveTimeout` controls how the run handles solve timeouts in quality evaluations. Omit it or set it to `true` to grade surviving work within the remaining task budget. Set it to `false` to skip the verifier and count the task as a valid zero. If solving exhausts the whole-task deadline, the timed-out step has no time left to start its verifier.

These four Harness options belong under `evaluation`. The whole-attempt timeout remains under `run`. Use the same evaluator release across the Ray coordinator, workers and Jobs.

Configure download sources, proxies and image acquisition with a separate [network YAML](network.md), selected by `--network`.

Pi/SimpleAgent and built-in judges with explicit OpenAI Chat Completions `base_url` send `services.<service>.maxTokens` only when configured. Omission sends neither `max_tokens` nor `max_completion_tokens`; the API decides. SDK model budgets still manage local context without hidden output caps. Registered providers retain SDK protocol defaults; external agents retain their own mechanisms.

Pi local budgets prefer explicit `maxTokens`, packaged [model defaults](../../src/runtimes/pi/model-defaults.json), registered model settings, then `128000`. Defaults match model ID or `provider/model-ID`, preferring the latter, and participate in runtime digests. Server output/context limits may still truncate. Evaluator preserves actual termination reasons rather than accepting truncated output as valid scoring.

### Reasoning effort

Set `reasoningEffort` on the service selected by the solver.

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
    api: openai-completions
    reasoningEffort: max
```

Accepted values are `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. An explicit value sets the main agent's effort through the selected harness. The harness determines supported levels, wire encoding and whether secondary requests inherit the setting. Omission preserves the agent and service defaults. The setting is recorded in resolved configuration, exports and resume fingerprints.

SimpleAgent and Pi set the session's `thinkingLevel`. JiuwenSwarm applies `reasoning_level` to the selected model preset. Hermes uses native `--reasoning`. DeepAgents passes `reasoning_effort` to a supporting `build_agent_for_run` factory, which can construct separate models for the main graph and subagents. See [Solver configuration](solvers.md) for native CLI settings and adapter limits.

A judge uses its own selected service. AgentX applies the value when replay workers assemble their requests and can override an effort captured in a trace. Dify requires a separate workflow publishing implementation and rejects an explicit service override.

When the service is a protocol-converting gateway such as LiteLLM, inspect its upstream request as well. The gateway owns conversion from the configured service protocol to the provider protocol.

### Environment Preparation Timeouts

```yaml
run:
  preparation:
    concurrency: 8
    environmentTimeoutSeconds: 600 # Optional per-environment base at concurrency 1
    # roundTimeoutSeconds: 7200    # Optional round cap, not multiplied by concurrency
```

Each solve/verify environment times actual preparation using `base × min(effective concurrency, 10)`, excluding queueing/ready waits. Local uses min(preparation concurrency, pending count); Ray also caps by node slots rather than cluster concurrency. The multiplier is fixed after round allocation and does not shrink for tail tasks.

Base precedence: explicit `run.preparation.environmentTimeoutSeconds`, task environment declaration, benchmark default. Harbor retains separate solve/verify `build_timeout_sec`, then `defaults.buildTimeoutSeconds`. Record defaults are 600 seconds; OfficeQA/AgentX 3600. Verification image/runtime share their phase budget; runtime-only verification still has a limit. Both new options accept finite positive seconds, remain absent when omitted, and must fit Node timer milliseconds.

No round cap applies by default. Explicit `roundTimeoutSeconds` measures wall time for Local batch/Ray; Local pipeline counts preparation-active time, pausing during execution-only waits but including network/build waits. It is not multiplied. External plugins without `planRun()` create no rounds; attempt preparation remains within whole-task budgets. Per-environment preparation uses the same multiplier and accumulated preparation busy time.

Timeout saves `ENV_PREPARATION_TIMEOUT` without scores or automatic retries. `onError: continue` permits other tasks; cleanup/storage may still stop work. Base 600/concurrency 32 allows 6000 seconds; base 1800 allows18000. Reduce base or set a round cap to shorten waits.

Set `roundTimeoutSeconds` for a round cap and `environmentTimeoutSeconds` for the base environment preparation budget. Configuration identity includes profile expansion. Start a new run after a change. Never edit an existing manifest to bypass the check.

## Task Offset and Count

The examples below select Harness tasks. For inference, use [workload and concurrency settings](benchmarks/inference-workloads.md).

`run.offset` is a nonnegative safe integer skipping initial tasks; omitted/0 starts first. `run.maxUnits` is a positive integer limit; omitted/null runs all remaining tasks. Example: run questions 11–15:

```yaml
run:
  offset: 10
  maxUnits: 5
```

Default selection follows enumeration order. `run.unitIds` filters candidates while retaining source order. Setting `run.sampling.strategy` to `random` and `run.sampling.seed` to `42` then shuffles the selected tasks deterministically. Apply `offset`, then maxUnits. Omit unitIds/sampling for contiguous original positions.

Fewer remaining tasks runs the remainder; `offset` at/beyond candidate count fails as empty. CLI/SDK support both fields; dry-run uses identical selection and prints IDs. Resume retains original offset/selection. CLI `--unit-ids-file` replaces YAML selection, ignoring YAML offset/maxUnits/sampling.

## Gated Hugging Face Authentication

GPQA uses gated [Idavidrein/gpqa](https://huggingface.co/datasets/Idavidrein/gpqa); OfficeQA Pro V2 also requires access approval. Accept dataset conditions with your HF account, obtain access, then create a read-authorized [User Access Token](https://huggingface.co/settings/tokens). Tokens do not replace approval; model keys are not HF_TOKEN.

Reference environment variables directly in YAML, or supply SDK `env`. GPQA example; see [full configuration](../../playbook/gpqa/gpqa-simpleagent.yaml):

```yaml
benchmark:
  name: gpqa
  config:
    hfToken: ${HF_TOKEN}
```

Ten HF record benchmarks (gsm8k, mmlu, mmlu_pro, math500, gpqa, mgsm, triviaqa, humaneval, simpleqa, healthbench), OfficeQA Pro V2, and AgentX support `benchmark.config.hfToken`. DROP downloads official AllenAI archives directly, supports cacheDir only, and uses no hfToken. Old `hfTokenEnv` is rejected. Omit authentication for public data to avoid required variables; GPQA/OfficeQA examples declare it explicitly.

AgentX traces are public and existing examples require no extra HF_TOKEN. Prepare a matching tokenizer alongside inference services and provide its local path through existing tokenizer fields, without new authentication options. Current WorkBuddy public archives need no HF token.

Saved/exported configuration keeps variable references, never expanded tokens. Ray messages/Jobs retry files strip explicit credentials; nodes use their own HF_TOKEN, also available when hfToken is omitted. Local `hf auth login` caches are not read automatically. WSL can prompt interactively to avoid shell history:

```bash
read -rsp 'HF token: ' HF_TOKEN
printf '\n'
export HF_TOKEN
```

Alternatively, read a token-only UTF-8 Windows file in WSL, e.g. `export HF_TOKEN="$(cat /mnt/c/Users/your-name/Desktop/hf_token.txt)"`. Keep values out of YAML, arguments, chats, and results. Other names may be referenced as `hfToken: ${DATASET_TOKEN}`; Ray still requires HF_TOKEN. Prefer official `HF_ENDPOINT=https://huggingface.co` for authenticated requests; gated mirror support varies. See [HF gated datasets](https://huggingface.co/docs/hub/datasets-gated).

## Docker native state storage

Each solve attempt gets its own container. The default `storage: container` uses its writable layer. To put the native home, configuration and data on a bounded memory-backed filesystem, set the following options.

```yaml
environment:
  name: docker
  config:
    runtimeState:
      storage: tmpfs
      size: 512MiB
```

`tmpfs` requires a positive integer size in `KiB`, `MiB` or `GiB`. Omit `size` for `container`. Only `/opt/evaluator-agent/state/native` in the solve container gets this mount. It permits Skill execution and disables devices and setuid. The candidate delivery directory, dependencies, workspace, separate caches and temporary directories, trajectories and usage checkpoints stay on disk. Stopping a container clears tmpfs. Multi-step tasks that retain state across restarts use the writable layer automatically. Keep the default if the main Compose service already declares `tmpfs`. Evaluator rejects conflicting mounts. Check `runtimeState.storage` in the solve environment metadata for the effective setting.

The task sets the container memory limit. Files on tmpfs count toward that limit. Use the default for constrained hosts, large plugins or state needed after restart. Teardown reclaims attached anonymous volumes and preserves user-owned named volumes and bind mounts.

## Local Model Services and Docker

Network-isolated tasks connect to the model gateway through a data socket scoped to the current attempt. The solver can run as the image’s non-root user. The network policy control socket stays inside the gateway container.

If the local service needs no authentication but the client requires `api_key`, choose a supported placeholder unlikely to occur in answers, such as `EMPTY`. The host checks strings and field names in results. For keys of one to three ASCII letters or digits, it looks for a standalone match. A placeholder of `x` preserves `finalText`, `linux` and `x64`. A standalone `x` in an answer can still be redacted or rejected.

On native Linux Docker, including standalone WSL daemons, host/container `127.0.0.1` are different namespaces. Host loopback endpoints map to `host.docker.internal`, a host gateway alias that does not expose services bound only to loopback.

Bind local LiteLLM/services to a Docker-private-bridge-accessible address or add a bridge-only forwarder. Keep loopback separately if needed. Preflight the actual path using the real Solver image, mapped endpoint, and harness. Host CLI success alone does not prove container access. For connection failure with zero usage, inspect bind addresses, gateway mapping, and proxy bypass.

## Verifiers and Judge Models

DeepSWE/Security use shell verification; Code uses upstream program scoring; Office defaults to model scoring off. To enable model scoring for Office, add `services.judge` and set `evaluation.verifier.service` to `judge`.

WorkBuddy Web requires a judge and uses the default service unless configured otherwise. To choose a separate judge, declare `services.judge` and set `evaluation.verifier.service: judge`. Use `evaluation.verifier.name` and `evaluation.verifier.config` for implementation and options.

Default metrics: harbor-score, success-rate, duration, usage; DeepSWE adds f2p/p2p/partial. deepswe-score/workbuddy-score are profile aliases expanded to harbor-score in saved configuration.

## Inspect Effective Configuration

Use `inspect` to check the resolved settings. Use `run --dry-run` to see the selected units. The dry run can download data as it resolves the source.

![Evaluator uses registered plugins and the experiment YAML to select a protocol, apply defaults and validate settings before creating components](imgs/02-framework-config-plugins.png)

```bash
arsi-evaluator inspect experiment.yaml
arsi-evaluator inspect experiment.yaml --patch ./patch.yaml
```

`inspect` prints JSON containing the effective experiment and network settings, with credential references preserved. It validates configuration without factories, downloads, task enumeration, containers, or model calls. Model settings come from YAML; model override flags are supported only by run.

Framework defaults are followed by inherited profiles, version and scenario settings, user YAML and applicable CLI overrides. Objects merge by key and arrays replace the previous list. Look at `origins` in `inspect` for the source of each setting. The run directory stores an internal configuration. Edit the original YAML for your next run. See [resume requirements](usage.md#resume-and-rebuild-reports) after rebuilding the program.

## Ray and Execution Nodes

![Ray coordinator dispatches tasks; nodes upload evidence over HTTPS for manifest verification and Store import](imgs/07-flowchart-ray-execution-v2.png)

Coordinator patch paths are not sent as node-readable files. Nodes use preinstalled plugins/authentication and validate package/plugin/patch digests. Upload receipts confirm results without requiring shared storage.

Ray transfers configuration by component declarations, not benchmark names. Built-in record/Harbor `cacheDir` is removed; nodes use `outputRoot` `cache/<role>/<name>`, Jobs coordinators use the same under EVALUATOR_JOBS_ROOT. Declared `dockerExecutable` comes from node settings or component defaults. Local retains experiment values. See [plugin transport declarations](../development/plugins.en.md#transfer-component-configuration-to-ray-nodes). Container workdirs transfer only at explicitly declared positions. Harbor local sources cannot be directly distributed.

For the managed local cluster, add:

```yaml
scheduler:
  name: ray
  concurrency: 4
```

Without addresses/deployment, Ray Jobs local parameters are filled and actual runs prepare the cluster. Configuration inspection does not start it. Omitting scheduler still uses Local without Ray.

For an existing remote cluster, supply:

```yaml
deployment:
  kind: ray-jobs
  endpoint: https://your-head:9443
  caFile: ./cluster-ca.pem
  tokenEnv: EVALUATOR_JOBS_TOKEN
  managedLocal: false
scheduler:
  name: ray
  concurrency: 25
  nodes: 2
```

The outer run submits whole experiments through deployment; submitters create no local Environment/Solver/Store. Remote coordinators load internal config and create Ray UnitScheduler without redeploying. CA, gateway authentication, managedLocal belong to deployment; nodes/concurrency belong to scheduler. URL schemes do not implicitly select connection modes.

Explicit deployment defaults managedLocal to false, connecting existing clusters; true prepares the managed cluster. Without deployment/Ray Client endpoint, shorthand fills kind: ray-jobs and managedLocal: true. Remote deployment installs no plugins automatically. nodes selects existing nodes without deploying/scaling; placement, preparation, execution, and cleanup share capacity rules.

With explicit scheduler.config.endpoint and no deployment, the current process runs Engine and connects through Ray Client:

```yaml
scheduler:
  name: ray
  concurrency: 4
  config:
    endpoint: ray://your-head:10001
    collector:
      host: 0.0.0.0
      certFile: ./collector-cert.pem
      keyFile: ./collector-key.pem
      publicUrl: https://your-coordinator
      tokenEnv: EVALUATOR_TRANSFER_TOKEN
```

## Discovery, Initialization, and Diagnostics

benchmark list/info read registration/profiles without factories. init --benchmark `<name>` --output `<yaml>` writes minimal new YAML with wx and never overwrites. benchmark list/info, init, inspect, and doctor accept explicit --patch.

doctor `<yaml>` shares production configuration/composition validation, checks Docker/Python, local paths, and Ray connectivity. It performs temporary downloads and Docker build probes without sending model requests or executing tasks. Results are passed, failed, or not-checked. Local connectivity proves neither remote node readiness nor model permissions. Exit: discovered failure1, configuration2, cancellation130.

--dry-run resolves sources, checks caches, downloads as needed, and enumerates selected IDs; its side effects differ from doctor.

## Record-Based Model Judges

SimpleQA/HealthBench explicitly select a services entry with benchmark.config.judgeService, without automatically reusing the evaluated model. Even reuse requires an explicit service name. init generates judge placeholders. See [scoring](reference/scoring.md) for rules/custom protocol boundaries.

Plugin authors: see [profile publication](../development/benchmarks.en.md#publish-default-profiles).

## Network Failure Recovery

Check `protocol.recovery` in the run's `manifest.json`. Start again for `single-run`. If recovery is allowed, `arsi-evaluator retry --run <run-id>` can retry eligible network failures. Valid zeros, cancellations, unconfirmed cleanup and mixed errors are ineligible.

Harness has a specific rule for interrupted model responses. If a truncated stream is the only failure and cancellation and cleanup checks pass, the host can retry the whole task up to twice automatically. This repeats earlier tool calls. See [network retries](network-retry.md).

[User guide](README.md) · [Quick start](quick-start.md)

## Multimodal input

Model services accept optional `inputModalities: [text, image, pdf]`. Declare only the capabilities implemented by your target endpoint. See [image and PDF evaluation](multimodal.md) for task attachments and Harness restrictions.

[Artifact specification](reference/artifacts.md)

## Cleanup after cancellation

Set `run.cleanupTimeoutSeconds` to change the single cleanup budget per attempt (default 120 seconds). Unconfirmed cleanup stops dispatch. Inspect `result.json` and follow the [node recovery procedure](../development/resource-lifecycle.en.md) before resuming.
