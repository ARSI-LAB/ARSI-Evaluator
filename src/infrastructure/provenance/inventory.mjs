import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

export function inventory(root) {
  const hash = createHash("sha256");
  const base = realpathSync(root);
  function visit(path) {
    for (const name of readdirSync(path).sort()) {
      const file = join(path, name);
      const key = relative(base, file).split(sep).join("/");
      const stat = lstatSync(file);
      if (stat.isDirectory()) visit(file);
      else if (stat.isSymbolicLink()) {
        const target = relative(base, realpathSync(file));
        if (target === ".." || target.startsWith(".." + sep) || isAbsolute(target)) throw Error("External link: " + key);
        hash.update(JSON.stringify([key, "link", target]));
      } else if (stat.isFile()) {
        hash.update(JSON.stringify([key, createHash("sha256").update(readFileSync(file)).digest("hex")]));
      } else throw Error("Unexpected file: " + key);
    }
  }
  visit(base);
  return "sha256:" + hash.digest("hex");
}
