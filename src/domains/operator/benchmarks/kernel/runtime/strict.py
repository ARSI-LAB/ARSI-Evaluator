"""Strict kernel checks. No accelerator import is performed at module load."""
import importlib.metadata
import os
import platform
import random
import re
import sys
import traceback
from pathlib import Path

CHECKS = ('entry', 'shape', 'dtype', 'device', 'layout', 'independent-output', 'input-unmodified', 'numerical')
CHECK_INDEX = {name: index for index, name in enumerate(CHECKS)}


def ascendc_source_error(exc):
    # AscendCOp.launch wraps both compiler and environment failures in the same exception.
    # Only a source diagnostic from the failing launch can distinguish the two.
    runtime = sys.modules.get('triton_kernel_agent.backends.ascendc.runtime')
    if not isinstance(exc, getattr(runtime, 'AscendCUnavailableError', ())):
        return None
    for frame, _ in traceback.walk_tb(exc.__traceback__):
        if frame.f_code is not runtime.AscendCOp.launch.__code__:
            continue
        op = frame.f_locals['self']
        result = op.build_result
        if result is None or result.ok or not result.reason.startswith('compile-error '):
            return None
        source = re.escape(op.name + '_kernel.cpp')
        match = re.search(rf'^(?:[^\n]*/)?{source}:\d+:\d+: error: ', result.log, re.MULTILINE)
        return result.log[match.start():].strip() if match else None
    return None


def error_owner(exc):
    # Arbitrary runtime/device/resource exceptions have no safe candidate attribution.
    if isinstance(exc, (SyntaxError, NameError, AttributeError, TypeError)): return 'candidate'
    try:
        from triton.compiler.errors import CompilationError
    except ImportError:
        return 'evaluation'
    if isinstance(exc, CompilationError): return 'candidate'
    try:
        # Triton-Ascend raises this sibling type for candidate MLIR pass failures.
        from triton.compiler.errors import MLIRCompilationError
    except ImportError:
        return 'evaluation'
    return 'candidate' if isinstance(exc, MLIRCompilationError) else 'evaluation'


def new_assessment(request):
    return {'contractSha256': request['contractSha256'],
            'checks': [{'id': name, 'seed': seed, 'call': call, 'status': 'not-run', 'message': ''}
                       for seed in request['seeds'] for call in range(2) for name in CHECKS],
            'effectiveProtocol': {**{key: request[key] for key in ('seeds', 'rtol', 'atol', 'warmup', 'repeat')},
                                  'timingScope': 'all-device-kernels', 'aggregation': 'iteration-mean',
                                  'timingSeed': request['seeds'][-1]},
            'environment': {key: None for key in ('python', 'torch', 'torchNpu', 'triton', 'cann', 'driver', 'device', 'visibleDevices')},
            'errorOwnership': None}


def output_checks(actual, inputs, contract, torch):
    failed = {}
    if isinstance(contract, list):
        if not isinstance(actual, tuple) or len(actual) != len(contract):
            return {'shape': f'Expected a tuple of {len(contract)} tensor outputs'}
        for i, (value, spec) in enumerate(zip(actual, contract)):
            for name, error in output_checks(value, inputs, spec, torch).items():
                failed.setdefault(name, f'Output {i}: {error}')
        return failed
    if not isinstance(actual, torch.Tensor):
        return {key: 'Expected a tensor output' for key in ('shape', 'dtype', 'device', 'layout', 'independent-output')}
    if list(actual.shape) != contract['shape']: failed['shape'] = 'Output shape differs from contract'
    if str(actual.dtype) != 'torch.' + contract['dtype']: failed['dtype'] = 'Output dtype differs from contract'
    if any(str(actual.device) != str(value.device) for value in inputs): failed['device'] = 'Output device differs from input'
    if contract['contiguous'] and not actual.is_contiguous(): failed['layout'] = 'Output is not contiguous'
    if contract['independent'] and any(actual.untyped_storage().data_ptr() == value.untyped_storage().data_ptr() for value in inputs):
        failed['independent-output'] = 'Output shares input storage'
    return failed


def input_identity(value):
    return (tuple(value.shape), tuple(value.stride()), str(value.dtype), str(value.device), value.untyped_storage().data_ptr())


def _version(package):
    try: return importlib.metadata.version(package)
    except importlib.metadata.PackageNotFoundError: return None


def observe_environment(torch, torch_npu, device):
    def read(path):
        try: return Path(path).read_text().strip() or None
        except OSError: return None
    cann_home = os.environ.get('ASCEND_HOME_PATH', '/usr/local/Ascend/ascend-toolkit/latest')
    # Retain actual installed release descriptors; a configured version is not observation.
    return {'python': f'{sys.executable} {platform.python_version()}', 'torch': str(torch.__version__),
            'torchNpu': str(torch_npu.__version__), 'triton': _version('triton-ascend') or _version('triton'),
            'cann': read(f'{cann_home}/version.cfg') or read(f'{cann_home}/aarch64-linux/ascend_toolkit_install.info') or read(f'{cann_home}/x86_64-linux/ascend_toolkit_install.info'),
            'driver': read('/usr/local/Ascend/driver/version.info'),
            'device': f'host={platform.node()} device={torch.npu.get_device_name(device)} logical={device}',
            'visibleDevices': os.environ.get('ASCEND_RT_VISIBLE_DEVICES')}


def evaluate(request, profile_root, api):
    assessment = request['_assessment']
    api['verify_hashes'](request['hashes'])
    import torch
    import torch_npu
    if not torch.npu.is_available(): raise RuntimeError('NPU is required; CPU/GPU fallback is disabled')
    device = api['npu_device_id']()
    torch.npu.set_device(device)
    assessment['environment'] = observe_environment(torch, torch_npu, device)
    problem = api['load_task_module'](request['problem'], request['dataRoot'])
    # new_assessment emits checks in seed, call, CHECKS order, including unattempted calls.
    check_offset = 0
    call_failed = False

    def mark(name, message=''):
        nonlocal call_failed
        check = assessment['checks'][check_offset + CHECK_INDEX[name]]
        check.update(status='failed' if message else 'passed', message=message)
        if message: call_failed = True

    def report_entry_failure(exc):
        diagnostic = ascendc_source_error(exc)
        if diagnostic is not None or error_owner(exc) == 'candidate':
            message = diagnostic or str(exc)
            mark('entry', f'{type(exc).__name__}: {message}')
            assessment['errorOwnership'] = 'candidate'
            raise api['CandidateError'](message) from exc

    def invoke(function, inputs, synchronize=True):
        try:
            value = function(*inputs)
            if synchronize: torch.npu.synchronize()
            return value
        except Exception as exc:
            report_entry_failure(exc)
            raise

    candidate_root = request['candidateRoot']
    try:
        candidate = api['load_task_module'](request['candidate'], candidate_root).kernel_function
        if not callable(candidate): raise TypeError('kernel_function must be callable')
    except Exception as exc:
        report_entry_failure(exc)
        raise
    with torch.inference_mode():
        for seed_index, seed in enumerate(request['seeds']):
            random.seed(seed); torch.manual_seed(seed); torch.npu.manual_seed_all(seed)
            init = problem.get_init_inputs() if hasattr(problem, 'get_init_inputs') else []
            reference = problem.Model(*init).to(f'npu:{device}').eval()
            inputs = problem.get_inputs()
            contract = request['contract']
            if not isinstance(inputs, (list, tuple)) or len(inputs) != len(contract['inputs']): raise ValueError('Input contract differs from reference')
            for value, expected in zip(inputs, contract['inputs']):
                if not isinstance(value, torch.Tensor) or list(value.shape) != expected['shape'] or str(value.dtype) != 'torch.' + expected['dtype'] or str(value.device) != f'npu:{device}' or (expected['contiguous'] and not value.is_contiguous()):
                    raise ValueError('Reference input metadata differs from contract')
            ref_inputs = api['clone_tree'](inputs, torch)
            expected = api['clone_tree'](reference(*ref_inputs), torch)
            torch.npu.synchronize()
            match_nonfinite = contract.get('nonFinite') == 'match-reference'
            if not match_nonfinite:
                api['validate_reference'](expected, torch)
            output_contract = contract['output']
            if isinstance(output_contract, list):
                if not isinstance(expected, tuple) or len(expected) != len(output_contract):
                    raise ValueError('Reference output tuple differs from contract')
                reference_outputs = zip(expected, output_contract)
            else:
                reference_outputs = [(expected, output_contract)]
            for value, spec in reference_outputs:
                if (not isinstance(value, torch.Tensor) or list(value.shape) != spec['shape']
                        or str(value.dtype) != 'torch.' + spec['dtype'] or str(value.device) != f'npu:{device}'):
                    raise ValueError('Reference output metadata differs from contract')
            if contract['inputUnmodified']:
                api['compare_tree'](inputs, ref_inputs, torch, 0, 0, match_nonfinite)
            for call in range(2):
                check_offset = (seed_index * 2 + call) * len(CHECKS)
                trial = api['clone_tree'](inputs, torch)
                original_metadata = [input_identity(value) for value in trial]
                actual = invoke(candidate, trial)
                mark('entry')
                failed = output_checks(actual, trial, contract['output'], torch)
                for name in ('shape', 'dtype', 'device', 'layout', 'independent-output'): mark(name, failed.get(name, ''))
                try:
                    if contract['inputUnmodified']:
                        api['compare_tree'](inputs, trial, torch, 0, 0, match_nonfinite)
                        if original_metadata != [input_identity(value) for value in trial]:
                            raise AssertionError('Input storage or metadata changed')
                    mark('input-unmodified')
                except (AssertionError, ValueError) as exc: mark('input-unmodified', str(exc))
                try:
                    api['compare_tree'](expected, actual, torch, request['rtol'], request['atol'], match_nonfinite)
                    mark('numerical')
                except (AssertionError, ValueError) as exc: mark('numerical', str(exc))
                if call_failed:
                    assessment['errorOwnership'] = 'candidate'
                    api['verify_hashes'](request['hashes'])
                    return {'status': 'incorrect', 'error': 'Strict kernel check failed'}

        if request.get('operation', 'evaluate') == 'precision':
            api['verify_hashes'](request['hashes'])
            return {'status': 'passed', 'error': ''}
        timer = api['load_module'](Path(__file__).with_name('timing.py'), 'kernel_strict_timer')

        def measure(name, run):
            audit = {}
            options = dict(warmup=request['warmup'], active=request['repeat'], prof_dir=str(profile_root / f'profile-{name}'),
                           keep_res=True, triton_only=False, audit=audit)
            if contract['inputUnmodified']:
                ms = timer.bench_kernel_ms(lambda: run(inputs), **options)
            else:
                ms = timer.bench_prepared_kernel_ms(run, lambda: api['clone_tree'](inputs, torch), **options)
                if audit.get('stepLayout') != 'prepare-then-run':
                    raise RuntimeError('Mutable-input timer must emit prepare-then-run timing evidence')
            return api['positive_measurement'](ms), audit

        reference_ms, reference_audit = measure('reference', lambda trial: reference(*trial))
        candidate_ms, candidate_audit = measure('candidate', lambda trial: invoke(candidate, trial, synchronize=False))
    api['verify_hashes'](request['hashes'])
    return {'status': 'passed', 'error': '', 'referenceMs': reference_ms, 'candidateMs': candidate_ms, 'speedup': reference_ms / candidate_ms,
            'timingEvidence': {'schemaVersion': 2, 'method': 'profiler-flow/v1', 'reference': reference_audit, 'candidate': candidate_audit}}
