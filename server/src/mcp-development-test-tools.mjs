import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  controlledProcessEnvironment,
  createBoundedOutputCollector,
  redactProcessOutput,
  terminateProcessTree,
} from "./process-control.mjs";
import { projectRoot, releaseRoot } from "./project-paths.mjs";
import { loadProductionMultiProjectRelease } from "./nexa-multi-project-verification.mjs";
import { markScopedTestPreDispatchFailure } from "./mcp-scoped-test-rejection-recovery.mjs";
import { isFixedIsolatedSuite, isMultiProjectIsolatedSuite, runFixedIsolatedVerification } from "./mcp-fixed-isolated-verification.mjs";
import { buildDevelopmentVerificationManifest } from "./mcp-verification-manifest.mjs";
import { workspaceExecutionProvenance } from "./mcp-development-readonly-tools.mjs";
import { resolveDevWorkspaceExecutionContext } from "./mcp-development-workstream-tools.mjs";
import {
  beginDevJournalOperation,
  completeDevJournalOperation,
  computeWorkspaceSnapshot,
  failDevJournalOperation,
  markDevJournalDegraded,
} from "./mcp-development-journal-tools.mjs";

export const DEV_TEST_SUITES = Object.freeze([
  "mcp",
  "mcp_core",
  "mcp_pi_postseal",
  "mcp_hermetic_core",
  "mcp_hermetic_manifest",
  "mcp_multi_project_core",
  "mcp_multi_project_git",
  "mcp_jfix_core",
  "mcp_jfix_git",
  "mcp_infrastructure",
  "mcp_reliability",
  "mcp_tunnel",
  "affected",
  "communication",
  "world_simulation",
  "cognition",
  "memory_retrieval",
  "all",
]);
export const DEV_TEST_OUTPUT_MAX_CHARACTERS = 128 * 1024;

const productionSuiteDefinitions = Object.freeze({
  mcp: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/tools/mcp-contract.test.mjs"]),
    timeoutMs: 2_400_000,
  }),
  mcp_pi_postseal: Object.freeze({executable:process.execPath,argv:Object.freeze(["tests/tools/mcp-pi-postseal.test.mjs"]),timeoutMs:600_000}),
  mcp_hermetic_core: Object.freeze({ executable: process.execPath, argv: Object.freeze(["tests/tools/mcp-hermetic-core.test.mjs"]), timeoutMs: 120_000 }),
  mcp_hermetic_manifest: Object.freeze({ executable: process.execPath, argv: Object.freeze(["tests/mcp/mcp-verification-manifest.test.mjs"]), timeoutMs: 120_000 }),
  mcp_multi_project_core: Object.freeze({ executable: process.execPath, argv: Object.freeze(["tests/tools/nexa-multi-project-core.test.mjs"]), timeoutMs: 120_000 }),
  mcp_multi_project_git: Object.freeze({ executable: process.execPath, argv: Object.freeze(["tests/tools/nexa-multi-project-git.test.mjs"]), timeoutMs: 120_000 }),
  mcp_jfix_core: Object.freeze({ executable: process.execPath, argv: Object.freeze(["tests/tools/nexa-jfix-core.test.mjs"]), timeoutMs: 120_000 }),
  mcp_jfix_git: Object.freeze({ executable: process.execPath, argv: Object.freeze(["tests/tools/nexa-jfix-git.test.mjs"]), timeoutMs: 120_000 }),
  mcp_core: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/tools/mcp-core.test.mjs"]),
    timeoutMs: 900_000,
  }),
  mcp_infrastructure: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/tools/mcp-infrastructure.test.mjs"]),
    timeoutMs: 1_500_000,
    cleanupPort: 8787,
  }),
  mcp_reliability: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/tools/mcp-reliability.test.mjs"]),
    timeoutMs: 1_500_000,
    cleanupPort: 8787,
  }),
  mcp_tunnel: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/mcp-tunnel-launcher.test.mjs"]),
    timeoutMs: 600_000,
    // Tunnel fixtures own dynamic ports and verify their own listener identities.
    // Never reap a new unrelated listener on the operator's shared8787 port.
    fixedEnvironment: Object.freeze({WRITER_WORKBENCH_PROBE_CREDENTIAL_FILE:''}),
  }),
  affected: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/run-affected.mjs"]),
    timeoutMs: 7_200_000,
    cleanupPort: 8787,
  }),
  communication: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/run-communication.mjs"]),
    timeoutMs: 1_800_000,
  }),
  world_simulation: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/run-world-simulation.mjs"]),
    timeoutMs: 3_600_000,
  }),
  cognition: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/run-cognition.mjs"]),
    timeoutMs: 2_700_000,
  }),
  memory_retrieval: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/run-memory-retrieval.mjs"]),
    timeoutMs: 1_800_000,
  }),
  all: Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(["tests/run-all.mjs"]),
    timeoutMs: 7_200_000,
    cleanupPort: 8787,
  }),
});

const productionLockPath = path.join(projectRoot, "tests", ".tmp", "dev-run-tests.lock");
export const DEV_TEST_LAST_RESULT_TEXT_MAX_CHARACTERS = 12 * 1024;

let activeChild = null;

function signalOwnedTestGroup(child, signal = "SIGKILL") {
  if (!Number.isInteger(child?.pid) || child.pid <= 1) return;
  // On POSIX the test is launched as a new process-group leader. Signal
  // that exact owned group even when its immediate child has already exited.
  try { process.kill(-child.pid, signal); }
  catch (error) { if (error?.code !== "ESRCH") throw error; }
}

function stopOwnedTestProcess(child) {
  if (process.platform === "win32") terminateProcessTree(child);
  else signalOwnedTestGroup(child);
}

process.once("exit", () => {
  if (activeChild) stopOwnedTestProcess(activeChild);
});

const controlledEnvironment = controlledProcessEnvironment;
const createBoundedCollector = createBoundedOutputCollector;
export const redactTestOutput = redactProcessOutput;

function externalProcessHandle(pid) {
  return {
    pid,
    exitCode: null,
    killed: false,
    kill() {
      try {
        process.kill(pid);
      } catch {
        // The process may already have exited.
      }
    },
  };
}

function windowsListeningPids(port) {
  if (process.platform !== "win32" || !port) return new Set();
  const result = spawnSync("netstat.exe", ["-ano", "-p", "tcp"], {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });
  if (result.error || result.status !== 0) return new Set();
  const pids = new Set();
  for (const line of result.stdout.split(/\r?\n/u)) {
    const columns = line.trim().split(/\s+/u);
    if (columns.length < 5 || columns[3]?.toUpperCase() !== "LISTENING") continue;
    const localAddress = columns[1] ?? "";
    if (!localAddress.endsWith(`:${port}`)) continue;
    const pid = Number.parseInt(columns.at(-1), 10);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return pids;
}

async function wait(milliseconds) {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function cleanupNewPortListeners(port, originalPids) {
  if (process.platform !== "win32" || !port) return null;
  let newPids = new Set(
    [...windowsListeningPids(port)].filter((pid) => !originalPids.has(pid)),
  );
  if (newPids.size === 0) return null;

  for (const pid of newPids) terminateProcessTree(externalProcessHandle(pid));
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await wait(100);
    newPids = new Set(
      [...windowsListeningPids(port)].filter((pid) => !originalPids.has(pid)),
    );
    if (newPids.size === 0) return null;
  }
  return `Could not release port ${port}; remaining listener PIDs: ${[...newPids].join(", ")}.`;
}

function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function removeStaleLock(lockPath) {
  try {
    const record = JSON.parse(await readFile(lockPath, "utf8"));
    if (record.hostname !== os.hostname()) return false;

    const childPid = Number.isInteger(record.child_pid) ? record.child_pid : null;
    if (childPid) {
      if (isProcessRunning(childPid) || isProcessRunning(record.owner_pid)) return false;
      await rm(lockPath, { force: true });
      return true;
    }

    const ownerPid = Number.isInteger(record.owner_pid)
      ? record.owner_pid
      : (Number.isInteger(record.pid) ? record.pid : null);
    if (!ownerPid || !isProcessRunning(ownerPid)) {
      await rm(lockPath, { force: true });
      return true;
    }

    // Legacy locks recorded only the long-lived MCP server PID. If this is
    // our own server process and no test child is active, the lock is orphaned.
    if (
      Number.isInteger(record.pid)
      && !Number.isInteger(record.owner_pid)
      && ownerPid === process.pid
      && activeChild === null
    ) {
      await rm(lockPath, { force: true });
      return true;
    }
  } catch {
    // An unreadable lock is treated as active instead of being removed unsafely.
  }
  return false;
}

async function acquireRunLock(lockPath, suite) {
  await mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(`${JSON.stringify({
        owner_pid: process.pid,
        child_pid: null,
        hostname: os.hostname(),
        suite,
        started_at: new Date().toISOString(),
      })}\n`, "utf8");
      return handle;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (attempt === 0 && await removeStaleLock(lockPath)) continue;
      return null;
    }
  }
  return null;
}

// Recovery uses the same runner lease as execution. Holding it fences new runs
// while the integration service inspects and cleans an interrupted worktree.
export async function acquireDevTestRecoveryLease(lockPath = productionLockPath, candidateId) {
  const handle = await acquireRunLock(lockPath, `integration_recovery:${candidateId}`);
  if (!handle) throw new Error("TEST_RUN_LOCK_BUSY");
  return () => releaseRunLock(handle, lockPath);
}

async function bindRunLockToChild(handle, suite, childPid) {
  if (!handle || !Number.isInteger(childPid) || childPid <= 0) return;
  const record = `${JSON.stringify({
    owner_pid: process.pid,
    child_pid: childPid,
    hostname: os.hostname(),
    suite,
    started_at: new Date().toISOString(),
  })}\n`;
  await handle.truncate(0);
  await handle.write(record, 0, "utf8");
}

async function releaseRunLock(handle, lockPath) {
  if (!handle) return;
  await handle.close().catch(() => {});
  await rm(lockPath, { force: true }).catch(() => {});
}

function lastResultPathForLock(lockPath) {
  return path.join(path.dirname(lockPath), "dev-run-tests.last.json");
}

function tailText(value, maxCharacters = DEV_TEST_LAST_RESULT_TEXT_MAX_CHARACTERS) {
  const text = typeof value === "string" ? value : "";
  return text.length > maxCharacters ? text.slice(-maxCharacters) : text;
}

async function persistLastRunResult(resultPath, result) {
  await mkdir(path.dirname(resultPath), { recursive: true });
  const record = {
    suite: result.suite,
    execution_ok: result.execution_ok === true,
    passed: result.passed === true,
    exit_code: Number.isInteger(result.exit_code) ? result.exit_code : null,
    signal: typeof result.signal === "string" ? result.signal : null,
    timed_out: result.timed_out === true,
    duration_ms: Number.isFinite(result.duration_ms) ? Math.max(0, result.duration_ms) : null,
    total_wall_clock_ms: Number.isFinite(result.total_wall_clock_ms) ? Math.max(0, result.total_wall_clock_ms) : null,
    workspace_snapshot_id: typeof result.workspace_snapshot_id === "string" ? result.workspace_snapshot_id : null,
    head: typeof result.head === "string" ? result.head : null,
    changed_artifact_count: Number.isFinite(result.changed_artifact_count) ? result.changed_artifact_count : null,
    verification_manifest: result.verification_manifest ?? null,
    verification_manifest_sha256: result.verification_manifest_sha256 ?? null,
    ...snapshotJournalTelemetry({ diagnostics: result.snapshot_diagnostics }),
    ...(result.verification_manifest?.isolation_evidence ? { ...result.verification_manifest.isolation_evidence,
      verification_route: result.verification_manifest.isolation_evidence.route } : {}),
    stdout_truncated: result.stdout_truncated === true,
    stderr_truncated: result.stderr_truncated === true,
    stdout_tail: tailText(result.stdout),
    stderr_tail: tailText(result.stderr),
    completed_at: new Date().toISOString(),
  };
  const temporaryPath = `${resultPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(record)}\n`, "utf8");
  try {
    await rename(temporaryPath, resultPath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}

function baseResult(suite, startedAt) {
  return {
    suite,
    execution_ok: false,
    passed: false,
    exit_code: null,
    signal: null,
    timed_out: false,
    duration_ms: Math.max(0, Date.now() - startedAt),
    stdout: "",
    stderr: "",
    stdout_truncated: false,
    stderr_truncated: false,
  };
}

function snapshotJournalTelemetry(snapshot) {
  const diagnostics = snapshot?.diagnostics ?? {};
  return {
    snapshot_total_ms: Number.isFinite(diagnostics.total_ms) ? diagnostics.total_ms : null,
    snapshot_git_head_ms: Number.isFinite(diagnostics.git_head_ms) ? diagnostics.git_head_ms : null,
    snapshot_git_status_ms: Number.isFinite(diagnostics.git_status_ms) ? diagnostics.git_status_ms : null,
    snapshot_root_resolve_ms: Number.isFinite(diagnostics.root_resolve_ms) ? diagnostics.root_resolve_ms : null,
    snapshot_artifact_capture_ms: Number.isFinite(diagnostics.artifact_capture_ms) ? diagnostics.artifact_capture_ms : null,
    snapshot_capture_concurrency_limit: Number.isFinite(diagnostics.capture_concurrency_limit) ? diagnostics.capture_concurrency_limit : null,
    snapshot_capture_peak_concurrency: Number.isFinite(diagnostics.capture_peak_concurrency) ? diagnostics.capture_peak_concurrency : null,
    snapshot_capture_task_count: Number.isFinite(diagnostics.capture_task_count) ? diagnostics.capture_task_count : null,
    snapshot_fingerprint_cache_eligible: diagnostics.fingerprint_cache_eligible === true,
    snapshot_fingerprint_cache_source: ["none", "memory", "persistent"].includes(diagnostics.fingerprint_cache_source) ? diagnostics.fingerprint_cache_source : "none",
    snapshot_fingerprint_cache_persistent_loaded: diagnostics.fingerprint_cache_persistent_loaded === true,
    snapshot_fingerprint_cache_source_entry_count: Number.isFinite(diagnostics.fingerprint_cache_source_entry_count) ? diagnostics.fingerprint_cache_source_entry_count : null,
    snapshot_fingerprint_cache_hit_count: Number.isFinite(diagnostics.fingerprint_cache_hit_count) ? diagnostics.fingerprint_cache_hit_count : null,
    snapshot_fingerprint_cache_miss_count: Number.isFinite(diagnostics.fingerprint_cache_miss_count) ? diagnostics.fingerprint_cache_miss_count : null,
    snapshot_fingerprint_cache_racy_miss_count: Number.isFinite(diagnostics.fingerprint_cache_racy_miss_count) ? diagnostics.fingerprint_cache_racy_miss_count : null,
    snapshot_fingerprint_cache_reused_bytes: Number.isFinite(diagnostics.fingerprint_cache_reused_bytes) ? diagnostics.fingerprint_cache_reused_bytes : null,
    snapshot_fingerprint_versioned_artifact_count: Number.isFinite(diagnostics.fingerprint_versioned_artifact_count) ? diagnostics.fingerprint_versioned_artifact_count : null,
    snapshot_fingerprint_version_recheck_ms: Number.isFinite(diagnostics.fingerprint_version_recheck_ms) ? diagnostics.fingerprint_version_recheck_ms : null,
    snapshot_fingerprint_version_recheck_count: Number.isFinite(diagnostics.fingerprint_version_recheck_count) ? diagnostics.fingerprint_version_recheck_count : null,
    snapshot_fingerprint_cache_published: diagnostics.fingerprint_cache_published === true,
    snapshot_fingerprint_cache_persistent_published: diagnostics.fingerprint_cache_persistent_published === true,
    snapshot_authority_available: diagnostics.authority_available === true,
    snapshot_authority_query_attempted: diagnostics.authority_query_attempted === true,
    snapshot_authority_reused: diagnostics.authority_reused === true,
    snapshot_authority_source: diagnostics.authority_source === "mcp_http_parent" ? "mcp_http_parent" : "none",
    snapshot_authority_miss_reason: typeof diagnostics.authority_miss_reason === "string" ? diagnostics.authority_miss_reason : null,
    snapshot_authority_watch_state: ["starting", "synchronizing", "healthy", "unknown", "failed", "unhealthy"].includes(diagnostics.authority_watch_state) ? diagnostics.authority_watch_state : "unknown",
    snapshot_authority_epoch: Number.isFinite(diagnostics.authority_epoch) ? diagnostics.authority_epoch : null,
    snapshot_authority_workspace_epoch: Number.isFinite(diagnostics.authority_workspace_epoch) ? diagnostics.authority_workspace_epoch : null,
    snapshot_authority_query_ms: Number.isFinite(diagnostics.authority_query_ms) ? diagnostics.authority_query_ms : null,
    snapshot_authority_sync_attempted: diagnostics.authority_sync_attempted === true,
    snapshot_authority_sync_started: diagnostics.authority_sync_started === true,
    snapshot_authority_sync_completed: diagnostics.authority_sync_completed === true,
    snapshot_authority_sync_reason: typeof diagnostics.authority_sync_reason === "string" ? diagnostics.authority_sync_reason : null,
    snapshot_authority_sync_change_epoch: Number.isFinite(diagnostics.authority_sync_change_epoch) ? diagnostics.authority_sync_change_epoch : null,
    snapshot_authority_published: diagnostics.authority_published === true,
    snapshot_authority_publish_ms: Number.isFinite(diagnostics.authority_publish_ms) ? diagnostics.authority_publish_ms : null,
    snapshot_manifest_finalize_ms: Number.isFinite(diagnostics.manifest_finalize_ms) ? diagnostics.manifest_finalize_ms : null,
    snapshot_consistency_recheck_ms: Number.isFinite(diagnostics.consistency_recheck_ms) ? diagnostics.consistency_recheck_ms : null,
    snapshot_consistency_attempt_count: Number.isFinite(diagnostics.consistency_attempt_count) ? diagnostics.consistency_attempt_count : null,
    snapshot_consistency_retry_count: Number.isFinite(diagnostics.consistency_retry_count) ? diagnostics.consistency_retry_count : null,
    snapshot_mutation_generation_start: Number.isFinite(diagnostics.mutation_generation_start) ? diagnostics.mutation_generation_start : null,
    snapshot_mutation_generation_end: Number.isFinite(diagnostics.mutation_generation_end) ? diagnostics.mutation_generation_end : null,
    snapshot_status_bytes: Number.isFinite(diagnostics.status_bytes) ? diagnostics.status_bytes : null,
    snapshot_hashed_artifact_count: Number.isFinite(diagnostics.hashed_artifact_count) ? diagnostics.hashed_artifact_count : null,
    snapshot_hashed_bytes: Number.isFinite(diagnostics.hashed_bytes) ? diagnostics.hashed_bytes : null,
    snapshot_unhashed_file_count: Number.isFinite(diagnostics.unhashed_file_count) ? diagnostics.unhashed_file_count : null,
    snapshot_directory_count: Number.isFinite(diagnostics.directory_count) ? diagnostics.directory_count : null,
    snapshot_modified_count: Number.isFinite(diagnostics.modified_count) ? diagnostics.modified_count : null,
    snapshot_added_count: Number.isFinite(diagnostics.added_count) ? diagnostics.added_count : null,
    snapshot_deleted_count: Number.isFinite(diagnostics.deleted_count) ? diagnostics.deleted_count : null,
    snapshot_untracked_count: Number.isFinite(diagnostics.untracked_count) ? diagnostics.untracked_count : null,
  };
}

async function prepareWorkspaceDependencyBridge(context, dependencyRoot) {
  if (!["isolated_worktree", "integration_worktree"].includes(context?.workspace_type)) {
    return async () => {};
  }
  const repositoryRoot = path.resolve(context.root);
  const sourcePath = path.join(path.resolve(dependencyRoot), "node_modules");
  const bridgePath = path.join(repositoryRoot, "node_modules");
  const sourceInfo = await lstat(sourcePath);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
    throw new Error("Project node_modules must be a real directory before isolated test execution.");
  }
  const sourceRealPath = await realpath(sourcePath);
  try {
    const existing = await lstat(bridgePath);
    if (existing.isDirectory() && !existing.isSymbolicLink()) {
      return async () => {};
    }
    if (!existing.isSymbolicLink()) {
      throw new Error("Workspace node_modules exists but is not a server-owned dependency bridge or directory.");
    }
    const existingRealPath = await realpath(bridgePath);
    if (existingRealPath !== sourceRealPath) {
      throw new Error("Workspace node_modules dependency bridge points outside the project dependency root.");
    }
    return async () => {};
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  await symlink(sourceRealPath, bridgePath, process.platform === "win32" ? "junction" : "dir");
  const linkedRealPath = await realpath(bridgePath);
  if (linkedRealPath !== sourceRealPath) {
    await unlink(bridgePath).catch(() => {});
    throw new Error("Workspace dependency bridge verification failed.");
  }
  return () => cleanupDevTestDependencyBridge(repositoryRoot, dependencyRoot);
}

export async function cleanupDevTestDependencyBridge(repositoryRoot, dependencyRoot) {
  const bridgePath = path.join(repositoryRoot, "node_modules");
  const info = await lstat(bridgePath).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return;
  if (!info.isSymbolicLink()) {
    throw new Error("Workspace dependency bridge changed type during test execution; cleanup refused.");
  }
  const currentRealPath = await realpath(bridgePath);
  if (currentRealPath !== await realpath(path.join(dependencyRoot, "node_modules"))) {
    throw new Error("Workspace dependency bridge target changed during test execution; cleanup refused.");
  }
  await unlink(bridgePath);
}

async function runDefinition(suite, definition, outputMaxCharacters, lockHandle, repositoryRoot, dependencyRoot) {
  const startedAt = Date.now();
  const stdout = createBoundedCollector(outputMaxCharacters);
  const stderr = createBoundedCollector(outputMaxCharacters);
  const originalPortPids = windowsListeningPids(definition.cleanupPort);
  let child;
  let timedOut = false;
  let spawnError = null;
  let exitCode = null;
  let signal = null;

  try {
    child = spawn(definition.executable, [...definition.argv], {
      cwd: repositoryRoot,
      env: controlledEnvironment({
        ...definition.fixedEnvironment,
        WRITER_WORKBENCH_DEPENDENCY_ROOT: path.resolve(dependencyRoot),
      }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      detached: process.platform !== "win32",
    });
    activeChild = child;
    await bindRunLockToChild(lockHandle, suite, child.pid);
  } catch (error) {
    spawnError = error;
  }

  if (child) {
    child.stdout.on("data", (chunk) => stdout.append(chunk));
    child.stderr.on("data", (chunk) => stderr.append(chunk));

    await new Promise((resolve) => {
      let settled = false;
      let forceSettleTimer;
      const finish = (code, childSignal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(forceSettleTimer);
        exitCode = Number.isInteger(code) ? code : null;
        signal = typeof childSignal === "string" ? childSignal : null;
        resolve();
      };
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        stopOwnedTestProcess(child);
        forceSettleTimer = setTimeout(() => finish(null, null), 5_000);
        forceSettleTimer.unref?.();
      }, definition.timeoutMs);
      timeoutTimer.unref?.();

      child.once("error", (error) => {
        spawnError = error;
        finish(null, null);
      });
      child.once("close", finish);
    });
  }

  if (activeChild === child) activeChild = null;
  const cleanupError = await cleanupNewPortListeners(
    definition.cleanupPort,
    originalPortPids,
  );
  const stdoutResult = stdout.finish();
  const stderrResult = stderr.finish();
  const errorMessages = [];
  if (spawnError) errorMessages.push(`Test process failed to start: ${spawnError.message}`);
  if (cleanupError) errorMessages.push(cleanupError);
  const extraError = redactTestOutput(errorMessages.join("\n"));

  return {
    suite,
    execution_ok: !spawnError && !cleanupError,
    passed: !spawnError && !cleanupError && !timedOut && exitCode === 0,
    failure_code: spawnError ? "TEST_PROCESS_SPAWN_FAILED"
      : cleanupError ? "TEST_PORT_CLEANUP_FAILED" : null,
    exit_code: exitCode,
    signal,
    timed_out: timedOut,
    duration_ms: Math.max(0, Date.now() - startedAt),
    stdout: stdoutResult.text,
    stderr: [stderrResult.text, extraError].filter(Boolean).join("\n"),
    stdout_truncated: stdoutResult.truncated,
    stderr_truncated: stderrResult.truncated,
  };
}

function sharedTestWorkspaceContext() {
  return {
    workspace_id: "dev_workspace_shared_repository_v1",
    workstream_id: null,
    workspace_type: "shared",
    root: projectRoot,
    branch: "main",
    base_head: null,
    current_head: null,
  };
}

export function createDevTestRunner({
  suiteDefinitions = productionSuiteDefinitions,
  lockPath = productionLockPath,
  resultPath = lastResultPathForLock(lockPath),
  outputMaxCharacters = DEV_TEST_OUTPUT_MAX_CHARACTERS,
  workspaceContextResolver = async () => sharedTestWorkspaceContext(),
  dependencyRoot = process.env.WRITER_WORKBENCH_DEPENDENCY_ROOT?.trim() || projectRoot,
  multiProjectRelease, // trusted constructor-only release setting; default disabled
  journal = { begin: beginDevJournalOperation, complete: completeDevJournalOperation,
    fail: failDevJournalOperation, markDegraded: markDevJournalDegraded },
} = {}) {
  return async function runTests(input = {}) {
    const { usesScopedAdminDispatcherRoot } = await import("./mcp-powershell-maintenance-tools.mjs");
    const scoped = usesScopedAdminDispatcherRoot();
    if (isMultiProjectIsolatedSuite(input?.suite) && (!scoped || multiProjectRelease?.enabled !== true)) {
      throw markScopedTestPreDispatchFailure(Object.assign(new Error("MULTI_PROJECT_VERIFICATION_DISABLED"),{code:"MULTI_PROJECT_VERIFICATION_DISABLED"}));
    }
    if (scoped && !isFixedIsolatedSuite(input?.suite)) {
      throw markScopedTestPreDispatchFailure(Object.assign(new Error("Use workspace.powershell_isolated to test under the scoped dispatcher."),
        { code: "ISOLATED_VERIFICATION_REQUIRED" }));
    }
    const startedAt = Date.now();
    const suite = input?.suite;
    const definition = suiteDefinitions[suite];
    if (!definition || !DEV_TEST_SUITES.includes(suite)) {
      throw new Error(`suite must be one of: ${DEV_TEST_SUITES.join(", ")}.`);
    }

    let context;
    let lockHandle;
    try {
      lockHandle = await acquireRunLock(lockPath, suite);
    } catch (error) {
      return {
        ...baseResult(suite, startedAt),
        stderr: redactTestOutput(`Could not acquire test-run lock: ${error.message}`),
      };
    }
    if (!lockHandle) {
      return {
        ...baseResult(suite, startedAt),
        stderr: "Another dev_run_tests invocation is already running.",
        failure_code: "TEST_RUN_LOCK_BUSY",
      };
    }

    try {
      context = await workspaceContextResolver(
        { workspace_id: input?.workspace_id },
        { mutation: true },
      );
    } catch (error) {
      await releaseRunLock(lockHandle, lockPath);
      return {
        ...baseResult(suite, startedAt),
        stderr: redactTestOutput(`Could not resolve workspace execution context: ${error.message}`),
      };
    }

    let journalOperation;
    let workspaceSnapshot;
    try {
      // A fixed isolated gate takes fresh local evidence at both boundaries.
      // Ordinary development runners keep their existing snapshot reuse policy.
      workspaceSnapshot = await computeWorkspaceSnapshot(context, scoped ? {
        allowParentSnapshotAuthority: false, allowMemoryFingerprintCache: false,
      } : {});
      journalOperation = await journal.begin({
        operation_type: "test_evidence",
        tool_name: "dev_run_tests",
        workstream_id: context.workstream_id,
        workspace_id: context.workspace_id,
        result: {
          suite,
          workspace_snapshot_id: workspaceSnapshot.workspace_snapshot_id,
          head: workspaceSnapshot.head,
          changed_artifact_count: workspaceSnapshot.changed_artifact_count,
          ...snapshotJournalTelemetry(workspaceSnapshot),
        },
      });
    } catch (error) {
      await releaseRunLock(lockHandle, lockPath);
      return {
        ...baseResult(suite, startedAt),
        stderr: redactTestOutput(`Could not establish test provenance before execution: ${error.message}`),
        workspace_context: workspaceExecutionProvenance(context),
      };
    }

    let dependencyBridgeCleanup = async () => {};
    try {
      if (!scoped) dependencyBridgeCleanup = await prepareWorkspaceDependencyBridge(context, dependencyRoot);
    } catch (error) {
      try {
        await journal.fail(journalOperation.operation_id, {
          result: {
            suite,
            execution_ok: false,
            passed: false,
            reason: `dependency_bridge_setup_failed:${String(error.message).slice(0, 512)}`,
            workspace_snapshot_id: workspaceSnapshot.workspace_snapshot_id,
            head: workspaceSnapshot.head,
            changed_artifact_count: workspaceSnapshot.changed_artifact_count,
            total_wall_clock_ms: Math.max(0, Date.now() - startedAt),
            ...snapshotJournalTelemetry(workspaceSnapshot),
          },
        });
      } catch (journalError) {
        await journal.markDegraded(`dev_run_tests setup failure terminal append failed: ${journalError.message}`, journalOperation.operation_id);
      }
      await releaseRunLock(lockHandle, lockPath);
      return {
        ...baseResult(suite, startedAt),
        stderr: redactTestOutput(`Could not prepare workspace dependency bridge: ${error.message}`),
        operation_id: journalOperation.operation_id,
        workspace_snapshot_id: workspaceSnapshot.workspace_snapshot_id,
        snapshot_diagnostics: workspaceSnapshot.diagnostics ?? null,
        total_wall_clock_ms: Math.max(0, Date.now() - startedAt),
        workspace_context: workspaceExecutionProvenance(context),
      };
    }

    let result;
    try {
      result = scoped ? await runFixedIsolatedVerification({ suite, context, multiProjectRelease }) : await runDefinition(
        suite,
        definition,
        outputMaxCharacters,
        lockHandle,
        context.root,
        dependencyRoot,
      );
    } catch (error) {
      result = {
        ...baseResult(suite, startedAt),
        stderr: redactTestOutput(`Internal test runner failure: ${error.message}`),
      };
    }

    try {
      await dependencyBridgeCleanup();
    } catch (error) {
      result = {
        ...result,
        execution_ok: false,
        passed: false,
        stderr: [
          result.stderr,
          redactTestOutput(`Could not clean workspace dependency bridge: ${error.message}`),
        ].filter(Boolean).join("\n"),
      };
    }

    if (scoped) {
      result = { ...result, post_snapshot_verified: false };
      try {
        const after = await computeWorkspaceSnapshot(context, {
          allowParentSnapshotAuthority: false, allowMemoryFingerprintCache: false,
        });
        if (after.workspace_snapshot_id !== workspaceSnapshot.workspace_snapshot_id || after.head !== workspaceSnapshot.head) {
          throw new Error("ISOLATED_VERIFICATION_SNAPSHOT_CHANGED");
        }
        result = { ...result, post_snapshot_verified: true };
      } catch (error) {
        result = { ...result, execution_ok: false, passed: false,
          stderr: [result.stderr, redactTestOutput(error.message)].filter(Boolean).join("\n") };
      }
    }
    let verificationManifest = null;
    let verificationManifestSha256 = null;
    const refreshVerificationManifest = () => {
      verificationManifest = buildDevelopmentVerificationManifest({
        workspaceSnapshot,
        workspaceContext: context,
        suiteResult: result,
        operationId: journalOperation.operation_id,
        completedAt: new Date().toISOString(),
        ...(scoped ? { verificationRoute: "fixed_appcontainer" } : {}),
      });
      verificationManifestSha256 = createHash("sha256")
        .update(JSON.stringify(verificationManifest), "utf8").digest("hex");
    };
    try {
      refreshVerificationManifest();
      if (scoped && result.passed === true && verificationManifest.gate_result !== "passed") {
        result = { ...result, execution_ok: false, passed: false,
          stderr: [result.stderr, "ISOLATED_VERIFICATION_EVIDENCE_INCOMPLETE"].filter(Boolean).join("\n") };
        refreshVerificationManifest();
      }
    } catch (error) {
      result = {
        ...result,
        execution_ok: false,
        passed: false,
        stderr: [result.stderr, redactTestOutput(
          `Could not build development verification manifest: ${error.message}`,
        )].filter(Boolean).join("\n"),
      };
    }

    try {
      await persistLastRunResult(resultPath, {
        ...result,
        verification_manifest: verificationManifest,
        verification_manifest_sha256: verificationManifestSha256,
        total_wall_clock_ms: Math.max(0, Date.now() - startedAt),
        workspace_snapshot_id: workspaceSnapshot.workspace_snapshot_id,
        head: workspaceSnapshot.head,
        changed_artifact_count: workspaceSnapshot.changed_artifact_count,
        snapshot_diagnostics: workspaceSnapshot.diagnostics ?? null,
      });
    } catch (error) {
      result = {
        ...result,
        execution_ok: false,
        passed: false,
        stderr: [
          result.stderr,
          redactTestOutput(`Could not persist test-run result: ${error.message}`),
        ].filter(Boolean).join("\n"),
      };
      try { refreshVerificationManifest(); }
      catch { verificationManifest = null; verificationManifestSha256 = null; }
    }
    try {
      await journal.complete(journalOperation.operation_id, {
        result: {
          suite,
          passed: result.passed === true,
          execution_ok: result.execution_ok === true,
          timed_out: result.timed_out === true,
          duration_ms: result.duration_ms,
          total_wall_clock_ms: Math.max(0, Date.now() - startedAt),
          workspace_snapshot_id: workspaceSnapshot.workspace_snapshot_id,
          head: workspaceSnapshot.head,
          changed_artifact_count: workspaceSnapshot.changed_artifact_count,
          verification_manifest_sha256: verificationManifestSha256,
          verification_manifest_gate_result: verificationManifest?.gate_result ?? "failed",
          ...(scoped ? { ...verificationManifest?.isolation_evidence,
            verification_route: "fixed_appcontainer" } : {}),
          ...snapshotJournalTelemetry(workspaceSnapshot),
        },
      });
    } catch (error) {
      await journal.markDegraded(`dev_run_tests terminal append failed: ${error.message}`, journalOperation.operation_id);
      result = {
        ...result,
        execution_ok: false,
        passed: false,
        stderr: [
          result.stderr,
          redactTestOutput(`Test effect completed but provenance terminal append failed: ${error.message}`),
        ].filter(Boolean).join("\n"),
      };
    }
    await releaseRunLock(lockHandle, lockPath);
    return {
      ...result,
      verification_manifest: verificationManifest,
      verification_manifest_sha256: verificationManifestSha256,
      operation_id: journalOperation.operation_id,
      workspace_snapshot_id: workspaceSnapshot.workspace_snapshot_id,
      head: workspaceSnapshot.head,
      snapshot_diagnostics: workspaceSnapshot.diagnostics ?? null,
      total_wall_clock_ms: Math.max(0, Date.now() - startedAt),
      workspace_context: workspaceExecutionProvenance(context),
    };
  };
}

export const dev_run_tests = createDevTestRunner({
  workspaceContextResolver: resolveDevWorkspaceExecutionContext,
  multiProjectRelease: loadProductionMultiProjectRelease({releaseRoot}),
});

export function getDevTestSuiteMapping() {
  return Object.fromEntries(
    Object.entries(productionSuiteDefinitions).map(([suite, definition]) => [suite, {
      executable: definition.executable,
      argv: [...definition.argv],
      timeout_ms: definition.timeoutMs,
    }]),
  );
}
