import { join } from "node:path";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { inspect } from "./resources.mjs";
import { copyFrom, runChild } from "../../shared/stage-files.mjs";

const [root, home, digest, profile] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9-]*$/u.test(profile ?? "")) throw new Error("Invalid DSH profile");
const selected = await inspect(root || undefined, digest);
await mkdir(home, { recursive: true });
const entries = root ? await readdir(root) : [];
const copy = copyFrom(root);
const bin = process.env.DSH_BIN;
const dsh = (args, options) =>
  runChild(
    /\.m?js$/u.test(bin) ? process.execPath : bin,
    /\.m?js$/u.test(bin) ? [bin, ...args] : args,
    process.env,
    options,
    "dsh",
  );
await dsh(["--profile", profile, "--from-default-profile", "headless"], {
  allowFailure: true,
  quiet: true,
});
if (entries.includes("skills")) await copy("skills", join(home, "skills"));
const plugins = entries.includes("plugins") ? (await readdir(join(root, "plugins"))).sort() : [];
for (const dir of plugins) {
  const dest = join(home, "profiles", profile, "native-plugins", selected.digest.slice(7, 23), dir);
  await copy(join("plugins", dir), dest);
  const id = JSON.parse(await readFile(join(dest, "package.json"), "utf8")).name;
  await dsh(["plugin", "--profile", profile, "remove", id], { allowFailure: true, quiet: true });
  await dsh(["plugin", "--profile", profile, "add", dest]);
}

selected.plugins = plugins.length;
console.log(JSON.stringify({ digest: selected.digest, plugins: selected.plugins }));
