import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { inspect as jiuwen } from "../../src/runtimes/jiuwenswarm/assets/resources.mjs";
import { inspect as dsh } from "../../src/runtimes/dsh/assets/resources.mjs";
import { inspect as hermes } from "../../src/runtimes/hermes/assets/resources.mjs";
import { inspect as pi } from "../../src/runtimes/pi/assets/resources.mjs";
import { inspect as graph } from "../../src/runtimes/deepagents/assets/resources.mjs";
import { inspect as dify } from "../../src/runtimes/dify/assets/resources.mjs";

async function resources(files: string[], run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "candidate-state-"));
  try {
    for (const name of files) {
      const file = join(root, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "sample");
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each([
  "templates/agent/workspace/skills/skills_state.json", "templates/.bash_history", "templates/.credentials.yaml",
  "templates/sessions/previous.jsonl", "templates/logs/run.log", "templates/agent/projects.json",
  "agent/workspace/memory/memory.db", "agent/projects.json.lock", "templates/config/history.json",
  "templates/agent/draft.sqlite3", "templates/agent/USER.DB-SHM", "agent/trajectories/a.json",
  "agent/workspace/notes.db-wal", "initial-memory/memory.db-wal", "initial-memory/other.db",
  "templates/agent/workspace/memory/MEMORY.md", "plugins/demo/auth.json",
])("JiuwenSwarm rejects historical state before publishing %s", file => resources([file], async root => {
  await expect(jiuwen(root)).rejects.toThrow(/state|snapshot|memory|resource/iu);
}));

test("explicit memory and source fixtures are locked, including data files and dependency locks", () =>
  resources(["initial-memory/MEMORY.md", "initial-memory/memory.db", "agent/workspace/AGENTS.md",
    "plugins/demo/fixtures/logs/input.jsonl", "skills/demo/references/examples.db", "uv.lock"], async root => {
    const first = await jiuwen(root);
    await writeFile(join(root, "initial-memory", "memory.db"), "different");
    await expect(jiuwen(root, first.digest)).rejects.toThrow(/digest changed/u);
  }));

test("native trees reject a co-packaged session even with a valid entry", () =>
  resources(["skills/demo/SKILL.md", "sessions/old.jsonl", "workflow.yaml", "langgraph.json"], async root => {
    for (const inspect of [jiuwen, dsh, hermes, pi, graph, dify])
      await expect(inspect(root)).rejects.toThrow(/state.*sessions/u);
  }));

test.each(["templates/config/config.yaml", "config/config.yaml", "settings.json"])(
  "live native settings reject literal credentials without revealing values in %s", file => resources([file], async root => {
    const inspect = file === "settings.json" ? pi : jiuwen;
    const write = (key: string) => writeFile(join(root, file), JSON.stringify({ models: [{ model_client_config: { api_key: key } }] }));
    await write("sensitive-test-value");
    await expect(inspect(root)).rejects.toThrow(/^Remove literal credentials from (?:templates\/)?(?:config\/config.yaml|settings.json)$/u);
    await write("$" + "{MODEL_API_KEY}");
    await expect(inspect(root)).resolves.toHaveProperty("digest");
  }),
);

test("JiuwenSwarm accepts an empty Skill template but rejects previous installations", () => {
  const file = "templates/agent/workspace/skills/skills_state.json";
  return resources([file], async root => {
    await writeFile(join(root, file), JSON.stringify({ installed_plugins: [] }));
    await expect(jiuwen(root)).resolves.toHaveProperty("digest");
    await writeFile(join(root, file), JSON.stringify({ installed_plugins: [{ name: "previous" }] }));
    await expect(jiuwen(root)).rejects.toThrow(/runtime state/u);
  });
});
