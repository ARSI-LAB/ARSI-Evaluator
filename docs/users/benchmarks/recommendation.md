# Recommendation inference on SGLang-GR

[中文](recommendation.zh-CN.md) · [Playbooks](../../../playbook/recommendation/)

Use `mode: infer-engine` with `benchmark.name: recommendation`. Start SGLang-GR externally. The local load generator uses the native catalog, constrained beam-search and GR counter endpoints. Both processes need the catalog at identical absolute paths. Set the physical service devices, service root URL and a writable trace directory in the [North Star playbook](../../../playbook/recommendation/north-star.yaml). For a remote service, configure its SSH alias on the target. Full hardware capture needs CANN msprof and npu-smi on the selected service host.

Set `GR_PROMPT_DIR`, `GR_PREFIX1_FILE`, `GR_PREFIX2_FILE`, `GR_TOKENIZER_DIR`, `GR_TRACE_DIR` and `MODEL_API_KEY` for the example. Run `arsi-evaluator run playbook/recommendation/north-star.yaml`. The five lengths use concurrency 1, beam width 128, three decode steps, two warmups and eight measured single-prompt requests each. The default example profiles a separate single request after each successful performance pass. Select performance, profiling or all with `benchmark.collect`. Remove the profiling policy for performance-only runs.

[Custom inputs](../../../playbook/recommendation/custom.yaml) accept JSON string arrays and a concurrency sweep. [Generated inputs](../../../playbook/recommendation/generated.yaml) sample catalog-valid histories deterministically, validate token lengths with the local tokenizer, and persist a manifest and replayable prompt files. Dry runs prepare the dataset without contacting inference endpoints.

For performance collection, set `benchmark.workload.requests` to at least the highest selected concurrency. Warmups count separately. Profiling defaults to one diagnostic request per worker at each point. If you set `benchmark.profiling.requests` explicitly, it must also cover the highest concurrency. For example, with `[1, 4]` and both collections enabled, use at least four formal requests and either omit the diagnostic count or set it to four or more.

Each length/concurrency pair gets its own directory, for example `L128-c1/performance/` and `L128-c1/profiling/`. The report and `metrics/index.json` link request and token throughput, E2E percentiles, engine gauges, operator/Kernel/Runtime statistics, host and NPU resources, hardware counters and communication coverage. Streaming TTFT, TPOT and ITL are unavailable for the synchronous beam response. The per-request `ttftMs = e2eMs` follows the original GR script. Its `ttftBasis` is `non_streaming_complete_response`. E2E/token divides complete-response latency by the number of returned tokens. Missing device samples remain explicit. Optional `target.service.telemetry.ascend` selects an exporter or local NPU telemetry during the formal window.

GR evidence also retains per-request candidates and scores, validated SIDs, stage times, shared-prefix counters, diagnostics and versioned North Star budgets. Configure the service fast path externally, label the experiment with `benchmark.config.tag`, and compare saved outputs with `arsi-evaluator compare-recommendation BASE_RUN FAST_RUN`. Rebuild the report offline with `arsi-evaluator report RUN_DIRECTORY`.

## SGLang-GR on two Ascend NPUs

On the gr-a2 eager path, start the service with two idle NPUs and `--tp-size 2 --disable-decode-cuda-graph`. Set `target.service.devices` to their physical IDs, for example `[6, 7]` for `ASCEND_RT_VISIBLE_DEVICES=6,7`. Set `SGLANG_NPU_PROFILE_AUTO_EXPORT=0` on the service so evaluator can parse each rank's raw trace after `/stop_profile`. This avoids multiple schedulers analysing the same output concurrently. The analysis environment needs a compatible `torch_npu` installation.

The gr-a2 prefix file loader requires a non-empty list of legal second components for every first component in the tokenizer. For the OneRec vocabulary with 8,192 first components, a missing first-level key makes `/v1/gr/catalog` return HTTP 400. Use a catalog accepted by both engines when comparing runs.

## vLLM-GR on Ascend

The pinned GR engine requires asynchronous scheduling and a parallel size of one for TP, PP, DP and context parallelism. A single-rank deployment therefore has no inter-rank communication to report. [Upstream startup validation](https://github.com/vllm-project/vllm-gr/blob/c4733c62142fd168455b1f45dc57cadc0fbab771/vllm_gr/config/execution.py#L23-L38)

Select `target.service.engine: vllm` with the [vLLM-GR playbook](../../../playbook/recommendation/north-star-vllm.yaml). It uses the same two measurement windows, latency statistics and raw evidence layout. Prepare a single-trie table from both catalogs with `dist/runtimes/sglang-gr/assets/prepare_vllm_catalog.py`. Supply its catalog manifest and start the external server with the generated config and a shared profiler directory. The [deployment commands](recommendation.zh-CN.md#vllm-gr-单卡五档) use the public OneRec-1.7B snapshot. Each request searches 128 beams and returns one catalog-validated three-component SID. The HTTP budget includes both boundary markers. The client records server usage separately and leaves unavailable candidate scores, GR phase counters and streaming latencies unmeasured.
