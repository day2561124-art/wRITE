import test from "node:test";
import assert from "node:assert/strict";
import { execWithBoundedPipeDrain, execWithFixedGitFileCapture } from "../../server/src/nexa-appcontainer-pipe-drain.mjs";

test("file-backed child capture preserves stdout, stderr and rejects nonzero or oversized output", () => {
  const options = { timeout: 10000, maxBuffer: 64 };
  const result = execWithFixedGitFileCapture(process.execPath,
    ["-e", "process.stdout.write('out');process.stderr.write('err')"], options);
  assert.deepEqual(result, { stdout: "out", stderr: "err" });
  const binary = Buffer.from([0, 255, 128, 195, 40, 13, 10]);
  const raw = execWithFixedGitFileCapture(process.execPath,
    ["-e", "process.stdout.write(Buffer.from([0,255,128,195,40,13,10]));process.stderr.write(Buffer.from([255,0]))"],
    {...options, encoding:"buffer"});
  assert.deepEqual(raw.stdout, binary);
  assert.deepEqual(raw.stderr, Buffer.from([255,0]));
  assert.throws(() => execWithFixedGitFileCapture(process.execPath,
    ["-e", "process.stdout.write(Buffer.from([255,0]));process.exit(7)"],
    {...options, encoding:"buffer"}),
    e => e.code === "FIXED_GIT_CAPTURE_FAILED" && e.status === 7 &&
      Buffer.isBuffer(e.stdout) && e.stdout.equals(Buffer.from([255,0])));
  assert.throws(() => execWithFixedGitFileCapture(process.execPath,
    ["-e", "process.exit(7)"], options), e => e.code === "FIXED_GIT_CAPTURE_FAILED" && e.status === 7);
  assert.throws(() => execWithFixedGitFileCapture(process.execPath,
    ["-e", "process.stdout.write('x'.repeat(65))"], options), { code: "FIXED_GIT_CAPTURE_LIMIT" });
});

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

test("process with no exit or completion rejects at independent deadline", async () => {
  const { EventEmitter } = await import("node:events");
  const child = new EventEmitter();
  let kills = 0, stdoutDestroyed = 0, stderrDestroyed = 0;
  child.kill = () => { kills++; return true; };
  child.stdout = {destroy: () => { stdoutDestroyed++; }};
  child.stderr = {destroy: () => { stderrDestroyed++; }};
  const completion = new Promise(() => {});
  completion.child = child;
  const result = execWithBoundedPipeDrain("fixture", [], {timeout: 15},
    {execute: () => completion, drainMs: 10});
  await assert.rejects(result, {code: "APPCONTAINER_PROCESS_DEADLINE"});
  assert.equal(kills, 1);
  assert.equal(stdoutDestroyed, 1);
  assert.equal(stderrDestroyed, 1);
  assert.equal(child.listenerCount("exit"), 0);
});
