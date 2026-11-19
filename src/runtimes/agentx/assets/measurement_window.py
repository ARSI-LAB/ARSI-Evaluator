"""Bracket the profiling credits of the pinned AgentX 1.0.7 harness."""
import time
from pathlib import Path


def install(directory):
    from aiperf.common.enums import BaselineKind, CreditPhase
    from aiperf.timing.phase.runner import PhaseRunner

    root = Path(directory)
    boundary = PhaseRunner._capture_baseline_boundary
    complete = PhaseRunner._capture_baseline_boundary_before_completion

    def capture(self, phase_id, kind):
        if self.phase == CreditPhase.PROFILING and kind == BaselineKind.START:
            (root / "start").touch(exist_ok=False)
            deadline = time.monotonic() + 120
            while not (root / "ready").exists():
                if time.monotonic() >= deadline:
                    raise RuntimeError("Measurement collector startup timed out")
                time.sleep(0.01)
        return boundary(self, phase_id, kind)

    async def finish(self, phase_id, kind):
        if self.phase == CreditPhase.PROFILING and kind == BaselineKind.END:
            (root / "end").touch()
        return await complete(self, phase_id, kind)

    PhaseRunner._capture_baseline_boundary = capture
    PhaseRunner._capture_baseline_boundary_before_completion = finish
