import { performance } from "node:perf_hooks";

// The deadline is an observation boundary, not cancellation of native I/O.
// A timed-out attempt stays rejected even if its underlying I/O finishes.
export function createBoundedCleanup({ checkRoot, verifyGuardian, removeRoot, timeoutMs = 20000 }) {
  let attempt;
  return function cleanup() {
    if (attempt) return attempt;
    const deadline = performance.now() + timeoutMs;
    const deadlineError = () => Object.assign(new Error("SANDBOX_CLEANUP_DEADLINE"), { code: "SANDBOX_CLEANUP_DEADLINE" });
    const assertTime = () => { if (performance.now() >= deadline) throw deadlineError(); };
    let timer;
    const pending = Promise.resolve().then(async () => {
      const exists = await checkRoot();
      assertTime();
      if (!exists) return;
      await verifyGuardian();
      assertTime();
      await removeRoot();
      assertTime();
    });
    attempt = Promise.race([pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(deadlineError()), timeoutMs);
    })]).finally(() => clearTimeout(timer));
    return attempt;
  };
}
