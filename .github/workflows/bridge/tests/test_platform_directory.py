"""Regression tests using real Git trees and local commits."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from api import BridgeError
from bridge import Bridge
from git_ops import Git
from import_plan import plan_import
from state_store import checkpoint


class PlatformDirectoryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.git = Git(directory.name)
        self.bridge = Bridge.__new__(Bridge)
        self.bridge.git = self.git
        self.bridge.bot = {'id': 'b', 'username': 'robot', 'email': 'robot@example.test'}
        self.bridge.signatures = {}
        self.bridge.mapping = {}
        self.bridge.target = Mock()
        self.bridge.target_api = Mock()
        self.store = Mock()
        self.store.confirmed_master.return_value = None
        self.public = self.file('README.md', 'base')
        self.changed = self.file('README.md', 'changed')
        self.gate = self.platform('first')
        self.updated_gate = self.platform('updated')
        self.base = self.commit('GitHub base', [self.public])
        self.master = self.commit('GitCode platform update', [self.public, self.gate], self.base)
        self.source = self.commit('GitHub update', [self.changed], self.base)

    def file(self, name, content):
        blob = self.git.run('hash-object', '-w', '--stdin', input_data=content).stdout.strip()
        return f'100644 blob {blob}\t{name}\n'

    def tree(self, entries):
        rows = ''.join(entries).encode('utf-8')
        return self.git.run('mktree', binary=True, input_data=rows).stdout.strip().decode('ascii')

    def directory(self, name, entries):
        return f'040000 tree {self.tree(entries)}\t{name}\n'

    def platform(self, gate):
        return self.directory('.atomgit', [
            self.directory('workflows', [self.file('gate.yml', gate)]),
            self.file('settings.yml', 'GitCode settings'),
        ])

    def commit(self, message, entries, *parents):
        args = [arg for parent in parents for arg in ('-p', parent)]
        return self.git.run('-c', 'user.name=Contributor', '-c', 'user.email=contributor@example.test',
                            'commit-tree', self.tree(entries), *args, '-m', message).stdout.strip()

    def test_full_graph_keeps_current_platform_directory_in_each_commit(self):
        latest = self.commit('GitCode edits gate', [self.public, self.updated_gate], self.master)
        nested = self.directory('nested', [self.directory('.atomgit', [self.file('tracked.yml', 'shared')])])
        end = self.commit('GitHub replaces README with nested config', [nested], self.source)
        plan = plan_import(self.bridge, self.store, [self.source, end], latest)
        self.assertEqual(self.git.tree(plan.head), self.tree([nested, self.updated_gate]))
        self.assertEqual(self.git.tree(self.git.parents(plan.head)[0]), self.tree([self.changed, self.updated_gate]))
        self.bridge.verify_baseline(end, plan.head)
        deleted = self.commit('GitCode removes platform directory', [self.public], latest)
        without_gate = plan_import(self.bridge, self.store, [self.source, end], deleted)
        self.assertEqual(self.git.tree(without_gate.head), self.git.tree(end))

    def test_native_merge_finds_historical_fork_with_older_platform_directory(self):
        later = self.file('later.md', 'GitHub base advances')
        topic_file = self.file('topic.md', 'GitHub topic advances')
        old_target = self.git.rebuild(self.base, [], tree=self.tree([self.public, self.gate]))
        master = self.commit('GitCode base advances', [self.public, later, self.updated_gate], old_target)
        base = self.commit('GitHub base advances', [self.public, later], self.base)
        topic = self.commit('GitHub topic', [self.public, topic_file], self.base)
        merge = self.commit('GitHub merges topic', [self.public, later, topic_file], base, topic)
        original = {'number': '1', 'merged': True, 'head': {'sha': topic}}
        self.bridge.source_merge_sha = Mock(return_value=merge)
        plan = plan_import(self.bridge, self.store, [merge], master, original=original)
        self.assertTrue(plan.native_merge)
        self.assertEqual(plan.topic_parents, {self.base: old_target})
        expected = self.tree([self.public, later, topic_file, self.updated_gate])
        self.assertEqual(self.git.merge_tree(master, plan.head), expected)
        self.assertEqual(self.git.tree(plan.preview_master(self.bridge, master, merge)), expected)

    def test_whitelist_ignores_only_the_root_directory(self):
        self.bridge.verify_baseline(self.base, self.master)
        for entry in (
            self.file('.atomgit', 'not a directory'),
            self.file('.atomgit-extra', 'not in the whitelist'),
            self.directory('nested', [self.gate]),
        ):
            with self.subTest(entry=entry):
                drift = self.commit('GitCode shared change', [self.public, entry], self.base)
                with self.assertRaisesRegex(BridgeError, 'outside the GitCode-only directory'):
                    self.bridge.verify_baseline(self.base, drift)

    def test_source_directory_conflict_even_when_reverted_in_same_batch(self):
        conflict = self.commit('GitHub adds .atomgit', [self.public, self.gate], self.base)
        revert = self.commit('GitHub removes .atomgit', [self.changed], conflict)
        with self.assertRaisesRegex(BridgeError, 'uses the GitCode-only path'):
            plan_import(self.bridge, self.store, [conflict, revert], self.master)

    def test_pending_import_replans_after_platform_update(self):
        old = plan_import(self.bridge, self.store, [self.source], self.master)
        pending = {'source': self.source, 'head': old.head, 'base': self.master, 'expected_tree': old.expected_tree,
                   'github_pull': None, 'authors': {}}
        progress = checkpoint(self.base, self.master, pending)
        latest = self.commit('GitCode updates platform', [self.public, self.updated_gate], self.master)
        with (patch.object(self.bridge, 'pending_number', return_value='1'),
              patch.object(self.bridge, 'import_batch', return_value=(latest, 1)) as replan):
            self.bridge.target_api.call.return_value = {'state': 'open'}
            with self.assertRaisesRegex(BridgeError, 'pending PR is obsolete'):
                self.bridge.resume(self.store, progress, latest, check=False)
            replan.assert_not_called()
            self.bridge.target_api.call.return_value = {'state': 'closed'}
            self.bridge.resume(self.store, progress, latest, check=False)
            replan.assert_called_once_with(self.store, progress, [self.source], latest, None,
                                           previous=self.base, check=False)

    def test_landing_checks_prepared_tree_and_allows_later_platform_edits(self):
        plan = plan_import(self.bridge, self.store, [self.source], self.master)
        pending = {'source': self.source, 'head': plan.head, 'base': self.master,
                   'expected_tree': self.tree([self.changed, self.gate]),
                   'creator': {'id': 'a', 'username': 'member'}}
        self.bridge.target_api.call.return_value = {
            'state': 'merged', 'base': {'ref': 'master'}, 'merged_by': {'id': 'b', 'login': 'robot'},
            'user': {'id': 'a', 'login': 'member'},
        }
        later = self.commit('GitCode edits gate afterwards', [self.changed, self.updated_gate], plan.head)
        self.bridge.verify_landed_merge(pending, later, '/pulls/1')
        bad_merge = self.commit('Merge removes gate', [self.changed], self.master, plan.head)
        restored = self.commit('GitCode restores gate', [self.changed, self.gate], bad_merge)
        with self.assertRaisesRegex(BridgeError, 'prepared import'):
            self.bridge.verify_landed_merge(pending, restored, '/pulls/1')

    def test_resume_accepts_old_checkpoint_without_expected_tree(self):
        plan = plan_import(self.bridge, self.store, [self.source], self.base)
        pending = {'source': self.source, 'head': plan.head, 'base': self.base,
                   'github_pull': None, 'authors': {}, 'branch': 'bridge/old'}
        progress = checkpoint(self.base, self.base, pending)
        with (patch.object(self.bridge, 'pending_number', return_value=None),
              patch.object(self.git, 'tip', return_value=None)):
            self.assertEqual(self.bridge.resume(self.store, progress, self.base, check=True), (plan.head, 1))
