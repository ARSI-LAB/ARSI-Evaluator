"""Read a completed v4 publication using only the Python standard library."""
import argparse
import hashlib
import json
from pathlib import Path


def read_run(root):
    root = root.resolve()

    def file(name):
        path = (root / name).resolve()
        if not path.is_relative_to(root):
            raise ValueError("Unsafe path")
        return path

    def read(name):
        return json.loads(file(name).read_text(encoding="utf-8"))

    manifest = read("manifest.json")
    if manifest["schemaVersion"] != 4:
        raise ValueError("Unsupported manifest version")
    marker = read("publication.json")
    if not marker["complete"] or marker["rows"] != len(manifest["units"]):
        raise ValueError("Incomplete publication")
    for name, expected in marker["files"].items():
        digest = hashlib.sha256()
        with file(name).open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != expected:
            raise ValueError("Publication checksum mismatch in " + name)
    valid = passed = 0
    with file("results.jsonl").open(encoding="utf-8") as index:
        for unit, line in zip(manifest["units"], index, strict=True):
            row = json.loads(line)
            if row["unitId"] != unit["id"] or row["schemaVersion"] != 2:
                raise ValueError("Unexpected unit or index version")
            if row["path"]:
                attempt = row["attemptId"]
                path = "/".join([manifest["protocol"]["root"], unit["directory"], "attempts", attempt, "result.json"])
                directory = path.rsplit("/", 1)[0]
                if read(path)["schemaVersion"] != 4 or read(directory + "/files.json")["schemaVersion"] != 3:
                    raise ValueError("Unexpected attempt or evidence version")
                if row["path"] != path or read(path)["key"] != dict(runId=manifest["runId"], unitId=unit["id"], attemptId=attempt):
                    raise ValueError("Attempt identity mismatch")
            assessment = row["assessment"]
            if assessment["status"] == "valid" and isinstance(assessment.get("passed"), bool):
                valid += 1
                passed += assessment["passed"]
    metrics = read("metrics/index.json")
    for info in [metrics] + [read("metrics/" + entry["path"]) for entry in metrics["files"].values() if entry["path"]]:
        if any(info[key] != marker[key] for key in ("revision", "snapshotDigest")):
            raise ValueError("Mixed publication")
    if read("publication.json") != marker:
        raise ValueError("Publication changed while reading")
    return dict(run=manifest["runId"], units=len(manifest["units"]), binary=valid, passed=passed,
                metrics={name: entry["status"] for name, entry in metrics["files"].items()})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    print(json.dumps(read_run(parser.parse_args().directory)))
