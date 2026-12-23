import { SimpleAgentSolver } from "../../src/domains/harness/solvers/simpleagent.js";
import { inspectHarnessResources } from "../../src/index.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { tmpdir } from "node:os";
import { cp, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
let root: string, home: string;
const text = "---\nname: audit\ndescription: inspect\n---\nreview\n";
const path = "skills/audit/SKILL.md";

async function file(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "native-home-")));
  home = join(root, "home");

  await file(join(home, "auth.json"), "private");
});
afterEach(async () => rm(root, { recursive: true, force: true }));
test("SimpleAgent reports the Pi digest of the resources actually staged", async () => {
  await file(join(home, path), text);
  const solver = new SimpleAgentSolver({} as never, {} as never, { path: home });
  try {
    await rm(join(home, "auth.json"));
    const expected = await inspectHarnessResources(home, "pi");
    const signal = new AbortController().signal;
    expect((await solver.provenance!(signal)).solverResourceContent).toBe(expected.digest);
    await file(join(home, path), text + "changed");
    expect((await solver.provenance!(signal)).solverResourceContent).toBe(expected.digest);
  } finally {
    await solver.dispose();
  }
});
