const reference = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;
const credential = /^(?:api[_-]?key|(?:claude_code_)?oauth[_-]?token|refresh[_-]?token|access[_-]?token|anthropic_auth_token|hf[_-]?token|token|password|(?:client[_-]?)?secret|authorization)$|_API_KEY$/iu;
const queryCredential = /^(?:api[_-]?key|key|token|password|access[_-]?token|auth[_-]?token|subscription[_-]?key|sig|signature|client_secret)$/iu;

export function isCredentialName(name: string): boolean {
  return credential.test(name);
}

export function isCredentialReference(value: unknown): value is string {
  return typeof value === "string" && reference.test(value);
}

/** Check both literal templates and resolved URLs. Never put the URL into an error. */
export function checkCredentialUrl(value: string, field = "evaluation settings"): void {
  if (!value.includes("?") && !value.includes("@")) return;
  const parsed = URL.parse(value);
  if (parsed?.username || parsed?.password ||
      /^https?:\/\/[^/\s]*@/iu.test(value) ||
      [...(parsed?.searchParams ?? new URLSearchParams(value.split("?")[1])).keys()]
        .some(key => queryCredential.test(key))) {
    throw new TypeError("Use a credential-free URL in " + field);
  }
}

/** Admission for replayable configuration. No environment access, downloads or runtime setup. */
export function collectCredentialReferences(value: unknown): Set<string> {
  const names = new Set<string>();
  const visited = new WeakSet<object>();
  function visit(node: unknown): void {
    if (!node || typeof node !== "object" || visited.has(node)) return;
    visited.add(node);
    for (const [key, entry] of Object.entries(node)) {
      if (isCredentialName(key)) {
        if (!isCredentialReference(entry)) throw new TypeError(key + " must be an environment reference");
        names.add(entry.slice(2, -1));
      } else if (typeof entry === "string") {
        checkCredentialUrl(entry);
      } else visit(entry);
    }
  }
  visit(value);
  return names;
}
