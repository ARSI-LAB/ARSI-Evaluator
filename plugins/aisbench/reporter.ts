export function escaped(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\`*_\[\]()|~#]/gu, "\\$&").replace(/[\r\n\u2028\u2029]+/gu, " ");
}
