import { readdir, lstat, readFile, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isSensitiveRuntimeFile } from "../../../runtimes/shared/runtime-source.js";
import { createHash } from "node:crypto";
import { expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { parse as toml } from "smol-toml";
import { codexSettings, validateCodexTables } from "./codex-config.js";
export type ResourceFile = { path: string; data: string; executable: boolean };
export function safePart(value: string) {
  if (
    !value ||
    value === "." ||
    value === ".." ||
    /[:\\/\x00-\x1f*?[\]{}!]|[ .]$/u.test(value) ||
    /^(?:\.env(?:\..*)?|\.git|\.ssh|auth\.json|credentials\.json|\.npmrc|\.aws|\.codex|\.claude|\.rsi|node_modules|__pycache__|\.venv)$/iu.test(
      value,
    )
  )
    throw new TypeError("Invalid resource path component " + value);
  return value;
}
export async function collectFiles(root: string, signal?: AbortSignal, allowEmpty = false) {
  const files: ResourceFile[] = [];
  let size = 0,
    count = 0;
  async function visit(path: string) {
    signal?.throwIfAborted();
    const file = join(root, path);
    const stat = await lstat(file);
    // Check the original name before a single-file input is renamed in the snapshot.
    if ((path || stat.isFile()) && (isSensitiveRuntimeFile(basename(file)) || isSensitiveRuntimeFile(file)))
      throw new TypeError("Remove private state from resource " + basename(file));
    if (++count > 4096 || path.split("/").length > 48) throw new TypeError("Resource tree too large");
    if (stat.isDirectory()) {
      for (const part of (await readdir(file)).sort()) {
        await visit((path ? path + "/" : "") + safePart(part));
      }
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024 || (size += stat.size) > 32 * 1024 * 1024)
      throw new TypeError("Expected regular resource files (8 MiB each, 32 MiB total)");
    const bytes = await readFile(file, { signal });
    if (bytes.length !== stat.size) throw new TypeError("Resource changed during capture");
    files.push({ path, data: bytes.toString("base64"), executable: Boolean(stat.mode & 0o111) });
  }
  await visit("");
  if (!allowEmpty && !files.length) throw new TypeError("Empty resource");
  return files;
}
export function identity(files: ResourceFile[]) {
  const hash = createHash("sha256");
  for (const file of files) hash.update(JSON.stringify(file));
  return hash.digest("hex");
}
export async function saveFile(root: string, file: Omit<ResourceFile, "data"> & { data: string | Buffer }, signal?: AbortSignal) {
  const dest = join(root, file.path);
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  await writeFile(dest, typeof file.data === "string" ? Buffer.from(file.data, "base64") : file.data, {
    flag: "wx",
    mode: file.executable ? 0o700 : 0o600,
    signal,
  });
  return dest;
}
export function parseNative(file: ResourceFile) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.data, "base64"));
  const codex = file.path === "native/config.toml";
  const config = expectRecord(codex ? toml(text) : JSON.parse(text), "nativeConfig");
  if (!Object.keys(config).length) throw new TypeError("Empty nativeConfig");
  // Native input cannot change the evaluator's service, approvals, or tool policy.
  if (codex) {
    rejectUnknown(
      config,
      [
        ...codexSettings,
        "agents", "plugins", "mcp_servers",
      ],
      "Codex nativeConfig",
    );
    validateCodexTables(config);
    for (const [key, value] of Object.entries(config)) {
      if (["agents", "plugins", "mcp_servers"].includes(key)) continue;
      if (
        key === "project_doc_fallback_filenames"
          ? !Array.isArray(value) || value.some((x) => typeof x !== "string")
          : ["model_context_window", "project_doc_max_bytes", "model_auto_compact_token_limit"].includes(key)
            ? typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0
            : typeof value !== "string"
      )
        throw new TypeError("Invalid Codex setting " + key);
    }
  }
  if (file.path === "native/settings.json") {
    rejectUnknown(
      config,
      ["language", "outputStyle", "alwaysThinkingEnabled", "effortLevel", "spinnerTipsEnabled", "includeCoAuthoredBy"],
      "Claude Code settings",
    );
    for (const [key, value] of Object.entries(config))
      if (typeof value !== (["language", "outputStyle", "effortLevel"].includes(key) ? "string" : "boolean"))
        throw new TypeError("Invalid Claude setting " + key);
  }
  function check(data: unknown) {
    if (!data || typeof data !== "object") return;
    for (const [key, v] of Object.entries(data)) {
      if (/(?:api[_-]?key|password|secret|token$|authorization|credential|^__proto__$)/iu.test(key))
        throw new TypeError("Do not put credentials in nativeConfig");
      check(v);
    }
  }
  check(config);
  return config;
}
