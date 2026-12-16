import type { JsonValue } from "../contracts/task.js";

function credentialPatterns(secrets: readonly string[]): (string | RegExp)[] {
  const patterns: (string | RegExp)[] = [];
  for (const secret of secrets) {
    if (!secret) continue;
    // Short placeholders often occur inside ordinary words like "finalText" and "linux".
    // Keep matching them as standalone values, including in headers and next to delimiters.
    if (/^[A-Za-z0-9]{1,3}$/u.test(secret)) {
      patterns.push(new RegExp(`(?<![A-Za-z0-9])${secret}(?![A-Za-z0-9])`, "gu"));
    } else {
      patterns.push(secret);
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) patterns.push(encoded);
    }
  }
  return patterns;
}

export function credentialMatcher(secrets: readonly string[]): (text: string) => boolean {
  const patterns = credentialPatterns(secrets);
  return text => patterns.some(pattern => typeof pattern === "string" ? text.includes(pattern) : text.search(pattern) >= 0);
}

export function redactCredentials(text: string, secrets: readonly string[]): string {
  for (const pattern of credentialPatterns(secrets)) text = text.replaceAll(pattern, "[redacted]");
  return text;
}

/** Inspect actual strings, including dynamic field names, before JSON escaping. */
export function protocolCredentialCheck(secrets: readonly string[]): (value: JsonValue) => void {
  const matches = credentialMatcher(secrets);
  function checkText(text: string) {
    if (matches(text)) throw new Error("Credential in protocol output");
  }
  return function check(value) {
    if (!secrets.length) return;
    if (typeof value === "string") checkText(value);
    else if (Array.isArray(value)) {
      for (const item of value) check(item);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        checkText(key);
        check(item);
      }
    }
  };
}
