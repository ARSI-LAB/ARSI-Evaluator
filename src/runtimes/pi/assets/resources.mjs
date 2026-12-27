import { checkNativeSettings, scanTree } from "../../shared/resource-tree.mjs";
import { posix } from "node:path";
import ignore from "ignore";

export function parsePiDocument(content, label) {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Never include JSON excerpts (which may contain credentials) in diagnostics.
  }
  throw new TypeError("Expected a JSON object in " + label);
}

// File-backed servers are user inputs. Task-provided URLs have a separate policy.
export function parsePiResourceServer(file, content) {
  const data = parsePiDocument(content, "Pi MCP resource");
  const { name, transport, url } = data;
  const parsed = typeof url === "string" && URL.parse(url);
  if (Object.keys(data).some(key => !["name", "transport", "url"].includes(key)) ||
      typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(name) ||
      file !== name + ".json" || !["http", "sse"].includes(transport) ||
      !parsed || !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username || parsed.password || parsed.search || parsed.hash || url.includes("$"))
    throw new TypeError("Invalid Pi MCP resource");
  return { name, transport, url };
}

export function parsePiDependencies(content) {
  const { python } = parsePiDocument(content, "dependencies.lock");
  if (python === undefined) return [];
  if (!python || typeof python !== "object" || Array.isArray(python))
    throw new TypeError("dependencies.lock python must be an object");
  if (python.packages === undefined) return [];
  if (!Array.isArray(python.packages)) throw new TypeError("dependencies.lock python.packages must be an array");
  return python.packages.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        ["module", "package", "pin", "kind"].some(field => typeof item[field] !== "string"))
      throw new TypeError("dependencies.lock python.packages entries need module, package, pin and kind");
    return { module: item.module, package: item.package, pin: item.pin,
      kind: item.kind, platformLocked: item.requires !== undefined };
  });
}

// Work from scanned bytes. The native loader silently discards malformed Markdown;
// inventory consumers must be able to reject those inputs before publication.
function skillDiscovery(paths, rules) {
  const children = new Map();
  for (const file of paths) {
    for (let child = file; child !== "."; child = posix.dirname(child)) {
      const parent = posix.dirname(child);
      if (!children.has(parent)) children.set(parent, new Set());
      if (children.get(parent).has(child)) break;
      children.get(parent).add(child);
    }
  }
  const cache = new Map();
  return entry => {
    if (paths.has(entry)) return entry.endsWith(".md") ? [entry] : [];
    if (cache.has(entry)) return cache.get(entry);
    const matcher = ignore();
    const found = [];
    function visit(dir) {
      const prefix = dir === entry ? "" : posix.relative(entry, dir) + "/";
      for (const name of [".gitignore", ".ignore", ".fdignore"]) {
        const lines = rules.get(dir + "/" + name);
        if (!lines) continue;
        for (const line of lines) {
          if (!line.trim() || line.trim().startsWith("#")) continue;
          const negate = line.startsWith("!");
          const pattern = line.replace(/^!|^\\(?=!)/u, "").replace(/^\//u, "");
          if (pattern) matcher.add((negate ? "!" : "") + prefix + pattern);
        }
      }
      const marker = dir + "/SKILL.md";
      if (paths.has(marker) && !matcher.ignores(prefix + "SKILL.md")) {
        found.push(marker);
        return;
      }
      for (const path of children.get(dir) ?? []) {
        const name = posix.basename(path);
        if (name.startsWith(".") || name === "node_modules") continue;
        const file = paths.has(path);
        if (matcher.ignores(prefix + name + (file ? "" : "/"))) continue;
        if (!file) visit(path);
        else if (dir === entry && name.endsWith(".md")) found.push(path);
      }
    }
    visit(entry);
    cache.set(entry, found);
    return found;
  };
}

export async function inspectPiInventory(root, expected, visitFile) {
  const packages = new Map();
  const rules = new Map();
  const servers = new Set();
  const { result, paths } = await scanTree(root, "pi",
    ["mcp/", "extensions/", "skills/", "settings.json", "AGENTS.md", "agent/instructions.md"], expected,
    async (path, content, executable) => {
      if ([".gitignore", ".ignore", ".fdignore"].includes(posix.basename(path)))
        rules.set(path, content.toString("utf8").split(/\r?\n/u));
      if (path === "dependencies.lock") parsePiDependencies(content);
      if (path.startsWith("mcp/")) {
        const key = parsePiResourceServer(path.slice(4), content).name.toLowerCase();
        if (servers.has(key)) throw new Error("Duplicate Pi MCP resource");
        servers.add(key);
      } else if (path.startsWith("extensions/")) {
        const [, name, ...rest] = path.split("/");
        if (!rest.length) throw new Error("Expected a Pi extension package");
        if (!packages.has(name)) packages.set(name, undefined);
        if (rest.join("/") === "package.json") packages.set(name, parsePiDocument(content, path));
      } else if (path === "settings.json") checkNativeSettings(parsePiDocument(content, path), path);
      await visitFile?.(path, content, executable);
    });
  const extensions = [];
  const discover = skillDiscovery(paths, rules);
  const skillFiles = new Set(discover("skills"));
  for (const [name, manifest] of packages) {
    if (!manifest) throw new Error("Missing Pi package.json");
    const spec = manifest.pi;
    if (spec?.skills !== undefined) {
      if (!Array.isArray(spec.skills)) throw new Error("Invalid pi.skills");
      for (const path of spec.skills) {
        if (typeof path !== "string" || !path.trim() || /[:\\]/u.test(path) ||
            path.startsWith("/") || path.split("/").includes(".."))
          throw new Error("Invalid pi.skills path");
        const entry = posix.join("extensions", name, path).replace(/\/$/u, "");
        const matches = discover(entry);
        if (!matches.length) throw new Error("Missing Pi skill entry " + entry);
        for (const file of matches) skillFiles.add(file);
      }
    }
    if (spec?.extensions === undefined && Array.isArray(spec?.skills) && spec.skills.length) continue;
    if (!Array.isArray(spec?.extensions) || !spec.extensions.length) throw new Error("Missing pi.extensions");
    for (const file of spec.extensions) {
      if (typeof file !== "string" || !file.trim() || /[:\\]/u.test(file) ||
          file.startsWith("/") || file.split("/").includes(".."))
        throw new Error("Invalid Pi extension path");
      const entry = posix.join("extensions", name, file);
      if (!paths.has(entry)) throw new Error("Missing Pi extension file " + entry);
      extensions.push(entry);
    }
  }
  if (skillFiles.size) result.hasSkills = true;
  result.skillFiles = [...skillFiles].sort();
  return { result, extensions };
}

export async function inspect(root, expected, visitFile) {
  return (await inspectPiInventory(root, expected, visitFile)).result;
}
