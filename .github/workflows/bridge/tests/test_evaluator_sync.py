"""Policy and Git object tests. Run with unittest discover from the repository root."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from api import BridgeError
from bridge import Bridge, build_signatures
from git_ops import Git
from import_plan import plan_import


class AttributionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.git = Git(Path(directory.name) / 'objects')
        self.bridge = Bridge.__new__(Bridge)
        self.bridge.git = self.git
        self.account = {'id': 'a', 'username': 'member'}
        self.bridge.mapping = {'1': self.account}
        self.bridge.fallback = {'id': 'f', 'username': 'fallback'}
        self.bridge.bot = {'id': 'b', 'username': 'robot'}
        self.bridge.member_secrets = {'a': 'GITCODE_MEMBER_ONE_TOKEN'}
        self.bridge.member_tokens = {}
        self.bridge.verified_members = {}
        self.bridge.target = Mock(repo='example/repository')
        self.bridge.signatures = build_signatures([{
            'source_signature': {'name': 'Contributor', 'email': 'old@example.test'},
            'target_signature': {'name': 'Member', 'email': 'new@example.test'},
            'github': {'id': '1', 'username': 'contributor'},
        }])
        self.tree = self.git.run('mktree', input_data='').stdout.strip()
        self.remote_base = self.commit(None, b'GitCode base\n')
        self.local_base = self.commit(None, b'GitHub base\n')
        self.source = self.commit(self.local_base, '正文\n\nDetailed message.\n'.encode())

    def commit(self, parent, message):
        rows = [f'tree {self.tree}'.encode()]
        if parent:
            rows.append(f'parent {parent}'.encode())
        rows.extend((b'author Contributor <old@example.test> 1700000000 +0800',
                     b'committer Other <other@example.test> 1700000200 -0500'))
        return self.git.run('hash-object', '-w', '-t', 'commit', '--stdin', binary=True,
                            input_data=b'\n'.join(rows) + b'\n\n' + message).stdout.decode().strip()

    def plan(self, opener, **kwargs):
        return plan_import(self.bridge, Mock(), [self.source], self.remote_base,
                           original={'user': {'id': opener}} if opener else None, **kwargs)

    def test_member_rewrites_only_matching_field_and_retry_reuses_selection(self):
        plan = self.plan(1)
        raw = self.git.run('cat-file', 'commit', plan.head, binary=True).stdout
        original = self.git.run('cat-file', 'commit', self.source, binary=True).stdout
        expected = original.replace(self.local_base.encode(), self.remote_base.encode()).replace(
            b'author Contributor <old@example.test>', b'author Member <new@example.test>')
        self.assertEqual(raw, expected)
        self.bridge.signatures.clear()
        self.assertEqual(self.plan(None, pinned=plan.authors).head, plan.head)

    def test_nonmember_and_direct_push_preserve_both_signatures(self):
        original = self.git.run('cat-file', 'commit', self.source, binary=True).stdout
        for opener in (42, None):
            with self.subTest(opener=opener):
                plan = self.plan(opener)
                self.assertEqual(plan.authors, {})
                self.assertEqual(self.git.run('cat-file', 'commit', plan.head, binary=True).stdout,
                                 original.replace(self.local_base.encode(), self.remote_base.encode()))

    def test_pr_creator_uses_opener_or_configured_fallback(self):
        with patch.object(self.bridge, 'credentials', side_effect=lambda a: (a, None)):
            self.assertEqual(self.bridge.pr_creator({'user': {'id': 1}}), self.account)
            self.assertEqual(self.bridge.pr_creator({'user': {'id': 42}}), self.bridge.fallback)
            self.assertEqual(self.bridge.pr_creator(None), self.bridge.fallback)

    def test_member_token_must_authenticate_the_expected_account(self):
        with self.assertRaisesRegex(BridgeError, 'Missing'):
            self.bridge.pr_creator({'user': {'id': 1}})
        self.bridge.member_tokens['GITCODE_MEMBER_ONE_TOKEN'] = 'test-fixture'
        with patch('bridge.Api') as api:
            api.return_value.request.return_value = {'id': 'f', 'login': 'fallback'}
            with self.assertRaisesRegex(BridgeError, 'does not authenticate'):
                self.bridge.pr_creator({'user': {'id': 1}})
