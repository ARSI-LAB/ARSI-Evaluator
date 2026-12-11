"""Persist one confirmed source cursor, its destination head and unfinished writes."""
# Adapted from ARSI-LAB/ARSI for Evaluator member attribution and checkpointed PR import.

import json

from api import BridgeError
from git_ops import STATE_REF, sha


STATE_FILE = 'progress.json'


class StateError(BridgeError):
    """A checkpoint could not be verified or updated."""


def checkpoint(cursor, master, pending=None):
    if pending is not None:
        if not isinstance(pending, dict) or not {'source', 'head'} <= pending.keys():
            raise StateError('Checkpoint contains an incomplete pending import')
        sha(pending['source'])
        sha(pending['head'])
        if 'expected_tree' in pending:
            sha(pending['expected_tree'])
            sha(pending.get('base'))
        if 'topic_parents' in pending or 'native_merge' in pending:
            boundaries = pending.get('topic_parents')
            if type(pending.get('native_merge')) is not bool or not isinstance(boundaries, dict) or not boundaries:
                raise StateError('Checkpoint contains an incomplete PR merge plan')
            sha(pending['base'])
            for source, target in boundaries.items():
                sha(source)
                sha(target)
    return {'cursor': sha(cursor) if cursor is not None else None, 'master': sha(master), 'pending': pending}


class GitStore:
    def __init__(self, git, remote, binding, bot):
        self.git, self.remote, self.binding, self.bot = git, remote, binding, bot
        self.read_ref = STATE_REF
        self.tip = git.tip(remote, STATE_REF)
        self.confirmed_masters = {}
        self.has_history = False
        self.progress = None
        if self.tip is None:
            return
        if self.git.fetch(remote, self.read_ref, shallow=True) != self.tip:
            raise StateError('State branch changed during restore. Retry the run.')
        try:
            record = json.loads(git.run('cat-file', 'blob', f'{self.tip}:{STATE_FILE}', binary=True).stdout)
            if record['repositories'] != binding:
                raise StateError('State belongs to a different repository or branch')
            old = record['progress']
            self.progress = checkpoint(old['cursor'], old['master'], old['pending'])
        except (KeyError, TypeError, ValueError) as error:
            raise StateError('Could not restore bridge state') from error

    def confirmed_master(self, source):
        """Find a previous cursor's actual landing, even when several commits have its tree."""
        if source in self.confirmed_masters:
            return self.confirmed_masters[source]
        if self.tip is None:
            return None
        if not self.has_history:
            if self.git.run('rev-parse', '--is-shallow-repository').stdout.strip() == 'true':
                self.git.run('fetch', '--quiet', '--no-tags', '--unshallow', self.remote.url,
                             self.read_ref, remote=self.remote)
            self.has_history = True
        # Only read snapshots mentioning this cursor. Use our pinned checkpoint tip
        # and ignore in-flight imports, which have not confirmed their landing yet.
        pattern = '"cursor"[[:space:]]*:[[:space:]]*"' + sha(source) + '"'
        commits = self.git.run('log', '--first-parent', '--format=%H', '-G', pattern,
                               self.tip, '--', STATE_FILE).stdout.splitlines()
        for commit in commits:
            record = json.loads(self.git.run('cat-file', 'blob', f'{commit}:{STATE_FILE}', binary=True).stdout)
            saved = record.get('progress') or {}
            if (record.get('repositories') == self.binding and saved.get('cursor') == source
                    and saved['pending'] is None):
                self.confirmed_masters[source] = sha(saved['master'])
                break
        return self.confirmed_masters.setdefault(source, None)

    def save(self, progress):
        if progress == self.progress:
            return
        record = {'repositories': self.binding, 'progress': progress}
        snapshot = json.dumps(record, sort_keys=True)
        try:
            blob = sha(self.git.run('hash-object', '-w', '--stdin', input_data=snapshot + '\n').stdout.strip())
            tree = sha(self.git.run('mktree', input_data=f'100644 blob {blob}\t{STATE_FILE}\n').stdout.strip())
            parent = ('-p', self.tip) if self.tip is not None else ()
            commit = sha(self.git.run('-c', 'user.name=' + self.bot['username'],
                                      '-c', 'user.email=' + self.bot['email'],
                                      'commit-tree', tree, *parent, '-m', 'Save sync checkpoint').stdout.strip())
            self.git.publish_state(self.remote, commit, expected=self.tip)
        except BridgeError as error:
            raise StateError('Could not update bridge state. A later run can retry.') from error
        self.tip, self.progress = commit, progress
