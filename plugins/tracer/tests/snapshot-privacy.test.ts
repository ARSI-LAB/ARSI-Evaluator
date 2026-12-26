import { resolve } from "node:path";
import { expect, test } from "vitest";
import { sanitizeSnapshot } from "../collector/snapshot-privacy.js";
import { renderSnapshot } from "../collector/views.js";
import { RT } from "../collector/runtime.js";

test("full export preserves ATIF messages, code, subagents and tool content without disclosing verifier internals", () => {
  const message = [{ type: "text", text: "Read /app/filter.py and explain the token order." }];
  const command = "if token == 'basic example': print('https://example.org/path?a=1&b=2', end_token='>')";
  const step = {
    message, reasoning_content: "Compare /tmp/output and /app/filter.py",
    tool_calls: [{ function_name: "shell", arguments: { command, answer: 42, raw: "argument" } }],
    observation: { results: [{ content: { raw: "tool stdout", text: "<!--<script></script>" } }] },
    metrics: { prompt_tokens: 12, completion_tokens: 9, cachedTokens: 5 },
  };
  const input = {
    steps: [step], extra: { final_text: "done", native_events: ["PRIVATE_events"] },
    subagent_trajectories: [{ steps: [step], extra: { referenceAnswer: "PRIVATE_child" } }],
    hidden_tests: ["PRIVATE_tests"], verificationLog: "PRIVATE_log", answer: "PRIVATE_solution",
  };
  const original = structuredClone(input);
  const feedback = { steps: [{ reasoning_content: "PRIVATE_reasoning" }], answer: "PRIVATE_answer" };
  const result = sanitizeSnapshot({ feedback }, { disclosure: "full", traces: [
    { kind: "trajectory", session: "a", payload: input },
    { kind: "summary", session: "b", payload: { ...input, metrics: { count: 3 } } },
  ] });
  expect(result).toEqual({ disclosure: "full", sessions: ["a", "b"], docs: [
    { steps: [step], extra: { final_text: "done" }, subagent_trajectories: [{ steps: [step], extra: {} }] },
    { metrics: { count: 3 } },
  ], feedback: { steps: [{}] } });
  expect(input).toEqual(original);
});

test("both modes redact credentials in metadata, trace text, structured arguments, headers and child trajectories", () => {
  const text = [
    "export DEEPSEEK_API_KEY='LEAK_env with spaces'",
    "client --api-key LEAK_flag --password=\"two LEAK_words\"",
    "client --provider-api-key LEAK_cli --refresh-token LEAK_refresh",
    "curl -u 'user:LEAK_basic_pw' https://example.org/path",
    "Authorization: Basic LEAK_basic",
    "Authorization: Token LEAK_custom",
    "Authorization: Digest username=\"LEAK_user\", response=\"LEAK_response\"",
    "curl -H 'Authorization: Bearer LEAK_bearer' -H 'X-Api-Key: LEAK_header'",
    "Cookie: first=LEAK_cookie; second=LEAK_second",
    "https://user:LEAK_password@example.org/ok?key=LEAK_url&access_token=LEAK_query",
    "sk-LEAK_standalone ghp_LEAK_github Bearer LEAK_inline",
    "-----BEGIN PRIVATE KEY-----\nLEAK_pem\n-----END PRIVATE KEY-----",
    '{"apiKey":"LEAK_json","client_secret":"LEAK_secret"}',
    '{"password":"escaped \\" LEAK_embedded_quote"}',
    'API_KEY="LEAK_unclosed',
    'prefix {\\"password\\":\\"LEAK_escaped\\"}',
    "LEAK_exact+/= LEAK_exact%2B%2F%3D",
  ].join("\n");
  const trace = { agent: { model_name: "sk-LEAK_model" }, steps: [{
    message: text, reasoning_content: text,
    tool_calls: [{ function_name: "get", arguments: {
      file: "/app/filter.py", apiKey: "LEAK_nested", DEEPSEEK_API_KEY: "LEAK_api", refreshToken: "LEAK_refresh",
      config: { password: "LEAK_field", private_key: ["LEAK_array"], "X-API-Key": "LEAK_key", authorization: "LEAK_auth",
        providerAPIKey: "LEAK_provider", auth: "LEAK_auth_value", sessionKey: "LEAK_session" },
      headers: [["Authorization", "LEAK_tuple"], { name: "Cookie", value: "LEAK_cookie" }],
      argv: ["curl", "--api-key", "LEAK_argv"], text,
    } }],
    observation: { results: [{ content: text }] },
  }], subagent_trajectories: [{ steps: [{ message: text }] }] };
  for (const mode of ["full", "public"] as const) {
    const snapshot = sanitizeSnapshot({
      rewards: [{ harness: { task: { inputs: [{ prompt: text }] } } }],
      feedback: { text, "sk-LEAK_as_key": "ok", secret: "LEAK_nested" },
    }, { disclosure: mode, traces: [{ kind: "trajectory", session: "a", payload: trace }], secrets: ["LEAK_exact+/="] });
    const encoded = JSON.stringify(snapshot);
    expect(encoded).not.toContain("LEAK_");
    expect(encoded).toContain("[redacted]");
    if (mode === "full") expect(encoded).toContain("/app/filter.py");
  }
});

test("snapshot data cannot put the HTML parser into a script or comment state", () => {
  const original = RT.cfg;
  try {
    RT.cfg = { ...original, view: resolve("plugins/tracer/collector/view") };
    const message = "<!--<script></script><script>throw 42</script>\u2028\u2029$&$'$$";
    const html = renderSnapshot({ message });
    const nonce = html.match(/script-src 'nonce-([^']+)'/u)?.[1];
    expect(nonce).toBeTruthy();
    expect(html.split(`<script nonce="${nonce}">`)).toHaveLength(3);
    const data = html.match(/window\.__SNAPSHOT__=(.+?);<\/script>/u)?.[1] ?? "";
    expect(data).not.toContain("<");
    expect(JSON.parse(data)).toEqual({ message });
  } finally {
    RT.cfg = original;
  }
});
