import contextlib
import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

runtime = Path(__file__).resolve().parents[2] / 'src/plugins/benchmarks/operator/kernel/runtime'
spec = importlib.util.spec_from_file_location('precision', runtime / 'precision.py')
sys.path.insert(0, str(runtime))
precision = importlib.util.module_from_spec(spec)
spec.loader.exec_module(precision)


class FullCall(unittest.TestCase):
    def replay(self, mismatch=False, prepare_override=None, candidate='candidate'):
        calls = []
        class Event:
            def __init__(self, *, enable_timing):
                assert enable_timing
            def record(self):
                calls.append('event')
            def elapsed_time(self, end):
                assert calls[-1] == 'sync'
                return 3.5

        npu = SimpleNamespace(Event=Event, synchronize=lambda: calls.append('sync'),
                              is_available=lambda: True, set_device=lambda _: None,
                              manual_seed_all=lambda seed: calls.append(('npu-seed', seed)))
        torch = SimpleNamespace(npu=npu, manual_seed=lambda seed: calls.append(('seed', seed)), inference_mode=contextlib.nullcontext)
        def prepare(candidate, problem, *, case_id, seed, rtol, atol):
            self.assertEqual((candidate, problem, case_id, seed, rtol, atol), ('candidate', 'problem', 'case', 7, .001, .002))
            calls.append('prepare')
            def unit(name):
                def verify(result):
                    calls.append('check-' + name)
                    if mismatch:
                        raise AssertionError('incorrect output buffer')
                    self.assertEqual(result, name)
                def invoke():
                    calls.append('run-' + name)
                    return name
                return (name, lambda: calls.append('reset-' + name), invoke, verify)
            return [unit('a'), unit('b')]
        modules = {'problem': 'problem', 'candidate': candidate, 'adapter': SimpleNamespace(prepare_calls=prepare_override or prepare)}
        request = dict(operation='full-call', candidate='candidate', candidateRoot='root', dataRoot='data',
                       problem='problem', replay='adapter', seeds=[7], caseId='case',
                       warmup=1, repeat=2, rtol=.001, atol=.002, hashes={'adapter': 'sha'})
        original_load = precision.load_module
        with patch.object(precision, 'verify_hashes'), patch.dict(sys.modules, {'torch': torch, 'torch_npu': SimpleNamespace()}), \
                patch.object(precision, 'load_task_module', side_effect=lambda path, _: modules[path]), \
                patch.object(precision, 'load_module') as load:
            def fake_load(path, name):
                if str(path).endswith('strict.py'):
                    return SimpleNamespace(observe_environment=lambda *_: {'device': 'test'})
                return original_load(path, name)
            load.side_effect = fake_load
            return precision.evaluate(request), calls

    def test_in_place_reset_and_all_recorded_calls_share_each_event_window(self):
        result, calls = self.replay()
        self.assertEqual(result['status'], 'passed')
        self.assertEqual(result['fullCall']['invocationIds'], ['a', 'b'])
        self.assertEqual(result['fullCall']['samplesMs'], [3.5, 3.5])
        self.assertEqual(result['fullCall']['meanMs'], 3.5)
        window = ['event', 'reset-a', 'run-a', 'reset-b', 'run-b', 'event', 'sync']
        self.assertEqual(calls[calls.index('event'):], window * 3)
        self.assertEqual(calls[:3], [('seed', 7), ('npu-seed', 7), 'prepare'])
        self.assertEqual(calls.count('prepare'), 1)

    def test_precision_failure_records_case_without_timing(self):
        result, calls = self.replay(mismatch=True)
        self.assertEqual(result['status'], 'incorrect')
        self.assertEqual(result['fullCall']['samplesMs'], [])
        self.assertIsNone(result['fullCall']['meanMs'])
        self.assertNotIn('event', calls)

    def test_candidate_abi_binding_distinguishes_missing_and_incompatible_hooks_from_runtime_errors(self):
        def prepare(candidate, problem, **settings):
            from replay_contract import bind_candidate_call
            bind_candidate_call(candidate, "build")()
            invoke = bind_candidate_call(candidate, "launch", [5], {"out": 3}, invocation_id="record-3")
            return [("record-3", lambda: None, invoke, lambda result: None)]

        def launch(x, *, out):
            return x + out
        def broken(x, *, out):
            raise TypeError("device library failed inside launch")

        for candidate, hook, invocation_id in [
                (SimpleNamespace(launch=launch), "build", None),
                (SimpleNamespace(build=lambda: None, launch=42), "launch", "record-3"),
                (SimpleNamespace(build=lambda: None, launch=lambda x, y: x + y), "launch", "record-3")]:
            with self.subTest(candidate=candidate):
                result, calls = self.replay(prepare_override=prepare, candidate=candidate)
                self.assertEqual(result["status"], "incorrect")
                self.assertEqual(result["fullCall"]["candidateAbiFailure"], {"hook": hook, "invocationId": invocation_id})
                self.assertEqual(result["fullCall"]["samplesMs"], [])
                self.assertIsNone(result["fullCall"]["meanMs"])
                self.assertNotIn("event", calls)
        result, _ = self.replay(prepare_override=prepare, candidate=SimpleNamespace(build=lambda: None, launch=launch))
        self.assertEqual(result["fullCall"]["invocationIds"], ["record-3"])
        with self.assertRaisesRegex(TypeError, "device library failed"):
            self.replay(prepare_override=prepare, candidate=SimpleNamespace(build=lambda: None, launch=broken))


if __name__ == '__main__':
    unittest.main()
