import { expect, test } from "vitest";
import { nativeState } from "../../src/runtimes/shared/native-state.js";

test("prepared Docker steps reuse the same home within their container", () => {
  const root = "/opt/evaluator-agent/state";
  const agent = { executionOwner: { uid: 1001 } };
  const original = nativeState(root, false, agent, { identity: "prepared" });
  expect(nativeState(root, false, agent, { identity: "prepared" })).toEqual(original);
  expect(nativeState(root, false, agent, { identity: "other" }).state).not.toBe(original.state);
  const other = nativeState(root, false, { executionOwner: { uid: 0 } }, { identity: "prepared" });
  expect(other.state).not.toBe(original.state);
  expect(other.env.TMPDIR).not.toBe(original.env.TMPDIR);
  expect(original.env.TMPDIR).not.toContain("/native/");
  expect(original.env.XDG_CACHE_HOME).not.toContain("/native/");
});
