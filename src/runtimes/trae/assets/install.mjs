import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

const root = import.meta.dirname;
const lock = JSON.parse(await readFile(join(root, "release-lock.json"), "utf8"));
const platform = `${process.platform}-${process.arch}`;
const artifacts = lock.platforms[platform];
if (!artifacts) throw new Error(`TRAE CLI ${lock.version} does not support ${platform} in Evaluator`);

// The release manifest pins the archive. Limit extraction to known paths.
// Only materialize regular files from the known public layout. Windows
// ships libarchive tar.exe, which also reads the official ZIP distribution.
async function installBundle(archive, destination) {
  const windows = platform === "win32-x64";
  const entry = windows ? "traex.exe" : "traex";
  const host = windows ? "traex-code-mode-host.exe" : "traex-code-mode-host";
  const required = [entry, host, ...(windows ? ["traecli-resources/traecli-command-runner.exe",
    "traecli-resources/traecli-windows-sandbox-setup.exe"] : ["dependencies/bwrap"])];
  const executables = [entry, host, "bdms/ld-musl.so.1", "bdms/traex-bdms-host",
    "dependencies/bfs", "dependencies/bwrap", "dependencies/rg", "dependencies/ugrep"];
  const allowed = new Set([...required, ...executables, "NOTICE", "dependencies/LICENSE.search",
    "dependencies/rg.exe", "bdms/libmetasecml.so", "bdms/metasecml.dll"]);
  const tar = windows ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const options = { cwd: root, windowsHide: true, encoding: "utf8" };
  const listing = execFileSync(tar, ["-tvf", archive], options);
  const files = new Set();
  for (const line of listing.split(/\r?\n/u)) {
    if (!line || line.startsWith("d")) continue;
    const name = line.trim().split(/\s+/u).at(-1);
    if (!line.startsWith("-") || files.has(name)) throw new Error("Invalid member in TRAE release archive");
    if (allowed.has(name)) files.add(name);
  }
  for (const name of required) if (!files.has(name)) throw new Error("Missing TRAE release member " + name);
  execFileSync(tar, ["-xkf", archive, "--", ...files], options);
  if (!windows) for (const name of executables) if (files.has(name)) await chmod(join(root, name), 0o755);
  await rename(join(root, entry), destination);
}

for (const { source, target, size, sha256, member, layout } of artifacts) {
  const destination = join(root, target);
  const archive = `${destination}.download`;
  await mkdir(dirname(destination), { recursive: true });
  try {
    const response = await fetch(new URL(source, lock.baseUrl), { signal: AbortSignal.timeout(600_000) });
    if (!response.ok || !response.body) throw new Error(`TRAE download ${source} failed with HTTP ${response.status}`);
    const hash = createHash("sha256");
    let bytes = 0;
    const verify = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > size) return callback(new Error(`TRAE archive ${source} exceeds its locked size`));
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(archive, { flags: "wx" }));
    if (bytes !== size || hash.digest("hex") !== sha256) throw new Error(`TRAE archive ${source} failed size or SHA-256 verification`);
    if (layout === 1) {
      await installBundle(archive, destination);
    } else if (member) {
      const binary = execFileSync("tar", ["-xOzf", archive, "--", member]);
      await writeFile(destination, binary, { flag: "wx", mode: 0o755 });
    } else {
      await pipeline(createReadStream(archive), createGunzip(), createWriteStream(destination, { flags: "wx", mode: 0o755 }));
    }
  } finally {
    await rm(archive, { force: true });
  }
}

await writeFile(join(root, "trae-installation.json"), JSON.stringify({ channel: "public", release_channel: "stable", auto_update: false }) + "\n", { flag: "wx" });
