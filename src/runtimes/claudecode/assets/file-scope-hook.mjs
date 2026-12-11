import { readFileSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const [workspace] = process.argv.slice(2);
const separators = process.platform === "win32" ? /[\\/]/u : /\//u;

function isWithinWorkspace(path) {
  const offset = relative(workspace, path);
  return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

function usablePath(path) {
  // A parent segment after a symlink can resolve differently from the normalized path.
  return typeof path === "string" && path.length > 0 && !path.startsWith("~") && !path.split(separators).includes("..");
}

async function canAccess(path, cwd) {
  if (!usablePath(path)) return false;
  let candidate = resolve(cwd, path);
  for (;;) {
    try {
      return isWithinWorkspace(await realpath(candidate));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    // Write and Edit can create files. Check their existing ancestor and deny
    // dangling symlinks, which otherwise look like nonexistent paths.
    try {
      await lstat(candidate);
      return false;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const parent = dirname(candidate);
    if (parent === candidate) return false;
    candidate = parent;
  }
}

try {
  const { cwd, tool_name: tool, tool_input: input } = JSON.parse(readFileSync(0, "utf8"));
  const path = tool === "NotebookEdit" ? input.notebook_path
    : ["Glob", "Grep", "LS"].includes(tool) ? (input.path ?? ".") : input.file_path;
  const relativeGlob = tool !== "Glob" || (usablePath(input.pattern) && !isAbsolute(input.pattern));
  if (typeof cwd === "string" && isAbsolute(cwd) && relativeGlob && await canAccess(path, cwd)) process.exit(0);
} catch {
  // Treat unresolvable or malformed tool requests as denied.
}

console.log(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "Native file tools can only access files inside the task workspace.",
  },
}));
