import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { build, verify } from "./build.mjs";
import { registration } from "./registration.mjs";
import { transact } from "./transaction.mjs";

const { values } = parseArgs({ options: {
  prefix: { type: "string" }, force: { type: "boolean" }, "no-modify-path": { type: "boolean" },
} });
const prefix = resolve(values.prefix ?? join(homedir(), ".arsi-evaluator"));
if (/[\r\n]/.test(prefix)) throw Error("Invalid install prefix");
mkdirSync(prefix, { recursive: true });
const root = realpathSync(prefix);
mkdirSync(join(root, "bin"), { recursive: true });
const { file, register } = registration(root, !values["no-modify-path"]);

try {
  await transact(root, { register, verify,
    build: (stage, candidate, live) => build(stage, candidate, live, values.force) });
} catch (error) {
  // The transaction has finished its rollback. Do not dump child-process
  // metadata or leave the bootstrap waiting for background handles on error.
  console.error("Evaluator installation failed:", error.message.split("\n")[0]);
  process.exit(1);
}
console.log("Installed " + file + ". Restart your shell if PATH changed.");
