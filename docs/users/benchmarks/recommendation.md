# Recommendation inference on SGLang-GR and vLLM-GR

> Global service profiling requires `evaluation.profiling.exclusive: true`. Reserve the profiling window for this run and use the same trace directory for all controllers. See [ownership and recovery](../../development/resource-lifecycle.en.md).

[中文](recommendation.zh-CN.md) · [Playbooks](../../../playbook/recommendation/)

Start SGLang-GR or vLLM-GR and set its URL under `evaluation.target.service`. Choose `north-star` or `custom` under `evaluation.workload`. Each input length and concurrency pair is one measurement point. Start a fresh run to repeat a measurement. These service runs do not support `--resume` or `retry`. You can read the [saved results](../reference/results.md) offline.

Use `protocol: infer-engine` with `benchmark.name: recommendation`. For SGLang-GR, the local load generator uses the native catalog, constrained beam search and GR counter endpoints. Both processes need the catalog at identical absolute paths. Set the physical service devices, service root URL and a writable trace directory in the [North Star playbook](../../../playbook/recommendation/north-star.yaml). For a remote service, configure its SSH alias on the target. Full hardware capture needs CANN msprof and npu-smi on the selected service host.

For a performance-only SGLang-GR sweep with multiple points, reserve the same service for the whole run. Do not restart the service or replace its catalog from another client. The load generator reuses one Python process, the parsed catalog and the local tokenizer. It skips repeated catalog installation only after a successful acknowledgement with a digest and consistent startup timings from `/server_info`. These timings can detect changes but cannot uniquely identify a service. If this information is unavailable, the client installs the catalog for each point. A detected restart or input change fails the affected point.

Each point still checks its own prompts and catalog files, warms up, resets counters and validates responses. Only measured requests enter the timing window. Single-point, profiling, mixed and vLLM-GR runs keep their existing behavior.

## Run the North Star example

Replace these paths with the actual paths. Use `EMPTY` only for a service without authentication. Set the model name and physical devices in the playbook.

```bash
export GR_TOKENIZER_DIR=/example/Qwen3-0.6B-OneRecVocab
export GR_PROMPT_DIR=/example/data/prompts
export GR_PREFIX1_FILE=/example/data/catalog/prefix1.json
export GR_PREFIX2_FILE=/example/data/catalog/prefix2.json
export GR_TRACE_DIR=/example/data/traces
export MODEL_API_KEY=EMPTY
arsi-evaluator run playbook/recommendation/north-star.yaml
```

The five input lengths are 128, 512, 1,024, 5,120 and 10,240 tokens. Each uses concurrency 1, beam width 128, three decode steps, two warmups and eight measured single-prompt requests. The example profiles a separate request after each successful performance pass. Select `performance`, `profiling` or `all` with `evaluation.collect`. Remove `evaluation.profiling` for performance-only runs.

## Inputs and comparison

[Custom inputs](../../../playbook/recommendation/custom.yaml) accept JSON string arrays and a concurrency sweep. [Generated inputs](../../../playbook/recommendation/generated.yaml) sample catalog-valid histories deterministically, validate token lengths with the local tokenizer, and persist a manifest and replayable prompt files. Dry runs prepare the dataset without contacting inference endpoints.

For a `custom` workload with performance collection, set `evaluation.workload.requests` to at least the highest selected concurrency. Warmups count separately. Profiling defaults to one diagnostic request per worker at each point. If you set `evaluation.profiling.requests` explicitly, it must also cover the highest concurrency. For example, with `[1, 4]` and both collections enabled, use at least four formal requests and either omit the diagnostic count or set it to four or more.

Each length/concurrency pair gets its own directory, for example `measurements/L128-c1/attempts/<attemptId>/performance/` and `measurements/L128-c1/attempts/<attemptId>/profiling/`. The report and `metrics/index.json` link request and token throughput, E2E percentiles, engine gauges, operator/Kernel/Runtime statistics, host and NPU resources, hardware counters and communication coverage. Streaming TTFT, TPOT and ITL are unavailable for the synchronous beam response. The per-request `ttftMs = e2eMs` follows the original GR script. Its `ttftBasis` is `non_streaming_complete_response`. E2E/token divides complete-response latency by the number of returned tokens. Missing device samples remain explicit. Optional `evaluation.target.service.telemetry.ascend` selects an exporter or local NPU telemetry during the formal window.

With `collect: all`, an archive failure in either pass invalidates the point. A missing `session.jsonl` in the performance pass prevents profiling. If the model service rejects authentication, dispatch stops for the remaining points. See [error codes](../reference/errors.md).

GR evidence also retains per-request candidates and scores, validated SIDs, stage times, shared-prefix counters, diagnostics and the North Star budget ID. The fixed `gr-a2-2026-11-23` gate compares client E2E latency with the 910B2 graph threshold. Eager measurements serve as references. Omit the budget field from YAML. Resume and offline reports require a matching saved budget ID. Configure the service fast path externally, label the experiment with `benchmark.config.tag`, and compare saved outputs with `arsi-evaluator compare-recommendation BASE_RUN FAST_RUN`. Rebuild the report offline with `arsi-evaluator report RUN_DIRECTORY`.

## SGLang-GR on two Ascend NPUs

On the gr-a2 eager path, start the service with two idle NPUs and `--tp-size 2 --disable-decode-cuda-graph`. Set `evaluation.target.service.devices` to their physical IDs, for example `[6, 7]` for `ASCEND_RT_VISIBLE_DEVICES=6,7`. Set `SGLANG_NPU_PROFILE_AUTO_EXPORT=0` on the service so evaluator can parse each rank's raw trace after `/stop_profile`. This avoids multiple schedulers analysing the same output concurrently. The analysis environment needs a compatible `torch_npu` installation.

The gr-a2 prefix file loader requires a non-empty list of legal second components for every first component in the tokenizer. For the OneRec vocabulary with 8,192 first components, a missing first-level key makes `/v1/gr/catalog` return HTTP 400. Use a catalog accepted by both engines when comparing runs.

## vLLM-GR on Ascend

The pinned GR engine requires asynchronous scheduling and a parallel size of one for TP, PP, DP and context parallelism. A single-rank deployment therefore has no inter-rank communication to report. [Upstream startup validation](https://github.com/vllm-project/vllm-gr/blob/c4733c62142fd168455b1f45dc57cadc0fbab771/vllm_gr/config/execution.py#L23-L38)

Select `evaluation.target.service.engine: vllm` with the [vLLM-GR playbook](../../../playbook/recommendation/north-star-vllm.yaml). It uses the same two measurement windows, latency statistics and raw evidence layout. Prepare a single-trie table from both catalogs with `dist/runtimes/sglang-gr/assets/prepare_vllm_catalog.py`. Supply its catalog manifest and start the external server with the generated config and a shared profiler directory.

### Prepare the catalog

The example uses a OneRec-1.7B model directory with matching weights and tokenizer. Follow the [Ascend setup instructions](https://github.com/vllm-project/vllm-gr/blob/c4733c62142fd168455b1f45dc57cadc0fbab771/docs/getting_started/installation/npu.md) for the pinned vLLM-GR revision. Run from the built Evaluator checkout. Both processes need access to the serving and trace directories at the same absolute paths. The example assumes a service without authentication.

```bash
export GR_TOKENIZER_DIR=/models/OneRec-1.7B
export GR_UPSTREAM=/workspace/vllm-gr
export GR_PROMPT_DIR=/data/prompts
export GR_PREFIX1_FILE=/data/catalog/prefix1.json GR_PREFIX2_FILE=/data/catalog/prefix2.json
export GR_SERVING=/data/onerec-serving GR_TRACE_DIR=/data/onerec-traces MODEL_API_KEY=EMPTY
export GR_CONSTRAINT_MANIFEST="$GR_SERVING/catalog-manifest.json"
python -B dist/runtimes/sglang-gr/assets/prepare_vllm_catalog.py --prefix1 "$GR_PREFIX1_FILE" --prefix2 "$GR_PREFIX2_FILE" --upstream "$GR_UPSTREAM" --model "$GR_TOKENIZER_DIR" --output "$GR_SERVING"
```

The manifest records catalog, tokenizer and table file digests. Rebuild the table after changing the catalog, tokenizer or model. Keep the generated service configuration and matching manifest together.

### Start the service and measure

Start the server in a terminal with CANN and xllm-ops available.

```bash
VLLM_USE_V2_MODEL_RUNNER=0 vllm serve "$GR_TOKENIZER_DIR" --gr --config "$GR_SERVING/vllm_gr_config.yaml" --served-model-name onerec --host 127.0.0.1 --port 8000 --dtype bfloat16 --max-logprobs 128 --max-num-seqs 128 --max-model-len 12288 --max-num-batched-tokens 12288 --async-scheduling --no-enable-chunked-prefill --enforce-eager --profiler-config "{\"profiler\":\"torch\",\"torch_profiler_dir\":\"$GR_TRACE_DIR\",\"torch_profiler_record_shapes\":true,\"torch_profiler_with_memory\":true}"
```

In a second terminal, set the same environment variables, update `evaluation.target.service.devices` to the physical NPU ID, then start the experiment.

```bash
arsi-evaluator run playbook/recommendation/north-star-vllm.yaml
```

Each request searches 128 beams and returns one catalog-validated three-component SID. The HTTP budget includes both boundary markers. The client records server usage separately and leaves unavailable candidate scores, GR phase counters and streaming latencies unmeasured.

[Artifact specification](../reference/artifacts.md)
