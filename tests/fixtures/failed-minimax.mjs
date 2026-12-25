// Exercise the bundled launcher's failure path after one billable response.
import { readFile } from "node:fs/promises";

const path = process.argv[process.argv.indexOf("--config") + 1];
const config = JSON.parse(await readFile(path, "utf8"));
const { apiKey, baseURL } = config.custom_provider.evaluator.options;
const response = await fetch(baseURL + "/chat/completions", {
  method: "POST",
  headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
  body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "hello" }] }),
});
await response.json();
console.log(JSON.stringify({ type: "exec.completed", result: { status: "failed" } }));
process.exitCode = 1;
