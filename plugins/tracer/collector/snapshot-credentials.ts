export const MASK = "[redacted]";

// Match a whole field or a provider-prefixed suffix, without swallowing usage
// counters such as input_tokens, totalTokens or cachedTokens.
const credential = /(?:api|access|private|secret|session)[ _-]?key(?:[ _-]?id)?|(?:access|auth|refresh|session|id|bearer)?[ _-]?token|(?:client[ _-]?)?secret|password|passwd|passphrase|auth(?:orization)?(?:[ _-]?header)?|cookie|credentials?/iu;
const field = new RegExp("(?:^|[ _.-])(?:" + credential.source + ")$", "iu");
export function credentialField(key: string): boolean {
  const name = key.trim().replace(/([a-z0-9])([A-Z])/gu, "$1_$2");
  return field.test(name) || /api[ _-]?key$/iu.test(name);
}

// Match credentials in JSON, shell assignments and command flags. A flag may
// have a provider prefix. Whitespace alone in prose like "token count" is safe.
const name = "(?:" + credential.source + ")";
const assigned = String.raw`${name}(?:\\?["'])?[ \t]*[:=](?!=)[ \t]*`;
const flag = String.raw`--(?:[a-z0-9]+[-_]){0,4}${name}[ \t]+`;
const userInfo = /(?:-u|--user)(?:[ \t]+|=)(?=["']?[^\s"':]+:)/u;
const quoted = /\\"[^"\r\n]*\\"|\\'[^'\r\n]*\\'|"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|(?=[\r\n]|$))|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|(?=[\r\n]|$))/u;
const unquoted = /(?:(?:Bearer|Basic|Token)[ \t]+)?[^\s"'&,;<>]+/u;
const assignment = new RegExp(
  String.raw`((?<![a-z0-9])(?:${assigned}|${flag}|${userInfo.source}))(${quoted.source}|${unquoted.source})`, "giu");

export function snapshotRedactor(secrets: readonly (string | undefined)[]) {
  const known = new Set<string | RegExp>();
  for (const raw of secrets) {
    const value = raw?.trim();
    if (!value) continue;
    if (/^[a-z0-9]{1,3}$/iu.test(value)) known.add(new RegExp("(?<![a-zA-Z0-9])" + value + "(?![a-zA-Z0-9])", "gu"));
    else {
      known.add(value);
      known.add(encodeURIComponent(value));
    }
  }
  return (input: string): string => {
    let text = input;
    for (const pattern of known) text = text.replaceAll(pattern, MASK);
    return text
      .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gu, MASK)
      .replace(/(\b(?:authorization|(?:set-)?cookie)[ \t]*:[ \t]*)(?:Digest[ \t]+[^\r\n]+|[^\s"'][^\r\n"']*)/giu, "$1" + MASK)
      .replace(/(\b[a-z][\w+.-]*:\/\/)[^/\s"'<>@]+@/giu, "$1" + MASK + "@")
      .replace(/([?&](?:key|sig|signature|x-amz-signature)=)[^&#\s"'<>]+/giu, "$1" + MASK)
      .replace(assignment, (match: string, prefix: string, value: string) => {
        // A lexer token can be a single punctuation mark in source code.
        if (/^token\b/iu.test(prefix) && /^["'][^\w\s]["']$/u.test(value)) return match;
        const quote = /^(\\?["'])/u.exec(value)?.[1] ?? "";
        return prefix + quote + MASK + quote;
      })
      .replace(/\bBearer[ \t]+[^\s"',;<>]+/giu, "Bearer " + MASK)
      .replace(/\b(?:sk|pk|gh[pousr]|github_pat|xox[baprs]|glpat|hf)[-_][\w-]{6,}/giu, MASK)
      .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gu, MASK);
  };
}
