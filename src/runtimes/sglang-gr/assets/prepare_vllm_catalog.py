"""Build a vLLM-GR single-trie table from a pair of recommendation catalog files."""
import argparse
import hashlib
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

# The installed runtime directory has a signed inventory; keep Python caches outside it.
sys.dont_write_bytecode = True
from measure import load_catalog


def prepare(prefix1, prefix2, model, upstream, output):
    # Import the builder from the same checkout used to serve the model.
    sys.path.insert(0, str(upstream.resolve()))
    from examples.online_serving.catalog.prepare_serving_config import prepare_serving_config
    import yaml

    raw = [path.read_bytes() for path in (prefix1, prefix2)]
    first, second = map(json.loads, raw)
    load_catalog(first, second)
    if any(not bs or any(not second.get(f"{a},{b}") for b in bs) for a, bs in first.items()):
        raise ValueError("A catalog prefix has no complete SID; compiling it would change beam selection")
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output) as staging:
        catalog = Path(staging) / "sequences.json"
        with catalog.open("w", encoding="utf8") as stream:
            stream.write("[")
            count = 0
            for pair in sorted(second):
                a, b = pair.split(",")
                for c in sorted(set(second[pair])):
                    if count:
                        stream.write(",")
                    json.dump(["<|sid_begin|>", f"<s_a_{a}>", f"<s_b_{b}>", f"<s_c_{c}>", "<|sid_end|>"], stream)
                    count += 1
            stream.write("]")
        config, table = prepare_serving_config(model=model, workdir=output, backend="npu", raw_catalog=catalog)
        digests = yaml.safe_load(config.read_text())["gr"]["constraint_table"]["digests"]
        evidence = {"sids": count, "digests": digests, "tableSha256": hashlib.sha256(table.read_bytes()).hexdigest(),
                    "table": str(table), "prefix1Sha256": hashlib.sha256(raw[0]).hexdigest(),
                    "prefix2Sha256": hashlib.sha256(raw[1]).hexdigest()}
        manifest = Path(staging) / "catalog-manifest.json"
        manifest.write_text(json.dumps(evidence, indent=2) + "\n")
        manifest.replace(output / "catalog-manifest.json")
        print(config)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("prefix1", "prefix2", "model", "upstream", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    prepare(**vars(parser.parse_args()))
