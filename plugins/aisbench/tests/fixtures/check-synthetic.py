import csv
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]

import sys
sys.path.insert(0, str(ROOT / 'runtime'))

def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result

e1 = module('synthetic', ROOT / 'runtime/synthetic.py')
WORKLOAD = dict(inputLength=4096, outputLength=2048, dataCount=1320, concurrency=330, requestRate=0, warmups=8)


class E1Tests(unittest.TestCase):
    def test_resolves_installed_entrypoint_without_console_script_on_path(self):
        with patch.object(e1.importlib.metadata, 'distribution', side_effect=e1.importlib.metadata.PackageNotFoundError), \
                patch.dict(e1.os.environ, {'PATH': '/unrelated/bin'}):
            command, environment = e1.resolve_cli('/selected/python')
            expected_environment = dict(e1.os.environ)
        self.assertEqual(command[:2], ['/selected/python', '-c'])
        self.assertEqual(environment, expected_environment)
        self.assertNotIn('/unrelated/bin', command)
        self.assertIn('ais-bench-benchmark', command[2])
        self.assertIn('console_scripts', command[2])
        self.assertIn('entry.load()()', command[2])

    def test_uses_configured_interpreter_instead_of_console_script_wrapper(self):
        with tempfile.TemporaryDirectory() as root:
            python = Path(root) / 'env/bin/python'
            cli = python.parent / 'ais_bench'
            cli.parent.mkdir(parents=True)
            python.touch()
            cli.write_text('#!/bin/bash\nexec /missing/image/python -m ais_bench\n')
            with patch.object(e1.importlib.metadata, 'distribution', side_effect=e1.importlib.metadata.PackageNotFoundError):
                command, environment = e1.resolve_cli(str(python))
        self.assertEqual(command[:2], [str(python), '-c'])
        self.assertNotIn(str(cli), command)
        self.assertIn('entry.load()()', command[2])
        self.assertEqual(environment, e1.os.environ)

    def test_console_script_wrapper_is_never_selected(self):
        with tempfile.TemporaryDirectory() as root:
            python = Path(root) / 'env/bin/python'
            cli = python.parent / 'ais_bench'
            cli.parent.mkdir(parents=True)
            python.touch()
            cli.write_text('#!/bin/bash\nexit 127\n')
            cli.chmod(0o700)
            with patch.object(e1.importlib.metadata, 'distribution', side_effect=e1.importlib.metadata.PackageNotFoundError):
                command, _ = e1.resolve_cli(str(python))
        self.assertEqual(command[:2], [str(python), '-c'])
        self.assertNotEqual(command[0], str(cli))

    def test_launcher_propagates_entrypoint_exit_code(self):
        with tempfile.TemporaryDirectory() as root:
            site = Path(root)
            (site / 'fixture_aisbench.py').write_text(
                "import os\n"
                "def main():\n"
                "    return int(os.environ.get('FIXTURE_EXIT', '0'))\n"
            )
            metadata = site / 'ais_bench_benchmark-1.0.dist-info'
            metadata.mkdir()
            (metadata / 'METADATA').write_text(
                'Metadata-Version: 2.1\n'
                'Name: ais-bench-benchmark\n'
                'Version: 1.0\n'
            )
            (metadata / 'entry_points.txt').write_text(
                '[console_scripts]\n'
                'ais_bench = fixture_aisbench:main\n'
            )
            command, environment = e1.resolve_cli(sys.executable)
            environment['PYTHONPATH'] = str(site) + os.pathsep + environment.get('PYTHONPATH', '')
            environment['FIXTURE_EXIT'] = '0'
            success = subprocess.run(
                [*command, 'probe'],
                env=environment,
                text=True,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(success.returncode, 0, success.stderr)

            environment['FIXTURE_EXIT'] = '3'
            failure = subprocess.run(
                [*command, 'probe'],
                env=environment,
                text=True,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(failure.returncode, 3, failure.stderr)

    def test_preserves_configured_interpreter_for_system_site_packages(self):
        with tempfile.TemporaryDirectory() as root:
            site = Path(root) / 'system/lib/python3.12/site-packages'
            unrelated_python = Path(root) / 'system/bin/python'
            unrelated_python.parent.mkdir(parents=True)
            unrelated_python.touch()
            distribution = type('Distribution', (), {
                'locate_file': lambda self, _name: site,
            })()
            with patch.object(e1.importlib.metadata, 'distribution', return_value=distribution), \
                    patch.dict(e1.os.environ, {'PYTHONPATH': '/caller/plugins'}):
                command, environment = e1.resolve_cli('/selected/python')
        self.assertEqual(command[0], '/selected/python')
        self.assertEqual(environment['PYTHONPATH'], str(site.resolve()) + e1.os.pathsep + '/caller/plugins')

    def test_config_preserves_historical_protocol(self):
        config = e1.render_config(dict(endpoint='http://127.0.0.1:18080/v1', tokenizerPath='/models/fixed', model='served', apiKey="quote'\\", workload=WORKLOAD))
        compile(config, '<config>', 'exec')
        for required in ('VLLMCustomAPI', 'SyntheticDataset', 'batch_size=330', 'RequestCount=1320', 'temperature=0.01', 'ignore_eos=True', 'MaxValue=4097'):
            self.assertIn(required, config)
        self.assertNotIn('Chat', config)
        other = e1.render_config(dict(endpoint='https://example.org', tokenizerPath='/model', model='served', workload={**WORKLOAD, 'concurrency': 7}))
        self.assertIn('batch_size=7', other)

    def test_complete_summary_and_reject_partial_or_wrong_units(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root); (root / 'outputs').mkdir()
            path = root / 'outputs/summary.csv'
            rows = [['Performance Parameters', 'Stage', 'Average', 'P90', 'P99', 'N'], ['TTFT', 'total', '12 ms', '16 ms', '20 ms', '1320'], ['TPOT', 'total', '2 ms', '3 ms', '4 ms', '1320']]
            with path.open('w') as output: csv.writer(output).writerows(rows)
            totals = {'Output Token Throughput': 1000, 'Success Requests': 1320, 'Failed Requests': 0, 'Total Input Tokens': 5406720, 'Total Generated Tokens': 2703360}
            def logs(): (root / 'aisbench_client.log').write_text('\n'.join(f'│ {key} │ total │ {str(value) + (" token/s" if key == "Output Token Throughput" else "")} │' for key, value in totals.items()))
            logs(); result = e1.parse_results(root, WORKLOAD)
            self.assertEqual(result['metrics']['outputThroughput'], 1000)
            self.assertEqual(result['metrics']['tpotP90'], 3)
            totals['Total Generated Tokens'] = 10; logs()
            with self.assertRaisesRegex(ValueError, 'token totals'): e1.parse_results(root, WORKLOAD)
            totals['Total Generated Tokens'] = 2703360; totals['Success Requests'] = 1319; logs()
            with self.assertRaisesRegex(ValueError, 'Incomplete'): e1.parse_results(root, WORKLOAD)
            totals['Success Requests'] = 1320; logs()
            rows[1][2] = '0.012 s'
            with path.open('w') as output: csv.writer(output).writerows(rows)
            with self.assertRaisesRegex(ValueError, 'unit'): e1.parse_results(root, WORKLOAD)



if __name__ == '__main__': unittest.main()
