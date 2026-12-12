import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default function office(pi) {
  const settings = JSON.parse(readFileSync(new URL("../../settings.json", import.meta.url), "utf8"));
  if (!settings.office?.enabled) return;
  const policy = JSON.parse(process.env.PI_BUNDLE_RUN_POLICY ?? "{}");
  if (policy.skills !== "disabled") pi.on("resources_discover", async () => ({
    skillPaths: [fileURLToPath(new URL("../../skills", import.meta.url))],
  }));
  const instructions = readFileSync(new URL("../../instructions.md", import.meta.url), "utf8");
  pi.on("before_agent_start", async event => ({
    systemPrompt: event.systemPrompt + "\n\n" + instructions + (settings.office.readOnly ? "\nDo not change any files." : ""),
  }));
}
