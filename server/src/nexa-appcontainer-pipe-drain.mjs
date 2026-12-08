// A process exit is not a complete output receipt. Bound the wait for
// inherited pipes after exit without weakening the caller's cleanup checks.
import { spawnSync } from "node:child_process";
import { mkdtempSync, openSync, closeSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// libuv before 1.53 may spin synchronously creating stdio pipes in a
// Windows AppContainer. Use only already-admitted reviewed Git in that
// fixed runner; ordinary host subprocess behavior is unchanged.
import { join as fixedGitJoin, isAbsolute as fixedGitIsAbsolute } from "node:path";

// The fixed runner owns both environment bindings. A partial or mismatched
// binding must never fall back to a PATH-selected executable.
export function resolveFixedReviewedGit(env = process.env) {
  if (process.platform !== "win32") return null;
  const tools = env.NEXA_SANDBOX_TOOLCHAIN;
  const pinned = env.NEXA_REVIEWED_GIT_EXECUTABLE;
  if (!tools && !pinned) return null;
  if (typeof tools !== "string" || !fixedGitIsAbsolute(tools) ||
      typeof pinned !== "string" ||
      pinned !== fixedGitJoin(tools, "reviewed-git", "cmd", "git.exe"))
    throw new Error("FIXED_REVIEWED_GIT_BINDING_REQUIRED");
  return pinned;
}

// The J-FIX service graph has several fixed Git callers. Keep ordinary host
// execFile behavior and its default output type; only the admitted fixed
// Windows Git runner uses file-backed capture.
export function createFixedReviewedGitExecFile(hostExecute) {
  return async (file, args, options = {}) => {
    const pinned = resolveFixedReviewedGit();
    if (!pinned) return hostExecute(file, args, options);
    if (file !== "git.exe" && file !== pinned)
      throw new Error("FIXED_REVIEWED_GIT_EXECUTABLE_MISMATCH");
    const encoding = options.encoding === "buffer" || options.encoding === null
      ? "buffer" : "utf8";
    if (options.encoding !== undefined && options.encoding !== null
        && options.encoding !== "buffer" && options.encoding !== "utf8"
        && options.encoding !== "utf-8")
      throw new Error("INVALID_FIXED_GIT_CAPTURE_ENCODING");
    try {
      return execWithFixedGitFileCapture(pinned, args, {
        ...options, maxBuffer: options.maxBuffer ?? 1024 * 1024, encoding
      });
    } catch (error) {
      if (error.code === "FIXED_GIT_CAPTURE_FAILED"
          && Number.isInteger(error.status) && error.status !== 0 && !error.signal)
        error.code = error.status;
      throw error;
    }
  };
}

export function usesFixedGitFileCapture(file) {
  return process.platform === "win32" && !!process.env.NEXA_SANDBOX_TOOLCHAIN &&
    file === process.env.NEXA_REVIEWED_GIT_EXECUTABLE;
}

export function execWithFixedGitFileCapture(file, args, options) {
  const { cwd, env, timeout, maxBuffer = 16384, windowsHide = true } = options;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 ||
      !Number.isSafeInteger(maxBuffer) || maxBuffer <= 0 || maxBuffer > 8 * 1024 * 1024)
    throw new Error("INVALID_FIXED_GIT_CAPTURE_BOUNDS");
  const scratch = mkdtempSync(path.join(tmpdir(), "nexa-git-capture-"));
  let out, err;
  const readBounded = fd => {
    const buffer = Buffer.alloc(maxBuffer + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, size);
      if (n === 0) break;
      size += n;
    }
    if (size > maxBuffer)
      throw Object.assign(new Error("FIXED_GIT_CAPTURE_LIMIT"), { code: "FIXED_GIT_CAPTURE_LIMIT" });
    const bytes = buffer.subarray(0, size);
    return options.encoding === "buffer" ? bytes : bytes.toString("utf8");
  };
  try {
    out = openSync(path.join(scratch, "stdout"), "wx+", 0o600);
    err = openSync(path.join(scratch, "stderr"), "wx+", 0o600);
    const result = spawnSync(file, args, {
      cwd, env, timeout, windowsHide, shell: false,
      killSignal: "SIGKILL", stdio: ["ignore", out, err]
    });
    if (result.error) throw result.error;
    const stdout = readBounded(out), stderr = readBounded(err);
    if (result.status !== 0 || result.signal)
      throw Object.assign(new Error("FIXED_GIT_CAPTURE_FAILED"), {
        code: "FIXED_GIT_CAPTURE_FAILED", status: result.status, signal: result.signal, stdout, stderr
      });
    return { stdout, stderr };
  } finally {
    try { if (out !== undefined) closeSync(out); }
    finally {
      try { if (err !== undefined) closeSync(err); }
      finally { rmSync(scratch, { recursive: true, force: true }); }
    }
  }
}

export function execWithBoundedPipeDrain(file, args, options, { execute, drainMs = 2000 } = {}) {
  const completion = execute(file, args, options);
  const child = completion.child;
  return new Promise((resolve, reject) => {
    let timer, settled = false;
    const finish = (callback, value) => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      callback(value);
      return true;
    };
    const onExit = () => {
      timer = setTimeout(() => {
        const error = Object.assign(new Error("APPCONTAINER_PIPE_DRAIN_TIMEOUT"), { code: "APPCONTAINER_PIPE_DRAIN_TIMEOUT" });
        if (!finish(reject, error)) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, drainMs);
    };
    // execFile's timeout requests termination, but its promise may never
    // settle if a native child never emits exit. Bound that case separately.
    let deadline;
    const clearDeadline = () => {
      clearTimeout(deadline);
      child.removeListener("exit", clearDeadline);
    };
    if (Number.isFinite(options?.timeout) && options.timeout > 0) {
      deadline = setTimeout(() => {
        clearDeadline();
        const error = Object.assign(new Error("APPCONTAINER_PROCESS_DEADLINE"), { code: "APPCONTAINER_PROCESS_DEADLINE" });
        if (!finish(reject, error)) return;
        try { child.kill(options.killSignal ?? "SIGTERM"); } catch {}
        child.stdout?.destroy();
        child.stderr?.destroy();
        // This is a failure, not evidence of process-tree termination.
        // The enclosing native job remains responsible for final cleanup.
      }, options.timeout + drainMs);
      child.once("exit", clearDeadline);
    }
    child.once("exit", onExit);
    completion.then(value => { clearDeadline(); finish(resolve, value); },
      error => { clearDeadline(); finish(reject, error); });
  });
}
