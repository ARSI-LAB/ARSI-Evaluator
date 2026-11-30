import hashlib
import json
import os
from pathlib import Path

from aiperf.common.environment import Environment
from aiperf.dataset import mmap_cache
from aiperf.dataset.loader.semianalysis_cc_traces_weka import SemiAnalysisCCTracesWekaLoader
from aiperf.plugin import plugins
from aiperf.plugin.enums import PluginType


def locked_trace(dataset):
    source = json.loads(os.environ["EVALUATOR_AGENTX_SOURCE"])
    if source["dataset"] != dataset:
        raise ValueError("AgentX source differs from the selected corpus")
    path = Path(source["path"])
    if path.is_symlink() or not path.is_file():
        raise ValueError("AgentX source must be a regular file")
    return path, source["sha256"]


def check_digest(actual, expected):
    if actual != expected:
        raise ValueError("AgentX source SHA-256 mismatch")


def configure_trace_cache(public_dataset):
    if public_dataset is None or not mmap_cache.cache_enabled():
        return
    if plugins.get_class(PluginType.PUBLIC_DATASET_LOADER, public_dataset) is not LockedWekaLoader:
        return
    metadata = plugins.get_public_dataset_loader_metadata(public_dataset)
    path, digest = locked_trace(metadata.hf_dataset_name)
    check_digest(mmap_cache.hash_file_bytes(path), digest)
    # A public-dataset cache hit bypasses the loader. Scope the native cache
    # before lookup, both in this CLI process and in spawned dataset workers.
    directory = mmap_cache.cache_dir() / "evaluator-traces" / digest
    Environment.DATASET.MMAP_CACHE_DIR = directory
    os.environ["AIPERF_DATASET_MMAP_CACHE_DIR"] = str(directory)


class LockedWekaLoader(SemiAnalysisCCTracesWekaLoader):
    """Replace HF transport with verified bytes; inherit all official replay logic."""

    def _load_hf_dataset(self):
        path, expected = locked_trace(self.hf_dataset_name)
        digest = hashlib.sha256()
        records = []
        with path.open("rb") as stream:
            for line in stream:
                digest.update(line)
                text = line.decode("utf-8")
                if text.strip():
                    records.append(json.loads(text))
        check_digest(digest.hexdigest(), expected)
        return records
