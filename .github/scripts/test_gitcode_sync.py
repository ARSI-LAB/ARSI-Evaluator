import contextlib
import importlib.util
import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("gitcode_sync", Path(__file__).with_name("gitcode-sync.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class SyncTests(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.source = Path(tmp, "source")
        self.target = Path(tmp, "target.git")
        original_cwd = Path.cwd()
        self.addCleanup(os.chdir, original_cwd)
        bridge.git("init", "-q", "-b", "master", str(self.source))
        bridge.git("init", "-q", "--bare", "-b", "master", str(self.target))
        os.chdir(self.source)
        bridge.git("config", "user.name", "Test")
        bridge.git("config", "user.email", "test@example.com")
        bridge.git("config", "commit.gpgSign", "false")
        self.enterContext(patch.object(bridge, "TARGET_URL", str(self.target)))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.api = FakeGitCode()
        self.mapping = {}

    def commit(self, content):
        Path("file.txt").write_text(content, encoding="utf-8")
        bridge.git("add", "file.txt")
        bridge.git("commit", "-qm", content)
        return bridge.git("rev-parse", "HEAD")

    def run_sync(self, operation, expected_target=None):
        imports = bridge.import_history(bridge.git("rev-parse", "HEAD"), self.mapping)
        while bridge.sync(self.api, self.api, "1", "robot", "master", operation, expected_target, None, imports):
            continue

    def test_unrelated_target_requires_a_reviewed_reconciliation(self):
        source = self.commit("GitHub")
        bridge.git("switch", "--orphan", "gitcode-master")
        target = self.commit("GitCode")
        bridge.git("push", str(self.target), "HEAD:refs/heads/master")
        bridge.git("switch", "master")

        self.run_sync("check")
        with self.assertRaisesRegex(bridge.SyncError, "known GitHub baseline"):
            self.run_sync("apply")
        with self.assertRaisesRegex(bridge.SyncError, "expected_target_sha"):
            self.run_sync("reconcile", source)
        self.assertEqual(self.api.pulls, [])

        self.run_sync("reconcile", target)
        self.run_sync("apply")
        self.assertEqual(len(self.api.pulls), 1)
        self.assertEqual(self.api.merges, 0)
        head = self.api.pulls[0]["head"]["sha"]
        self.assertEqual(bridge.git("rev-list", "-1", "--parents", head).split(), [head, target, source])
        self.assertEqual(bridge.tree(head), bridge.tree(source))
        self.assertEqual(bridge.fetch_target("master", None), target)

    def test_apply_resumes_open_pr_and_catches_up_after_gate_clears(self):
        baseline = self.commit("baseline")
        bridge.git("push", str(self.target), "HEAD:refs/heads/master")
        first_source = self.commit("first")
        self.api.block_merge = True
        with self.assertRaisesRegex(bridge.SyncError, "Review GitCode PR"):
            self.run_sync("apply")
        self.assertEqual(len(self.api.pulls), 1)
        self.assertEqual(bridge.fetch_target("master", None), baseline)
        pending_head = self.api.pulls[0]["head"]["sha"]
        self.assertEqual(bridge.git("rev-parse", f"{pending_head}^2"), first_source)

        latest = self.commit("second")
        self.api.block_merge = False
        self.run_sync("apply")
        self.run_sync("apply")
        self.assertEqual(len(self.api.pulls), 2)
        self.assertEqual(self.api.merges, 2)
        target = bridge.fetch_target("master", None)
        self.assertEqual(bridge.tree(target), bridge.tree(latest))
        self.assertEqual(bridge.git("merge-base", target, latest), latest)

    def test_apply_rewrites_selected_author_and_rebuilds_descendant_history(self):
        baseline = self.commit("baseline")
        bridge.git("push", str(self.target), "HEAD:refs/heads/master")
        original = self.commit("selected")
        source = self.commit("unchanged author")
        self.mapping = bridge.parse_author_map(f'''[
          {{"source_email":"test@example.com", "target_name":"新作者", "target_email":"mapped@example.com",
            "commits":["{original}"]}}
        ]''')

        self.run_sync("apply")
        head = self.api.pulls[0]["head"]["sha"]
        imported = bridge.git("rev-parse", f"{head}^2")
        mapped = bridge.git("rev-parse", f"{imported}^1")
        self.assertNotEqual(imported, source)
        self.assertEqual(bridge.git("show", "-s", "--format=%an%n%ae%n%ce", mapped),
                         "新作者\nmapped@example.com\ntest@example.com")
        self.assertEqual(bridge.git("show", "-s", "--format=%aI%n%cI%n%B", mapped),
                         bridge.git("show", "-s", "--format=%aI%n%cI%n%B", original))
        self.assertEqual(bridge.git("show", "-s", "--format=%ae", imported), "test@example.com")
        self.assertEqual(bridge.tree(imported), bridge.tree(source))
        self.assertEqual(bridge.git("rev-parse", f"{mapped}^1"), baseline)
        self.assertEqual(bridge.git("merge-base", bridge.fetch_target("master", None), original), baseline)
        self.run_sync("apply")
        self.assertEqual(self.api.merges, 1)

        self.mapping = {}
        with self.assertRaisesRegex(bridge.SyncError, "changed already imported commits"):
            self.run_sync("check")

    def test_discussion_uses_source_attribution_and_deduplicates_on_retry(self):
        github = DiscussionApi({
            "/issues/12/comments": [{"id": 1, "user": {"login": "author"}, "body": "General comment"}],
            "/pulls/12/reviews": [{"id": 2, "body": "Pending review", "state": "PENDING"}],
            "/pulls/12/comments": [{"id": 3, "body": "Inline reply", "path": "file.txt", "line": 7,
                                    "in_reply_to_id": 1}],
        })
        gitcode = DiscussionApi({})
        pulls = [{"number": 12, "html_url": "https://github.com/example/project/pull/12"}]
        for _ in range(2):
            bridge.copy_discussion(github, gitcode, "/sync/pull/1", pulls)
        comments = gitcode.comments["/sync/pull/1/comments"]
        self.assertEqual(len(comments), 2)
        self.assertIn("GitHub comment by author", comments[0]["body"])
        self.assertIn("`file.txt:7` · reply to GitHub comment 1", comments[1]["body"])


class DiscussionApi:
    def __init__(self, comments):
        self.comments = comments

    def pages(self, path):
        yield from self.comments.get(path, [])

    def request(self, path, method, body):
        self.comments.setdefault(path, []).append(body)


class FakeGitCode:
    def __init__(self):
        self.pulls = []
        self.merges = 0
        self.block_merge = False

    def pages(self, path, **query):
        if path == f"/repos/{bridge.TARGET}/pulls":
            yield from (pull for pull in self.pulls if pull["open"])

    def request(self, path, method="GET", body=None):
        if method == "GET":
            return self.pulls[int(path.split("/")[-1]) - 1]
        if method == "POST":
            number = len(self.pulls) + 1
            head = bridge.branch_head(f"refs/heads/{body['head']}", None)
            pull = {
                "number": number,
                "html_url": f"https://gitcode.example/pull/{number}",
                "head": {"ref": body["head"], "sha": head, "repo": {"id": 1}},
                "base": {"ref": body["base"], "repo": {"id": 1}},
                "user": {"login": "robot"},
                "open": True,
            }
            self.pulls.append(pull)
            return {"number": number}
        if self.block_merge:
            raise bridge.SyncError("HTTP 405")
        pull = self.pulls[int(path.split("/")[-2]) - 1]
        sha = pull["head"]["sha"]
        target = bridge.fetch_target("master", None)
        merge = bridge.git("commit-tree", bridge.tree(sha), "-p", target, "-p", sha, "-m", "Merge PR")
        bridge.git("push", bridge.TARGET_URL, f"{merge}:refs/heads/master")
        pull["open"] = False
        self.merges += 1
        return {"merged": True}


if __name__ == "__main__":
    unittest.main()
