import { join } from "node:path";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { inspectPiInventory, parsePiDocument } from "./resources.mjs";
import { copyFrom } from "../../shared/stage-files.mjs";

const [root, home, digest] = process.argv.slice(2);
const { result: selected, extensions: entriesToInstall } = await inspectPiInventory(root || undefined, digest);
await mkdir(home, { recursive: true });
const entries = root ? await readdir(root) : [];
const copy = copyFrom(root);
const agent = join(home, "agent");
await mkdir(agent, { recursive: true });
for (const part of ["skills", "extensions", "mcp"]) {
  if (entries.includes(part)) await copy(part, join(agent, part));
}
const settings = entries.includes("settings.json")
  ? parsePiDocument(await readFile(join(root, "settings.json")), "settings.json")
  : {};
if (!settings || typeof settings !== "object" || Array.isArray(settings))
  throw new Error("Pi settings must be a JSON object");
const extensions = [];
for (const entry of entriesToInstall) {
  const target = join(agent, entry);
  if (!(await lstat(target)).isFile()) throw new Error("Missing Pi extension file");
  extensions.push(target);
}
await writeFile(join(agent, "settings.json"), JSON.stringify({ ...settings, extensions }));
await writeFile(
  join(agent, "AGENTS.md"),
  entries.includes("AGENTS.md")
    ? await readFile(join(root, "AGENTS.md"))
    : entries.includes("agent") && (await readdir(join(root, "agent"))).includes("instructions.md")
      ? await readFile(join(root, "agent", "instructions.md"))
      : "",
);


selected.extensions = extensions.length;
console.log(JSON.stringify({ digest: selected.digest, extensions: selected.extensions }));
