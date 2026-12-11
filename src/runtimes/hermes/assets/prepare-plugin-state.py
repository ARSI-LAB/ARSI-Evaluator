"""Give Hermes plugin admission a private copy of the staged PM state."""

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path


def prepare(provisioned: Path, home: Path) -> None:
    installs = home / "installs"
    if not installs.is_symlink():
        return
    provisioned_installs = provisioned / "installs"
    if installs.resolve() != provisioned_installs.resolve():
        raise ValueError("Unexpected Hermes install state link")

    with tempfile.TemporaryDirectory(prefix=".pm-state-", dir=home) as stage:
        private = Path(stage)
        shutil.copytree(provisioned_installs, private / "installs", symlinks=True)
        shutil.copytree(provisioned / "tools", private / "tools", symlinks=True)
        for facts in (private / "installs").glob("*/facts.json"):
            if facts.is_symlink():
                raise ValueError("Unexpected link in Hermes runtime facts")
            data = json.loads(facts.read_text(encoding="utf-8"))
            venv = data.get("packages", {}).get("venv", {})
            if isinstance(venv.get("environment"), str):
                original = Path(venv["environment"]).resolve()
                venv["environment"] = str(installs / original.relative_to(provisioned_installs))
                facts.write_text(json.dumps(data) + "\n", encoding="utf-8")

        os.rename(private / "tools", home / "tools")
        installs.unlink()
        os.rename(private / "installs", installs)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
