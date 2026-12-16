"""Measure non-streaming, catalog-constrained GR requests against a running service."""
import hashlib
import json
import math
import os
import re
import sys
import time
from threading import Thread, Event
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
from pathlib import Path


def locked_json(path, digest):
    data = Path(path).read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"input digest changed: {Path(path).name}")
    return json.loads(data)


def load_catalog(prefix1, prefix2):
    def components(value):
        return isinstance(value, list) and all(type(x) is int and 0 <= x < 8192 for x in value)

    if not isinstance(prefix1, dict) or not isinstance(prefix2, dict) or not prefix1 or not prefix2:
        raise ValueError("expected two non-empty sparse prefix dictionaries")
    for key, values in prefix1.items():
        if not key.isascii() or not key.isdecimal() or str(int(key)) != key or int(key) >= 8192 or not components(values):
            raise ValueError("invalid prefix1 catalog entry")
        prefix1[key] = set(values)
    for key, values in prefix2.items():
        pair = key.split(",")
        if (len(pair) != 2 or pair[0] not in prefix1 or not pair[1].isascii() or not pair[1].isdecimal()
                or str(int(pair[1])) != pair[1] or int(pair[1]) not in prefix1[pair[0]] or not components(values)):
            raise ValueError("invalid prefix2 catalog entry")
    if not any(prefix2.values()):
        raise ValueError("no complete SID in catalog")


def check_sid(ids, depth, prefix1, prefix2):
    if not isinstance(ids, list) or len(ids) != depth or not all(type(x) is int for x in ids):
        return "incomplete SID output"
    parts = [token - base for token, base in zip(ids, (151669, 159861, 168053))]
    if any(x < 0 or x >= 8192 for x in parts) or str(parts[0]) not in prefix1:
        return "output outside SID vocabulary or first-level catalog"
    if depth >= 2 and parts[1] not in prefix1[str(parts[0])]:
        return "output violates prefix1"
    if depth == 3 and parts[2] not in prefix2.get(f"{parts[0]},{parts[1]}", []):
        return "output violates prefix2"
    return None


def finite_score(value):
    try:
        score = float(value)
        return score if math.isfinite(score) else None
    except (ValueError, TypeError, OverflowError):
        return None


def ranked_choices(row, response, expected_count):
    if not isinstance(response, dict) or response.get("error"):
        row["error"] = "server returned a GR error"
        return
    choices = response.get("choices")
    if not isinstance(choices, list):
        row["error"] = "missing or malformed choices"
        return
    row["choiceCount"] = len(choices)
    if len(choices) != expected_count:
        row["expectedChoiceCount"] = expected_count
        row["error"] = f"choice count mismatch: expected {expected_count}, got {len(choices)}"
        return
    if not all(isinstance(c, dict) for c in choices):
        row["error"] = "malformed choice"
        return
    return choices


def record_choices(row, response, depth, prefix1, prefix2, expected_count):
    choices = ranked_choices(row, response, expected_count)
    if choices is None:
        return
    row.update(status="ok", sidValid=True, scoresFinite=True)
    details = []
    row["candidates"] = []
    for index, choice in enumerate(choices):
        ids = choice.get("output_ids") or []
        score = finite_score(choice.get("score"))
        row["candidates"].append({"outputIds": ids, "score": score})
        problem = check_sid(ids, depth, prefix1, prefix2)
        details.append(problem or "(" + ",".join(str(i - base) for i, base in zip(ids, (151669, 159861, 168053))) + ")")
        row["sidValid"] &= problem is None
        row["scoresFinite"] &= score is not None
        row["outputTokens"] += len(ids) if isinstance(ids, list) else 0
        if index == 0:
            row.update(outputIds=ids if isinstance(ids, list) and all(type(i) is int for i in ids) else None,
                       score=score, finishReason=choice.get("finish_reason"))
        if problem:
            row["error"] = problem
        elif score is None:
            row["error"] = "non-finite candidate score"
    row["perTokenMs"] = row["e2eMs"] / row["outputTokens"] if row["outputTokens"] else 0.0
    row["sidDetail"] = "; ".join(details)


SID_TEXT = re.compile(r"<\|sid_begin\|><s_a_(0|[1-9][0-9]{0,3})><s_b_(0|[1-9][0-9]{0,3})><s_c_(0|[1-9][0-9]{0,3})><\|sid_end\|>")


def record_completion(row, response, prefix1, prefix2, expected_count):
    choices = ranked_choices(row, response, expected_count)
    if choices is None:
        return
    choice = choices[0]
    text = choice.get("text")
    matched = SID_TEXT.fullmatch(text) if isinstance(text, str) else None
    if not matched or choice.get("finish_reason") not in ("stop", "length"):
        row["error"] = "incomplete or invalid three-component SID completion"
        return
    ids = [base + int(part) for base, part in zip((151669, 159861, 168053), matched.groups())]
    problem = check_sid(ids, 3, prefix1, prefix2)
    row.update(status="error" if problem else "ok", error=problem, sidValid=not problem,
               sidDetail=text, scoresFinite=None, score=None, candidates=[{"outputIds": ids, "score": None}],
               outputIds=ids, outputTokens=3, sidComponentCount=3, finishReason=choice["finish_reason"],
               serviceUsage=response.get("usage"), perTokenMs=row["e2eMs"] / 3)


def catalog_tokenizer(directory, prefix1, prefix2):
    from transformers import AutoTokenizer
    tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True)
    vocab = tokenizer.get_vocab()
    components = ({int(key) for key in prefix1}, {b for values in prefix1.values() for b in values},
                  {c for values in prefix2.values() for c in values})
    for axis, base, used in zip("abc", (151669, 159861, 168053), components):
        if any(vocab.get(f"<s_{axis}_{i}>") != base + i for i in used):
            raise ValueError(f"tokenizer has incompatible SID offsets for {axis}")
    return tokenizer


def input_lengths(tokenizer, prompts, target, tolerance):
    lengths = [len(tokenizer.encode(prompt, add_special_tokens=False)) for prompt in prompts]
    if any(abs(length - target) > tolerance for length in lengths):
        raise ValueError(f"prompt token lengths {lengths} differ from target {target} by more than {tolerance}")
    return lengths


def tokenize_inputs(directory, prompts, target, tolerance, prefix1, prefix2):
    return input_lengths(catalog_tokenizer(directory, prefix1, prefix2), prompts, target, tolerance)


def verify_catalog_files(paths, point):
    # The service opens the original paths. Detect replacements during the window.
    for name in ("prefix1.json", "prefix2.json"):
        digest = hashlib.sha256()
        with open(paths[name], "rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != point["digests"][name]:
            raise ValueError(f"catalog changed during the measurement: {name}")


def sample_npu(target, output, stopped, result):
    from ascend_metrics import FIELDS
    from engine_metrics import NoRedirect, parse_samples
    from service_sampler import sample_series
    names = [metric for metric, _ in FIELDS.values()]
    device, chip = target["deviceId"], target.get("chipId")
    result.update(deviceId=device, chipId=chip)
    if not target.get("endpoint"):
        result.update(status="unavailable", errors=target.get("errors", []), missing=names)
        return
    filename = f"npu-{device}-{chip}.jsonl"

    def read():
        # The exporter may serve multiple chips. Never forward the model API key.
        with urllib.request.build_opener(NoRedirect()).open(target["endpoint"], timeout=3) as response:
            series, counters = parse_samples(response.read().decode(), names)
        def matches(label):
            labels = dict(re.findall(r'(?:[{,])\s*(device_id|chip_id)="(\d+)"', label))
            return labels.get("device_id") == str(device) and labels.get("chip_id") == str(chip)
        return {label: value for label, value in series.items() if matches(label)}, counters

    sample_series(read, names, target["endpoint"], output / filename, stopped, result)
    result["rawSeries"] = "outputs/" + filename
    if not result.get("series"):
        result["status"] = "unavailable"


def protocol_stream():
    # torch_npu writes native diagnostics to fd 1, including during interpreter shutdown.
    stream = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    return stream


def measure(config, protocol=None):
    # Both runtimes ship together in the evaluator package.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "agentx" / "assets"))
    from engine_metrics import NoRedirect, read_metrics, engine_result, get_metrics, parse_samples
    from service_sampler import sample_series
    opener = urllib.request.build_opener(NoRedirect())
    point = config["workload"]
    paths = config["files"]
    length = point["length"]
    prompt_name = f"prompts-{length}.json"
    prompts = locked_json(paths[prompt_name], point["digests"][prompt_name])
    if not isinstance(prompts, list) or not prompts or not all(isinstance(p, str) and p.strip() for p in prompts):
        raise ValueError("prompt input must be a non-empty array of non-empty strings")
    if point["scenario"] == "north-star" and len(prompts) != 4:
        raise ValueError("north-star expects four prompts at each length")
    p1 = locked_json(paths["prefix1.json"], point["digests"]["prefix1.json"])
    p2 = locked_json(paths["prefix2.json"], point["digests"]["prefix2.json"])
    load_catalog(p1, p2)
    token_lengths = None
    if config.get("tokenizerPath"):
        token_lengths = tokenize_inputs(config["tokenizerPath"], prompts, length, config["lengthToleranceTokens"], p1, p2)

    def http(path, payload=None, timeout=60, parse=True):
        headers = {} if payload is not None else {"Accept": "application/json"}
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if config["apiKey"] and config["apiKey"] != "EMPTY":
            headers["Authorization"] = "Bearer " + config["apiKey"]
        req = urllib.request.Request(config["endpoint"].rstrip("/") + path, data=data, headers=headers)
        with opener.open(req, timeout=timeout) as resp:
            body = resp.read()
        return json.loads(body.decode("utf-8")) if parse else None

    vllm = config.get("protocol") == "vllm"
    if vllm:
        models = http("/v1/models", timeout=10)
        if not any(model.get("id") == config["model"] for model in models.get("data", [])):
            raise ValueError("Served model missing from /v1/models: " + config["model"])
        options = {"model": config["model"], "use_beam_search": True, "n": point["beamWidth"],
                   "temperature": 0.0, "max_tokens": point["decodeSteps"] + 2, "ignore_eos": True,
                   "stream": False, "skip_special_tokens": False,
                   "vllm_xargs": {"begin_token": "<|sid_begin|>", "end_token": "<|sid_end|>", "result_width": 1}}
        route = "/v1/completions"
    else:
        http("/health", timeout=10, parse=False)
        catalog = {"begin_token": None, "end_token": None, "prefix1_file": paths["prefix1.json"], "prefix2_file": paths["prefix2.json"]}
        install = http("/v1/gr/catalog", catalog, config["timeout"])
        if not isinstance(install, dict) or install.get("error"):
            raise ValueError("GR catalog installation failed")
        options = {"beam_width": point["beamWidth"], "n": 1, "item_score_weight": 0.0, "ignore_eos": True,
                   "constraint_backend": "catalog", "catalog_path": None, "prefix1_file": paths["prefix1.json"],
                   "prefix2_file": paths["prefix2.json"], "begin_token": None, "end_token": None, "max_decode_steps": point["decodeSteps"]}
        route = "/v1/gr/beam_search"

    def sample(phase, index):
        prompt_index = index % len(prompts)
        payload = {"prompt": prompts[prompt_index], **options}
        row = {"phase": phase, "index": index, "promptIndex": prompt_index, "promptCount": 1,
               "promptLength": len(prompts[prompt_index]), "status": "error", "error": None,
               "e2eMs": None, "ttftMs": None, "ttftBasis": "non_streaming_complete_response",
               "perTokenMs": None, "outputTokens": 0, "choiceCount": 0,
               "sidValid": None, "sidDetail": None, "scoresFinite": None, "outputIds": None, "score": None, "finishReason": None}
        start = time.perf_counter()
        try:
            response = http(route, payload, config["timeout"])
        except (OSError, ValueError, HTTPException) as exc:
            if isinstance(exc, urllib.error.HTTPError):
                exc.close()
                if exc.code in (401, 403):
                    # The same credentials apply to every point. Stop before the next request.
                    raise
            row["error"] = f"HTTP {exc.code}" if isinstance(exc, urllib.error.HTTPError) else type(exc).__name__
            return row
        elapsed = (time.perf_counter() - start) * 1000
        row.update(e2eMs=elapsed, ttftMs=elapsed)  # Historical GR first-visible-response proxy.
        if vllm:
            row.update(inputTokens=token_lengths[prompt_index], httpMaxTokens=options["max_tokens"])
            record_completion(row, response, p1, p2, payload["vllm_xargs"]["result_width"])
        else:
            record_choices(row, response, point["decodeSteps"], p1, p2, payload["n"])
        if "expectedChoiceCount" in row:
            # Keep the response as text so even non-finite scores survive strict JSONL serialization.
            body = json.dumps(response)
            key = config["apiKey"]
            row["responseJson"] = body.replace(json.dumps(key)[1:-1], "[redacted]") if key and key != "EMPTY" else body
        return row

    output = Path(config["output"])
    # Windows may disable long Win32 paths even though Node created the attempt.
    if os.name == "nt":
        absolute = str(output.resolve())
        if not absolute.startswith("\\\\?\\"):
            output = Path("\\\\?\\UNC\\" + absolute[2:] if absolute.startswith("\\\\") else "\\\\?\\" + absolute)
    diagnostic = config.get("collection") == "profiling"
    names = config.get("engineMetrics", [])
    with (output / "session.jsonl").open("w", encoding="utf-8") as evidence:
        def save(row):
            evidence.write(json.dumps(row, allow_nan=False) + "\n")
            evidence.flush()

        if diagnostic:
            for _ in range(5):
                probe = sample("warmup", 0)
                save(probe)
                if probe["error"] or probe["status"] != "ok":
                    raise RuntimeError("Profiling warmup failed")
                if probe["e2eMs"] <= 1000:
                    break
            # The coordinator opens the selected service/msprof window after warmup.
            print("ready", file=protocol, flush=True)
            if sys.stdin.readline().strip() != "measure":
                raise RuntimeError("Diagnostic window cancelled")
        else:
            for i in range(point["warmup"]):
                save(sample("warmup", i))
        before = read_metrics(config, names) if names else None
        reset_ok = None
        if not vllm:
            try:
                reset = http("/debug/gr_counters?reset=true")
                reset_ok = isinstance(reset, dict) and reset.get("available") is not False and not reset.get("error")
            except (OSError, ValueError, HTTPException):
                reset_ok = False
        stopped, window = Event(), {}
        npu_results = [{} for _ in config.get("npuTargets", [])]
        npu_workers = [Thread(target=sample_npu, args=(target, output, stopped, result))
                       for target, result in zip(config.get("npuTargets", []), npu_results)]
        for thread in npu_workers:
            thread.start()
        worker = None
        if names:
            worker = Thread(target=sample_series, args=(lambda: parse_samples(get_metrics(config), names),
                            names, config["endpoint"], output / "engine-series.jsonl", stopped, window))
            worker.start()
        # Match gr_diag: include pool startup/drain, exclude evidence serialization.
        try:
            start = time.perf_counter()
            count = config["diagnosticRequests"] if diagnostic else point["requests"]
            phase = "profiled" if diagnostic else "measure"
            if point["concurrency"] == 1:
                records = [sample(phase, i) for i in range(count)]
            else:
                with ThreadPoolExecutor(max_workers=point["concurrency"]) as pool:
                    records = list(pool.map(lambda i: sample(phase, i), range(count)))
            wall_seconds = time.perf_counter() - start
        finally:
            stopped.set()
            if worker:
                worker.join()
            for thread in npu_workers:
                thread.join()
        after = read_metrics(config, names) if names else None
        for row in records:
            save(row)

    counters = None
    for path in (() if vllm else ("/debug/gr_counters", "/v1/gr/counters")):
        try:
            candidate = http(path)
            if isinstance(candidate, dict) and candidate.get("available") is not False and not candidate.get("error"):
                counters = {k: v for k, v in candidate.items() if type(v) is int and v >= 0}
                note = candidate.get("gr_note_shared_prefix_exc")
                if isinstance(note, str):
                    key = config["apiKey"]
                    counters["gr_note_shared_prefix_exc"] = (note.replace(key, "[redacted]") if key else note)[:512]
            break
        except (OSError, ValueError, HTTPException):
            pass
    if diagnostic and ((not vllm and (not reset_ok or not counters)) or any(r["error"] or r["status"] != "ok" for r in records)):
        raise RuntimeError("Invalid GR profiling requests or counter snapshot")
    if diagnostic:
        reading = {"counters": counters, "requests": count, "profiledE2eMs": records[0]["e2eMs"] if count == 1 else None}
        print(json.dumps(reading, allow_nan=False), file=protocol, flush=True)
        # Large catalogs can take seconds to hash. Keep this I/O outside hardware sampling.
        if sys.stdin.readline().strip() != "verify":
            raise RuntimeError("Diagnostic window cancelled")
        verify_catalog_files(paths, point)
        return None
    verify_catalog_files(paths, point)
    engine = engine_result(names, before, after)
    engine.update(rawSeries="outputs/engine-series.jsonl", window=window.get("series", {}))
    if window.get("status") != "measured":
        engine["status"] = "partial"
    return {"npuTelemetry": npu_results, "engine": engine, "wallSeconds": wall_seconds, "resetOk": reset_ok, "counters": counters, "inputTokens": token_lengths, "promptPoolSize": len(prompts)}


if __name__ == "__main__":
    try:
        with protocol_stream() as output_stream:
            result = measure(json.loads(sys.stdin.readline()), output_stream)
            if result is not None:
                print(json.dumps(result, allow_nan=False), file=output_stream)
    except Exception as error:
        if isinstance(error, urllib.error.HTTPError) and error.code in (401, 403):
            print(f"GR_SERVICE_AUTH_HTTP={error.code}", file=sys.stderr)
        else:
            print(f"{type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(1)
