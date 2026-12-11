"""Read Git objects and rebuild commits without checking out contribution code."""
# Adapted from ARSI-LAB/ARSI for Evaluator member attribution and checkpointed PR import.

import os
from pathlib import Path
import re
import subprocess

from api import BridgeError


STATE_REF = 'refs/heads/evaluator-sync-state'
MASTER_BRANCH = 'master'
MASTER_REF = 'refs/heads/' + MASTER_BRANCH
GITCODE_ONLY_DIRECTORY = '.atomgit'


def sha(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{40}', value):
        raise BridgeError('Invalid SHA-1 object ID')
    return value


def repository(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', value):
        raise BridgeError('Invalid owner/repository')
    if any(part in ('.', '..') for part in value.split('/')):
        raise BridgeError('Invalid owner/repository')
    return value


class Remote:
    def __init__(self, provider, repo, token, username):
        self.provider, self.repo = provider, repository(repo)
        self.token, self.username = token, username
        self.url = f'https://{provider}.com/{self.repo}.git'


class Git:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self._gitcode_entries = {}
        self._rewritten_trees = {}
        self.askpass = self.directory / 'askpass'
        self.askpass.write_text('#!/bin/sh\ncase "$1" in\n'
                                '*Username*) printf "%s\\n" "$SYNC_GIT_HTTPS_USERNAME" ;;\n'
                                '*Password*) printf "%s\\n" "$SYNC_GIT_HTTPS_TOKEN" ;;\n'
                                '*) exit 1 ;;\nesac\n')
        self.askpass.chmod(0o700)
        self.run('init', '--bare', '--quiet')

    def run(self, *args, remote=None, allowed=(0,), binary=False, input_data=None):
        env = {'PATH': os.environ['PATH'], 'LANG': 'C', 'GIT_CONFIG_NOSYSTEM': '1',
               'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_TERMINAL_PROMPT': '0'}
        if remote and remote.token:
            env.update(GIT_ASKPASS=str(self.askpass), SYNC_GIT_HTTPS_USERNAME=remote.username,
                       SYNC_GIT_HTTPS_TOKEN=remote.token)
        try:
            result = subprocess.run(['git', '-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null',
                                     '-c', 'http.followRedirects=false', '-c', 'http.lowSpeedLimit=100',
                                     '-c', 'http.lowSpeedTime=30', *args], cwd=self.directory, env=env,
                                    capture_output=True, text=not binary, input=input_data, timeout=600)
        except subprocess.TimeoutExpired:
            raise BridgeError(f'git {args[0]} timed out; outcome unknown') from None
        if result.returncode not in allowed:
            raise BridgeError(f'git {args[0]} failed ({result.returncode}); command output withheld')
        return result

    def branch_ref(self, name):
        ref = 'refs/heads/' + name
        self.run('check-ref-format', ref)
        return ref

    def tips(self, remote, *refs):
        rows = self.run('ls-remote', '--refs', '--heads', remote.url, *refs, remote=remote).stdout.splitlines()
        return {name: sha(oid) for oid, name in (row.split('\t') for row in rows) if name in refs}

    def tip(self, remote, ref):
        return self.tips(remote, ref).get(ref)

    def fetch(self, remote, ref, *, shallow=False):
        depth = ('--depth=1',) if shallow else ()
        # Offer no local object IDs when reading from GitHub.
        negotiation = ('-c', 'fetch.negotiationAlgorithm=noop') if remote.provider == 'github' else ()
        self.run(*negotiation, 'fetch', '--quiet', '--no-tags', *depth, remote.url, ref, remote=remote)
        return sha(self.run('rev-parse', 'FETCH_HEAD^{commit}').stdout.strip())

    def ensure_commit(self, remote, revision):
        revision = sha(revision)
        if self.run('cat-file', '-e', revision + '^{commit}', allowed=(0, 1, 128)).returncode:
            self.fetch(remote, revision)

    def is_ancestor(self, earlier, later):
        return self.run('merge-base', '--is-ancestor', sha(earlier), sha(later),
                        allowed=(0, 1, 128)).returncode == 0

    def first_parent_range(self, after, before):
        if before is None:
            return self.run('rev-list', '--first-parent', '--reverse', sha(after)).stdout.splitlines()
        if sha(after) == sha(before):
            return []
        if self.is_ancestor(before, after):
            commits = self.run('rev-list', '--first-parent', '--reverse', f'{before}..{after}').stdout.splitlines()
            if commits and self.run('show', '-s', '--format=%P', commits[0]).stdout.split()[:1] == [before]:
                return commits
        raise BridgeError('Source history diverged: the cursor is not on the first-parent history of the selected revision')

    def tree(self, commit):
        return sha(self.run('rev-parse', sha(commit) + '^{tree}').stdout.strip())

    def _gitcode_entry(self, tree):
        if tree not in self._gitcode_entries:
            self._gitcode_entries[tree] = self.run(
                'ls-tree', '-z', sha(tree), '--', GITCODE_ONLY_DIRECTORY, binary=True).stdout
        return self._gitcode_entries[tree]

    def _replace_gitcode_entry(self, tree, entry):
        key = (tree, entry)
        if key not in self._rewritten_trees:
            original = self._gitcode_entry(tree)
            if entry == original:
                return tree
            rows = self.run('ls-tree', '-z', tree, binary=True).stdout.split(b'\0')[:-1]
            data = b''.join(row + b'\0' for row in rows if row + b'\0' != original) + entry
            rewritten = self.run('mktree', '-z', binary=True, input_data=data).stdout
            self._rewritten_trees[key] = sha(rewritten.strip().decode('ascii'))
        return self._rewritten_trees[key]

    def source_tree(self, commit):
        tree = self.tree(commit)
        if self._gitcode_entry(tree):
            raise BridgeError(f'GitHub commit {commit} uses the GitCode-only path {GITCODE_ONLY_DIRECTORY}')
        return tree

    def shared_tree(self, tree):
        entry = self._gitcode_entry(tree)
        if entry.startswith(b'040000 tree '):
            return self._replace_gitcode_entry(tree, b'')
        return tree

    def import_tree(self, source, master):
        tree = self.source_tree(source)
        entry = self._gitcode_entry(self.tree(master))
        if entry and not entry.startswith(b'040000 tree '):
            raise BridgeError(f'GitCode path {GITCODE_ONLY_DIRECTORY} must be a directory')
        return self._replace_gitcode_entry(tree, entry)

    def parents(self, commit):
        return self.run('show', '-s', '--format=%P', sha(commit)).stdout.split()

    def introduced_commits(self, first, last):
        parents = self.run('show', '-s', '--format=%P', sha(first)).stdout.split()
        base = parents[0] if parents else None
        exclude = ['^' + base] if base else []
        rows = self.run('rev-list', '--parents', '--reverse', '--topo-order', sha(last), *exclude)
        return base, [line.split() for line in rows.stdout.splitlines()]

    def history_by_tree(self, head):
        by_tree = {}
        for row in self.run('log', '--format=%T %H', sha(head)).stdout.splitlines():
            tree, commit = row.split()
            by_tree.setdefault(self.shared_tree(tree), []).append(commit)
        return by_tree

    def identity_fields(self, commit):
        return self.run('show', '-s', '--format=%an <%ae>%x00%cn <%ce>', sha(commit),
                        binary=True).stdout.rstrip(b'\n').split(b'\0')

    def matching_import(self, source, candidates):
        """Identify an older translated business commit, including its ordered parent trees."""
        parents = [self.source_tree(p) for p in self.parents(source)]
        tree = self.source_tree(source)
        matches = []
        for candidate in candidates:
            target_parents = self.parents(candidate)
            candidate_tree = self.tree(candidate)
            if (self.shared_tree(candidate_tree) != tree
                    or [self.shared_tree(self.tree(p)) for p in target_parents] != parents):
                continue
            source_fields = self.identity_fields(source)
            target_fields = self.identity_fields(candidate)
            rules = dict(zip(source_fields, target_fields))
            if self.rebuild(source, target_parents, tree=candidate_tree, signatures=rules) == candidate:
                matches.append(candidate)
        return matches[0] if len(matches) == 1 else None

    def merge_tree(self, base, head):
        result = self.run('merge-tree', '--write-tree', sha(base), sha(head), allowed=(0, 1), binary=True)
        first = result.stdout.partition(b'\n')[0]
        if not re.fullmatch(rb'[0-9a-f]{40}', first):
            raise BridgeError('git merge-tree did not return a result tree')
        if result.returncode == 1:
            return None
        return first.decode('ascii')

    def rebuild(self, source, parents, account=None, *, tree=None, maintenance_message=None, signatures=None):
        raw = self.run('cat-file', 'commit', sha(source), binary=True).stdout
        headers, separator, message = raw.partition(b'\n\n')
        if not separator:
            raise BridgeError(f'Malformed source commit {source}')
        lines = headers.splitlines()
        identities = []
        for field in (b'author', b'committer'):
            original = next((line for line in lines if line.startswith(field + b' ')), b'')
            signature, stamp, zone = original[len(field) + 1:].rsplit(b' ', 2)
            if not re.fullmatch(rb'-?[0-9]+', stamp) or not re.fullmatch(rb'[+-][0-9]{4}', zone):
                raise BridgeError(f'Malformed {field.decode()} timestamp in {source}')
            if account is not None:
                signature = f'{account["username"]} <{account["email"]}>'.encode()
            else:
                signature = (signatures or {}).get(signature, signature)
            identities.append(b' '.join((field, signature, stamp, zone)))
        new_headers = [f'tree {self.tree(source) if tree is None else sha(tree)}'.encode('ascii')]
        new_headers.extend(f'parent {sha(p)}'.encode('ascii') for p in dict.fromkeys(parents))
        new_headers.extend(identities)
        if maintenance_message is not None:
            message = maintenance_message.encode('ascii')
        else:
            new_headers.extend(line for line in lines if line.startswith(b'encoding '))
        commit = b'\n'.join(new_headers) + b'\n\n' + message
        output = self.run('hash-object', '-t', 'commit', '-w', '--stdin', binary=True, input_data=commit)
        rebuilt = sha(output.stdout.strip().decode('ascii'))
        return rebuilt

    def stage(self, remote, branch, head):
        if remote.provider != 'gitcode' or not branch.startswith('bridge/'):
            raise BridgeError('Imported commits can only be pushed to destination bridge branches')
        ref = self.branch_ref(branch)
        current = self.tip(remote, ref)
        if current == head:
            return
        if current is not None:
            raise BridgeError('The destination sync branch already points to another commit')
        self.run('push', '--quiet', f'--force-with-lease={ref}:', remote.url, f'{sha(head)}:{ref}', remote=remote)

    def publish_state(self, remote, head, expected):
        if remote.provider != 'gitcode':
            raise BridgeError('Only the destination can receive checkpoints')
        # Compare-and-swap protects the checkpoint against concurrent writers. The
        # caller builds the new state commit with the expected state as its parent.
        self.run('push', '--quiet', f'--force-with-lease={STATE_REF}:{expected or ""}', remote.url,
                 f'{sha(head)}:{STATE_REF}', remote=remote)
