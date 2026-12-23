import { expect, test } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prebuiltFiles, runtimeSourceFiles } from "../../src/runtimes/shared/runtime-source.js";

test("a plain source tree cannot ship private state, including explicitly requested portable outputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "source-files-"));
  const signal = new AbortController().signal;
  try {
    await mkdir(join(dir, ".ssh"));
    await mkdir(join(dir, ".aws"));
    await mkdir(join(dir, ".kimi-code"));
    await mkdir(join(dir, "kimicode"));
    await writeFile(join(dir, "device_id"), "application data");
    await writeFile(join(dir, "main.mjs"), "export {}");
    const privateFiles = ["id_ecdsa", "id_dsa.old", "_netrc", ".ssh/config", ".aws/config",
      "oauth.dpapi", ".kimi-code/device_id", "kimicode/device_id",
      ".credentials.json", "auth.json", "kimi-code.json", "credential-secret", "credentials.json", "api-key.txt"];
    for (const file of privateFiles) await writeFile(join(dir, file), "fixture");
    const files = await runtimeSourceFiles(dir, "runtime", signal);
    expect(files.map(f => f.target).sort()).toEqual(["runtime/device_id", "runtime/main.mjs"]);
    for (const file of privateFiles)
      await expect(prebuiltFiles(dir, ["main.mjs", file], signal)).rejects.toThrow(/Excluded portable/);
    await expect(runtimeSourceFiles(dir, "runtime", signal, "snapshot")).rejects.toThrow(/private|sensitive/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
