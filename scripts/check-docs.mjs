import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix as path } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// Use Git paths to catch case mismatches on Windows and ignore local-only design notes.
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: root, encoding: "utf8",
}).split("\0").filter(Boolean);
const targets = new Set([".", ...files]);
for (const file of files) {
  for (let dir = path.dirname(file); dir !== "."; dir = path.dirname(dir)) targets.add(dir);
}

const pages = new Map();
const errors = [];
let checked = 0;

// Match the inline links, ATX headings and HTML images used in our guides.
function parsePage(file) {
  const anchors = new Set();
  const links = [];
  const headings = [];
  let fence;
  const lines = readFileSync(path.join(root, file), "utf8").split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    if (fence) {
      if (line.trim().startsWith(fence)) fence = undefined;
      continue;
    }
    fence = line.match(/^ {0,3}(`{3,}|~{3,})/u)?.[1];
    if (fence) continue;
    const title = line.match(/^#{1,6}\s+(.+)/u)?.[1];
    if (title) {
      const slug = title.trim().toLowerCase().replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
        .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replaceAll(" ", "-");
      let id = slug;
      for (let n = 1; anchors.has(id); n++) id = slug + "-" + n;
      anchors.add(id);
      headings.push({ title, line: index + 1 });
    }
    const prose = line.replace(/`[^`]*`/gu, "");
    for (const match of prose.matchAll(/<a\s+(?:name|id)="([^"]+)"/gu)) anchors.add(match[1]);
    for (const match of prose.matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)|<(?:a|img)\s+[^>]*?(?:href|src)="([^"]+)"/gu)) {
      const url = match[1] ?? match[2];
      if (/^(?:[a-z][\w+.-]*:|\/\/)/iu.test(url)) continue;
      try {
        const [location, fragment] = url.split("#");
        const relative = decodeURIComponent(location.split("?")[0]);
        const target = relative ? path.join(path.dirname(file), relative).replace(/\/$/u, "") : file;
        links.push({ target, anchor: decodeURIComponent(fragment ?? ""), source: file + ":" + (index + 1) + " " + url });
      } catch {
        errors.push(file + ":" + (index + 1) + " invalid URL " + url);
      }
    }
  }
  if (fence) errors.push(file + " unclosed code block");
  return { links, anchors, headings };
}

for (const file of files) {
  if (!file.endsWith(".md") || /^(?:tests|docs\/(?:design|tasks))\//u.test(file)) continue;
  if (existsSync(path.join(root, file))) pages.set(file, parsePage(file));
}
for (const [file, { links }] of pages) {
  if (file.startsWith("docs/users/")) {
    const other = file.endsWith(".zh-CN.md") ? file.replace(/\.zh-CN\.md$/u, ".md") : file.slice(0, -3) + ".zh-CN.md";
    if (!links.some(link => link.target === other)) errors.push(file + " missing language link to " + other);
  }
  for (const { target, anchor, source } of links) {
    checked++;
    if (!targets.has(target) || !existsSync(path.join(root, target))) {
      errors.push(source + " missing path");
    } else if (anchor && pages.has(target) && !pages.get(target).anchors.has(anchor)) {
      errors.push(source + " missing heading");
    }
  }
}
// Detect guides that have valid links but are no longer reachable from their language index.
for (const chinese of [false, true]) {
  const guides = new Set([...pages.keys()].filter(file =>
    file.startsWith("docs/users/") && file.endsWith(".zh-CN.md") === chinese));
  const reachable = new Set([chinese ? "docs/users/README.zh-CN.md" : "docs/users/README.md"]);
  for (const file of reachable) {
    for (const { target } of pages.get(file)?.links ?? []) {
      if (guides.has(target)) reachable.add(target);
    }
  }
  for (const file of guides) {
    if (!reachable.has(file)) errors.push(file + " unreachable from user guide");
  }
}
for (const error of errors) console.error(error);
if (errors.length) process.exitCode = 1;
if (process.argv[2] === "--index") {
  // Search current guides only. Keep past experiments and private notes out of the results.
  const query = process.argv.slice(3).join(" ").toLowerCase();
  for (const [file, { headings }] of pages) {
    if (file.includes("/") && !/^docs\/(?:users|development)\//u.test(file)) continue;
    for (const { title, line } of headings) {
      if (title.toLowerCase().includes(query)) console.log(JSON.stringify({ file, line, title }));
    }
  }
} else {
  console.log(pages.size + " Markdown files, " + checked + " local links, " + errors.length + " errors");
}
