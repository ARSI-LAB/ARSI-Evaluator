import { expect, test } from "vitest";
import { McpClient } from "@earendil-works/pi-mcp";
import { TaskSseTransport } from "../../src/runtimes/pi/mcp.js";
import { taskMcpServer } from "../fixtures/task-mcp-server.js";

test("task SSE MCP initializes, discovers and calls a tool, then closes without model I/O", async () => {
  const client = new McpClient({ name: "evaluator-fixture", version: "1", requestTimeoutMs: 2000 });
  const mcp = await taskMcpServer();
  try {
    await client.connect(new TaskSseTransport(mcp.url));
    expect((await client.listTools())[0]?.name).toBe("echo");
    expect(await client.callTool("echo", { value: "task-output" })).toMatchObject({ content: [{ type: "text", text: "task-output" }] });
  } finally {
    try {
      await client.close();
      await expect.poll(mcp.activeConnections, { timeout: 2000 }).toBe(0);
    } finally {
      await mcp.close();
    }
  }
}, 10_000);
