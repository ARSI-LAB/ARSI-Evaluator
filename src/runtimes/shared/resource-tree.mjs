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
    /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|[._]netrc|\.git-credentials|credentials(?:\.(?:json|ini|ya?ml|toml))?|(?:[\w.-]+[-_.])?api[-_]?key(?:\.txt)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$|\.(?:pem|key|p12|pfx)$/iu.test(part);
}

export function isPrivateDirectory(part) {
  return /^(?:\.ssh|\.aws)$/iu.test(part);
}

// Coordinator and installation workers must hash exactly the same relative files.
export async function scanTree(root, name, required, expected, visitFile) {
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
        await visit(rel ? rel + "/" + part : part);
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
