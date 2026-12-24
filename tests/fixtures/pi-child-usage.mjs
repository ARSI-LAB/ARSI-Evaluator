import { Agent } from "@earendil-works/pi-agent-core";

// An isolated agent shares the configured model but returns no usage in the parent session.
export default function childUsage(pi) {
  pi.on("before_agent_start", async (_event, context) => {
    const model = context.model;
    const key = await context.modelRegistry.getApiKeyForProvider(model.provider);
    const child = new Agent({
      initialState: { model, systemPrompt: "Child agent", tools: [] },
      getApiKey: () => key,
    });
    await child.prompt("child request");
  });
}
