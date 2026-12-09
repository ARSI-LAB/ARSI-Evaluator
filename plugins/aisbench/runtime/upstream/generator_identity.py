"""Identify the installed Python implementation that actually produced the prompts."""
import hashlib
from importlib import metadata
from pathlib import Path


def generator_identity(module):
    package = module.__package__
    root = Path(module.__file__).resolve().parent
    digest = hashlib.sha256()
    sources = sorted(root.rglob("*.py"), key=lambda path: path.relative_to(root).as_posix())
    if not sources:
        raise RuntimeError(f"No Python sources available to identify {package}")
    for path in sources:
        digest.update(path.relative_to(root).as_posix().encode("utf-8") + b"\0")
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    distributions = metadata.packages_distributions().get(package, [])
    return {"module": module.__name__, "sourceSha256": digest.hexdigest(),
            "distributions": {name: metadata.version(name) for name in sorted(distributions)}}
