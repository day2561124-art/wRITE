import test from "node:test";
import assert from "node:assert/strict";
import { createBoundedCleanup } from "../../server/src/nexa-appcontainer-cleanup-deadline.mjs";

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
test("cleanup verifies guardian before deleting and shares one attempt", async () => {
  const order = [];
  const cleanup = createBoundedCleanup({
    checkRoot: async () => { order.push("root"); return true; },
    verifyGuardian: async () => { order.push("guardian"); },
    removeRoot: async () => { order.push("remove"); },
  });
  const first = cleanup();
  assert.equal(cleanup(), first);
  await first;
  assert.deepEqual(order, ["root", "guardian", "remove"]);
  assert.equal(cleanup(), first);
});
test("absent root and rejected guardian never start deletion", async () => {
  let deleted = 0, verified = 0;
  const removeRoot = async () => { deleted++; };
  await createBoundedCleanup({checkRoot: async () => false, verifyGuardian: async () => { verified++; }, removeRoot})();
  const cleanup = createBoundedCleanup({checkRoot: async () => true, verifyGuardian: async () => { throw Error("unverified"); }, removeRoot});
  await assert.rejects(cleanup(), /unverified/);
  assert.equal(deleted, 0);
  assert.equal(verified, 0);
});
test("guardian deadline forbids a late deletion", async () => {
  const guard = deferred();
  let deleted = 0;
  const cleanup = createBoundedCleanup({ checkRoot: async () => true, verifyGuardian: () => guard.promise,
    removeRoot: async () => { deleted++; }, timeoutMs: 20 });
  const first = cleanup();
  await assert.rejects(first, {code:"SANDBOX_CLEANUP_DEADLINE"});
  guard.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cleanup(), first);
  assert.equal(deleted, 0);
});
test("in-flight deletion deadline never becomes success or retries", async () => {
  const deletion = deferred();
  let calls = 0;
  const cleanup = createBoundedCleanup({checkRoot: async () => true, verifyGuardian: async () => {},
    removeRoot: () => { calls++; return deletion.promise; }, timeoutMs:20});
  const first = cleanup();
  await assert.rejects(first, {code:"SANDBOX_CLEANUP_DEADLINE"});
  deletion.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cleanup(), first);
  await assert.rejects(cleanup(), {code:"SANDBOX_CLEANUP_DEADLINE"});
  assert.equal(calls, 1);
});
