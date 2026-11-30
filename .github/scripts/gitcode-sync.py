import base64
import json
import os
import re
import subprocess
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from gitcode_author_map import AuthorMapError, import_history, parse_author_map


SOURCE = "ARSI-LAB/ARSI-Evaluator"
TARGET = "Ascend/AscendAgent-Evaluator"
SOURCE_URL = f"https://github.com/{SOURCE}"
TARGET_URL = f"https://gitcode.com/{TARGET}.git"
TARGET_REF = "refs/remotes/gitcode-sync/target"
BRANCH_PREFIX = "github-sync/arsi-evaluator"
SHA = r"[0-9a-f]{40}"
BRANCH_PATTERN = re.compile(rf"{BRANCH_PREFIX}/(apply|reconcile)/({SHA})/({SHA})")
LIVE_BRANCH_PATTERN = re.compile(rf"{BRANCH_PREFIX}/pr-live/([1-9][0-9]*)")


class SyncError(RuntimeError):
    pass


class Api:
    def __init__(self, url, token):
        self.url = url
        self.token = token

    def request(self, path, method="GET", body=None, **query):
        url = f"{self.url}{path}"
        if query:
            url += f"?{urlencode(query)}"
        data = json.dumps(body).encode() if body is not None else None
        request = Request(url, data=data, method=method, headers={
            "Accept": "application/json",
            "Content-Type": "application/json",
            "User-Agent": "arsi-evaluator-gitcode-sync",
        })
        request.add_unredirected_header("Authorization", f"Bearer {self.token}")
        try:
            with urlopen(request, timeout=30) as response:
                payload = response.read()
                return json.loads(payload) if payload else None
        except HTTPError as error:
            raise SyncError(f"{method} {self.url}{path} returned HTTP {error.code}.") from None
        except (URLError, TimeoutError, ValueError) as error:
            raise SyncError(f"{method} {self.url}{path} failed ({type(error).__name__}).") from None

    def pages(self, path, **query):
        page = 1
        while True:
            result = self.request(path, page=page, per_page=100, **query)
            if not isinstance(result, list):
                raise SyncError(f"Expected a list from {path}.")
            yield from result
            if len(result) < 100:
                return
            page += 1


def git(*args, env=None, allow_no_match=False):
    result = subprocess.run(
        ["git", *args], env=env, capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=180,
    )
    if result.returncode and not (allow_no_match and result.returncode == 1):
        raise SyncError(f"git {args[0]} failed: {result.stderr.strip()}")
    return result.stdout.strip()


def tree(commit):
    return git("rev-parse", f"{commit}^{{tree}}")


def find_baseline(source, target, imported_source):
    history = git("log", "--first-parent", "--format=%H %T", source).splitlines()
    missing = git("rev-list", "--first-parent", imported_source, "--not", target).splitlines()
    target_tree = tree(target)
    if len(missing) < len(history):
        shared, shared_tree = history[len(missing)].split()
        return shared if shared_tree == target_tree else None

    # An earlier migration may have recreated the history with different SHAs.
    for entry in history:
        commit, source_tree = entry.split()
        if source_tree == target_tree:
            return commit
    return None


def sync_head(source, target, imported_source, previous_head=None):
    date = git("show", "-s", "--format=%cI", source)
    identity = {"NAME": "GitHub to GitCode Sync", "EMAIL": "gitcode-sync@users.noreply.github.com", "DATE": date}
    env = {**os.environ, **{f"GIT_{role}_{key}": value for role in ("AUTHOR", "COMMITTER")
                           for key, value in identity.items()}}
    message = f"Sync {SOURCE} at {source}\n\nGitHub-Sync-Source: {source}\nGitHub-Sync-Import: {imported_source}"
    extra_parent = []
    if previous_head and previous_head not in {target, imported_source}:
        previous_message = git("show", "-s", "--format=%P%n%B", previous_head)
        parents, _, prior_message = previous_message.partition("\n")
        if parents.split()[:2] == [target, imported_source] and prior_message == message and tree(previous_head) == tree(source):
            return previous_head
        extra_parent = ["-p", previous_head]
    return git("-c", "commit.gpgSign=false", "commit-tree", tree(source),
               "-p", target, "-p", imported_source, *extra_parent, "-m", message, env=env)


def verify_previous_import(target, imports):
    marker = git("log", "-1", "--topo-order", "--format=%P%n%B", f"--grep=^Sync {SOURCE} at ", target)
    if not marker:
        return
    parents, _, message = marker.partition("\n")
    pair = re.fullmatch(rf"Sync {re.escape(SOURCE)} at ({SHA})\n\nGitHub-Sync-Source: \1\nGitHub-Sync-Import: ({SHA})",
                        message)
    if pair and parents.split()[1:2] == [pair[2]] and imports.get(pair[1]) != pair[2]:
        raise SyncError("The author map or source history changed already imported commits. Keep their mapping stable.")


def fetch_target(branch, env):
    git("fetch", "--no-tags", "--no-write-fetch-head", TARGET_URL,
        f"+refs/heads/{branch}:{TARGET_REF}", env=env)
    return git("rev-parse", TARGET_REF)


def branch_head(ref, env):
    line = git("ls-remote", "--refs", TARGET_URL, ref, env=env)
    return line.split()[0] if line else None


def associated_pulls(github, baseline, source):
    commits = git("rev-list", "--first-parent", "--reverse", f"{baseline}..{source}").splitlines()
    pulls = {}
    for commit in commits:
        for pull in github.pages(f"/commits/{commit}/pulls"):
            if (pull.get("merged_at") and pull.get("merge_commit_sha") == commit
                    and pull["base"]["ref"] == "master"
                    and pull["base"]["repo"]["full_name"].casefold() == SOURCE.casefold()):
                pulls[pull["number"]] = pull
    return list(pulls.values())


def pull_text(operation, baseline, source, target, pulls):
    source_link = f"[{source[:12]}]({SOURCE_URL}/commit/{source})"
    if operation == "reconcile":
        return (
            f"Reconcile GitCode with GitHub at {source[:12]}",
            f"GitHub source: {source_link}\n\nGitCode base: `{target}`\n\n"
            "Review the full file diff, including deletions, before merging. "
            "Use a merge commit to preserve both histories.",
        )
    comparison = f"[GitHub changes]({SOURCE_URL}/compare/{baseline}...{source})"
    heading = f"GitHub source: {source_link} · {comparison}"
    if len(pulls) == 1:
        pull = pulls[0]
        link = f"[GitHub PR #{pull['number']}]({pull['html_url']})"
        return pull["title"], f"{link} · {heading}\n\n{pull.get('body') or ''}".rstrip()
    links = "\n".join(f"- [GitHub PR #{pull['number']}]({pull['html_url']}): {pull['title']}" for pull in pulls)
    return f"Sync GitHub master at {source[:12]}", f"{heading}\n\n{links}".rstrip()


def copy_discussion(github, gitcode, pull_path, pulls):
    if not pulls:
        return
    target_path = f"{pull_path}/comments"
    published = set()
    for comment in gitcode.pages(target_path):
        published.update(re.findall(r"^<!-- arsi-evaluator-github:[a-z]+:\d+ -->$",
                                    comment.get("body") or "", flags=re.MULTILINE))
    for pull in pulls:
        number = pull["number"]
        discussion = []
        endpoints = [("comment", f"/issues/{number}/comments"),
                     ("review", f"/pulls/{number}/reviews"),
                     ("inline", f"/pulls/{number}/comments")]
        for kind, path in endpoints:
            for comment in github.pages(path):
                if comment.get("body") and comment.get("state") != "PENDING":
                    timestamp = comment.get("submitted_at") or comment.get("created_at") or ""
                    discussion.append((timestamp, kind, comment["id"], comment))
        for _, kind, comment_id, comment in sorted(discussion):
            marker = f"<!-- arsi-evaluator-github:{kind}:{comment_id} -->"
            if marker in published:
                continue
            author = (comment.get("user") or {}).get("login", "unknown GitHub user")
            url = comment.get("html_url") or pull["html_url"]
            location = ""
            if kind == "inline":
                line = comment.get("line") or comment.get("original_line")
                location = f" · `{comment['path']}{f':{line}' if line else ''}`"
                if comment.get("in_reply_to_id"):
                    location += f" · reply to GitHub comment {comment['in_reply_to_id']}"
            quote = "\n".join(f"> {line}" for line in comment["body"].splitlines())
            body = f"[GitHub {kind} by {author}]({url}){location}\n\n{quote}\n\n{marker}"
            gitcode.request(target_path, "POST", {"body": body})
            published.add(marker)


def validate_pull_owner(pull, branch, repo_id, login):
    if (str((pull["head"].get("repo") or {}).get("id")) != repo_id
            or str((pull["base"].get("repo") or {}).get("id")) != repo_id
            or pull["base"]["ref"] != branch or pull["user"]["login"] != login):
        raise SyncError(f"Unexpected owner or repository on GitCode PR #{pull['number']}.")


def open_sync_pull(gitcode, pulls_path, branch, repo_id, login):
    matches = []
    for pull in gitcode.pages(pulls_path, state="open", base=branch):
        head = pull.get("head") or {}
        if not BRANCH_PATTERN.fullmatch(head.get("ref") or ""):
            continue
        validate_pull_owner(pull, branch, repo_id, login)
        matches.append(pull)
    if len(matches) > 1:
        raise SyncError("Multiple open sync PRs exist. Review the GitCode PR list before retrying.")
    return matches[0] if matches else None


def live_sync_pulls(gitcode, pulls_path, branch, repo_id, login):
    mirrors = {}
    for pull in gitcode.pages(pulls_path, state="all", base=branch):
        match = LIVE_BRANCH_PATTERN.fullmatch((pull.get("head") or {}).get("ref") or "")
        if not match:
            continue
        number = int(match[1])
        marker = f"<!-- arsi-evaluator-github-pr:{number} -->"
        if marker not in (pull.get("body") or "").splitlines():
            continue
        validation_head = pull.get("head") or {}
        if pull.get("state") == "merged" and not validation_head.get("repo"):
            continue
        validate_pull_owner(pull, branch, repo_id, login)
        if number in mirrors:
            raise SyncError(f"Multiple GitCode mirrors for GitHub PR #{number}.")
        mirrors[number] = pull
    return mirrors


def next_sync(github, mirrors, baseline, source):
    if not mirrors:
        return source, None
    commits = git("rev-list", "--first-parent", "--reverse", f"{baseline}..{source}").splitlines()
    linked_merges = {}
    for number, mirror in mirrors.items():
        if mirror.get("state") == "merged":
            continue
        original = github.request(f"/pulls/{number}")
        if original.get("merged_at") and original["base"]["ref"] == "master":
            linked_merges[original["merge_commit_sha"]] = (number, mirror)
    for index, commit in enumerate(commits):
        if commit in linked_merges:
            return (commits[index - 1], None) if index else (commit, linked_merges[commit])
    return source, None


def mirror_open_state(github, gitcode, repo_id, login, number):
    pulls_path = f"/repos/{TARGET}/pulls"
    mirrors = live_sync_pulls(gitcode, pulls_path, "master", repo_id, login)
    mirror = mirrors.get(number)
    if mirror is None:
        print(f"GitHub PR #{number} has no registered GitCode mirror.")
        return
    original = github.request(f"/pulls/{number}")
    if original.get("merged_at"):
        return
    if mirror["state"] == "merged" or original["base"]["ref"] != "master":
        raise SyncError(f"Cannot follow the state of GitHub PR #{number} on its GitCode mirror.")
    set_live_state(gitcode, f"{pulls_path}/{mirror['number']}", mirror, original["state"], original)


def set_live_state(gitcode, path, mirror, state, original):
    updates = {}
    if mirror["state"] != state:
        updates["state"] = state
    if state == "open" and mirror.get("draft") != bool(original.get("draft")):
        updates.update(title=original["title"], draft=bool(original.get("draft")))
    if updates:
        gitcode.request(path, "PATCH", updates)
        mirror = gitcode.request(path)
        if mirror["state"] != state or ("draft" in updates and mirror.get("draft") != updates["draft"]):
            raise SyncError(f"GitCode PR #{mirror['number']} did not reach the requested state.")
    return mirror


def sync(github, gitcode, repo_id, login, branch, operation, expected_target, env, imports, source_baseline=None):
    pulls_path = f"/repos/{TARGET}/pulls"
    source = git("rev-parse", "HEAD")
    if operation == "reconcile" and source_baseline:
        if source_baseline not in git("rev-list", "--first-parent", source).splitlines():
            raise SyncError("source_baseline_sha must be a full SHA in GitHub master first-parent history.")
        source = source_baseline
    target = fetch_target(branch, env)
    print(f"GitHub master: {source}\nGitCode {branch}: {target}", flush=True)
    pending = open_sync_pull(gitcode, pulls_path, branch, repo_id, login)
    verify_previous_import(target, imports)
    baseline = find_baseline(source, target, imports[source])
    if pending:
        print(f"Open sync PR: {pending['html_url']}", flush=True)
    if tree(source) == tree(target):
        print("CURRENT: GitHub and GitCode have identical file trees.")
        return

    print(git("diff", "--stat", "--stat-count=20", target, source), flush=True)
    if operation == "check":
        if baseline:
            print(f"READY: GitCode matches GitHub baseline {baseline}.")
        else:
            print("BASELINE MISMATCH: review the differences before reconciling.")
        return
    if operation == "reconcile" and expected_target != target:
        raise SyncError("Reconcile requires expected_target_sha to equal the GitCode SHA printed by check.")

    if pending:
        operation_in_pr, base_in_pr, source_in_pr = BRANCH_PATTERN.fullmatch(pending["head"]["ref"]).groups()
        if base_in_pr != target:
            raise SyncError("GitCode changed after the open sync PR was created. Review that PR before retrying.")
        if operation_in_pr == "reconcile":
            print("Merge the reconciliation PR in GitCode after reviewing its full diff.")
            return
        if operation == "reconcile":
            raise SyncError("An apply PR is already open. Resolve it before reconciling.")
        if source_in_pr not in git("rev-list", "--first-parent", source).splitlines():
            raise SyncError("The pending sync commit is no longer on the GitHub master first-parent history.")
        source = source_in_pr

    if operation == "apply" and not baseline:
        raise SyncError("GitCode differs from the known GitHub baseline. Run check and review a reconciliation PR.")

    linked = None
    if operation == "apply" and not pending:
        mirrors = live_sync_pulls(gitcode, pulls_path, branch, repo_id, login)
        source, linked = next_sync(github, mirrors, baseline, source)
    imported_source = imports[source]
    head_branch = f"{BRANCH_PREFIX}/{operation}/{target}/{source}"
    if linked:
        _, pending = linked
        head_branch = pending["head"]["ref"]
    head_ref = f"refs/heads/{head_branch}"
    pulls = associated_pulls(github, baseline, source) if operation == "apply" else []
    remote_head = branch_head(head_ref, env)
    if linked and (not remote_head or pending["head"]["sha"] != remote_head or [p["number"] for p in pulls] != [linked[0]]):
        raise SyncError("The linked GitCode PR does not match its source PR or sync branch.")
    if linked:
        git("fetch", "--no-tags", "--no-write-fetch-head", TARGET_URL, head_ref, env=env)
    head = sync_head(source, target, imported_source, remote_head if linked else None)
    if remote_head and remote_head != head:
        if not linked:
            raise SyncError(f"GitCode sync branch {head_branch} was modified.")
        if fetch_target(branch, env) != target:
            raise SyncError("GitCode changed before the linked PR could be updated.")
        git("push", f"--force-with-lease={head_ref}:{remote_head}", TARGET_URL, f"{head}:{head_ref}", env=env)
    if pending and not linked and (pending["head"]["sha"] != head or remote_head != head):
        raise SyncError("The open sync PR head does not match the expected Git commit.")

    if not pending:
        if fetch_target(branch, env) != target:
            raise SyncError("GitCode changed before the sync PR was opened. Run check again.")
        if not remote_head:
            git("push", f"--force-with-lease={head_ref}:", TARGET_URL, f"{head}:{head_ref}", env=env)
        title, body = pull_text(operation, baseline, source, target, pulls)
        created = gitcode.request(pulls_path, "POST", {
            "head": head_branch, "base": branch, "title": title, "body": body,
            "prune_source_branch": True, "squash": False,
        })
        pending = gitcode.request(f"{pulls_path}/{created['number']}")
        print(f"Opened GitCode PR: {pending['html_url']}", flush=True)
    if operation == "reconcile":
        print("Merge the reconciliation PR in GitCode after reviewing its full diff.")
        return

    pull_path = f"{pulls_path}/{pending['number']}"
    if linked:
        pending = gitcode.request(pull_path)
        validate_pull_owner(pending, branch, repo_id, login)
        if pending["head"]["ref"] != head_branch or pending["head"]["sha"] != head:
            raise SyncError("GitCode has not confirmed the updated linked PR head. Retry apply.")
        original = {**pulls[0], "draft": False}
        pending = set_live_state(gitcode, pull_path, pending, "open", original)
    copy_discussion(github, gitcode, pull_path, pulls)
    if fetch_target(branch, env) != target or branch_head(head_ref, env) != head:
        raise SyncError("GitCode branches changed before merge. Review the open PR.")
    try:
        merged = gitcode.request(f"{pull_path}/merge", "PUT", {"merge_method": "merge", "squash": False})
    except SyncError as error:
        raise SyncError(f"{error} Review GitCode PR {pending['html_url']} and retry apply after its rules are met.") from None
    if not merged or not merged.get("merged"):
        raise SyncError(f"GitCode did not confirm the merge. Review {pending['html_url']} and retry apply.")
    target = fetch_target(branch, env)
    if tree(target) != tree(source) or git("merge-base", target, imported_source, allow_no_match=True) != imported_source:
        raise SyncError("GitCode did not preserve the source commit and file tree after merging. Review the GitCode branch.")
    print(f"VERIFIED: GitCode {branch} contains imported {imported_source} for GitHub {source} and its exact file tree.")
    return source != git("rev-parse", "HEAD")


def main():
    operation = os.environ.get("GITCODE_SYNC_OPERATION", "check")
    if operation not in {"check", "apply", "reconcile", "pr-state"}:
        raise SyncError(f"Unknown sync operation: {operation}")
    token = os.environ.get("GITCODE_ROBOT_TOKEN")
    if not token:
        raise SyncError("Set GITCODE_ROBOT_TOKEN in the GitHub gitcode-sync environment.")
    github = Api(f"https://api.github.com/repos/{SOURCE}", os.environ.get("GITHUB_TOKEN", ""))
    gitcode = Api("https://api.gitcode.com/api/v5", token)
    login = gitcode.request("/user")["login"]
    repo_id = str(gitcode.request(f"/repos/{TARGET}")["id"])
    if operation == "pr-state":
        number = os.environ.get("GITCODE_SYNC_PR_NUMBER", "")
        if not re.fullmatch(r"[1-9][0-9]*", number):
            raise SyncError("A GitHub PR number is required for pr-state.")
        mirror_open_state(github, gitcode, repo_id, login, int(number))
        return
    basic = base64.b64encode(f"{login}:{token}".encode()).decode()
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::add-mask::{basic}", flush=True)
    env = {**os.environ, "GIT_CONFIG_COUNT": "1", "GIT_TERMINAL_PROMPT": "0",
           "GIT_CONFIG_KEY_0": "http.https://gitcode.com/.extraHeader",
           "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}
    expected_target = os.environ.get("GITCODE_EXPECTED_TARGET_SHA")
    source_baseline = os.environ.get("GITCODE_SYNC_SOURCE_BASELINE")
    mapping = parse_author_map(os.environ.get("GITCODE_AUTHOR_MAP_JSON") or "[]")
    imports = import_history(git("rev-parse", "HEAD"), mapping)
    while sync(github, gitcode, repo_id, login, "master", operation, expected_target, env, imports, source_baseline):
        print("The pending PR completed. Syncing remaining GitHub commits.", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (SyncError, AuthorMapError, KeyError, subprocess.TimeoutExpired) as error:
        print(f"GitCode sync stopped: {error}", file=sys.stderr)
        sys.exit(1)
