"""Resolve the AISBench console entry point for the selected Python environment."""
import importlib.metadata
import os
from pathlib import Path


ENTRYPOINT_LAUNCHER = """import sys
from importlib.metadata import distribution

entry = next(
    (item for item in distribution("ais-bench-benchmark").entry_points
     if item.group == "console_scripts" and item.name == "ais_bench"),
    None,
)
if entry is None:
    raise RuntimeError("AISBench distribution does not provide the ais_bench entry point")
sys.argv[0] = "ais_bench"
entry.load()()
"""


def resolve_cli(python_executable):
    """Return an explicit CLI argv and the environment needed to run it."""
    # Prefer the CLI paired with the configured interpreter. Looking up PATH
    # first can silently select AISBench from an unrelated environment.
    selected_cli = Path(python_executable).parent / "ais_bench"
    if selected_cli.is_file() and os.access(selected_cli, os.X_OK):
        return [str(selected_cli)], dict(os.environ)

    # Some images install AISBench into a Python environment whose console
    # script directory is not on PATH. Use the package's declared entry point
    # with the selected interpreter instead of requiring extra user config.
    interpreter = python_executable
    environment = dict(os.environ)
    try:
        site_packages = Path(
            importlib.metadata.distribution("ais-bench-benchmark").locate_file("")
        ).resolve()
        candidate = site_packages.parents[2] / "bin/python"
        if candidate.is_file():
            interpreter = str(candidate)
        # The image may prepend incompatible vLLM packages to PYTHONPATH.
        # Keep the selected AISBench site-packages first without discarding
        # caller-provided paths.
        inherited = environment.get("PYTHONPATH")
        environment["PYTHONPATH"] = str(site_packages) + (
            os.pathsep + inherited if inherited else ""
        )
    except (importlib.metadata.PackageNotFoundError, IndexError):
        pass
    return [interpreter, "-c", ENTRYPOINT_LAUNCHER], environment
