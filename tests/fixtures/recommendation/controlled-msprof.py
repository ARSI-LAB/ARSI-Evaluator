#!/usr/bin/env python3
"""Emit one deterministic CANN-like CSV when the shared collector stops sampling."""
import json
from pathlib import Path
import signal
import sys
from threading import Event

stopped = Event()
signal.signal(signal.SIGINT, lambda *_: stopped.set())
root = Path(next(arg.split("=", 1)[1] for arg in sys.argv if arg.startswith("--output=")))
(root / "args.json").write_text(json.dumps(sys.argv[1:]))
if not stopped.wait(30):
    sys.exit(2)
(root / "hbm.csv").write_text("Device_id,HBM Bandwidth(GB/s)\n0,123.0\n")
