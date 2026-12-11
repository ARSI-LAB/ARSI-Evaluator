"""Give a Docker Hermes launch private, writable PM state."""

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path


def prepare_installs(provisioned_installs: Path, home: Path) -> None:
    installs = home / "installs"
    borrowed = installs.is_symlink()
    if borrowed and installs.resolve() != provisioned_installs.resolve():
        raise ValueError("Unexpected Hermes install state link")
    if not borrowed and installs.is_dir():
        return

    with tempfile.TemporaryDirectory(prefix=".pm-state-", dir=home) as stage:
        private = Path(stage)
        shutil.copytree(provisioned_installs, private / "installs", symlinks=True)
        for facts in (private / "installs").glob("*/facts.json"):
            if facts.is_symlink():
                raise ValueError("Unexpected link in Hermes runtime facts")
            data = json.loads(facts.read_text(encoding="utf-8"))
            venv = data.get("packages", {}).get("venv", {})
            if isinstance(venv.get("environment"), str):
                original = Path(venv["environment"]).resolve()
                venv["environment"] = str(installs / original.relative_to(provisioned_installs))
                facts.write_text(json.dumps(data) + "\n", encoding="utf-8")

        if borrowed:
            installs.unlink()
        os.rename(private / "installs", installs)


if __name__ == "__main__":
    provisioned = Path(sys.argv[1]).resolve()
    home = Path(sys.argv[2]).resolve()
    prepare_installs(provisioned / "installs", home)
    if sys.argv[3] == "plugin" and not (home / "tools").is_dir():
        with tempfile.TemporaryDirectory(prefix=".pm-tools-", dir=home) as stage:
            private_tools = Path(stage) / "tools"
            shutil.copytree(provisioned / "tools", private_tools, symlinks=True)
            os.rename(private_tools, home / "tools")
