import io
import json
import re
import subprocess


COMMIT_SHA = re.compile(r"[0-9a-f]{40}")
AUTHOR = re.compile(rb"author (.*) <([^<>]*)> ([0-9]+ [+-][0-9]{4})")


class AuthorMapError(ValueError):
    pass


def parse_author_map(raw):
    try:
        rules = json.loads(raw)
    except ValueError:
        raise AuthorMapError("GITCODE_AUTHOR_MAP_JSON must contain valid JSON.") from None
    if not isinstance(rules, list):
        raise AuthorMapError("GITCODE_AUTHOR_MAP_JSON must be an array of author rules.")

    mapping = {}
    required = {"source_email", "target_name", "target_email"}
    for index, rule in enumerate(rules, 1):
        if not isinstance(rule, dict) or not required <= rule.keys() or rule.keys() - required - {"commits"}:
            raise AuthorMapError(f"Author rule {index} requires source_email, target_name and target_email.")
        for field in required:
            value = rule[field]
            if (not isinstance(value, str) or not value or value != value.strip()
                    or re.search(r"[<>\x00-\x1f\x7f]", value)):
                raise AuthorMapError(f"Invalid {field} in author rule {index}.")
            if field.endswith("_email") and not re.fullmatch(r"[^\s@]+@[^\s@]+", value):
                raise AuthorMapError(f"Invalid {field} in author rule {index}.")
        commits = rule.get("commits", [None])
        if "commits" in rule and (not isinstance(commits, list) or not commits or any(
                not isinstance(sha, str) or not COMMIT_SHA.fullmatch(sha) for sha in commits)):
            raise AuthorMapError(f"Author rule {index} commits must contain full GitHub commit SHAs.")
        for sha in commits:
            key = (rule["source_email"].casefold(), sha)
            if key in mapping:
                raise AuthorMapError(f"Duplicate author mapping in rule {index}.")
            mapping[key] = (rule["target_name"], rule["target_email"])
    return mapping


def git_bytes(*args, data=None):
    result = subprocess.run(["git", *args], input=data, capture_output=True, timeout=180)
    if result.returncode:
        raise AuthorMapError(f"git {args[0]} failed while preparing the author mapping.")
    return result.stdout


def import_history(source, mapping):
    commits = git_bytes("rev-list", "--topo-order", "--reverse", source).decode("ascii").splitlines()
    if not mapping:
        return {commit: commit for commit in commits}

    requests = ("\n".join(commits) + "\n").encode("ascii")
    objects = io.BytesIO(git_bytes("cat-file", "--batch", data=requests))
    imported = {}
    matched = 0
    for commit in commits:
        object_id, kind, size = objects.readline().split()
        if object_id.decode("ascii") != commit or kind != b"commit":
            raise AuthorMapError(f"Expected a Git commit object for {commit}.")
        raw = objects.read(int(size))
        if objects.read(1) != b"\n":
            raise AuthorMapError(f"Incomplete Git commit object for {commit}.")
        updated, changed_author = rewrite_commit(raw, commit, imported, mapping)
        imported[commit] = (git_bytes("hash-object", "-t", "commit", "-w", "--stdin", data=updated)
                            .decode("ascii").strip() if updated else commit)
        matched += changed_author
    print(f"Author mapping changed {matched} of {len(commits)} GitHub commits.", flush=True)
    return imported


def rewrite_commit(raw, commit, imported, mapping):
    headers, _, body = raw.partition(b"\n\n")
    fields = re.split(rb"\n(?! )", headers)
    encoding = next((field[9:].decode("ascii") for field in fields if field.startswith(b"encoding ")), "utf-8")
    updated = []
    changed_author = False
    for field in fields:
        if field.startswith(b"parent "):
            field = b"parent " + imported[field[7:].decode("ascii")].encode("ascii")
        elif field.startswith(b"author "):
            author = AUTHOR.fullmatch(field)
            if not author:
                raise AuthorMapError(f"Cannot read the author header for GitHub commit {commit}.")
            old_name, old_email, date = author.groups()
            email = old_email.decode(encoding, errors="replace").casefold()
            identity = mapping.get((email, commit), mapping.get((email, None)))
            if identity:
                try:
                    new_name, new_email = (part.encode(encoding) for part in identity)
                except (LookupError, UnicodeError):
                    raise AuthorMapError(f"Cannot encode the mapped author for GitHub commit {commit}.") from None
                changed_author = (new_name, new_email) != (old_name, old_email)
                field = b"author " + new_name + b" <" + new_email + b"> " + date
        updated.append(field)
    if updated == fields:
        return None, False

    # Signatures and signed merge tags refer to the original commit or its old parents.
    updated = [field for field in updated if not field.startswith((b"gpgsig ", b"gpgsig-sha256 ", b"mergetag "))]
    updated.append(b"github-original-commit " + commit.encode("ascii"))
    return b"\n".join(updated) + b"\n\n" + body, changed_author
