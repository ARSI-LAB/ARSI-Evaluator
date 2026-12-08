"""Run the installed AISBench CLI against a local, token-counting Completions receiver."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import version
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Thread

import ais_bench
from transformers import AutoTokenizer

sys.path.insert(0, str(Path(sys.argv[1]).resolve()))
from remote import collect, prepare
from ais_bench_prefix_cache.generation import load_gsm8k

tokenizer_path = Path(sys.argv[2]).resolve()
tokenizer = AutoTokenizer.from_pretrained(tokenizer_path, local_files_only=True)
received = []
corpus = load_gsm8k(Path(sys.argv[1]).resolve() / "upstream" / "GSM8K.jsonl")


class Receiver(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/metrics":
            self.send_response(200)
            self.end_headers()
        else:
            self.send_error(404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path != "/v1/completions" or "messages" in body or not isinstance(body.get("prompt"), str):
            self.send_error(400, "Expected a plain Completions prompt")
            return
        count = len(tokenizer.encode(body["prompt"], add_special_tokens=False))
        received.append((body, count))
        limit = body["max_tokens"]
        usage = {"prompt_tokens": count, "completion_tokens": limit, "total_tokens": count + limit}
        response = {"id": "test", "model": "fixture", "choices": [
            {"index": 0, "text": " a" * limit, "finish_reason": "length"}], "usage": usage}
        data = json.dumps(response)
        self.send_response(200)
        if body["stream"]:
            self.send_header("Content-Type", "text/event-stream")
            data = "data: " + data + "\n\ndata: [DONE]\n\n"
        else:
            self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data.encode())


def measure(root, server, concurrency, stream, shared):
    root.mkdir()
    (root / "artifacts").mkdir()
    received.clear()
    port = server.server_port
    config = {
        "pythonExecutable": sys.executable, "aisbenchVersion": version("ais-bench-benchmark"),
        "aisbenchWorkPath": str(Path(ais_bench.__file__).resolve().parents[1]),
        "tokenizerPath": str(tokenizer_path), "endpoint": f"http://127.0.0.1:{port}/",
        "model": "fixture", "podInfo": [f"127.0.0.1:{port}"],
        "workload": {"dataset": "gsm8k", "inputLength": 4096, "outputLength": 512, "dataCount": 8,
                     "concurrency": concurrency, "requestRate": 0, "testType": "stream" if stream else "text",
                     "prefixCache": {"enabled": shared, "warmup": shared, "prefixCount": 2,
                                     "prefixRatio": 0.5, "dp": 1, "seed": 42}},
    }
    num_warmups = 2 if concurrency == 8 else 0
    if num_warmups:
        config["workload"]["warmups"] = num_warmups
    cwd, args, env = prepare(root, config)
    proc = subprocess.run(args, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          text=True, timeout=150)
    assert proc.returncode == 0, proc.stdout[-16000:]
    collect(root, "")
    identity = json.loads((root / "artifacts/generator-provenance.json").read_text())
    assert identity["module"] == "ais_bench_prefix_cache.generation"
    assert len(bytes.fromhex(identity["sourceSha256"])) == 32
    assert received, proc.stdout[-6000:]
    assert all(body["stream"] == stream and body["ignore_eos"] and body["add_special_tokens"] is False
               for body, _ in received)
    prefix_count = 2 if shared else 0
    assert len(received) == prefix_count + num_warmups + 8, len(received)
    warm = [(body["prompt"], n) for body, n in received[:prefix_count] if body["max_tokens"] == 1]
    formal = [(body["prompt"], n) for body, n in received[prefix_count + num_warmups:] if body["max_tokens"] == 512]
    assert len(formal) == 8 and all(n == 4096 for _, n in formal), [n for _, n in formal]
    assert all(sum(record.question in prompt for record in corpus) >= 2 for prompt, _ in formal)
    assert len(warm) == (2 if shared else 0) and all(n == 2048 for _, n in warm)
    if shared:
        prefix_ids = {tuple(tokenizer.encode(prompt, add_special_tokens=False)) for prompt, _ in warm}
        assert len(prefix_ids) == 2
        for prompt, _ in formal:
            assert tuple(tokenizer.encode(prompt, add_special_tokens=False)[:2048]) in prefix_ids
    # Compare actual HTTP bodies with the finalized dataset, including whitespace.
    data_path = root / "data" / "GSM8K-in4096-num8.jsonl"
    prompts = [json.loads(line)["question"] for line in data_path.read_text(encoding="utf-8").splitlines()]
    assert sorted(prompt for prompt, _ in formal) == sorted(prompts)
    return prompts


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server, tempfile.TemporaryDirectory() as temp:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for shared in (False, True):
                serial = measure(Path(temp) / f"serial-{shared}", server, 1, True, shared)
                parallel = measure(Path(temp) / f"parallel-{shared}", server, 8, False, shared)
                assert serial == parallel
        finally:
            server.shutdown()
            thread.join()
    print(json.dumps({"passed": True, "requests": 32, "nativeWarmups": 4, "prefixWarmups": 4}))
