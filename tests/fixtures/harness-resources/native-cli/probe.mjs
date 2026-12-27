import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

// Stand in only for the external binary. Observe what the production launcher
// delivered without reading a credential, contacting a model or inferring a
// candidate from the prompt.
const name = process.argv[2];
const { HOME, USERPROFILE, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, TMPDIR, TEMP, TMP } = process.env;
const state = "/opt/evaluator-agent/state";
assert.match(HOME, /^\/opt\/evaluator-agent\/state\/native\/attempt-[a-f0-9-]+$/u);
assert.equal(USERPROFILE, HOME);
assert.equal(XDG_CONFIG_HOME, join(HOME, "config"));
assert.equal(XDG_DATA_HOME, join(HOME, "data"));
const scratch = join(state, "scratch", basename(HOME));
assert.equal(XDG_CACHE_HOME, join(scratch, "cache"));
assert.equal(XDG_STATE_HOME, join(scratch, "state"));
for (const value of [TMPDIR, TEMP, TMP]) assert.equal(value, join(scratch, "tmp"));
for (const directory of [HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, TMPDIR, state, process.cwd()]) {
  writeFileSync(join(directory, "attempt-marker"), name, { flag: "wx" });
}

const root = {
  codex: process.env.CODEX_HOME, claudecode: process.env.CLAUDE_CONFIG_DIR,
  codebuddy: process.env.CODEBUDDY_CONFIG_DIR, trae: process.env.TRAE_HOME,
  qwencode: process.env.QWEN_HOME, minimaxcode: process.env.MINIMAX_DATA_DIR,
  opencode: join(HOME, ".agents"), kimicode: join(HOME, ".agents"),
  zcode: join(process.env.ZCODE_DATA_BASE_DIR ?? "", ".agents"),
}[name];
assert.ok(root === HOME || root.startsWith(HOME + "/"));
if (name === "kimicode") assert.equal(process.env.KIMI_CODE_HOME, join(HOME, "kimi"));
const skills = join(root, "skills");
assert.deepEqual(readdirSync(skills), ["check"]);
const revision = execFileSync(join(skills, "check", "scripts", "revision"), { encoding: "utf8" });
assert.equal(readFileSync(join(skills, "check", "SKILL.md"), "utf8"), revision);
const answer = JSON.stringify({
  name, revision, home: HOME, tmpfs: statfsSync(HOME).type === 0x01021994,
  scratchOnDisk: statfsSync(scratch).type !== 0x01021994,
});
const send = value => console.log(JSON.stringify(value));

if (["kimicode", "qwencode", "opencode"].includes(name)) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === "session/prompt") send({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "probe", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } } },
    });
    const result = method === "session/new" ? { sessionId: "probe" }
      : method === "session/prompt" ? { stopReason: "end_turn" } : {};
    send({ jsonrpc: "2.0", id, result });
  }
} else if (name === "zcode") {
  send({ type: "turn.completed", payload: { resultType: "success" } });
  send({ type: "result", response: answer });
} else {
  readFileSync(0);
  if (name === "codex" || name === "trae") {
    send({ type: "item.completed", item: { type: "agent_message", text: answer } });
    send({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } });
  } else if (name === "minimaxcode") {
    send({ type: "exec.completed", result: { status: "succeeded", output: answer } });
  } else {
    send({ type: "system", subtype: "init" });
    send({ type: "result", subtype: "success", is_error: false, result: answer });
  }
}
