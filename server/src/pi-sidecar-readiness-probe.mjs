import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { open } from "node:fs/promises";

export const PI_READINESS_OUTPUT_LIMIT = 64 * 1024;
const CLEANUP_GRACE_MS = 2_000;
const RELEASE_FILE_LIMIT = 1024 * 1024;
const stages = [
  "runner_started", "sdk_import_started", "sdk_import_completed",
  "exports_check_started", "exports_check_completed",
  "package_version_read_started", "package_version_read_completed", "stdout_write_started",
];
const incompleteStages = new Map([
  ["sdk_import_started", "sdk_import"],
  ["exports_check_started", "exports_check"],
  ["package_version_read_started", "package_version_read"],
  ["stdout_write_started", "first_stdout"],
]);

const releaseFiles = {
  sidecar_lock_sha256: "../../scripts/pi-runtime/package-lock.json",
  runner_sha256: "../../scripts/pi-runtime/runner.mjs",
  readiness_service_sha256: "./pi-agent-execution-service.mjs",
  readiness_observer_sha256: "./pi-sidecar-readiness-probe.mjs",
};
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/u;

export function boundedReadinessVersion(value) {
  return typeof value === "string" && value.length <= 64 && versionPattern.test(value) ? value : null;
}

async function readReleaseArtifact(url, signal) {
  const handle = await open(url, "r");
  try {
    if (signal.aborted) return null;
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > RELEASE_FILE_LIMIT || signal.aborted) return null;
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead === stat.size && !signal.aborted ? buffer.subarray(0, stat.size) : null;
  } finally {
    await handle.close();
  }
}

export async function readPiReadinessRelease() {
  const controller = new AbortController();
  const release = Object.fromEntries(Object.keys(releaseFiles).map(key => [key, null]));
  release.pinned_package_version = null;
  // Release metadata is supplementary. A slow filesystem must not hide the process receipt.
  const reads = Promise.all(Object.entries(releaseFiles).map(async ([key, relative]) => {
    try {
      const bytes = await readReleaseArtifact(new URL(relative, import.meta.url), controller.signal);
      if (bytes === null || controller.signal.aborted) return;
      release[key] = createHash("sha256").update(bytes).digest("hex");
      if (key === "sidecar_lock_sha256") {
        const lock = JSON.parse(bytes.toString("utf8"));
        release.pinned_package_version = boundedReadinessVersion(
          lock?.packages?.["node_modules/@earendil-works/pi-coding-agent"]?.version,
        );
      }
    } catch {
      // A null field records which release identity could not be observed.
    }
  }));
  let deadline;
  await Promise.race([reads, new Promise(resolve => {
    deadline = setTimeout(() => {
      controller.abort();
      resolve();
    }, 1000);
  })]);
  clearTimeout(deadline);
  const complete = Object.keys(releaseFiles).every(key => release[key] !== null);
  return {
    ...release,
    identity_kind: "on_disk_probe_artifacts",
    probe_artifact_sha256: complete ? createHash("sha256").update(JSON.stringify(release)).digest("hex") : null,
  };
}

function createRunnerTrace(nonce, elapsed) {
  const prefix = "NEXA_PI_READINESS_V1 " + nonce + " ";
  const expectedIdentity = [process.pid, process.geteuid?.() ?? "na", process.getegid?.() ?? "na"].join(".");
  let pending = "";
  let comparison = "unavailable";
  const runnerPhases = [];
  return {
    comparison: () => comparison,
    phases: runnerPhases,
    append(chunk) {
      pending += chunk.toString("utf8");
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/u, "");
        pending = pending.slice(newline + 1);
        if (!line.startsWith(prefix)) continue;
        const [phase, runnerTime, detail, extra] = line.slice(prefix.length).split(" ");
        const index = stages.indexOf(phase);
        if (index === -1 || extra !== undefined || !/^\d{1,7}(?:\.\d{1,3})?$/u.test(runnerTime ?? "")) continue;
        const runnerElapsed = Number(runnerTime);
        if (runnerElapsed < (runnerPhases.at(-1)?.runner_elapsed_ms ?? 0)) continue;
        // Server receipt time and the runner's monotonic clock are separate observations.
        const row = { phase, elapsed_ms: elapsed(), runner_elapsed_ms: runnerElapsed };
        if (phase === "runner_started") {
          if (runnerPhases.length !== 0 || !/^(?:unavailable|\d+\.(?:\d+|na)\.(?:\d+|na))$/u.test(detail ?? "")) continue;
          comparison = detail === "unavailable" ? "unavailable"
            : detail === expectedIdentity ? "matched" : "mismatch";
        } else {
          if (runnerPhases.length === 0) continue;
          if (phase === "exports_check_completed") {
            if (!/^[0-6]$/u.test(detail ?? "")) continue;
            row.available_exports = Number(detail);
          } else if (phase === "package_version_read_completed") {
            if (detail !== undefined && boundedReadinessVersion(detail) === null) continue;
            row.package_version = detail ?? null;
          } else if (detail !== undefined) continue;
          const previous = stages.indexOf(runnerPhases.at(-1).phase);
          if (index !== previous + 1 && !(phase === "stdout_write_started" && previous < index)) continue;
        }
        runnerPhases.push(row);
      }
    },
  };
}

function timeoutPhase(timing, phases) {
  if (timing.spawn_ms === undefined) return "process_spawn";
  if (timing.exit_ms !== undefined) return "pipe_close";
  const phase = phases.at(-1)?.phase;
  if (timing.first_stdout_ms !== undefined && (phase === undefined || phase === "stdout_write_started")) {
    return "process_exit";
  }
  return phase === undefined ? "runner_startup" : incompleteStages.get(phase) ?? "runner_progress";
}

export function observePiSidecar({ nodeExecutable, runnerPath, cwd, timeoutMs, spawnProcess = spawn }) {
  const nonce = randomBytes(16).toString("hex");
  const started = performance.now();
  const elapsed = () => Math.round((performance.now() - started) * 1000) / 1000;
  const runnerTrace = createRunnerTrace(nonce, elapsed);
  const processTiming = {};
  const stdout = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let spawnError;
  let stopReason = null;
  let timedOutPhase = null;
  let forcedPipeClose = false;
  let killRequested = false;
  let signalAccepted = false;
  let child;

  return new Promise(resolve => {
    let deadline;
    let cleanupTimer;
    let finished = false;

    function finish(code, signal) {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(cleanupTimer);
      const spawned = processTiming.spawn_ms !== undefined;
      const exited = processTiming.exit_ms !== undefined;
      const pipesClosed = processTiming.stdout_close_ms !== undefined && processTiming.stderr_close_ms !== undefined;
      let cleanup = "unconfirmed";
      if (!spawned && spawnError && !child?.pid) cleanup = "not_spawned";
      else if (exited && pipesClosed) cleanup = forcedPipeClose ? "parent_pipes_detached" : "observed";
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        code: spawnError ?? code,
        failed: Boolean(spawnError || stopReason || signal || code !== 0),
        timedOut: stopReason === "timeout",
        diagnostics: {
          schema_version: 1,
          timeout_ms: timeoutMs,
          // Spawn supplies no alternate credentials. The runner also checks parent lineage and, where available, effective UID and GID.
          execution_identity: {
            mode: "inherited_mcp_service",
            comparison: spawned ? runnerTrace.comparison() : "not_started",
          },
          process: { ...processTiming },
          runner_phases: runnerTrace.phases.slice(),
          timed_out_phase: timedOutPhase,
          timed_out_phase_basis: timedOutPhase ? "last_observed_event" : null,
          termination: {
            scope: "runner_and_parent_pipes",
            reason: stopReason ?? (spawnError ? "spawn_or_process_error" : signal ? "signal" : null),
            requested: killRequested,
            signal_accepted: signalAccepted,
            signal: typeof signal === "string" && /^SIG[A-Z0-9]{1,12}$/u.test(signal) ? signal : null,
            cleanup,
          },
        },
      });
    }

    function detachPipes() {
      for (const stream of [child.stdout, child.stderr]) {
        if (stream && !stream.destroyed) {
          forcedPipeClose = true;
          stream.destroy();
        }
      }
    }

    function stop(reason) {
      if (finished || stopReason) return;
      stopReason = reason;
      if (reason === "timeout") timedOutPhase = timeoutPhase(processTiming, runnerTrace.phases);
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        killRequested = true;
        try {
          signalAccepted = child.kill("SIGKILL");
        } catch {
          // Report unconfirmed cleanup if no exit is observed.
        }
      } else if (processTiming.exit_ms !== undefined) {
        detachPipes();
      }
      cleanupTimer = setTimeout(() => {
        detachPipes();
        child.unref();
        finish(child.exitCode, child.signalCode);
      }, CLEANUP_GRACE_MS);
    }

    try {
      child = spawnProcess(nodeExecutable, [runnerPath, "status", "--readiness-trace", nonce], {
        cwd, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      spawnError = error?.code === "ENOENT" ? "ENOENT" : "SPAWN_ERROR";
      finish(null, null);
      return;
    }

    // The deadline includes the time spent constructing the child. The OS spawn call itself is synchronous.
    deadline = setTimeout(() => stop("timeout"), Math.max(0, timeoutMs - (performance.now() - started)));
    child.once("spawn", () => { processTiming.spawn_ms = elapsed(); });
    child.once("error", error => {
      spawnError = error?.code === "ENOENT" ? "ENOENT" : "PROCESS_ERROR";
      stop("process_error");
    });
    child.once("exit", () => { processTiming.exit_ms = elapsed(); });
    child.once("close", (code, signal) => {
      processTiming.close_ms = elapsed();
      // Node can emit child close from the final stream's close listener.
      queueMicrotask(() => finish(code, signal));
    });
    child.stdout.once("close", () => { processTiming.stdout_close_ms = elapsed(); });
    child.stderr.once("close", () => { processTiming.stderr_close_ms = elapsed(); });
    child.stdout.on("error", () => stop("stdout_error"));
    child.stderr.on("error", () => stop("stderr_error"));
    child.stdout.on("data", chunk => {
      processTiming.first_stdout_ms ??= elapsed();
      stdoutBytes += chunk.length;
      if (stdoutBytes <= PI_READINESS_OUTPUT_LIMIT) stdout.push(chunk);
      else stop("stdout_limit");
    });
    child.stderr.on("data", chunk => {
      const available = PI_READINESS_OUTPUT_LIMIT - stderrBytes;
      if (available > 0) runnerTrace.append(chunk.subarray(0, available));
      stderrBytes += chunk.length;
      if (stderrBytes > PI_READINESS_OUTPUT_LIMIT) stop("stderr_limit");
    });
  });
}
