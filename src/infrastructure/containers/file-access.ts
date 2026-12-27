import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { sep } from "node:path";
import { DockerEnvironmentError } from "./error.js";
import { EVALUATOR_NODE_EXECUTABLE, type DockerCommand } from "./runtime-contract.js";

export type DockerExecutionOwner = { uid: number; gid: number };

export function dockerExecUser(user: string | undefined): string[] {
  return user === undefined ? ["exec"] : ["exec", "--user", user];
}

export async function prepareDockerExecutionUser(
  command: DockerCommand, id: string, user: string | undefined, signal: AbortSignal,
): Promise<DockerExecutionOwner> {
  if (user !== undefined) {
    if (!/^[a-z_][a-z0-9_-]*$/u.test(user)) throw new TypeError("Invalid environment execution user");
    if (user !== "root") {
      const setup = 'u="$1"; if ! id "$u" >/dev/null 2>&1; then if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/bash "$u"; elif command -v adduser >/dev/null 2>&1; then adduser -D -s /bin/sh "$u"; else exit 1; fi; fi';
      await command([...dockerExecUser("0:0"), id, "sh", "-c", setup, "setup-user", user], { signal });
    }
  }
  return dockerExecutionOwner(command, id, user, signal);
}

export async function dockerExecutionOwner(
  command: DockerCommand, id: string, user: string | undefined, signal: AbortSignal,
): Promise<DockerExecutionOwner> {
  const { stdout } = await command([
    ...dockerExecUser(user), id, EVALUATOR_NODE_EXECUTABLE, "-e",
    "console.log(JSON.stringify({uid:process.getuid(),gid:process.getgid()}))",
  ], { signal });
  const owner: unknown = JSON.parse(stdout);
  if (!owner || typeof owner !== "object" || !("uid" in owner) || !("gid" in owner) ||
      typeof owner.uid !== "number" || !Number.isSafeInteger(owner.uid) || owner.uid < 0 ||
      typeof owner.gid !== "number" || !Number.isSafeInteger(owner.gid) || owner.gid < 0)
    throw new Error("Invalid Docker execution owner");
  return { uid: owner.uid, gid: owner.gid };
}

const fileAccessSource = String.raw`
import { constants, createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { posix } from "node:path";

const [operation, token, target, ownerJson, parentMode, host] = process.argv.slice(1);
if (!/^[a-f0-9-]{36}$/u.test(token)) throw new Error("Invalid upload token");
const stage = "/opt/evaluator/uploads/" + token;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const dirFlags = flags | constants.O_DIRECTORY;
const fdPath = handle => "/proc/self/fd/" + handle.fd;
const missing = error => { if (error.code !== "ENOENT") throw error; };
const owner = JSON.parse(ownerJson);
if (![owner.uid, owner.gid].every(id => Number.isSafeInteger(id) && id >= 0))
  throw new Error("Invalid execution owner");
if (parentMode !== "public" && parentMode !== "private") throw new Error("Invalid upload directory mode");
if (!target.startsWith("/") || target === "/" || posix.normalize(target) !== target)
  throw new Error("Invalid container path");

async function directory(path) {
  let handle = await open("/", dirFlags);
  try {
    for (const component of path.split("/").filter(Boolean)) {
      const next = fdPath(handle) + "/" + component;
      let child;
      try { child = await open(next, dirFlags); }
      catch (error) {
        missing(error);
        await mkdir(next, { mode: parentMode === "private" ? 0o700 : 0o755 });
        child = await open(next, dirFlags);
        try { await child.chown(owner.uid, owner.gid); }
        catch (error) { await child.close(); throw error; }
      }
      await handle.close();
      handle = child;
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function publish(source, destination, replaceOwner) {
  const info = await lstat(source);
  const previous = await lstat(destination).catch(missing);
  if (info.isDirectory()) {
    if (previous && !previous.isDirectory()) throw new Error("Upload target is not a directory: " + destination);
    if (!previous) await mkdir(destination, { mode: 0o700 });
    const handle = await open(destination, dirFlags);
    try {
      for (const name of await readdir(source)) await publish(source + "/" + name, fdPath(handle) + "/" + name, replaceOwner);
      if (!previous) {
        await handle.chown(owner.uid, owner.gid);
        await handle.chmod((info.mode & 0o777) | 0o700);
      }
    } finally { await handle.close(); }
    return;
  }
  if (!info.isFile() || info.nlink !== 1 || (previous && (!previous.isFile() || (previous.mode & 0o6000))))
    throw new Error("Unsafe file in upload: " + destination);
  const temporary = posix.dirname(destination) + "/.evaluator-upload-" + token;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await pipeline(createReadStream(source), createWriteStream("", { fd: handle.fd, autoClose: false }));
    const retained = replaceOwner ? undefined : previous;
    await handle.chown(retained?.uid ?? owner.uid, retained?.gid ?? owner.gid);
    // Win32 lstat exposes no POSIX execute bits for regular files. Docker cp
    // synthesizes them, so do not publish them as part of the resource identity.
    const uploaded = info.mode & (host === "win32" ? 0o666 : 0o777);
    await handle.chmod(retained ? retained.mode & 0o777 : uploaded | 0o400);
    await rename(temporary, destination);
  } finally {
    await handle.close();
    await rm(temporary, { force: true });
  }
}

if (operation === "stage") await mkdir(stage, { mode: 0o700 });
else if (operation === "cleanup") await rm(stage, { recursive: true, force: true });
else if (operation === "workdir") {
  const existing = await stat(target).catch(missing);
  if (existing && !existing.isDirectory()) throw new Error("Invalid working directory: " + target);
  // Preserve symlinks from the task image. Only the real /workspace may be opened to all users.
  if (!existing || (target === "/workspace" && !(await lstat(target)).isSymbolicLink())) {
    const handle = await directory(target);
    try {
      if (target === "/workspace") await handle.chmod(((await handle.stat()).mode & 0o2000) | 0o1777);
    } finally { await handle.close(); }
  }
  console.log(JSON.stringify(await realpath(target)));
} else if (operation === "publish" || operation === "restore") {
  const handle = await directory(posix.dirname(target));
  try { await publish(stage + "/payload", fdPath(handle) + "/" + posix.basename(target), operation === "restore"); }
  finally { await handle.close(); }
} else throw new Error("Invalid file access operation");
`;

function fileAccess(
  command: DockerCommand, id: string, operation: string, token: string, target: string,
  owner: DockerExecutionOwner, signal: AbortSignal, parentMode: "public" | "private" = "public",
) {
  return command([
    ...dockerExecUser("0:0"), id, EVALUATOR_NODE_EXECUTABLE, "--input-type=module", "-e", fileAccessSource,
    operation, token, target, JSON.stringify(owner), parentMode, process.platform,
  ], { signal });
}

export async function prepareDockerWorkdir(
  command: DockerCommand, id: string, workdir: string, owner: DockerExecutionOwner, signal: AbortSignal,
): Promise<string> {
  try {
    const { stdout } = await fileAccess(command, id, "workdir", randomUUID(), workdir, owner, signal);
    const resolved: unknown = JSON.parse(stdout);
    if (typeof resolved !== "string" || !resolved.startsWith("/")) throw new Error("Invalid resolved working directory");
    return resolved;
  } catch (cause) {
    signal.throwIfAborted();
    throw new DockerEnvironmentError("ENV_PREPARATION_FAILED", `Cannot prepare working directory ${workdir} for UID:GID ${owner.uid}:${owner.gid}`, cause);
  }
}

/** Publish from a root-private stage so ownership is independent of docker cp semantics. */
export async function uploadDockerFile(
  command: DockerCommand, id: string, source: string, target: string, owner: DockerExecutionOwner, signal: AbortSignal,
  options: { restore?: boolean; privateParents?: boolean } = {},
): Promise<void> {
  const token = randomUUID();
  const info = await lstat(source);
  if (!info.isFile() && !info.isDirectory()) throw new DockerEnvironmentError("TRANSFER_UNSAFE", "Upload source must be a file or directory");
  let failure: DockerEnvironmentError | undefined;
  try {
    await fileAccess(command, id, "stage", token, target, owner, signal);
    await command(["cp", info.isDirectory() ? source + sep + "." : source, id + ":/opt/evaluator/uploads/" + token + "/payload"], { signal });
    await fileAccess(command, id, options.restore ? "restore" : "publish", token, target, owner, signal,
      options.privateParents ? "private" : "public");
  } catch (cause) {
    failure = new DockerEnvironmentError("TRANSFER_FAILED", `Cannot upload ${target} for UID:GID ${owner.uid}:${owner.gid}`, cause);
  }
  try {
    await fileAccess(command, id, "cleanup", token, target, owner, AbortSignal.timeout(5_000));
  } catch (cause) {
    throw new DockerEnvironmentError("CLEANUP_FAILED", `Cannot clean upload stage for ${target}`,
      failure ? new AggregateError([failure, cause]) : cause);
  }
  signal.throwIfAborted();
  if (failure) throw failure;
}
