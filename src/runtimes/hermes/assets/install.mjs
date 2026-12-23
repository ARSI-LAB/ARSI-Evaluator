import { join } from "node:path";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { inspect } from "./resources.mjs";
import { copyFrom, runChild } from "../../shared/stage-files.mjs";

const [root, home, digest] = process.argv.slice(2);
const selected = await inspect(root || undefined, digest);
await mkdir(home, { recursive: true });
const entries = root ? await readdir(root) : [];
const copy = copyFrom(root);
await mkdir(join(home, "plugins"), { recursive: true });
if (entries.includes("skills")) await copy("skills", join(home, "skills"));
const plugins = entries.includes("plugins") ? (await readdir(join(root, "plugins"))).sort() : [];
for (const dir of plugins) {
  await copy(join("plugins", dir), join(home, "plugins", dir));
  await runChild("hermes", ["plugins", "enable", dir], process.env, {}, "hermes");
}
await writeFile(join(home, "config.yaml"), "{}\n", { flag: "wx" }).catch((e) => {
  if (e.code !== "EEXIST") throw e;
});

selected.plugins = plugins.length;
console.log(JSON.stringify({ digest: selected.digest, plugins: selected.plugins }));
