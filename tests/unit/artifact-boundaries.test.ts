import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";

test("artifact management stays independent of the three built-in protocols", async () => {
  for (const dir of ["src/core", "src/plugins/stores", "plugins/tracer/collector"]) {
    for (const path of await readdir(dir, { recursive: true })) {
      if (!path.endsWith(".ts")) continue;
      const file = join(dir, path);
      const source = await readFile(file, "utf8");
      if (dir === "src/core") expect(source, file).not.toMatch(/(?:protocol|benchmark)(?:\.name)?\s*===?\s*["'](?:operator|infer-engine|harness)["']/u);
      if (dir === "src/plugins/stores") expect(source, file).not.toMatch(/mkdir\([^\n]*(?:agent|verifier)|"metrics\.json"/u);
      if (dir.startsWith("plugins/")) expect(source, file).not.toMatch(/["'](?:agentx-summary|trajectory)\.json["']/u);
      if (!dir.startsWith("plugins/")) expect(source, file).not.toMatch(/\btaskId\b/u);
    }
  }
  expect(await readFile("src/core/contracts/metrics.ts", "utf8")).not.toMatch(/measurement|concurrency|\bpoints\b/iu);
});
