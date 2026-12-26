import { createHash } from "node:crypto";
import { redactDiagnostic } from "../../../core/errors/diagnostics.js";

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function sanitize(value: string, prompt: boolean): string {
  return redactDiagnostic(value)
    .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[baprs])[-_][\w-]{6,}/giu, "[redacted]")
    .replace(/\b(authorization|secret|token|passwd|private[_-]?key)["']?\s*[:=]\s*["']?[^\s"',;]+/giu, "$1=[redacted]")
    .replace(/(?:\b[a-z]:[\\/]|\\\\)[^\r\n"'<>|]+/giu, "[path]")
    .replace(/(?<![\w:/<])\/(?!\/)[^\s"',;)\]}>\x60]+/gu, path => {
      // A public task may name its source file. Never relax the general log policy,
      // or accept traversal, hidden files, arbitrary subdirectories or credentials.
      if (prompt && /^\/app\/[a-z0-9][a-z0-9_-]{0,79}\.(?:py|js|ts|html|css|go|rs|c|cpp|java|sh)\.?$/iu.test(path)
        && !/(?:secret|password|passwd|token|auth|key|credential|test|private|hidden)/iu.test(path)) return path;
      return "[path]";
    });
}

export function publicText(value: string): string {
  return sanitize(value, false);
}

/** Only for prompts explicitly disclosed by the benchmark, never for tool output. */
export function publicPrompt(value: string): string {
  return sanitize(value.replace(/^\s*<!--\s*harbor-canary\s+GUID\s+[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\s*-->\s*/iu, ""), true);
}

export function localId(value: unknown): value is string {
  return typeof value === "string" && /^[\p{L}\p{N}_@][\p{L}\p{N}._@:+-]{0,159}$/u.test(value)
    && publicText(value) === value && !/^(?:__proto__|constructor|prototype)$/u.test(value);
}

export function allowedKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

export function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function fieldName(value: unknown): value is string {
  return localId(value) && !/(?:password|auth|key|secret|token|url|answer|reference|hidden|testcase|verification|environment|path|mcp)/iu.test(value);
}

export function clip(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  return Buffer.from(text.slice(0, maxBytes)).subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/u, "");
}
