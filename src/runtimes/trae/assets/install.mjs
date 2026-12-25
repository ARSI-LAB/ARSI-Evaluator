import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

const root = import.meta.dirname;
const lock = JSON.parse(await readFile(join(root, "release-lock.json"), "utf8"));
const platform = `${process.platform}-${process.arch}`;
const artifacts = lock.platforms[platform];
if (!artifacts) throw new Error(`TRAE CLI ${lock.version} does not support ${platform} in Evaluator`);

// Public layout v1 puts the CLI, host and platform dependencies in a single checksummed bundle.
// BSD tar on Windows also accepts the Windows zip. Extract only regular files in known locations.
async function installBundle(archive, destination) {
  const list = (flags) => execFileSync("tar", [flags, archive], { encoding: "utf8" }).trimEnd().split(/\r?\n/u);
  const names = list("-tf");
  const details = list("-tvf");
  const suffix = process.platform === "win32" ? ".exe" : "";
  const entry = "traex" + suffix;
  if (names.length > 64 || names.length !== details.length || details.some(line => !line.startsWith("-")) ||
      new Set(names.map(name => name.toLowerCase())).size !== names.length ||
      !names.includes(entry) || !names.includes("traex-code-mode-host" + suffix) ||
      !suffix && !names.includes("dependencies/bwrap") ||
      names.some(name => !/^(?:NOTICE|traex(?:-code-mode-host)?(?:\.exe)?|(?:bdms|dependencies|traecli-resources)\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)$/u.test(name))) {
    throw new Error("Unsupported or incomplete TRAE CLI bundle");
  }
  const stage = await mkdtemp(join(root, ".trae-"));
  try {
    execFileSync("tar", ["-xf", archive, "-C", stage]);
    for (const name of names) {
      const source = join(stage, name);
      const target = name === entry ? destination : join(root, name);
      const info = await lstat(source);
      if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid TRAE file " + name);
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target);
      if (name === entry || name.startsWith("traex-")) await chmod(target, 0o755);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

for (const { source, target, size, sha256, member, bundle } of artifacts) {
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
    if (bundle) {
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
