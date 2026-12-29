"""Check a warm client against independent points with a deterministic clock."""
import hashlib
import importlib.util
import io
import json
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("gr_measure", sys.argv[1])
gr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gr)
sys.path.insert(0, str(Path(gr.__file__).parents[2] / "agentx" / "assets"))


class Service:
    def __init__(self):
        self.clock = 0
        self.installs = 0
        self.requests = []
        self.ack = {"installed": True, "digest": "catalog"}
        self.choice = {"output_ids": [151669, 159861, 168053], "score": -0.25}
        self.on_snapshot = None
        self.startup = {"scheduler_e2e": 2.5, "tokenizer_e2e": 3.1}

    def open(self, req, timeout):
        route = req.selector
        self.clock += 10  # Control requests must not enter either timed window.
        reply = {}
        if route == "/v1/gr/catalog":
            self.installs += 1
            reply = self.ack
        elif route == "/server_info":
            reply = {"startup_time": self.startup}
        elif route == "/v1/gr/beam_search":
            self.clock -= 10
            self.requests.append(req.data)
            self.clock += 1 if len(self.requests) <= 2 else len(self.requests) / 1024
            reply = {"choices": [self.choice]}
        elif route == "/debug/gr_counters?reset=true":
            self.count = len(self.requests)
        elif route == "/debug/gr_counters":
            reply = {"groups_finished": len(self.requests) - self.count}
            if self.on_snapshot:
                self.on_snapshot()
        else:
            assert route == "/health"
        return io.BytesIO(json.dumps(reply).encode())


def point(root, length):
    files, digests = {}, {}
    for name, content in [("prefix1.json", {"0": [0]}), ("prefix2.json", {"0,0": [0]}),
                          (f"prompts-{length}.json", ["X" * length, "Y" * length])]:
        path = root / name
        data = json.dumps(content).encode()
        path.write_bytes(data)
        files[name], digests[name] = str(path), hashlib.sha256(data).hexdigest()
    workload = dict(scenario="custom", length=length, digests=digests, concurrency=1, beamWidth=128,
                    warmup=2, requests=8, decodeSteps=3)
    return dict(workload=workload, files=files, protocol="sglang", collection="performance",
                endpoint="http://localhost:10000", model="fixture", apiKey="EMPTY", timeout=1,
                tokenizerPath=str(root / "tokenizer"), lengthToleranceTokens=0, output=str(root / str(length)))


def rejected(fn, message):
    try:
        fn()
    except ValueError as error:
        assert message in str(error), str(error)
    else:
        raise AssertionError(f"Expected {message}")


def measure(config, service, client):
    service.requests.clear()
    with patch.object(gr.urllib.request, "build_opener", return_value=service), \
            patch.object(gr, "time", SimpleNamespace(perf_counter=lambda: service.clock)), \
            patch("engine_metrics.engine_result", return_value={}):
        result = gr.measure(config, client=client)
    count = config["workload"]["requests"]
    assert len(service.requests) == count + 2 and result["counters"]["groups_finished"] == count
    assert result["wallSeconds"] == sum(range(3, count + 3)) / 1024
    assert result["inputTokens"] == [config["workload"]["length"]] * 2
    return result, list(service.requests), (Path(config["output"]) / "session.jsonl").read_bytes()


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / "tokenizer").mkdir()
    vocab = root / "tokenizer/vocab.json"
    vocab.write_text("{}")
    tokenizer = Mock()
    tokenizer.encode.side_effect = lambda text, add_special_tokens: list(text)
    shared, independent, client = Service(), Service(), gr.PerformanceClient()
    configs = [point(root, n) for n in (128, 512, 1024, 5120, 10240)]
    with patch.object(gr, "catalog_tokenizer", return_value=tokenizer) as load, \
            patch.object(gr, "load_catalog", wraps=gr.load_catalog) as parse:
        separate = [{**c, "output": c["output"] + "-independent"} for c in configs]
        for config in separate + configs:
            Path(config["output"]).mkdir()
        expected = [measure(c, independent, None) for c in separate]
        assert independent.installs == load.call_count == parse.call_count == 5
        load.reset_mock()
        parse.reset_mock()
        assert [measure(c, shared, client) for c in configs] == expected
        assert shared.installs == load.call_count == parse.call_count == 1

        # The same code path handles a larger validation window.
        large = {**configs[0], "workload": {**configs[0]["workload"], "requests": 200}}
        assert measure(large, shared, client) == measure({**large, "output": separate[0]["output"]}, independent, None)

        # Later points still validate every SID and every score.
        for change, field in [({"output_ids": [151669, 159861, 168054]}, "sidValid"),
                              ({"score": "NaN"}, "scoresFinite")]:
            with patch.dict(shared.choice, change):
                _, _, rows = measure(configs[0], shared, client)
                assert all(row[field] is False and row["error"] for row in map(json.loads, rows.splitlines()))

        # Reusing a tokenizer never suppresses a new point's length check.
        config = configs[-1]
        tokenizer.encode.side_effect = lambda *a, **kw: [0]
        rejected(lambda: measure(configs[0], shared, client), "prompt token lengths")
        tokenizer.encode.side_effect = lambda text, add_special_tokens: list(text)
        shared.on_snapshot = lambda: shared.startup.update(scheduler_e2e=4.0)
        rejected(lambda: measure(config, shared, client), "restarted")
        assert len(shared.requests) == 10
        shared.on_snapshot = None
        rejected(lambda: measure(config, shared, client), "restarted")
        assert not shared.requests
        shared.startup = None
        measure(config, shared, client)
        assert shared.installs == 2
        with patch.dict(shared.ack, digest="different"):
            rejected(lambda: measure(config, shared, client), "catalog digest changed")
        with patch.dict(shared.ack, installed=False):
            rejected(lambda: measure(config, shared, client), "installation failed")
        assert not shared.requests
        rejected(lambda: client.prepare({**config, "model": "other"}), "changed")
        vocab.write_text('{"v": 1}')
        rejected(lambda: client.prepare(config), "tokenizer changed")
        vocab.write_text("{}")
        shared.on_snapshot = lambda: (root / "prefix2.json").write_text('{"0,0":[1]}')
        rejected(lambda: measure(config, shared, client), "catalog changed")
        rejected(lambda: client.prepare(config), "catalog changed")
        (root / "prompts-128.json").write_text('["x"]')
        rejected(lambda: measure(configs[0], shared, client), "digest changed")
