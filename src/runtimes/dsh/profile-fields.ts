import { isScalar, parseDocument, visit, isAlias } from "yaml";
import { isDeepStrictEqual } from "node:util";

const client = "@deepseek-ai/dsh-mcp-client";
type Entry = { id: string; field: string[]; value: unknown; start: number; end: number; patch: object };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function endpoint(value: unknown) {
  if (typeof value !== "string" || /[?#$\s]/u.test(value)) return false;
  const url = URL.parse(value);
  return url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}

// Accept data only. A native Cordis profile can contain executable YAML tags,
// references and unrelated plugin configuration. Never carry these into a run.
export function parseDshFields(text: string, strict = false) {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new TypeError("Invalid or tagged DSH patch");
  visit(doc, (_, node) => {
    if (isAlias(node) || (record(node) && (node.anchor || node.tag)))
      throw new TypeError("DSH patch must use plain YAML values");
  });
  const rows: unknown = doc.toJS({ maxAliasCount: 0 });
  if (!Array.isArray(rows)) throw new TypeError("Expected a DSH patch list");
  const entries: Entry[] = [];
  const names = new Set<string>();
  // A later id-targeted overlay can add headers to an otherwise public URL.
  // A duplicate registration can also make the apparent destination ambiguous.
  const referenced = new Set<unknown>();
  const unique = new Set<unknown>();
  function count(id: unknown) {
    if (unique.has(id)) referenced.add(id);
    unique.add(id);
  }
  for (const row of rows) {
    if (!record(row)) continue;
    count(row.id);
    if (Array.isArray(row.insert))
      for (const item of row.insert) {
        if (record(item)) count(item.id);
      }
  }
  function add(id: string, field: string[], patch: object) {
    const node = doc.getIn(field, true);
    if (!isScalar(node) || !node.range || names.has(id.toLowerCase()))
      throw new TypeError("Ambiguous DSH setting");
    const [start, end] = node.range;
    if (/[\r\n]/u.test(text.slice(start, end))) throw new TypeError("Multiline DSH setting");
    names.add(id.toLowerCase());
    entries.push({ id, field, value: node.value, start, end, patch });
  }
  for (const [i, row] of rows.entries()) {
    if (!record(row)) continue;
    if (row.id === "subagent" && record(row.config)) {
      const depth = row.config.maxDepth;
      if (typeof depth === "number" && Number.isSafeInteger(depth) && depth >= 0 && !Object.is(depth, -0))
        add("settings/maxDepth", [String(i), "config", "maxDepth"], {
          id: row.id,
          config: { maxDepth: depth },
        });
    }
    if (!Array.isArray(row.insert)) continue;
    for (const [j, item] of row.insert.entries()) {
      if (!record(item) || item.name !== client || !record(item.config)) continue;
      const { serverName, url, transport } = item.config;
      if (
        typeof item.id !== "string" ||
        !/^[\w-]+$/u.test(item.id) ||
        referenced.has(item.id) ||
        typeof serverName !== "string" ||
        !/^[a-zA-Z0-9][\w-]{0,63}$/u.test(serverName) ||
        Object.hasOwn(Object.prototype, serverName) ||
        transport !== "streamable-http" ||
        !endpoint(url) ||
        !isDeepStrictEqual(item, { id: item.id, name: client, config: { serverName, url, transport } })
      )
        continue;
      add("mcpServers/" + serverName, [String(i), "insert", String(j), "config", "url"], { insert: [item] });
    }
  }
  if (
    strict &&
    !isDeepStrictEqual(
      rows,
      entries.map((e) => e.patch),
    )
  )
    throw new TypeError("Expected a restricted DSH patch, one selected setting or MCP server per row");
  return entries;
}
