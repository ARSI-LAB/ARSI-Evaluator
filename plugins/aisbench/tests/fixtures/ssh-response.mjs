import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
const native = process.env.AISBENCH_TEST_SSH === "native";
const combos = [1, 8].map(n => ({ batch_size: n, model_abbr: `vl-bs${n}`, dataset_abbr: "textvqa" }));
const files = new Map();
if (native) {
  files.set("outputs/run/combos_manifest.json", JSON.stringify({ combos }));
  for (const group of combos) files.set(`outputs/run/performances/${group.model_abbr}/textvqa.json`,
    JSON.stringify({ "Success Requests": { total: "2" }, "Failed Requests": { total: "0" } }));
} else {
  files.set("aisbench_result.csv", "total_req,qps,P99 TTFT\n4,2.5,8.1\n");
}
let response = {};
switch (request.action) {
  case undefined: break; // Bundle deployment.
  case "start":
    writeFileSync(process.env.AISBENCH_TEST_START, "started", { flag: "wx" });
    break;
  case "status": {
    const missing = native && !existsSync(process.env.AISBENCH_TEST_START);
    response = { state: missing ? "missing" : "completed", phase: missing ? process.env.AISBENCH_OFFLINE_KEY : "finished",
      exitCode: missing ? null : 0, offset: 0, log: "", heartbeat: null };
    break;
  }
  case "manifest":
    response = { files: [...files].map(([path, data]) => ({ path, size: Buffer.byteLength(data),
      sha256: createHash("sha256").update(data).digest("hex") })) };
    break;
  case "read": {
    const bytes = Buffer.from(files.get(request.path)).subarray(request.offset, request.offset + request.length);
    response = { data: bytes.toString("base64"), nextOffset: request.offset + bytes.length };
    break;
  }
  default: throw new Error("Unexpected SSH action: " + request.action);
}
console.log(JSON.stringify({ schemaVersion: 1, ...response }));
