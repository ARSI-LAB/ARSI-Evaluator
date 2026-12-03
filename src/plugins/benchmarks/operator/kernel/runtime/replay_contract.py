"""Bind a task's recorded Python ABI before invoking candidate code."""

from functools import partial
from inspect import signature


class CandidateABIError(Exception):
    def __init__(self, hook, invocation_id, reason):
        self.hook = hook
        self.invocation_id = invocation_id
        super().__init__(f"{hook}: {reason}")


def bind_candidate_call(candidate, name, args=(), kwargs=None, *, invocation_id=None):
    """Bind a candidate hook during prepare_calls. The returned call executes it."""
    if not isinstance(name, str) or not name:
        raise ValueError("Expected a candidate hook name")
    if invocation_id is not None and (not isinstance(invocation_id, str) or not invocation_id):
        raise ValueError("Expected a nonempty invocation ID")
    if kwargs is None:
        kwargs = {}
    if not isinstance(args, (list, tuple)) or not isinstance(kwargs, dict) or not all(isinstance(k, str) for k in kwargs):
        raise ValueError("Expected positional arguments and string-keyed keyword arguments")
    target = getattr(candidate, name, None)
    if not callable(target):
        raise CandidateABIError(name, invocation_id, "missing or non-callable candidate hook")
    call_signature = signature(target)
    try:
        call_signature.bind(*args, **kwargs)
    except TypeError as exc:
        raise CandidateABIError(name, invocation_id, str(exc)) from exc
    return partial(target, *args, **kwargs)
