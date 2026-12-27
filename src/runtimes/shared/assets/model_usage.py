"""Run an attempt-scoped Chat Completions relay next to the Python client."""

import json
import os
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def model_relay(endpoint, key, *, drain_nonstream_seconds=0):
    entry = Path(__file__).resolve().parent / "python-relay.mjs"
    node = os.environ.pop("EVALUATOR_RELAY_NODE")
    with subprocess.Popen(
        [node, str(entry)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        text=True, encoding="utf-8",
        env={k: v for k, v in os.environ.items() if k not in ("API_KEY", "ARSI_EVALUATOR_API_KEY")},
    ) as process:
        def finish():
            if process.stdin.closed:
                return
            process.stdin.close()
            try:
                # Let the relay publish its last snapshot before the parent reaps it.
                process.wait(timeout=max(5, drain_nonstream_seconds) + 2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            line = process.stdout.readline()
            if line:
                snapshot = json.loads(line)
                print("\nEVALUATOR_MODEL_USAGE " + json.dumps(snapshot), file=sys.__stderr__, flush=True)

        try:
            print(json.dumps({"baseUrl": endpoint, "apiKey": key, "drainNonstreamMs": drain_nonstream_seconds * 1000}),
                  file=process.stdin, flush=True)
            service = json.loads(process.stdout.readline())
            for name in ("NO_PROXY", "no_proxy"):
                os.environ[name] = ",".join(filter(None, (os.environ.get(name), "127.0.0.1")))
            yield {**service, "finish": finish}
        finally:
            finish()
