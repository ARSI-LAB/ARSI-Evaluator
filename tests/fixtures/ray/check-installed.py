"""Exercise the deployed Evaluator on both real Ray workers, without a model service."""
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

import ray
from ray.util.scheduling_strategies import NodeAffinitySchedulingStrategy


@ray.remote(resources={"evaluator_slot": 1})
def check_worker(plugin):
    root = Path("/opt/evaluator")
    digest = json.loads((root / "dist/package-provenance.json").read_text())["digest"]
    with tempfile.TemporaryDirectory() as tmp:
        script = """
import { assertWorkerVersions } from '/opt/evaluator/dist/infrastructure/ray/protocol.js';
import { loadPackageDigest } from '/opt/evaluator/dist/infrastructure/provenance/package.js';
import assert from 'node:assert/strict';
const actual = await loadPackageDigest();
assert.equal(actual, process.argv[1]);
assert.throws(() => assertWorkerVersions({}, {}, 'other', actual), /digest mismatch/);
assert.throws(() => assertWorkerVersions({custom:'1'}, {custom:'2'}, actual, actual), /plugin version mismatch/);
"""
        subprocess.run(["node", "--input-type=module", "-e", script, digest], cwd=tmp, check=True, timeout=60)
        output = subprocess.check_output(["node", root / "dist/cli.js", "benchmark", "list"], cwd=tmp, timeout=60)
        assert b"gsm8k" in output
        work = Path(tmp)
        (work / "plugin.mjs").write_text(plugin)
        (work / "patch.yaml").write_text(json.dumps([{"insert": [{"id": "controlled", "name": "./plugin.mjs"}]}]))
        (work / "experiment.yaml").write_text(json.dumps({
            "services": {"default": {"model": "fixture", "base_url": "https://fixture.invalid",
                                     "api_key": "${DISTRIBUTION_MODEL_KEY}"}},
            "benchmark": {"name": "cli-fixture", "solver": {"name": "cli-fixture"}},
            "environment": "local", "output": {"directory": "./results"},
        }))
        (work / "network.yaml").write_text("{}")
        subprocess.run(["node", root / "dist/cli.js", "run", "experiment.yaml", "--patch", "patch.yaml"],
                       cwd=tmp, check=True, timeout=60, env=dict(os.environ, DISTRIBUTION_MODEL_KEY="controlled",
                                                               EVALUATOR_NETWORK_CONFIG=str(work / "network.yaml")))
        metrics, = (work / "results").rglob("metrics.json")
        assert json.loads(metrics.read_text())["metrics"]["success-rate"]["rate"] == 1
        assert metrics.with_name("report.md").stat().st_size > 0
        return ray.get_runtime_context().get_node_id(), digest


@ray.remote(resources={"evaluator_slot": 1})
def wait_for_cancel():
    # Give Python regular opportunities to process Ray cancellation signals.
    for _ in range(1800):
        time.sleep(0.1)


ray.init(address="auto")
try:
    nodes = [n["NodeID"] for n in ray.nodes() if n["Alive"] and n["Resources"].get("evaluator_slot", 0)]
    assert len(nodes) == 2, nodes
    plugin = Path("/tmp/controlled.mjs").read_text()
    pending = [check_worker.options(scheduling_strategy=NodeAffinitySchedulingStrategy(node_id=n, soft=False)).remote(plugin)
               for n in nodes]
    results = ray.get(pending, timeout=150)
    assert {n for n, _ in results} == set(nodes) and len({d for _, d in results}) == 1
    print("Worker identities and package digests", results)
    task = wait_for_cancel.remote()
    time.sleep(2)
    ray.cancel(task)
    try:
        ray.get(task, timeout=30)
        raise AssertionError("cancelled task completed")
    except ray.exceptions.TaskCancelledError:
        print("Ray cancellation verified")
finally:
    ray.shutdown()
