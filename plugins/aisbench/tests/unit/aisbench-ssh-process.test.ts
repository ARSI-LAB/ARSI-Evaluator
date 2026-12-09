import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";

const childProcess = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: childProcess.spawn,
}));

import { openSsh } from "../../ssh/client.js";

const spawn = childProcess.spawn;

class Child extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly kill = vi.fn();
}

const ssh = { host: "server", user: "bench" };

test("preserves a structured remote application error from a non-zero SSH process", async () => {
  const child = new Child();
  spawn.mockReturnValueOnce(child);
  const response = openSsh(ssh)("remote command", {}, new AbortController().signal);
  child.stdout.write(JSON.stringify({
    schemaVersion: 1,
    error: "AISBench version differs from configured aisbenchVersion",
  }));
  child.stderr.write("remote diagnostic");
  child.emit("close", 1);

  await expect(response).resolves.toEqual({
    schemaVersion: 1,
    error: "AISBench version differs from configured aisbenchVersion",
  });
});

test("reports stderr when SSH exits without a JSON response", async () => {
  const child = new Child();
  spawn.mockReturnValueOnce(child);
  const response = openSsh(ssh)("remote command", {}, new AbortController().signal);
  child.stderr.write("Permission denied (publickey)");
  child.emit("close", 255);

  await expect(response).rejects.toThrow("Permission denied (publickey)");
});
