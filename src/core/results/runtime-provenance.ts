import { posix, win32 } from "node:path";
import type { RuntimeComponent, RuntimeProvenance } from "../contracts/component.js";
import { credentialMatcher } from "../validation/credentials.js";
import { fingerprintConfig } from "./run-manifest.js";

const secretKey = /(?:api.?key|secret|password|credential|authorization|token)/iu;

export function validateRuntimeProvenance(value: unknown, secrets: readonly string[] = []): RuntimeProvenance {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new TypeError("Invalid runtime provenance");
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 64) throw new TypeError("Invalid runtime provenance size");
  const hasCredential = credentialMatcher(secrets);
  for (const [key, item] of entries) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u.test(key) ||
      secretKey.test(key) ||
      typeof item !== "string" ||
      !item ||
      item.length > 4096 ||
      /[\u0000-\u001f\u007f]/u.test(item) ||
      posix.isAbsolute(item) ||
      win32.isAbsolute(item) ||
      hasCredential(item)
    ) {
      throw new TypeError("Invalid or credential-bearing runtime provenance");
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(item)) {
      const url = new URL(item);
      if (url.username || url.password || [...url.searchParams.keys()].some(name => secretKey.test(name)))
        throw new TypeError("Credential-bearing runtime provenance URL");
    }
  }
  return Object.fromEntries(entries) as RuntimeProvenance;
}

export async function resolveRuntimeProvenance(
  runtime: Pick<RuntimeComponent, "provenance"> | undefined,
  signal: AbortSignal,
  secrets: readonly string[] = [],
  previous?: RuntimeProvenance,
): Promise<RuntimeProvenance | undefined> {
  signal.throwIfAborted();
  if (!runtime?.provenance) return undefined;
  const result = await (previous === undefined ? runtime.provenance(signal) : runtime.provenance(signal, previous));
  signal.throwIfAborted();
  return validateRuntimeProvenance(result, secrets);
}

export function assertRuntimeProvenance(
  expected: RuntimeProvenance | undefined,
  actual: RuntimeProvenance | undefined,
): void {
  if (fingerprintConfig(expected ?? null) !== fingerprintConfig(actual ?? null)) {
    throw Object.assign(new Error("SOURCE_CHANGED: candidate or component runtime differs from the locked run"), {
      code: "SOURCE_CHANGED",
    });
  }
}

function resumeIdentity(value: RuntimeProvenance | undefined): RuntimeProvenance | undefined {
  if (value === undefined) return undefined;
  // Installation recipes and the AgentX bridge include Evaluator-owned code.
  // Keep them for runtime caches and worker checks, but allow updates between sessions.
  const { installation: _installation, bridgeDigest: _bridgeDigest,
    runtimeContent, runtimeSourceContent, runtimeRecipeContent: _recipe, ...identity } = value;
  if (runtimeSourceContent !== undefined) return { ...identity, runtimeSourceContent };
  return runtimeContent === undefined ? identity : { ...identity, runtimeContent };
}

export function assertResumeRuntimeProvenance(
  expected: RuntimeProvenance | undefined,
  actual: RuntimeProvenance | undefined,
  mode: "execute" | "results-only" = "execute",
): void {
  // Reading terminal attempts never executes the unresolved dependencies.
  // Still check the candidate, its source and the runtime selection below.
  if (mode === "execute" && expected?.runtimeReproducibility === "limited")
    throw Object.assign(new Error("SOURCE_CHANGED: cannot verify all dependencies of this runtime for resume"), { code: "SOURCE_CHANGED" });
  assertRuntimeProvenance(resumeIdentity(expected), resumeIdentity(actual));
}
