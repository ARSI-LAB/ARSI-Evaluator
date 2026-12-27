import { createHash } from "node:crypto";
import { readFile, readdir, lstat } from "node:fs/promises";
import { join } from "node:path";

// Keep native login material out of runtime inputs, including on installation workers.
const loginFiles = {
  codex: ["auth.json"],
  claudecode: [".credentials.json", "oauth.dpapi"],
  kimicode: ["kimi-code.json"],
  zcode: ["credentials.json", "credential-secret"],
};
const reserved = new Set(Object.values(loginFiles).flat());
export function isCredentialFile(path) {
  const part = path.split(/[\\/]/u).pop();
  if (/(?:^|[\\/])(?:\.kimi-code|kimi|kimicode)[\\/]device_id$/iu.test(path)) return true;
  return reserved.has(part.toLowerCase()) ||
    /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|[._]netrc|\.git-credentials|\.?credentials(?:\.(?:json|ini|ya?ml|toml))?|(?:[\w.-]+[-_.])?api[-_]?key(?:\.txt)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$|\.(?:pem|key|p12|pfx)$/iu.test(part);
}

export function isPrivateDirectory(part) {
  return /^(?:\.ssh|\.aws)$/iu.test(part);
}

// Only inspect documents that the adapter treats as live configuration.
// Never include a credential value or a parser excerpt in diagnostics.
export function checkNativeSettings(settings, label) {
  const seen = new Set();
  const pending = [settings];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    for (const [key, field] of Object.entries(value)) {
      if (/^(?:api[-_]?key|(?:access|refresh|auth)[-_]?token|authorization|password|client[-_]?secret)$/iu.test(key) &&
          field !== undefined && field !== null && field !== "" &&
          !(typeof field === "string" && /^(?:Bearer )?\$\{[a-z_][a-z0-9_]*\}$/iu.test(field)))
        throw new Error("Remove literal credentials from " + label);
      pending.push(field);
    }
  }
}

// Check the destination role, not arbitrary filenames inside source and Skill data.
// Adapters copying a subtree into a native home must also check its mapped path.
export function assertCandidatePath(path) {
  const first = path.split("/", 1)[0];
  if (/^(?:sessions?|conversations?|logs?|trajector(?:y|ies)|history|checkpoints?|\.cache|\.rsi|\.jiuwenswarm|\.hermes|\.dsh|\.pi|\.codex|\.claude|projects\.json|\.(?:bash|python|zsh)_history|\.?oauth(?:[-_]tokens?)?\.json)$/iu.test(first) ||
      /^(?:session|history|trajectory|trace|conversation)s?\.jsonl?$/iu.test(first) ||
      /(?:\.log(?:\.\d+)?|\.(?:db|sqlite3?)(?:-(?:wal|shm|journal))?|-(?:wal|shm)|\.lck|\.lock)$/iu.test(first) &&
      !/^(?:dependencies|poetry|uv|yarn|Pipfile|bun|pdm|pnpm|Cargo)\.lock$/u.test(first))
    throw new Error("Remove native runtime state from candidate: " + path);
}

// Coordinator and installation workers must hash exactly the same relative files.
export async function scanTree(root, name, required, expected, visitFile, validatePath) {
  const hash = createHash("sha256").update(name + "\0");
  const paths = new Set();
  let count = 0,
    bytes = 0;
  async function visit(rel) {
    const path = join(root, rel);
    const stat = await lstat(path);
    if (++count > 50000 || rel.split("/").length > 80) throw new Error("Resource tree too large");
    if (stat.isDirectory()) {
      for (const part of (await readdir(path)).sort()) {
        if ([".git", "node_modules", "__pycache__", ".venv"].includes(part)) continue;
        if (
          /[:\\\x00-\x1f]/u.test(part) ||
          isCredentialFile(join(root, rel, part)) || isPrivateDirectory(part)
        )
          throw new Error("Unexpected Harness resource " + part);
        const child = rel ? rel + "/" + part : part;
        if (!rel) assertCandidatePath(child);
        validatePath?.(child);
        await visit(child);
      }
      return;
    }
    bytes += stat.size;
    if (!stat.isFile() || stat.nlink !== 1 || bytes > 512 * 1024 * 1024 || stat.size > 64 * 1024 * 1024)
      throw new Error("Invalid Harness resource " + rel);
    const content = await readFile(path);
    if (content.length !== stat.size) throw new Error("Resource changed while reading");
    const executable = Boolean(stat.mode & 0o111);
    // Preserve data-only receipts (in particular existing Dify publications).
    // The third field is present only for executable files.
    hash.update(JSON.stringify(executable ? [rel, content.length, true] : [rel, content.length])).update(content);
    await visitFile?.(rel, content, executable);
    paths.add(rel);
  }
  if (root !== undefined) await visit("");
  if (
    paths.size &&
    !required.some((prefix) =>
      [...paths].some((p) => (prefix.endsWith("/") ? p.startsWith(prefix) : p === prefix)),
    )
  )
    throw new Error(name + " requires " + required);
  const digest = "sha256:" + hash.digest("hex");
  if (expected && digest !== expected) throw new Error("Resource digest changed");
  const result = { digest, harness: { name, versionRange: "*" } };
  if ([...paths].some(path => path.startsWith("skills/"))) result.hasSkills = true;
  return { result, paths };
}
