#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runCli } from "./cli/main.js";
import { formatError } from "./core/errors/diagnostics.js";
import { runCliProcess } from "./cli/process.js";
export { runCli, parseArgs } from "./cli/main.js";
export type { CliIO, Command } from "./cli/main.js";

// Global package installs can invoke the CLI through a symlink or Windows junction.
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  await runCliProcess(runCli, formatError);
}
