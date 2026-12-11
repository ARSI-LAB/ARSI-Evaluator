import { readFileSync } from "node:fs";
import { join } from "node:path";

export function selectedCli(root, defaultEntry, native = false) {
  let entry = defaultEntry;
  try {
    const candidate = JSON.parse(readFileSync(join(root, "selected-cli.json"), "utf8"));
    if (typeof candidate.entry !== "string" || candidate.entry.split("/").some(part => !part || part === ".." || /[\\:]/u.test(part)))
      throw Error("Invalid selected CLI entry");
    entry = join(root, candidate.entry);
    native = candidate.native === true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { executable: native ? entry : process.execPath, prefix: native ? [] : [entry], entry };
}
