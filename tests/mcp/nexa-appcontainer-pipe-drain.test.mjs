import test from "node:test";
import assert from "node:assert/strict";
import { execWithBoundedPipeDrain } from "../../server/src/nexa-appcontainer-pipe-drain.mjs";

test("exited native process with inherited output pipes fails closed within drain budget", async () => {
  const { EventEmitter } = await import("node:events");
  let finish;
  const completion = new Promise(resolve => { finish = resolve; });
  const child = new EventEmitter();
  let destroyed = 0;
  child.stdout = { destroy() { destroyed++; } };
  child.stderr = { destroy() { destroyed++; finish({ stdout: "partial", stderr: "" }); } };
  completion.child = child;
  const result = execWithBoundedPipeDrain("fixture", [], {}, { execute: () => completion, drainMs: 10 });
  child.emit("exit", 0, null);
  await assert.rejects(result, { code: "APPCONTAINER_PIPE_DRAIN_TIMEOUT" });
  assert.equal(destroyed, 2);
  assert.equal(child.listenerCount("exit"), 0);
});

test("normal native process completion preserves output", async () => {
  const { EventEmitter } = await import("node:events");
  let finish;
  const completion = new Promise(resolve => { finish = resolve; });
  const child = new EventEmitter();
  child.stdout = child.stderr = { destroy() { assert.fail("normal output must not be discarded"); } };
  completion.child = child;
  const result = execWithBoundedPipeDrain("fixture", [], {}, { execute: () => completion, drainMs: 100 });
  child.emit("exit", 0, null);
  finish({ stdout: "complete", stderr: "" });
  assert.deepEqual(await result, { stdout: "complete", stderr: "" });
  assert.equal(child.listenerCount("exit"), 0);
});

test("timeout stays rejected even when original completion never settles", async () => {
  const { EventEmitter } = await import("node:events");
  const completion = new Promise(() => {});
  const child = new EventEmitter();
  let destroyed = 0;
  child.stdout = child.stderr = { destroy() { destroyed++; } };
  completion.child = child;
  const result = execWithBoundedPipeDrain("fixture", [], {}, { execute: () => completion, drainMs: 10 });
  child.emit("exit", 0, null);
  await assert.rejects(result, { code: "APPCONTAINER_PIPE_DRAIN_TIMEOUT" });
  assert.equal(destroyed, 2);
  assert.equal(child.listenerCount("exit"), 0);
});

test("spawn failure preserves original error without waiting for exit", async () => {
  const { EventEmitter } = await import("node:events");
  const error = Object.assign(new Error("spawn failure"), { code: "ENOENT" });
  const completion = Promise.reject(error);
  completion.child = new EventEmitter();
  const result = execWithBoundedPipeDrain("fixture", [], {}, { execute: () => completion });
  await assert.rejects(result, e => e === error);
  assert.equal(completion.child.listenerCount("exit"), 0);
});
