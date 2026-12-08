"""Launch the pinned AgentX CLI with locked input and bounded replay controls."""
import datetime
from contextlib import nullcontext
import importlib.metadata
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import tempfile


def launch_harness():
    from agentx_cli import app
    from evaluator_agentx.loader import configure_trace_cache

    sys.argv = ["agentx", *sys.argv[2:]]
    command, bound, _unused = app.parse_args(sys.argv[1:])
    cli_config = bound.arguments["cli_config"]
    configure_trace_cache(cli_config.public_dataset)
    # 1.0.7 does not expand ${VAR} in --api-key. Inject into the parsed DTO,
    # keeping the secret out of both the OS command line and the captured CLI.
    cli_config.api_key = os.environ["EVALUATOR_AGENTX_API_KEY"]
    if os.environ.get("EVALUATOR_AGENTX_TELEMETRY") == "1":
        from server_metrics import install_server_metrics_adapter
        install_server_metrics_adapter()
    if os.environ.get("EVALUATOR_AGENTX_FULL_REPLAY") == "1":
        from full_replay import install_full_replay_completion, install_full_replay_metric_coverage
        install_full_replay_completion()
        install_full_replay_metric_coverage()
        # None is supported by the official DTO but cannot be expressed with
        # the positive-integer CLI flag. Mark it explicit so scenario presets
        # do not consume and shorten the beginning of each selected trace.
        cli_config.warmup_requests_per_lane = None
    command(*bound.args, **bound.kwargs)


def run():
    request = json.load(sys.stdin)
    if request["schemaVersion"] != 1:
        raise ValueError("Unsupported AgentX bridge input")
    if importlib.metadata.version("agentx-harness") != "1.0.7":
        raise ValueError("AgentX Harness version differs from 1.0.7")
    from local_telemetry import LocalTelemetry
    from engine_metrics import standard_metrics_source
    engine = request.get("engineMetrics")
    source = standard_metrics_source(engine) if engine and (engine.get("sampleWindow") or request["workload"]["mode"] == "standard") else nullcontext()
    with source as metrics_source, LocalTelemetry(request.get("telemetry", {}), Path(request["artifactDir"]), request.get("hostAscend")) as telemetry:
        metrics_url, counters = metrics_source or (None, set())
        run_measurement(request, telemetry, metrics_url, counters)


def run_measurement(request, telemetry, metrics_url, counters):
    workload = request["workload"]
    expected = None
    if workload["mode"] == "replay":
        from replay_coverage import selected_requests
        expected = selected_requests(workload["tracePath"], workload["traceCount"])
    output = Path(request["outputDir"])
    output.mkdir(parents=True, exist_ok=True)
    artifacts = Path(request["artifactDir"])
    artifacts.mkdir(exist_ok=True)
    secrets = [request["auth"]["value"], os.environ.get("HF_TOKEN", "")]

    def redact(text):
        for secret in secrets:
            if secret:
                text = text.replace(secret, "[redacted]")
        return text

    key = request["key"]
    extra = {"run_id": key["runId"], "task_id": key["taskId"], "attempt_id": key["attemptId"],
             "status": "running", "complete": False, "revision": 0}
    def safe(value):
        if isinstance(value, str):
            return redact(value)
        if isinstance(value, dict):
            return {redact(name): safe(item) for name, item in value.items()}
        if isinstance(value, list):
            return [safe(item) for item in value]
        return value

    steps = []
    trajectory = {"schema_version": "ATIF-v1.7", "session_id": key["attemptId"], "trajectory_id": key["attemptId"],
                  "agent": {"name": "agentx", "version": "1.0.7", "model_name": redact(request["model"])}, "steps": steps, "extra": extra}

    def event(kind, data):
        at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        if kind == "start":
            extra["started_at"] = at
        if kind == "end":
            extra.update(ended_at=at, complete=True, status=data["status"])
        steps.append({"step_id": len(steps) + 1, "source": "system", "timestamp": at, "message": kind,
                      "extra": {"type": kind, "details": safe(data)}})
        if kind == "start" and isinstance(request.get("prompt"), str):
            steps.append({"step_id": len(steps) + 1, "source": "user", "timestamp": at, "message": redact(request["prompt"])})
        extra["revision"] += 1
        trajectory["final_metrics"] = {"total_steps": len(steps)}
        stream = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output, suffix=".tmp", delete=False)
        temporary = Path(stream.name)
        try:
            with stream:
                json.dump(trajectory, stream)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, output / "trajectory.json")
        finally:
            temporary.unlink(missing_ok=True)

    session = {"kind": "agentx", "key": key,
               "phase": "warmup" if request.get("warmup") else workload.get("collection", {}).get("type", "performance")}
    extra["native_events"] = [session]
    event("start", {"harnessVersion": "1.0.7", "workload": workload})
    (output / "session.jsonl").write_text(json.dumps(session) + "\n", encoding="utf-8")
    args = [sys.executable, str(Path(__file__).resolve()), "--harness", "profile",
            "--scenario", "agentx", "--url", request["url"], "--endpoint", request["endpoint"],
            "--model", request["model"], "--tokenizer", request["tokenizerPath"],
            "--output-artifact-dir", str(artifacts)]
    native = workload.get("nativeArgs", [])
    flags = {token.split("=", 1)[0] for token in native}
    for flag, value in [("--public-dataset", workload["loader"]), ("--benchmark-duration", workload["durationSeconds"]),
                        ("--random-seed", workload["seed"]), ("--ui", "none")]:
        if flag not in flags:
            args.extend([flag, str(value)])
    if not flags.intersection({"--gpu-telemetry", "--no-gpu-telemetry"}):
        args.append("--no-gpu-telemetry")
    args.extend(native)
    if not workload.get("nativeConcurrency") and "--concurrency" not in flags:
        args.extend(["--concurrency", str(workload["concurrency"])])
    endpoints = [source["endpoint"] for source in telemetry.sources.values()]
    if metrics_url:
        endpoints.append(metrics_url)
    if endpoints:
        args += ["--server-metrics", *dict.fromkeys(endpoints),
                 "--server-metrics-formats", "json", "jsonl"]
    else:
        args.append("--no-server-metrics")
    if request["trustRemoteCode"]:
        args.append("--tokenizer-trust-remote-code")
    if request.get("requestTimeoutSeconds") is not None:
        args += ["--request-timeout-seconds", str(request["requestTimeoutSeconds"])]
    network = request.get("networkLatency")
    if network is not None:
        if network["mode"] == "automatic":
            args += ["--network-latency-automatic", "--network-latency-ping-interval", str(network["pingIntervalSeconds"])]
        else:
            args += ["--network-latency-mean", str(network["meanMs"])]
    if workload["mode"] == "standard" and workload["durationSeconds"] != 3600:
        # Keep the standard trace sampling and warmup; only override the
        # scenario's minimum duration when needed. Export upstream validity as-is.
        if "--unsafe-override" not in flags:
            args.append("--unsafe-override")
    elif workload["mode"] == "smoke":
        # Recorded first-request spacing can span hours. Start every smoke lane
        # immediately so a short window exercises the configured concurrency.
        args += ["--unsafe-override", "--num-dataset-entries", "1", "--warmup-requests-per-lane", "1",
                 "--burst-phase-starts"]
    elif workload["mode"] == "replay":
        if "--unsafe-override" not in flags:
            args.append("--unsafe-override")
        args += ["--num-dataset-entries", str(workload["traceCount"]),
                 "--num-conversations", str(workload["traceCount"]), "--dataset-sampling-strategy", "sequential",
                 "--request-count", str(sum(len(keys) for keys in expected.values())),
                 "--trajectory-start-min-ratio", "0", "--trajectory-start-max-ratio", "0"]
    environment = {**os.environ, "EVALUATOR_AGENTX_API_KEY": request["auth"]["value"],
                   "EVALUATOR_AGENTX_TOKENIZER": request["tokenizerPath"],
                   "EVALUATOR_AGENTX_SOURCE": json.dumps({"path": str(Path(workload["tracePath"]).resolve()),
                                                          "dataset": workload["dataset"], "sha256": workload["sha256"]}),
                   "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    if request.get("reasoningEffort") is not None:
        args += ["--extra-inputs", f"reasoning_effort:{request['reasoningEffort']}"]
        environment["EVALUATOR_AGENTX_REASONING_EFFORT"] = request["reasoningEffort"]
    environment["PYTHONPATH"] = os.pathsep.join(
        filter(None, [str(Path(__file__).resolve().parent), environment.get("PYTHONPATH")])
    )
    if expected is not None:
        environment["EVALUATOR_AGENTX_FULL_REPLAY"] = "1"
    if (request.get("engineMetrics") or {}).get("sampleWindow"):
        environment["AIPERF_SERVER_METRICS_COLLECTION_INTERVAL"] = "1"
    if endpoints:
        environment["EVALUATOR_AGENTX_TELEMETRY"] = "1"
    if "nativeArgs" in workload:
        (artifacts / "native-command.json").write_text(redact(json.dumps(["agentx", *args[3:]], ensure_ascii=False)), encoding="utf-8")
    child = None

    def cancel(_signum, _frame):
        if child is not None and child.poll() is None:
            child.terminate()
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, cancel)
    status = "error"
    try:
        from engine_metrics import engine_result, read_metrics, standard_engine_result
        engine = request.get("engineMetrics")
        before = read_metrics(engine, engine["names"]) if engine and not metrics_url else None
        child = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                 text=True, encoding="utf-8", errors="replace", env=environment)
        event("harness", {"pid": child.pid})
        with (artifacts / "harness.log").open("w", encoding="utf-8", newline="\n") as log:
            last_activity = -1.0
            for line in child.stdout:
                log.write(redact(line))
                log.flush()
                # A bounded activity signal; upstream output can contain prompts.
                # Keep the text in the existing evidence file, not the live preview.
                now = time.monotonic()
                if now - last_activity >= 0.2:
                    last_activity = now
                    sys.stdout.write(json.dumps({"schemaVersion": 1, "type": "activity", "message": "AgentX: harness output received"}) + "\n")
                    sys.stdout.flush()
        code = child.wait()
        after = read_metrics(engine, engine["names"]) if before else None
        telemetry.finish()
        # The official exporter redacts keys and headers. Also sanitize exact
        # runtime secrets in textual evidence, including error-path exports.
        for path in artifacts.rglob("*"):
            if path.is_file() and path.suffix in {".json", ".jsonl", ".yaml", ".yml", ".txt", ".log", ".csv"}:
                # Per-request JSONL can be large; never load a whole trace export.
                temporary = path.with_name(path.name + ".redacting")
                try:
                    with path.open(encoding="utf-8", newline="") as source, temporary.open("w", encoding="utf-8", newline="") as target:
                        for line in source:
                            target.write(redact(line))
                    temporary.replace(path)
                finally:
                    temporary.unlink(missing_ok=True)
        coverage = None
        if expected is not None:
            from replay_coverage import audit_replay
            coverage, traces = audit_replay(expected, list(artifacts.rglob("profile_export.jsonl")))
            evidence = json.dumps({**coverage, "traces": traces}, indent=2) + "\n"
            coverage_dir = output if request.get("warmup") else artifacts
            (coverage_dir / "replay-coverage.json").write_text(evidence, encoding="utf-8")
        if code != 0:
            raise RuntimeError("AgentX Harness exited with code %s; see agentx/harness.log" % code)
        if coverage is not None and not coverage["complete"]:
            raise RuntimeError("AgentX full trace replay is incomplete; see replay-coverage.json")
        exports = list(artifacts.rglob("profile_export_aiperf.json"))
        if len(exports) != 1:
            raise RuntimeError("AgentX must produce exactly one profile_export_aiperf.json")
        raw = json.loads(exports[0].read_text(encoding="utf-8"))
        if raw.get("was_cancelled") is not False:
            raise RuntimeError("AgentX profiling was cancelled")
        # Some Harness exports omit the zero error counter. Confirm it against the
        # per-request formal phase before using it to unlock a dependent diagnostic.
        if workload.get("collection") and workload["mode"] == "standard" and raw.get("error_request_count") is None:
            successes = failures = 0
            for path in artifacts.rglob("profile_export.jsonl"):
                with path.open(encoding="utf-8") as source:
                    for line in source:
                        if not line.strip():
                            continue
                        record = json.loads(line)
                        meta = record["metadata"]
                        if meta.get("benchmark_phase") == "profiling":
                            if record.get("error") or meta.get("context_overflow_skip") or meta.get("was_cancelled"):
                                failures += 1
                            else:
                                successes += 1
            if successes and successes == raw.get("request_count", {}).get("avg"):
                raw["error_request_count"] = {"unit": "requests", "avg": failures}
        if workload.get("collection", {}).get("type") == "performance" and not raw.get("time_per_output_token"):
            from request_statistics import per_request_tpot
            raw["time_per_output_token"] = per_request_tpot(artifacts)
        terminal = {"schemaVersion": 1, "type": "result", "export": raw}
        if engine:
            terminal["engine"] = (standard_engine_result(artifacts, metrics_url, engine["names"], counters) if metrics_url else
                                  engine_result(engine["names"], before, after))
        if network is not None and network["mode"] == "automatic":
            # Keep official RTT and adjusted metrics untouched. Only count the
            # raw probe records so unavailable/failed probing remains visible.
            files = list(artifacts.rglob("profile_export_network_latency.jsonl"))
            probes = None
            if len(files) == 1:
                probes = {"total": 0, "successful": 0, "failed": 0}
                with files[0].open(encoding="utf-8") as stream:
                    for line in stream:
                        if not line.strip():
                            continue
                        sample = json.loads(line)
                        probes["total"] += 1
                        probes["successful" if sample["success"] and sample.get("rtt_ns") is not None else "failed"] += 1
            terminal["networkLatencyProbes"] = probes
        if request.get("telemetry"):
            from server_metrics import read_server_metrics
            terminal["telemetry"] = read_server_metrics(artifacts, telemetry.sources)
            if request.get("telemetry", {}).get("ascend", {}).get("mode") == "local":
                terminal["telemetry"]["localAscend"] = telemetry.evidence()
        if coverage is not None:
            terminal["replayCoverage"] = coverage
        print(redact(json.dumps(terminal)), flush=True)
        status = "completed"
    finally:
        if child is not None and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
        event("end", {"status": status})


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--harness":
        launch_harness()
    else:
        try:
            run()
        except (Exception, KeyboardInterrupt) as error:
            # Do not echo exception details which may contain provider secrets.
            print(json.dumps({"schemaVersion": 1, "type": "error", "message": type(error).__name__ + ": AgentX run failed; see saved artifacts"}), flush=True)
            sys.exit(1)
