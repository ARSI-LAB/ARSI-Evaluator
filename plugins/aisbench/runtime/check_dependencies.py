"""Read-only checks in the Python environment used to launch AISBench."""
from importlib.metadata import version
import json
import sys

settings = json.load(sys.stdin)
if version("ais-bench-benchmark") != settings["version"]:
    raise ValueError("AISBench installation version mismatch")
if settings["gsm8k"]:
    try:
        from ais_bench_prefix_cache.generation import build_prompt
    except ImportError as exc:
        raise RuntimeError("Install AISBench plugins/prefix_cache in the load node's AISBench Python environment") from exc
