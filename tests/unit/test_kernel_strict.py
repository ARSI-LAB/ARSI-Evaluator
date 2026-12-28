import importlib.util
from pathlib import Path
import types
import unittest
from contextlib import contextmanager
from types import ModuleType
from unittest.mock import patch


@contextmanager
def triton_errors(mlir=True):
    # Triton is optional in CPU-only checks; reproduce the installed sibling exception hierarchy.
    root, compiler, errors = (ModuleType(name) for name in (
        "triton", "triton.compiler", "triton.compiler.errors"))
    class TritonError(Exception): pass
    class CompilationError(TritonError): pass
    class MLIRCompilationError(TritonError): pass
    errors.CompilationError = CompilationError
    if mlir: errors.MLIRCompilationError = MLIRCompilationError
    compiler.errors = errors
    root.compiler = compiler
    with patch.dict("sys.modules", {"triton": root, "triton.compiler": compiler,
                                    "triton.compiler.errors": errors}):
        yield errors

path = Path(__file__).resolve().parents[2] / 'src/domains/operator/benchmarks/kernel/runtime/strict.py'
spec = importlib.util.spec_from_file_location('kernel_strict', path)
strict = importlib.util.module_from_spec(spec)
spec.loader.exec_module(strict)

precision_path = Path(__file__).resolve().parents[2] / 'src/domains/operator/benchmarks/kernel/runtime/precision.py'
precision_spec = importlib.util.spec_from_file_location('kernel_precision', precision_path)
precision = importlib.util.module_from_spec(precision_spec)
precision_spec.loader.exec_module(precision)

class Storage:
    def __init__(self, pointer): self.pointer = pointer
    def data_ptr(self): return self.pointer

class Tensor:
    def __init__(self, shape, pointer, contiguous=True, dtype='torch.float16', device='npu:0'):
        self.shape, self.pointer, self.contiguous, self.dtype, self.device = shape, pointer, contiguous, dtype, device
    def is_contiguous(self): return self.contiguous
    def untyped_storage(self): return Storage(self.pointer)
    def stride(self):
        stride, result = 1, []
        for dimension in reversed(self.shape):
            result.insert(0, stride); stride *= dimension
        return tuple(result)

class Torch:
    Tensor = Tensor

class StrictTests(unittest.TestCase):
    def test_clone_preserves_repeated_inputs_overlapping_views_and_per_call_isolation(self):
        try:
            import torch
        except ModuleNotFoundError:
            self.skipTest('CPU or device PyTorch required for storage semantics')
        with torch.inference_mode():
            base = torch.arange(8, dtype=torch.float16)
            left, right = base[1:7:2], base[3:6]
            source = [left, left, {'right': right}]
            first, same, nested = precision.clone_tree(source, torch)
            self.assertIs(first, same)
            self.assertEqual((first.storage_offset(), first.stride()), (1, (2,)))
            self.assertEqual((nested['right'].storage_offset(), nested['right'].stride()), (3, (1,)))
            first[1] = 42
            self.assertEqual(nested['right'].tolist(), [42, 4, 5])
            self.assertEqual(right.tolist(), [3, 4, 5])
            next_left, _, _ = precision.clone_tree(source, torch)
            self.assertEqual(next_left.tolist(), [1, 3, 5])
            expanded = precision.clone_tree([base[3:4].expand(2), right], torch)
            self.assertEqual(expanded[0].stride(), (0,))
            expanded[1][0] = 17
            self.assertEqual(expanded[0].tolist(), [17, 17])
            # Some backends deepcopy each view individually, even with the shared memo.
            with patch.object(torch.Tensor, '__deepcopy__', lambda tensor, memo: tensor.clone()):
                with self.assertRaisesRegex(RuntimeError, 'shared storage'):
                    precision.clone_tree([base, base.view_as(base)], torch)

    def test_output_contract_uses_original_storage_and_layout(self):
        contract = {'shape': [2, 2, 2], 'dtype': 'float16', 'contiguous': True, 'independent': True}
        inp = Tensor([2, 4], 1)
        for output, expected in [(Tensor([2, 2, 2], 2), None), (Tensor([2, 2, 2], 2, False), 'layout'),
                                 (Tensor([2, 2, 2], 1), 'independent-output'), (Tensor([8], 2), 'shape'),
                                 (Tensor([2, 2, 2], 2, dtype='torch.float32'), 'dtype'),
                                 (Tensor([2, 2, 2], 2, device='cpu'), 'device')]:
            failed = strict.output_checks(output, [inp], contract, Torch)
            self.assertEqual(next(iter(failed), None), expected)

    def test_output_checks_accept_every_contract_dtype(self):
        inp = Tensor([2, 4], 1)
        for dtype in ('float16', 'bfloat16', 'float32', 'int64', 'int32'):
            contract = {'shape': [2, 2, 2], 'dtype': dtype, 'contiguous': True, 'independent': True}
            output = Tensor([2, 2, 2], 2, dtype='torch.' + dtype)
            self.assertEqual(strict.output_checks(output, [inp], contract, Torch), {}, dtype)

    def test_output_checks_reject_mismatched_generalized_dtype(self):
        contract = {'shape': [8], 'dtype': 'int64', 'contiguous': True, 'independent': True}
        output = Tensor([8], 2, dtype='torch.float32')
        failed = strict.output_checks(output, [Tensor([2, 4], 1)], contract, Torch)
        self.assertEqual(failed.get('dtype'), 'Output dtype differs from contract')

    def test_tuple_checks_enforce_order_arity_layout_and_independence_per_output(self):
        inputs = [Tensor([8], 1)]
        contract = [{'shape': [8], 'dtype': 'int8', 'contiguous': True, 'independent': True},
                    {'shape': [], 'dtype': 'float32', 'contiguous': True, 'independent': True}]
        values = (Tensor([8], 2, dtype='torch.int8'), Tensor([], 3, dtype='torch.float32'))
        self.assertEqual(strict.output_checks(values, inputs, contract, Torch), {})
        for wrong in (list(values), values[:1], values[::-1]):
            self.assertIn('shape', strict.output_checks(wrong, inputs, contract, Torch))
        values[1].pointer = 1
        values[1].contiguous = False
        failed = strict.output_checks(values, inputs, contract, Torch)
        self.assertEqual(set(failed), {'layout', 'independent-output'})
        self.assertIn('Output 1', failed['layout'])

    def test_quantized_tuple_matches_nonfinite_positions_and_infinity_signs_only_on_request(self):
        try:
            import torch
        except ModuleNotFoundError:
            self.skipTest('CPU or device PyTorch required for numerical comparison')
        codes = torch.tensor([1, -2], dtype=torch.int8)
        values = torch.tensor([float('nan'), float('inf'), -float('inf'), 2.0])
        expected = (codes, values)
        with self.assertRaisesRegex(AssertionError, 'Non-finite'):
            precision.compare_tree(expected, expected, torch, 0, 0)
        precision.compare_tree(expected, (codes.clone(), values + 0.001), torch, 0, 0.01, True)
        for wrong in ((codes + 1, values), (codes, -values), (codes, values.roll(1)), (codes, values + 10)):
            with self.assertRaises(AssertionError):
                precision.compare_tree(expected, wrong, torch, 0, 1, True)

    def test_compare_tree_requires_exact_equality_for_integer_tensors(self):
        class IntegerTensor:
            def __init__(self, values): self.values = list(values)
            def is_floating_point(self): return False
            def is_complex(self): return False
        class Finite:
            @staticmethod
            def all(): return True
        def assert_close(actual, expected, rtol, atol, equal_nan):
            # Integer outputs ignore the recipe tolerance and compare exactly.
            self.assertEqual((rtol, atol), (0, 0))
            if actual.values != expected.values:
                raise AssertionError('Integer tensor values differ')
        torch = types.SimpleNamespace(Tensor=IntegerTensor, isfinite=lambda _: Finite,
            testing=types.SimpleNamespace(assert_close=assert_close))
        precision.compare_tree(IntegerTensor([1, 2, 3]), IntegerTensor([1, 2, 3]), torch, 0.0005, 0.0005)
        with self.assertRaises(AssertionError):
            precision.compare_tree(IntegerTensor([1, 2, 3]), IntegerTensor([1, 2, 4]), torch, 0.0005, 0.0005)

    def test_triton_mlir_compilation_errors_are_candidate_owned_without_message_matching(self):
        with triton_errors() as errors:
            self.assertEqual(strict.error_owner(errors.CompilationError('compile failed')), 'candidate')
            self.assertEqual(strict.error_owner(errors.MLIRCompilationError('Failed to run pass plan-memory')), 'candidate')
            # The same compiler-looking text cannot hide an arbitrary driver/resource failure.
            self.assertEqual(strict.error_owner(RuntimeError('MLIRCompilationError: Failed to run pass plan-memory')), 'evaluation')
            self.assertEqual(strict.error_owner(errors.MLIRCompilationError.__bases__[0]('unknown Triton error')), 'evaluation')
            unrelated = type('MLIRCompilationError', (Exception,), {'__module__': 'unrelated.compiler'})
            self.assertEqual(strict.error_owner(unrelated('plan-memory')), 'evaluation')

    def test_optional_mlir_type_does_not_disable_existing_compilation_error_attribution(self):
        with triton_errors(mlir=False) as errors:
            self.assertEqual(strict.error_owner(errors.CompilationError('compile failed')), 'candidate')
            self.assertEqual(strict.error_owner(RuntimeError('device failed')), 'evaluation')

    def test_resource_and_unknown_errors_are_not_candidate_failures(self):
        self.assertEqual(strict.error_owner(SyntaxError('bad')), 'candidate')
        self.assertEqual(strict.error_owner(NameError('bad')), 'candidate')
        for exc in [RuntimeError('device failed'), MemoryError('OOM'), Exception('unknown')]:
            self.assertEqual(strict.error_owner(exc), 'evaluation')


class WorkerCoreTests(unittest.TestCase):
    def run_candidate(self, defect=None, candidate_error=None, input_unmodified=True, emit_layout=True,
                      seeds=None, operation='evaluate', tuple_output=False, launch=None):
        import copy, contextlib, types, sys
        # Device APIs are test doubles; this exercises the fixed checker, not NPU execution.
        sync_calls = []
        torch = types.SimpleNamespace(Tensor=Tensor, __version__='test-fixture', manual_seed=lambda _: None,
            inference_mode=contextlib.nullcontext, npu=types.SimpleNamespace(is_available=lambda: True,
            set_device=lambda _: None, manual_seed_all=lambda _: None, synchronize=lambda: sync_calls.append(None),
            get_device_name=lambda _: 'test-fixture'))
        inp = Tensor([2, 4], 1); inp.values = [1, 2]
        def output():
            value = Tensor([2, 2, 2], 2); value.values = [1, 2]
            if not tuple_output: return value
            codes = Tensor([2], 3, dtype='torch.int8'); codes.values = [12, -3]
            return (value, codes)
        class Model:
            def to(self, _): return self
            def eval(self): return self
            def __call__(self, inputs):
                value = output()
                if defect == 'reference-tuple': return value[:1]
                if defect == 'reference-shape': value.shape = [8]
                if defect == 'reference-mutation': inputs.values[0] = 99
                return value
        self.candidate_inputs = []
        def candidate(value):
            self.candidate_inputs.append(value.values[0])
            if launch is not None: launch()
            if candidate_error is not None: raise candidate_error
            if defect == 'late-entry' and len(self.candidate_inputs) == 4:
                raise TypeError('later invocation failed')
            actual = output()
            if defect == 'second-output': actual[1].values[0] += 1
            if defect == 'layout': actual.contiguous = False
            if defect == 'alias': actual.pointer = value.pointer
            if defect == 'mutation': value.values[0] = 99
            if defect == 'input-storage': value.pointer = 99
            if defect == 'numerical': actual.values[0] = 99
            if defect == 'runtime': raise RuntimeError('NPU resource failure')
            return actual
        def compare(left, right, *_):
            if isinstance(left, (list, tuple)):
                for a, b in zip(left, right): compare(a, b)
            else:
                if left.values != right.values: raise AssertionError('Tensor values changed')
        request = {'operation': operation, 'hashes': {}, 'candidate': 'candidate/kernel.py', 'candidateRoot': 'candidate', 'problem': 'problem.py', 'dataRoot': '.',
            'contractSha256': 'test-fixture', 'seeds': [42] if seeds is None else seeds, 'rtol': 0, 'atol': 0, 'warmup': 5, 'repeat': 20,
            'contract': {'inputs': [{'shape': [2,4], 'dtype': 'float16', 'contiguous': True}],
                'output': {'shape': [2,2,2], 'dtype': 'float16', 'contiguous': True, 'independent': True}, 'inputUnmodified': input_unmodified}}
        if tuple_output:
            request['contract']['output'] = [request['contract']['output'],
                {'shape': [2], 'dtype': 'int8', 'contiguous': True, 'independent': True}]
        request['_assessment'] = strict.new_assessment(request)
        class Checks(list):
            visits = 0
            def __iter__(self):
                for check in super().__iter__():
                    self.visits += 1
                    yield check
        request['_assessment']['checks'] = Checks(request['_assessment']['checks'])
        problem = types.SimpleNamespace(Model=Model, get_inputs=lambda: [copy.deepcopy(inp)])
        timings = []
        def bench(function, **kwargs):
            before = len(sync_calls)
            for _ in range(kwargs['warmup'] + kwargs['active']): function()
            timings.append({**kwargs, 'synchronizations': len(sync_calls) - before}); return 2 if len(timings) == 1 else 1
        def bench_prepared(function, prepare, **kwargs):
            if emit_layout:
                kwargs['audit']['stepLayout'] = 'prepare-then-run'
            return bench(lambda: function(prepare()), **kwargs)
        timer = types.SimpleNamespace(bench_kernel_ms=bench, bench_prepared_kernel_ms=bench_prepared)
        class CandidateError(Exception): pass
        api = {'verify_hashes': lambda _: None, 'npu_device_id': lambda: 0,
            'load_module': lambda *_: timer,
            'load_task_module': lambda path, *_: problem if path == 'problem.py' else types.SimpleNamespace(kernel_function=candidate),
            'clone_tree': lambda v, _: copy.deepcopy(v), 'validate_reference': lambda *_: None,
            'compare_tree': compare, 'positive_measurement': float, 'CandidateError': CandidateError}
        self.last_assessment = request['_assessment']
        self.last_timings = timings
        with patch.dict(sys.modules, {'torch': torch, 'torch_npu': types.SimpleNamespace(__version__='test-fixture')}):
            result = strict.evaluate(request, Path('.'), api)
        return result, request['_assessment'], timings

    def test_mixed_tuple_is_checked_before_timing_and_reference_errors_are_distinct(self):
        result, assessment, _ = self.run_candidate(tuple_output=True)
        self.assertEqual(result['status'], 'passed')
        self.assertTrue(all(c['status'] == 'passed' for c in assessment['checks']))
        result, assessment, timings = self.run_candidate('second-output', tuple_output=True)
        self.assertEqual(result['status'], 'incorrect')
        self.assertEqual(assessment['errorOwnership'], 'candidate')
        self.assertEqual(timings, [])
        with self.assertRaisesRegex(ValueError, 'Reference output'):
            self.run_candidate('reference-tuple', tuple_output=True)

    def test_both_calls_and_effective_timing_are_observed(self):
        result, assessment, timings = self.run_candidate()
        self.assertEqual(result['status'], 'passed')
        import platform
        self.assertIn(platform.node(), assessment['environment']['device'])
        self.assertTrue(all(c['status'] == 'passed' for c in assessment['checks']))
        self.assertEqual(len(assessment['checks']), 16)
        self.assertEqual([t['active'] for t in timings], [20, 20])
        self.assertEqual([t['synchronizations'] for t in timings], [0, 0], 'The timer owns synchronization symmetrically')
        self.assertTrue(all(t['triton_only'] is False for t in timings))

    def test_precision_retains_strict_failure_and_mutable_input_rules_without_timing(self):
        for defect in ('mutation', 'numerical', 'alias', 'layout'):
            with self.subTest(defect=defect):
                result, assessment, timings = self.run_candidate(defect, operation='precision')
                self.assertEqual(result['status'], 'incorrect')
                self.assertEqual(assessment['errorOwnership'], 'candidate')
                self.assertEqual(timings, [])
        result, assessment, timings = self.run_candidate('mutation', input_unmodified=False, operation='precision')
        self.assertEqual(result['status'], 'passed')
        self.assertTrue(all(c['status'] == 'passed' for c in assessment['checks']))
        self.assertEqual(self.candidate_inputs, [1, 1])
        self.assertEqual(timings, [])
        self.assertNotIn('timingEvidence', result)

    def test_mutating_kernel_starts_from_seed_inputs_for_every_timed_call(self):
        result, _, _ = self.run_candidate('mutation', input_unmodified=False)
        self.assertEqual(result['status'], 'passed')
        self.assertEqual(self.candidate_inputs, [1] * 27)

    def test_reference_mutation_follows_the_explicit_input_contract(self):
        result, assessment, _ = self.run_candidate('reference-mutation', input_unmodified=False)
        self.assertEqual(result['status'], 'passed')
        self.assertTrue(all(c['status'] == 'passed' for c in assessment['checks']))
        with self.assertRaisesRegex(AssertionError, 'Tensor values changed'):
            self.run_candidate('reference-mutation', input_unmodified=True)

    def test_mutable_input_requires_preparation_evidence(self):
        with self.assertRaisesRegex(RuntimeError, 'prepare-then-run'):
            self.run_candidate('mutation', input_unmodified=False, emit_layout=False)

    def test_many_seed_check_updates_scale_with_emitted_evidence(self):
        seeds = list(range(16))
        _, assessment, _ = self.run_candidate(seeds=seeds)
        checks = assessment['checks']
        self.assertLessEqual(checks.visits, 3 * len(checks))
        self.assertEqual([(c['seed'], c['call'], c['id']) for c in checks],
            [(s, call, name) for s in seeds for call in range(2) for name in strict.CHECKS])
        self.assertTrue(all(c['status'] == 'passed' for c in checks))

    def test_late_entry_failure_keeps_prior_checks_and_future_not_run(self):
        with self.assertRaisesRegex(Exception, 'later invocation failed'):
            self.run_candidate('late-entry', seeds=[9, 7, 5])
        checks = self.last_assessment['checks']
        self.assertTrue(all(c['status'] == 'passed' for c in checks[:24]))
        self.assertEqual(checks[24], {'id': 'entry', 'seed': 7, 'call': 1, 'status': 'failed',
                                      'message': 'TypeError: later invocation failed'})
        self.assertTrue(all(c['status'] == 'not-run' for c in checks[25:]))

    def test_side_effects_and_numerical_failures_do_not_reach_timing(self):
        for defect, check in [('mutation', 'input-unmodified'), ('input-storage', 'input-unmodified'), ('numerical', 'numerical'), ('alias', 'independent-output'), ('layout', 'layout')]:
            with self.subTest(defect=defect):
                result, assessment, timings = self.run_candidate(defect)
                self.assertEqual(result['status'], 'incorrect')
                self.assertEqual(assessment['errorOwnership'], 'candidate')
                self.assertTrue(any(c['id'] == check and c['status'] == 'failed' for c in assessment['checks']))
                self.assertTrue(any(c['status'] == 'not-run' for c in assessment['checks']))
                self.assertEqual(timings, [])

    def test_mlir_compilation_failure_marks_candidate_entry_and_never_reaches_timing(self):
        with triton_errors() as errors:
            failure = errors.MLIRCompilationError('Failed to run pass plan-memory')
            with self.assertRaises(Exception) as raised:
                self.run_candidate(candidate_error=failure)
        self.assertEqual(type(raised.exception).__name__, 'CandidateError')
        self.assertIs(raised.exception.__cause__, failure)
        self.assertEqual(self.last_assessment['errorOwnership'], 'candidate')
        self.assertEqual([(c['id'], c['seed'], c['call']) for c in self.last_assessment['checks'] if c['status'] == 'failed'], [('entry', 42, 0)])
        self.assertTrue(all(c['status'] == 'not-run' for c in self.last_assessment['checks'] if c['id'] != 'entry'))
        self.assertEqual(self.last_timings, [])

    def test_ascendc_only_attributes_compiler_errors_from_the_launched_kernel(self):
        class AscendCUnavailableError(RuntimeError): pass
        class AscendCOp:
            name = 'quant'
            def launch(self):
                raise AscendCUnavailableError('launch failed')

        runtime = types.SimpleNamespace(AscendCOp=AscendCOp, AscendCUnavailableError=AscendCUnavailableError)
        op = AscendCOp()
        error = 'quant_kernel.cpp:31:5: error: bad conversion\n  candidate line'
        with patch.dict('sys.modules', {'triton_kernel_agent.backends.ascendc.runtime': runtime}):
            op.build_result = types.SimpleNamespace(ok=False, reason='compile-error (exit=1)', log='building\n/src/' + error)
            with self.assertRaises(Exception) as raised:
                self.run_candidate(launch=op.launch)
            self.assertEqual(type(raised.exception).__name__, 'CandidateError')
            self.assertEqual(self.last_assessment['errorOwnership'], 'candidate')
            entry = self.last_assessment['checks'][0]
            self.assertEqual((entry['id'], entry['status']), ('entry', 'failed'))
            self.assertIn(error, entry['message'])
            self.assertEqual(self.last_timings, [])

            for reason, log in [('compiler unavailable', error),
                                ('compile-error (exit=1)', 'other_' + error),
                                ('compile-error (exit=1)', 'driver not found')]:
                op.build_result = types.SimpleNamespace(ok=False, reason=reason, log=log)
                with self.assertRaises(AscendCUnavailableError):
                    self.run_candidate(launch=op.launch)
                self.assertIsNone(self.last_assessment['errorOwnership'])
            with self.assertRaises(AscendCUnavailableError):
                self.run_candidate(candidate_error=AscendCUnavailableError(error))

    def test_native_candidate_failure_retains_the_complete_error(self):
        message = 'x' * 5000
        with self.assertRaises(Exception):
            self.run_candidate(candidate_error=SyntaxError(message))
        self.assertEqual(self.last_assessment['checks'][0]['message'], 'SyntaxError: ' + message)

    def test_reference_metadata_fault_is_an_evaluation_failure(self):
        with self.assertRaisesRegex(ValueError, 'Reference output'):
            self.run_candidate('reference-shape')

    def test_runtime_resource_failure_propagates_to_the_environment_boundary(self):
        with self.assertRaisesRegex(RuntimeError, 'NPU resource'):
            self.run_candidate('runtime')

if __name__ == '__main__': unittest.main()
