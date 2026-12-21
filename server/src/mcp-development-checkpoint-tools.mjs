import { execFile } from "node:child_process";
import {traceSpan} from "./mcp-request-tracing.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  assertAllowedPathPolicy,
  assertExistingSafePath,
  createDevGitTools,
  decodeText,
  isSecretName,
  isSupportedTextPath,
} from "./mcp-development-readonly-tools.mjs";
import { assertDevelopmentRelativePathPolicy } from "./mcp-development-write-tools.mjs";
import {
  beginDevJournalOperation,
  canonicalJson,
  completeDevJournalOperation,
  computeWorkspaceSnapshot,
  failDevJournalOperation,
  markDevJournalDegraded,
} from "./mcp-development-journal-tools.mjs";
import {
  beginDevCheckpointRecoveryWorkstream,
  createDevCheckpointRecoveryIsolated,
  listDevCheckpointRecoveryWorkspaces,
  resolveDevCheckpointRecoveryExecutionContext,
  resolveDevWorkspaceExecutionContext,
  transitionDevCheckpointRecoveryWorkspace,
} from "./mcp-development-workstream-tools.mjs";
import { controlledProcessEnvironment } from "./process-control.mjs";
import { projectPaths, projectRoot } from "./project-paths.mjs";

import { resolveFixedReviewedGit, execWithFixedGitFileCapture } from "./nexa-appcontainer-pipe-drain.mjs";
const hostExecFileAsync = promisify(execFile);
const execFileAsync = async (file, args, options) => {
  const pinned = resolveFixedReviewedGit();
  if (!pinned) return hostExecFileAsync(file, args, options);
  try {
    return execWithFixedGitFileCapture(pinned, args, { ...options, encoding: "buffer" });
  } catch (error) {
    // Preserve execFile's numeric exit code for ordinary Git refusals.
    // Capture failures, timeouts and signals remain distinct errors.
    if (error.code === "FIXED_GIT_CAPTURE_FAILED" &&
        Number.isInteger(error.status) && error.status !== 0 && !error.signal)
      error.code = error.status;
    throw error;
  }
};
const fixedGitExecutable = process.platform === "win32" ? "git.exe" : "git";

export const DEV_CHECKPOINT_SCHEMA_VERSION = 1;
export const DEV_CHECKPOINT_ID_PATTERN_SOURCE = "^dev_checkpoint_[a-f0-9]{32}$";
export const DEV_CHECKPOINT_STATES = Object.freeze(["active", "deleted"]);
export const DEV_CHECKPOINT_STORE_HEALTH = Object.freeze(["healthy", "degraded", "corrupt", "recovering"]);
export const DEV_CHECKPOINT_MAX_ARTIFACTS = 256;
export const DEV_CHECKPOINT_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const DEV_CHECKPOINT_MAX_LOGICAL_BYTES = 32 * 1024 * 1024;
export const DEV_CHECKPOINT_MAX_MANIFEST_BYTES = 512 * 1024;
export const DEV_CHECKPOINT_MAX_CHECKPOINTS_PER_WORKSPACE = 50;
export const DEV_CHECKPOINT_MAX_CHECKPOINTS_PER_WORKSTREAM = 100;
export const DEV_CHECKPOINT_MAX_PHYSICAL_BLOB_BYTES = 512 * 1024 * 1024;
export const DEV_CHECKPOINT_MAX_LIST_RESULTS = 100;
export const DEV_CHECKPOINT_MAX_READ_BYTES = 256 * 1024;
export const DEV_CHECKPOINT_MAX_DIRECTORY_SCAN_ENTRIES = 10_000;
export const DEV_CHECKPOINT_VERIFY_CONCURRENCY = 8;
export const DEV_CHECKPOINT_MANIFEST_CACHE_ENTRIES = 64;

export const DEV_CHECKPOINT_STORAGE_ROOT = process.env.WRITER_WORKBENCH_ISOLATED_TEST_CHECKPOINT === "1"
  ? path.join(os.tmpdir(), `writer-workbench-checkpoint-test-${process.pid}`, "checkpoints")
  : path.join(projectPaths.outputLogs, "development_runtime", "checkpoints");

const checkpointIdPattern = new RegExp(DEV_CHECKPOINT_ID_PATTERN_SOURCE, "u");
const transactionIdPattern = /^dev_transaction_[a-f0-9]{32}$/u;
const workstreamIdPattern = /^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u;
const workspaceIdPattern = /^dev_workspace_[a-f0-9]{24}$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const gitSha1Pattern = /^[a-f0-9]{40}$/u;
const checkpointStateSet = new Set(DEV_CHECKPOINT_STATES);
const generatedDirectoryNames = new Set([
  ".cache", ".next", ".nuxt", ".output", ".parcel-cache", ".pytest_cache", ".ruff_cache",
  ".turbo", ".vite", "assets", "build", "cache", "coverage", "dist", "generated", "logs",
  "node_modules", "out", "outputs", "target", "temp", "tmp",
]);
const approvedTopLevelDirectories = new Set([
  ".github", "changelog", "config", "docs", "policies", "prompts", "runbooks", "schemas", "scripts", "server", "tests",
]);

const defaultQuotas = Object.freeze({
  maxArtifacts: DEV_CHECKPOINT_MAX_ARTIFACTS,
  maxFileBytes: DEV_CHECKPOINT_MAX_FILE_BYTES,
  maxLogicalBytes: DEV_CHECKPOINT_MAX_LOGICAL_BYTES,
  maxManifestBytes: DEV_CHECKPOINT_MAX_MANIFEST_BYTES,
  maxCheckpointsPerWorkspace: DEV_CHECKPOINT_MAX_CHECKPOINTS_PER_WORKSPACE,
  maxCheckpointsPerWorkstream: DEV_CHECKPOINT_MAX_CHECKPOINTS_PER_WORKSTREAM,
  maxPhysicalBlobBytes: DEV_CHECKPOINT_MAX_PHYSICAL_BLOB_BYTES,
  maxDirectoryScanEntries: DEV_CHECKPOINT_MAX_DIRECTORY_SCAN_ENTRIES,
});

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Buffer(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Text(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function checkpointError(code, message, details = {}) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  Object.assign(error, details);
  return error;
}

// Drain every in-flight read before propagating failure: callers retain the
// maintenance lock until all workers have stopped. No writes are parallelized.
async function mapCheckpointReads(values, read) {
  const results = new Array(values.length);
  let next = 0;
  let failure;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(values.length, DEV_CHECKPOINT_VERIFY_CONCURRENCY) }, async () => {
    while (!failed && next < values.length) {
      const index = next++;
      try { results[index] = await read(values[index]); }
      catch (error) { if (!failed) failure = error; failed = true; }
    }
  }));
  if (failed) throw failure;
  return results;
}

function assertObjectKeys(input, label, allowed) {
  if (!isObject(input)) throw new Error(`${label} must be an object.`);
  const unknown = Object.keys(input).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new Error(`${label} does not accept ${unknown.sort().join(", ")}.`);
}

function boundedLabel(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) throw new Error("label must be a non-blank string when provided.");
  const normalized = value.trim();
  if (Array.from(normalized).length > 160) throw new Error("label exceeds 160 characters.");
  if (/\u0000/u.test(normalized)) throw new Error("label cannot contain NUL.");
  return normalized;
}

function assertCheckpointId(value) {
  if (!checkpointIdPattern.test(value ?? "")) throw new Error("checkpoint_id must be a server-issued checkpoint ID.");
  return value;
}

function assertWorkspaceId(value) {
  if (!workspaceIdPattern.test(value ?? "")) throw new Error("workspace_id must be a server-issued isolated workspace ID.");
  return value;
}

function normalizeRelativePath(value, label = "path") {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-blank workspace-relative path.`);
  const normalized = value.replaceAll("\\", "/").replace(/^\.\//u, "");
  if (path.isAbsolute(normalized) || /^[A-Za-z]:[\\/]/u.test(normalized) || normalized.split("/").includes("..") || /\u0000/u.test(normalized)) {
    throw new Error(`${label} must be a canonical workspace-relative path.`);
  }
  return normalized;
}

function assertCheckpointDevelopmentPath(relativePath, repositoryRoot) {
  const normalized = normalizeRelativePath(relativePath);
  try {
    assertDevelopmentRelativePathPolicy(normalized, "checkpoint artifact path");
    assertAllowedPathPolicy(path.resolve(repositoryRoot, normalized), "checkpoint artifact path", repositoryRoot);
  } catch (error) {
    throw checkpointError("CHECKPOINT_INCOMPLETE_SOURCE", error.message, { path: normalized });
  }
  return normalized;
}

function registryPayload(registry) {
  return {
    schema_version: registry.schema_version,
    revision: registry.revision,
    updated_at: registry.updated_at,
    checkpoints: registry.checkpoints,
  };
}

function registryChecksum(registry) {
  return sha256Text(canonicalJson(registryPayload(registry)));
}

function emptyRegistry() {
  return {
    schema_version: DEV_CHECKPOINT_SCHEMA_VERSION,
    revision: 0,
    updated_at: null,
    checkpoints: [],
    checksum_sha256: null,
  };
}

function validateRegistryEntry(entry) {
  if (!isObject(entry)) throw new Error("Checkpoint registry entry is invalid.");
  assertCheckpointId(entry.checkpoint_id);
  if (!sha256Pattern.test(entry.checkpoint_content_id ?? "")) throw new Error("Checkpoint registry content identity is invalid.");
  if (!checkpointStateSet.has(entry.state)) throw new Error("Checkpoint registry state is invalid.");
  if (!workstreamIdPattern.test(entry.workstream_id ?? "") || !workspaceIdPattern.test(entry.workspace_id ?? "")) throw new Error("Checkpoint registry source identity is invalid.");
  if (!gitSha1Pattern.test(entry.git_head ?? "") || !sha256Pattern.test(entry.workspace_snapshot_id ?? "")) throw new Error("Checkpoint registry source snapshot identity is invalid.");
  if (typeof entry.created_at !== "string" || !Number.isFinite(Date.parse(entry.created_at))) throw new Error("Checkpoint registry created_at is invalid.");
  if (entry.deleted_at !== null && (typeof entry.deleted_at !== "string" || !Number.isFinite(Date.parse(entry.deleted_at)))) throw new Error("Checkpoint registry deleted_at is invalid.");
  if (entry.label !== null) boundedLabel(entry.label);
  if (entry.internal_purpose !== null && entry.internal_purpose !== undefined && entry.internal_purpose !== "transaction_recovery") throw new Error("Checkpoint registry internal purpose is invalid.");
  const internalOwnerTransactionId = entry.internal_owner_transaction_id ?? null;
  if (entry.internal_purpose === "transaction_recovery" && !transactionIdPattern.test(internalOwnerTransactionId ?? "")) throw new Error("Transaction recovery checkpoint registry owner is invalid.");
  if (entry.internal_purpose !== "transaction_recovery" && internalOwnerTransactionId !== null) throw new Error("Public checkpoint registry entries cannot have an internal transaction owner.");
  if (!sha256Pattern.test(entry.manifest_identity ?? "")) throw new Error("Checkpoint registry manifest identity is invalid.");
  if (typeof entry.provenance_operation_id !== "string" || !/^dev_operation_[a-f0-9]{32}$/u.test(entry.provenance_operation_id)) throw new Error("Checkpoint registry provenance operation identity is invalid.");
  return entry;
}

function validateRegistry(registry) {
  if (!isObject(registry) || registry.schema_version !== DEV_CHECKPOINT_SCHEMA_VERSION) throw new Error("Checkpoint registry schema is invalid.");
  if (!Number.isSafeInteger(registry.revision) || registry.revision < 0) throw new Error("Checkpoint registry revision is invalid.");
  if (registry.updated_at !== null && (typeof registry.updated_at !== "string" || !Number.isFinite(Date.parse(registry.updated_at)))) throw new Error("Checkpoint registry updated_at is invalid.");
  if (!Array.isArray(registry.checkpoints) || registry.checkpoints.length > 10_000) throw new Error("Checkpoint registry checkpoint collection is invalid.");
  const seen = new Set();
  for (const entry of registry.checkpoints) {
    validateRegistryEntry(entry);
    if (seen.has(entry.checkpoint_id)) throw new Error(`Duplicate checkpoint registry identity: ${entry.checkpoint_id}.`);
    seen.add(entry.checkpoint_id);
  }
  if (registry.revision === 0 && registry.checkpoints.length === 0) {
    if (registry.checksum_sha256 !== null) throw new Error("Empty checkpoint registry checksum must be null.");
    return registry;
  }
  if (!sha256Pattern.test(registry.checksum_sha256 ?? "") || registryChecksum(registry) !== registry.checksum_sha256) {
    throw new Error("Checkpoint registry checksum mismatch.");
  }
  return registry;
}

function encodeRegistry(registry) {
  const next = { ...registry, checksum_sha256: registryChecksum(registry) };
  validateRegistry(next);
  return `${canonicalJson(next)}\n`;
}

function checkpointIdentityPayload(manifest) {
  const { manifest_identity: ignored, ...payload } = manifest;
  return payload;
}

function validateIdentityManifest(manifest) {
  if (!isObject(manifest) || manifest.schema_version !== DEV_CHECKPOINT_SCHEMA_VERSION) throw new Error("Checkpoint identity manifest schema is invalid.");
  assertCheckpointId(manifest.checkpoint_id);
  if (!sha256Pattern.test(manifest.checkpoint_content_id ?? "")) throw new Error("Checkpoint identity manifest content ID is invalid.");
  if (!workstreamIdPattern.test(manifest.workstream_id ?? "") || !workspaceIdPattern.test(manifest.workspace_id ?? "")) throw new Error("Checkpoint identity manifest source identity is invalid.");
  if (!gitSha1Pattern.test(manifest.workstream_base_head ?? "") || !gitSha1Pattern.test(manifest.git_head ?? "")) throw new Error("Checkpoint identity manifest Git identity is invalid.");
  if (!sha256Pattern.test(manifest.workspace_snapshot_id ?? "")) throw new Error("Checkpoint identity manifest snapshot ID is invalid.");
  if (typeof manifest.created_at !== "string" || !Number.isFinite(Date.parse(manifest.created_at))) throw new Error("Checkpoint identity manifest created_at is invalid.");
  if (manifest.label !== null) boundedLabel(manifest.label);
  if (manifest.internal_purpose !== null && manifest.internal_purpose !== undefined && manifest.internal_purpose !== "transaction_recovery") throw new Error("Checkpoint identity internal purpose is invalid.");
  const internalOwnerTransactionId = manifest.internal_owner_transaction_id ?? null;
  if (manifest.internal_purpose === "transaction_recovery" && !transactionIdPattern.test(internalOwnerTransactionId ?? "")) throw new Error("Transaction recovery checkpoint identity owner is invalid.");
  if (manifest.internal_purpose !== "transaction_recovery" && internalOwnerTransactionId !== null) throw new Error("Public checkpoint identity cannot have an internal transaction owner.");
  if (!Number.isSafeInteger(manifest.artifact_count) || manifest.artifact_count < 0) throw new Error("Checkpoint identity artifact count is invalid.");
  if (!Number.isSafeInteger(manifest.logical_bytes) || manifest.logical_bytes < 0) throw new Error("Checkpoint identity logical bytes are invalid.");
  if (!/^dev_operation_[a-f0-9]{32}$/u.test(manifest.provenance_operation_id ?? "")) throw new Error("Checkpoint identity provenance operation is invalid.");
  const computed = sha256Text(canonicalJson(checkpointIdentityPayload(manifest)));
  if (manifest.manifest_identity !== computed) throw new Error("Checkpoint identity manifest hash mismatch.");
  return manifest;
}

function validateContentManifest(manifest, expectedContentId = null) {
  if (!isObject(manifest) || manifest.schema_version !== DEV_CHECKPOINT_SCHEMA_VERSION || manifest.format !== "git-head-overlay-v1") throw new Error("Checkpoint content manifest schema is invalid.");
  if (!gitSha1Pattern.test(manifest.git_head ?? "") || !sha256Pattern.test(manifest.workspace_snapshot_id ?? "")) throw new Error("Checkpoint content manifest source identity is invalid.");
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length > DEV_CHECKPOINT_MAX_ARTIFACTS) throw new Error("Checkpoint content manifest artifact collection is invalid.");
  const seen = new Set();
  for (const artifact of manifest.artifacts) {
    if (!isObject(artifact)) throw new Error("Checkpoint artifact descriptor is invalid.");
    const normalized = normalizeRelativePath(artifact.path, "checkpoint artifact path");
    if (normalized !== artifact.path || seen.has(normalized)) throw new Error("Checkpoint artifact path identity is invalid or duplicated.");
    seen.add(normalized);
    if (!["modified", "added", "deleted", "directory"].includes(artifact.state)) throw new Error("Checkpoint artifact state is invalid.");
    if (!["file", "directory"].includes(artifact.artifact_type)) throw new Error("Checkpoint artifact type is invalid.");
    if (artifact.state === "deleted" || artifact.state === "directory") {
      if (artifact.blob !== null) throw new Error("Deleted/directory checkpoint artifacts cannot reference blobs.");
    } else {
      if (!isObject(artifact.blob) || !sha256Pattern.test(artifact.blob.sha256 ?? "") || !Number.isSafeInteger(artifact.blob.bytes) || artifact.blob.bytes < 0 || artifact.blob.artifact_type !== "utf8_text") {
        throw new Error("Checkpoint blob descriptor is invalid.");
      }
    }
  }
  if (!isObject(manifest.capture_coverage) || manifest.capture_coverage.complete !== true) throw new Error("Checkpoint content manifest coverage is incomplete.");
  const contentId = sha256Text(canonicalJson(manifest));
  if (expectedContentId !== null && contentId !== expectedContentId) throw new Error("Checkpoint content ID mismatch.");
  return { manifest, contentId };
}

function registryEntryFromIdentity(identity) {
  return {
    checkpoint_id: identity.checkpoint_id,
    checkpoint_content_id: identity.checkpoint_content_id,
    state: "active",
    created_at: identity.created_at,
    deleted_at: null,
    label: identity.label,
    internal_purpose: identity.internal_purpose ?? null,
    ...(identity.internal_purpose === "transaction_recovery"
      ? { internal_owner_transaction_id: identity.internal_owner_transaction_id }
      : {}),
    workstream_id: identity.workstream_id,
    workspace_id: identity.workspace_id,
    git_head: identity.git_head,
    workspace_snapshot_id: identity.workspace_snapshot_id,
    manifest_identity: identity.manifest_identity,
    provenance_operation_id: identity.provenance_operation_id,
  };
}

function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

async function removeLockFile(lockPath, attempts = 80) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { await rm(lockPath, { force: true }); return true; } catch (error) {
      if (!["EPERM", "EBUSY"].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  return false;
}

// Private identity witness: only the genuine exhausted acquisition loop
// may mark an error as pre-callback lock contention. Error codes or messages
// supplied by callbacks, hooks, or callers are not proof.
const storeLockAcquisitionTimeouts = new WeakSet();

async function acquireStoreLock(lockPath, timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  do {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, hostname: os.hostname(), acquired_at: new Date().toISOString() })}\n`, "utf8");
        await handle.sync();
        return handle;
      } catch (error) {
        // This process exclusively created the file; failed metadata publication
        // must not leak its handle or leave a live-owner maintenance lock behind.
        await releaseStoreLock(handle, lockPath);
        throw error;
      }
    } catch (error) {
      if (!["EEXIST", "EPERM", "EBUSY"].includes(error?.code)) throw error;
      try {
        const record = JSON.parse(await readFile(lockPath, "utf8"));
        if (record.hostname === os.hostname() && !isProcessRunning(record.pid) && await removeLockFile(lockPath)) continue;
      } catch {}
      const remainingMs = deadline - performance.now();
      if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(25, remainingMs)));
    }
  } while (performance.now() < deadline);
  const error = checkpointError("CHECKPOINT_STORE_BUSY", `Could not acquire checkpoint-store maintenance lock within ${timeoutMs / 1000} seconds.`);
  storeLockAcquisitionTimeouts.add(error);
  throw error;
}

async function releaseStoreLock(handle, lockPath) {
  if (!handle) return;
  await handle.close();
  if (!await removeLockFile(lockPath)) throw new Error("Could not release checkpoint-store maintenance lock.");
}

async function safeDirectory(directoryPath) {
  const info = await lstat(directoryPath);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Unsafe checkpoint-store directory: ${directoryPath}.`);
  return directoryPath;
}

async function ensureDirectory(directoryPath) {
  await mkdir(directoryPath, { recursive: true });
  return safeDirectory(directoryPath);
}

async function durableWriteExclusive(targetPath, bytes) {
  const handle = await open(targetPath, "wx");
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
}

async function atomicWrite(targetPath, bytes) {
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  await durableWriteExclusive(tempPath, bytes);
  try { await rename(tempPath, targetPath); } finally { await rm(tempPath, { force: true }).catch(() => {}); }
}

function generateCheckpointId() {
  return `dev_checkpoint_${randomUUID().replaceAll("-", "")}`;
}

async function runFixedGit(cwd, args, { maxBuffer = DEV_CHECKPOINT_MAX_FILE_BYTES + 64 * 1024, allowFailure = false } = {}) {
  try {
    const result = await execFileAsync(fixedGitExecutable, ["--no-pager", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      env: controlledProcessEnvironment({ GIT_CONFIG_NOSYSTEM: "1", GIT_PAGER: "cat", PAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }),
      windowsHide: true,
      shell: false,
      timeout: 30_000,
      maxBuffer,
      encoding: null,
    });
    return { ok: true, stdout: Buffer.from(result.stdout ?? Buffer.alloc(0)) };
  } catch (error) {
    if (allowFailure) return { ok: false, stdout: Buffer.from(error.stdout ?? Buffer.alloc(0)), code: error.code };
    throw error;
  }
}

async function gitObjectExists(cwd, objectSpec) {
  const result = await runFixedGit(cwd, ["cat-file", "-e", objectSpec], { allowFailure: true, maxBuffer: 8 * 1024 });
  return result.ok;
}

async function gitFileAtHead(cwd, head, relativePath) {
  const result = await runFixedGit(cwd, ["show", `${head}:${relativePath}`], { allowFailure: true });
  return result.ok ? result.stdout : null;
}

async function headRelation(repositoryRoot, left, right) {
  if (left === right) return "equal";
  const leftAncestor = await runFixedGit(repositoryRoot, ["merge-base", "--is-ancestor", left, right], { allowFailure: true, maxBuffer: 8 * 1024 });
  if (leftAncestor.ok) return "left_ancestor_of_right";
  const rightAncestor = await runFixedGit(repositoryRoot, ["merge-base", "--is-ancestor", right, left], { allowFailure: true, maxBuffer: 8 * 1024 });
  if (rightAncestor.ok) return "right_ancestor_of_left";
  return "diverged_or_unrelated";
}

async function assertNoGitOperation(context) {
  const markers = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"];
  for (const marker of markers) {
    try {
      await lstat(path.join(context.git_dir, marker));
      throw checkpointError("CHECKPOINT_UNSUPPORTED_INDEX_STATE", `Git operation is in progress (${marker}).`);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      if (error?.code === "CHECKPOINT_UNSUPPORTED_INDEX_STATE") throw error;
      throw error;
    }
  }
}

async function collectEmptyDevelopmentDirectories(repositoryRoot, quotas, scoped = null) {
  const empty = [];
  let visited = 0;
  async function visit(directoryPath, relativePath) {
    visited += 1;
    if (visited > quotas.maxDirectoryScanEntries) throw checkpointError("CHECKPOINT_INCOMPLETE_SOURCE", "Approved directory scan exceeded the bounded checkpoint limit.");
    const info = await lstat(directoryPath);
    if (info.isSymbolicLink() || !info.isDirectory()) return;
    if (scoped && !scoped.same(await realpath(directoryPath),directoryPath)) throw checkpointError("CHECKPOINT_INCOMPLETE_SOURCE","Unsafe source directory.");
    const entries = await readdir(directoryPath, { withFileTypes: true });
    if (entries.length === 0 && relativePath) {
      assertCheckpointDevelopmentPath(relativePath, repositoryRoot);
      empty.push(relativePath.replaceAll("\\", "/"));
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (generatedDirectoryNames.has(lower) || isSecretName(entry.name) || lower === ".git") continue;
      const childRelative = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      await visit(path.join(directoryPath, entry.name), childRelative);
    }
  }
  for (const topLevel of approvedTopLevelDirectories) {
    const target = path.join(repositoryRoot, topLevel);
    try { await visit(target, topLevel); } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  const included = [];
  for (const relativePath of empty.sort((a, b) => a.localeCompare(b))) {
    const ignored = await (scoped?.git ?? runFixedGit)(repositoryRoot, ["check-ignore", "--quiet", "--", relativePath], {
      allowFailure: true,
      maxBuffer: 8 * 1024,
    });
    if (ignored.ok) continue;
    if (ignored.code !== 1 && ignored.code !== "1") {
      throw checkpointError("CHECKPOINT_SOURCE_UNAVAILABLE", `Could not determine ignored-state for empty development directory: ${relativePath}.`);
    }
    included.push(relativePath);
  }
  return included;
}

async function captureOverlay(context, snapshot, quotas, scoped = null) {
  const artifacts = [];
  const buffers = new Map();
  let logicalBytes = 0;
  const coverage = { modified: 0, added: 0, deleted: 0, directories: 0, complete: true, ignored_included: false };
  for (const item of snapshot.manifest) {
    const relativePath = assertCheckpointDevelopmentPath(item.path, context.root);
    if (item.state === "deleted") {
      artifacts.push({ path: relativePath, state: "deleted", artifact_type: "file", blob: null });
      coverage.deleted += 1;
      continue;
    }
    const absolutePath = path.resolve(context.root, relativePath);
    let info;
    try { info = await assertExistingSafePath(absolutePath, "checkpoint artifact", context.root); } catch (error) {
      throw checkpointError("CHECKPOINT_INCOMPLETE_SOURCE", error.message, { path: relativePath });
    }
    if (!info.isFile() || !isSupportedTextPath(absolutePath)) throw checkpointError("CHECKPOINT_INCOMPLETE_SOURCE", "Changed artifact is not a supported UTF-8 development file.", { path: relativePath });
    if (info.size > quotas.maxFileBytes) throw checkpointError("CHECKPOINT_INCOMPLETE_SOURCE", `Changed artifact exceeds ${quotas.maxFileBytes} bytes.`, { path: relativePath });
    const content = scoped ? await scoped.readArtifact(absolutePath,quotas.maxFileBytes) : await readFile(absolutePath);
    try { decodeText(content, "checkpoint artifact"); } catch (error) { throw checkpointError("CHECKPOINT_INCOMPLETE_SOURCE", error.message, { path: relativePath }); }
    const digest = sha256Buffer(content);
    if (item.sha256 !== digest || item.bytes !== content.length) throw checkpointError("CHECKPOINT_SOURCE_CHANGED", "Artifact changed during checkpoint capture.", { path: relativePath });
    logicalBytes += content.length;
    if (logicalBytes > quotas.maxLogicalBytes) throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED", "Checkpoint logical byte quota exceeded.");
    const state = item.state === "untracked" || item.state === "added" ? "added" : "modified";
    artifacts.push({ path: relativePath, state, artifact_type: "file", blob: { sha256: digest, bytes: content.length, artifact_type: "utf8_text" } });
    buffers.set(digest, content);
    coverage[state] += 1;
  }
  const emptyDirectories = await collectEmptyDevelopmentDirectories(context.root, quotas, scoped);
  for (const relativePath of emptyDirectories) {
    if (artifacts.some((artifact) => artifact.path === relativePath)) continue;
    artifacts.push({ path: relativePath, state: "directory", artifact_type: "directory", blob: null });
    coverage.directories += 1;
  }
  artifacts.sort((a, b) => a.path.localeCompare(b.path) || a.state.localeCompare(b.state));
  if (artifacts.length > quotas.maxArtifacts) throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED", `Checkpoint exceeds ${quotas.maxArtifacts} artifacts.`);
  return { artifacts, buffers, logicalBytes, coverage, emptyDirectories };
}

// Host-only checkpoint source preparation. No publication or recovery.
export function createProjectCheckpointSourceCapture({graph,gitRunner}={}) {
  const project=graph?.project_id,repository=graph?.repository_id,revision=graph?.project_revision;
  const trees=graph?.layout?.worktree_root,state=graph?.layout?.state_root;
  const {journal,workstream,transaction:tx,git:snapshots}=graph?.services??{};
  const fail=code=>{throw checkpointError(code,code);};
  const absolute=p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p;
  const same=(a,b)=>absolute(a)&&absolute(b)&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
  if(!/^nexa_project_[a-f0-9]{32}$/u.test(project??"")||!/^nexa_repository_[a-f0-9]{32}$/u.test(repository??"")
    ||!Number.isSafeInteger(revision)||revision<1||![trees,state].every(absolute)
    ||path.basename(trees)!==project||path.basename(state)!==project
    ||!same(journal?.storageRoot,path.join(state,"journal"))||typeof journal.health?.observe!=="function"
    ||workstream?.project_id!==project||workstream.repository_id!==repository||workstream.project_revision!==revision
    ||typeof workstream.readOwnershipSnapshot!=="function"||typeof workstream.resolveExecutionContext!=="function"
    ||typeof tx?.assertCaptureFence!=="function"||typeof snapshots?.captureSnapshot!=="function"
    ||typeof gitRunner!=="function")fail("PROJECT_CHECKPOINT_BINDING_REQUIRED");
  async function prepare(input) {
    if(!input||Object.keys(input).sort().join(",")!=="project_id,project_revision,repository_id,workspace_id,workspace_revision,workstream_id"
      ||input.project_id!==project||input.repository_id!==repository||input.project_revision!==revision
      ||!workspaceIdPattern.test(input.workspace_id??"")||!workstreamIdPattern.test(input.workstream_id??"")
      ||!Number.isSafeInteger(input.workspace_revision)||input.workspace_revision<1)fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
    const scope=Object.freeze({...input}),root=path.join(trees,scope.workspace_id);
    let registryHash,initial;
    async function guard() {
      if(await tx.assertCaptureFence(scope)!==true)fail("PROJECT_CHECKPOINT_FENCE_REQUIRED");
      for(const dir of [trees,root]){
        const s=await lstat(dir);
        if(!s.isDirectory()||s.isSymbolicLink()||!same(await realpath(dir),dir))fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      }
    }
    async function observe() {
      await guard();
      const v=await workstream.readOwnershipSnapshot(scope.workspace_id),o=v?.owner;
      if(v?.project_id!==project||v.repository_id!==repository||v.project_revision!==revision
        ||!sha256Pattern.test(v.registry_sha256??"")||(registryHash!==undefined&&registryHash!==v.registry_sha256)
        ||o?.project_id!==project||o.repository_id!==repository||o.workspace_id!==scope.workspace_id
        ||o.workstream_id!==scope.workstream_id||o.revision!==scope.workspace_revision||!same(o.root,root))
        fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      registryHash=v.registry_sha256;
      const c=await workstream.resolveExecutionContext({workspace_id:scope.workspace_id},{mutation:true});
      if(c?.workspace_id!==scope.workspace_id||c.workstream_id!==scope.workstream_id||!same(c.root,root)
        ||c.workspace_type!=="isolated_worktree"||c.lifecycle_state!=="active"||c.healthy!==true||c.mutation_allowed!==true
        ||!gitSha1Pattern.test(c.current_head??"")||!gitSha1Pattern.test(c.base_head??"")||!absolute(c.git_dir)
        ||(initial&&(initial.current_head!==c.current_head||initial.base_head!==c.base_head||!same(initial.git_dir,c.git_dir))))
        fail("PROJECT_CHECKPOINT_SOURCE_CHANGED");
      await assertNoGitOperation(c);
      const h=await journal.health.observe(scope);
      if(h?.healthy!==true||h.effect_authorized!==false)fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
      await guard();
      if((await workstream.readOwnershipSnapshot(scope.workspace_id)).registry_sha256!==registryHash)fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      return Object.freeze({...c});
    }
    const statusArgs=["status","--porcelain=v1","-z","--untracked-files=all"];
    async function git(cwd,args) {
      await guard();
      const status=JSON.stringify(args)===JSON.stringify(statusArgs);
      const ignore=Array.isArray(args)&&args.length===4&&args[0]==="check-ignore"&&args[1]==="--quiet"&&args[2]==="--"
        &&typeof args[3]==="string"&&assertCheckpointDevelopmentPath(args[3],root)===args[3];
      if(!same(cwd,root)||(!status&&!ignore))fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      const r=await gitRunner(Object.freeze([...args]),Object.freeze({cwd:root}));
      await guard();
      if(typeof r?.stdout!=="string"||r.execution_ok===false||r.timed_out||r.signal!=null||r.truncated||r.stdout_truncated||r.stderr_truncated
        ||Buffer.byteLength(r.stdout,"utf8")>2*1024*1024||(status?r.exit_code!==0:![0,1].includes(r.exit_code)))
        fail("CHECKPOINT_SOURCE_UNAVAILABLE");
      if(ignore)return {ok:r.exit_code===0,code:r.exit_code};
      if(r.stdout&&!r.stdout.endsWith("\0"))fail("CHECKPOINT_SOURCE_UNAVAILABLE");
      for(const entry of r.stdout.split("\0").slice(0,-1))if(!/^(?:\?\?| [MDT]) /u.test(entry)||entry.length<4)
        fail("CHECKPOINT_UNSUPPORTED_INDEX_STATE");
      return r;
    }
    async function readArtifact(target,maxBytes) {
      await guard();
      const b=await lstat(target,{bigint:true});
      if(!b.isFile()||b.isSymbolicLink()||b.nlink!==1n||b.ino===0n||b.size>BigInt(maxBytes)
        ||!same(await realpath(target),target))fail("CHECKPOINT_INCOMPLETE_SOURCE");
      const handle=await open(target,"r");
      try{
        const identical=s=>s.isFile()&&s.nlink===1n&&s.dev===b.dev&&s.ino===b.ino&&s.size===b.size&&s.mtimeNs===b.mtimeNs&&s.ctimeNs===b.ctimeNs;
        if(!identical(await handle.stat({bigint:true})))fail("CHECKPOINT_SOURCE_CHANGED");
        const bytes=Buffer.alloc(Number(b.size)+1);let n=0;
        while(n<bytes.length){const r=await handle.read(bytes,n,bytes.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
        if(n!==Number(b.size)||!identical(await handle.stat({bigint:true}))||!identical(await lstat(target,{bigint:true}))
          ||!same(await realpath(target),target))fail("CHECKPOINT_SOURCE_CHANGED");
        await guard();return bytes.subarray(0,n);
      }finally{await handle.close();}
    }
    const scoped=Object.freeze({git,same,readArtifact});
    initial=await observe();await git(root,statusArgs);
    const snapshot=await snapshots.captureSnapshot(scope);
    if(snapshot.head!==initial.current_head)fail("PROJECT_CHECKPOINT_SOURCE_CHANGED");
    const capture=await captureOverlay(initial,snapshot,defaultQuotas,scoped);
    const id=snapshot.workspace_snapshot_id,dirs=canonicalJson(capture.emptyDirectories);
    async function assertUnchanged() {
      await observe();await git(root,statusArgs);
      const final=await snapshots.captureSnapshot(scope);
      const empty=await collectEmptyDevelopmentDirectories(root,defaultQuotas,scoped);
      if(final.head!==initial.current_head||final.workspace_snapshot_id!==id||canonicalJson(empty)!==dirs)
        fail("CHECKPOINT_SOURCE_CHANGED");
      await git(root,statusArgs);await observe();return true;
    }
    await assertUnchanged();
    return Object.freeze({context:initial,snapshot,capture,assertUnchanged});
  }
  return Object.freeze({prepare});
}

function changedArtifactMap(artifacts) {
  return new Map(artifacts.map((artifact) => [artifact.path, artifact]));
}

function publicArtifact(artifact) {
  return {
    path: artifact.path,
    state: artifact.state,
    artifact_type: artifact.artifact_type,
    sha256: artifact.blob?.sha256 ?? null,
    bytes: artifact.blob?.bytes ?? null,
  };
}

// Private host-only mode: expose observation methods, not the legacy
// recovery, GC, creation or registry repair interfaces.
const projectCheckpointReadMode=Symbol("projectCheckpointReadMode");

export function createProjectCheckpointReadService({graph}={}) {
  return createScopedCheckpointService({graph});
}

// Host-only constructor. The existing authenticated mutation host must
// supply the authorization guard; no caller-selected root or implicit grant.
export function createProjectCheckpointCreateService({graph,gitRunner,authorizeCreate}={}) {
  if(typeof authorizeCreate!=="function")throw checkpointError("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED","Host authorization is required.");
  const source=createProjectCheckpointSourceCapture({graph,gitRunner});
  return createScopedCheckpointService({graph,publisher:Object.freeze({source,authorizeCreate})});
}

// Separate trusted host provisioning entry. No constructor, read, create,
// or recovery request can implicitly initialize a missing checkpoint store.
// A partial or preexisting root is never adopted, repaired or overwritten.
export function createProjectCheckpointProvisioner({graph,authorizeProvision}={}) {
  if(typeof authorizeProvision!=="function")
    throw checkpointError("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED","Explicit host provisioning authorization is required.");
  // Reuse the scoped reader's complete graph and layout binding validation.
  createProjectCheckpointReadService({graph});
  const {project_id:project,repository_id:repository,project_revision:revision,layout,services}=graph;
  const {transaction:tx,workstream,journal}=services;
  if(typeof tx?.assertCaptureFence!=="function")
    throw checkpointError("PROJECT_CHECKPOINT_BINDING_REQUIRED","Project transaction observer is required.");
  const state=layout.state_root,root=layout.checkpoint_root;
  const lockPath=path.join(root,"maintenance.lock"),registryPath=path.join(root,"registry.json");
  const dirs=[path.join(root,"blobs"),path.join(root,"blobs","sha256"),path.join(root,"manifests"),
    path.join(root,"manifests","content"),path.join(root,"manifests","checkpoints")];
  const same=(a,b)=>typeof a==="string"&&typeof b==="string"&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
  const fail=code=>{throw checkpointError(code,code);};
  async function provision(input){
    if(!isObject(input)||Object.keys(input).sort().join(",")!=="project_id,project_revision,repository_id,workspace_id,workspace_revision,workstream_id"
      ||input.project_id!==project||input.repository_id!==repository||input.project_revision!==revision
      ||!workspaceIdPattern.test(input.workspace_id??"")||!workstreamIdPattern.test(input.workstream_id??"")
      ||!Number.isSafeInteger(input.workspace_revision)||input.workspace_revision<1)
      fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
    const scope=Object.freeze({...input}),directoryIdentities=new Map();
    let ownerHash,journalToken,lock,lockIdentity;
    const token=Buffer.from(randomUUID()+"\n"),bytes=Buffer.from(canonicalJson(validateRegistry(emptyRegistry()))+"\n");
    async function verifyDirectory(dir,record=false){
      const s=await lstat(dir,{bigint:true});
      if(!s.isDirectory()||s.isSymbolicLink()||s.ino===0n||!same(await realpath(dir),dir))
        fail("CHECKPOINT_STORE_CORRUPT");
      const before=directoryIdentities.get(dir);
      if(before&&(before.dev!==s.dev||before.ino!==s.ino))fail("CHECKPOINT_STORE_CORRUPT");
      if(record)directoryIdentities.set(dir,s);
    }
    async function verifyFile(handle,target,expected,id){
      const h=await handle.stat({bigint:true}),s=await lstat(target,{bigint:true});
      const matches=x=>x.isFile()&&!x.isSymbolicLink()&&x.nlink===1n&&x.ino!==0n&&x.dev===id.dev&&x.ino===id.ino&&x.size===BigInt(expected.length);
      if(!matches(h)||!matches(s)||!same(await realpath(target),target))fail("CHECKPOINT_STORE_CORRUPT");
      const actual=Buffer.alloc(expected.length+1);let n=0;
      while(n<actual.length){const part=await handle.read(actual,n,actual.length-n,n);if(!part.bytesRead)break;n+=part.bytesRead;}
      const after=await lstat(target,{bigint:true});
      if(n!==expected.length||!actual.subarray(0,n).equals(expected)||!matches(after)
        ||after.mtimeNs!==s.mtimeNs||after.ctimeNs!==s.ctimeNs||!matches(await handle.stat({bigint:true})))
        fail("CHECKPOINT_STORE_CORRUPT");
    }
    async function guard(){
      if(await tx.assertCaptureFence(scope)!==true)fail("PROJECT_CHECKPOINT_FENCE_REQUIRED");
      if(await authorizeProvision(scope)!==true)fail("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED");
      const v=await workstream.readOwnershipSnapshot(scope.workspace_id),o=v?.owner;
      if(v?.project_id!==project||v.repository_id!==repository||v.project_revision!==revision
        ||!sha256Pattern.test(v.registry_sha256??"")||(ownerHash!==undefined&&ownerHash!==v.registry_sha256)
        ||o?.project_id!==project||o.repository_id!==repository||o.workspace_id!==scope.workspace_id
        ||o.workstream_id!==scope.workstream_id||o.revision!==scope.workspace_revision
        ||!same(o.root,path.join(layout.worktree_root,scope.workspace_id)))fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      ownerHash=v.registry_sha256;
      const c=await workstream.resolveExecutionContext({workspace_id:scope.workspace_id},{mutation:true});
      if(c?.workspace_id!==scope.workspace_id||c.workstream_id!==scope.workstream_id||!same(c.root,o.root)
        ||c.workspace_type!=="isolated_worktree"||c.lifecycle_state!=="active"||c.healthy!==true||c.mutation_allowed!==true)
        fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      const health=await journal.health.observe(scope);
      if(health?.healthy!==true||health.effect_authorized!==false)fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
      const current=canonicalJson([health.latest_sequence,health.latest_event_hash]);
      if(journalToken!==undefined&&current!==journalToken)fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
      journalToken=current;
      if((await workstream.readOwnershipSnapshot(scope.workspace_id)).registry_sha256!==ownerHash
        ||await tx.assertCaptureFence(scope)!==true)fail("PROJECT_CHECKPOINT_FENCE_REQUIRED");
      for(const dir of directoryIdentities.keys())await verifyDirectory(dir);
      if(lockIdentity)await verifyFile(lock,lockPath,token,lockIdentity);
    }
    await verifyDirectory(state,true);
    await guard();
    // Exclusive mkdir is the initialization reservation. Existing stores,
    // including empty or partial ones, are an explicit review boundary.
    try{await mkdir(root,{recursive:false,mode:0o700});}
    catch(e){if(e.code==="EEXIST")fail("PROJECT_CHECKPOINT_STORE_ALREADY_EXISTS");throw e;}
    await verifyDirectory(root,true);
    try{
      await guard();
      lock=await open(lockPath,"wx+",0o600);
      lockIdentity=await lock.stat({bigint:true});
      if(lockIdentity.ino===0n||lockIdentity.nlink!==1n)fail("CHECKPOINT_STORE_CORRUPT");
      await lock.writeFile(token);await lock.sync();
      await verifyFile(lock,lockPath,token,lockIdentity);
      for(const dir of dirs){
        await guard();
        await mkdir(dir,{recursive:false,mode:0o700});
        await verifyDirectory(dir,true);
      }
      await guard();
      const file=await open(registryPath,"wx+",0o600);
      try{
        const id=await file.stat({bigint:true});
        if(id.ino===0n||id.nlink!==1n)fail("CHECKPOINT_STORE_CORRUPT");
        await file.writeFile(bytes);await file.sync();
        await verifyFile(file,registryPath,bytes,id);
        await guard();
        for(const dir of dirs.filter(d=>!dirs.some(child=>path.dirname(child)===d)))
          if((await readdir(dir)).length)fail("CHECKPOINT_STORE_CORRUPT");
        if((await readdir(root)).sort().join(",")!=="blobs,maintenance.lock,manifests,registry.json"
          ||(await readdir(path.join(root,"blobs"))).join(",")!=="sha256"
          ||(await readdir(path.join(root,"manifests"))).sort().join(",")!=="checkpoints,content")fail("CHECKPOINT_STORE_CORRUPT");
        await verifyFile(file,registryPath,bytes,id);
      }finally{await file.close();}
      await guard();
      const held=lockIdentity;
      await lock.close();lock=null;
      const final=await lstat(lockPath,{bigint:true});
      if(final.dev!==held.dev||final.ino!==held.ino||final.nlink!==1n||!final.isFile()||!same(await realpath(lockPath),lockPath))
        fail("CHECKPOINT_STORE_CORRUPT");
      await unlink(lockPath);
      return Object.freeze({project_id:project,repository_id:repository,project_revision:revision,
        registry_revision:0,registry_sha256:sha256Buffer(bytes),initialized:true});
    }finally{
      // No cleanup or retry of uncertain effects. If the lock exists it
      // survives failure, and if not, the incomplete root blocks re-init.
      if(lock)await lock.close();
    }
  }
  return Object.freeze({provision});
}

// Read-only, host-authorized incident evidence. A retained lock is NOT a
// stale-lock proof. No Journal verification that might initialize storage,
// no lock acquisition/removal, reconciliation, repair, or recovery effects.
export function createProjectCheckpointRecoveryInspector({graph,authorizeInspect}={}) {
  return createScopedCheckpointRecoveryInspector({graph,authorizeInspect});
}

// Host-only composition. The independent authority must exclude ALL readers,
// publishers and Journal appenders, prove original owner quiescence, and
// durably record PREPARED/COMPLETED outside observed project roots.
// No default authority, production binding or MCP route is installed.
export function createProjectCheckpointRecoveryService({graph,authorizeInspect,withRecoveryAuthority}={}) {
  if(typeof withRecoveryAuthority!=="function")
    throw checkpointError("HOST_RECOVERY_AUTHORITY_REQUIRED","Independent checkpoint recovery authority required.");
  return createScopedCheckpointRecoveryInspector({graph,authorizeInspect,withRecoveryAuthority});
}

// Host-owned receipt ledger for reviewed checkpoint lock release. Separate
// pre-provisioned storage, immutable records and exact decision binding.
// The independent host exclusion provider is mandatory: this ledger does
// not itself prove quiescence or exclude ordinary project operations.
export function createProjectCheckpointRecoveryAuthority({graph,receiptRoot,authorizeDecision,withExclusiveQuiescence}={}) {
  createProjectCheckpointReadService({graph});
  const fail=code=>{throw checkpointError(code,code);};
  const {project_id:project,repository_id:repository,project_revision:revision,layout}=graph;
  const absolute=p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p;
  const same=(a,b)=>process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b;
  const within=(a,b)=>{
    const r=path.relative(process.platform==="win32"?a.toLowerCase():a,process.platform==="win32"?b.toLowerCase():b);
    return r===""||(r!==".."&&!r.startsWith(".."+path.sep)&&!path.isAbsolute(r));
  };
  if(!absolute(receiptRoot)||path.basename(receiptRoot)!==project
    ||[layout.state_root,layout.worktree_root,graph.repository_root].some(p=>within(p,receiptRoot)||within(receiptRoot,p))
    ||typeof authorizeDecision!=="function"||typeof withExclusiveQuiescence!=="function")
    fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
  const bindingFields="action,checkpoint_id,decision_id,evidence_sha256,journal_head_sha256,maintenance_lock_sha256,ownership_registry_sha256,registry_sha256,schema_version,scope";
  const hashFields=["evidence_sha256","journal_head_sha256","maintenance_lock_sha256","ownership_registry_sha256","registry_sha256"];
  function validateBinding(b,current){
    const s=b?.scope;
    if(!isObject(b)||Object.keys(b).sort().join(",")!==bindingFields
      ||b.schema_version!==1||b.action!=="release_completed_publication_lock"
      ||typeof b.checkpoint_id!=="string"||!checkpointIdPattern.test(b.checkpoint_id)||typeof b.decision_id!=="string"
      ||!/^gpt-[A-Za-z0-9._:-]{1,120}$/u.test(b.decision_id)||hashFields.some(k=>typeof b[k]!=="string"||!sha256Pattern.test(b[k]))
      ||!isObject(s)||Object.keys(s).sort().join(",")!=="project_id,project_revision,repository_id,workspace_id,workspace_revision,workstream_id"
      ||s.project_id!==project||s.repository_id!==repository||!Number.isSafeInteger(s.project_revision)
      ||s.project_revision<1||s.project_revision>revision||(current&&s.project_revision!==revision)
      ||typeof s.workspace_id!=="string"||!workspaceIdPattern.test(s.workspace_id)
      ||typeof s.workstream_id!=="string"||!workstreamIdPattern.test(s.workstream_id)
      ||!Number.isSafeInteger(s.workspace_revision)||s.workspace_revision<1)
      fail("PROJECT_CHECKPOINT_RECOVERY_REQUEST_INVALID");
    const clean=JSON.parse(canonicalJson(b));Object.freeze(clean.scope);return Object.freeze(clean);
  }
  const key=b=>sha256Text(b.decision_id);
  const mark=s=>["dev","ino","size","mtimeNs","ctimeNs","nlink"].map(k=>String(s[k])).join(":");
  let directoryIdentity;
  async function assertDirectory(){
    const s=await lstat(receiptRoot,{bigint:true});
    if(!s.isDirectory()||s.isSymbolicLink()||s.ino===0n||!same(await realpath(receiptRoot),receiptRoot))
      fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
    const identity=String(s.dev)+":"+String(s.ino);
    if(directoryIdentity!==undefined&&identity!==directoryIdentity)fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
    directoryIdentity=identity;
  }
  async function readReceipt(name){
    await assertDirectory();
    const target=path.join(receiptRoot,name),s=await lstat(target,{bigint:true});
    if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1n||s.ino===0n||s.size>8192n
      ||!same(await realpath(target),target))fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
    const h=await open(target,"r");
    try{
      const signature=mark(s),data=Buffer.alloc(Number(s.size)+1);let n=0;
      if(mark(await h.stat({bigint:true}))!==signature)fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
      while(n<data.length){const chunk=await h.read(data,n,data.length-n,n);if(!chunk.bytesRead)break;n+=chunk.bytesRead;}
      if(BigInt(n)!==s.size||mark(await h.stat({bigint:true}))!==signature
        ||mark(await lstat(target,{bigint:true}))!==signature||!same(await realpath(target),target))
        fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
      await assertDirectory();
      const raw=data.subarray(0,n).toString("utf8"),v=JSON.parse(raw);
      if(!isObject(v)||Object.keys(v).sort().join(",")!=="binding,binding_sha256,stage"
        ||!["PREPARED","COMPLETED"].includes(v.stage)||v.binding_sha256!==sha256Text(canonicalJson(v.binding))
        ||raw!==canonicalJson(v)+"\n")fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
      const binding=validateBinding(v.binding,false);
      if(name!==key(binding)+"."+v.stage.toLowerCase()+".json")fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
      return {binding,stage:v.stage,binding_sha256:v.binding_sha256};
    }finally{await h.close();}
  }
  async function scan(){
    await assertDirectory();
    const names=(await readdir(receiptRoot)).sort(),records=new Map();
    if(names.length>10000)fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_LIMIT");
    for(const name of names){
      if(!/^[a-f0-9]{64}\.(prepared|completed)\.json$/u.test(name))fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
      const r=await readReceipt(name),id=key(r.binding);
      if(!records.has(id))records.set(id,{});
      records.get(id)[r.stage]=r;
    }
    await assertDirectory();
    if(canonicalJson((await readdir(receiptRoot)).sort())!==canonicalJson(names))
      fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
    for(const pair of records.values()){
      if(!pair.PREPARED||(pair.COMPLETED&&pair.PREPARED.binding_sha256!==pair.COMPLETED.binding_sha256))
        fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
    }
    return records;
  }
  // The host pins the original directory and ledger digest independently.
  // Never learn a trusted initial value from a cold scan of these files.
  function receiptState(records){
    const rows=Array.from(records,([id,pair])=>[id,pair.PREPARED.binding_sha256,pair.COMPLETED?"COMPLETED":"PREPARED"]);
    rows.sort(([a],[b])=>a<b?-1:a>b?1:0);
    return Object.freeze({directory_id:directoryIdentity,records_sha256:sha256Text(canonicalJson(rows))});
  }
  async function writeReceipt(binding,stage){
    await assertDirectory();
    const name=key(binding)+"."+stage.toLowerCase()+".json",target=path.join(receiptRoot,name);
    const v={binding,binding_sha256:sha256Text(canonicalJson(binding)),stage},bytes=canonicalJson(v)+"\n";
    const h=await open(target,"wx",0o600);
    try{
      const s=await h.stat({bigint:true});
      if(!s.isFile()||s.ino===0n||s.nlink!==1n)fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
      await h.writeFile(bytes,"utf8");await h.sync();
    }finally{await h.close();} // Never erase partial/uncertain receipt files.
    if(process.platform!=="win32"){
      const dir=await open(receiptRoot,"r");try{await dir.sync();}finally{await dir.close();}
    }
    const observed=await readReceipt(name);
    if(observed.binding_sha256!==v.binding_sha256||observed.stage!==stage)
      fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
  }
  return async function withRecoveryAuthority(input,run){
    const binding=validateBinding(input,true),id=key(binding),digest=sha256Text(canonicalJson(binding));
    if(typeof run!=="function"||await authorizeDecision(binding)!==true)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
    let active=true,entered=false,finished=false,result;
    try{
      await withExclusiveQuiescence(binding,async host=>{
        if(!active||entered||typeof host?.assertExclusive!=="function"
          ||typeof host.assertStoppedPublisher!=="function"||typeof host.verifyReceiptState!=="function"
          ||typeof host.advanceReceiptState!=="function")fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
        entered=true;
        let stage=null;
        const assertExclusive=async candidate=>{
          if(!active||finished||canonicalJson(candidate)!==canonicalJson(binding)
            ||await host.assertExclusive(binding)!==true||await authorizeDecision(binding)!==true
            ||await host.assertStoppedPublisher(binding)!==true)return false;
          await assertDirectory();
          if(stage==="PREPARED"){
            const current=await checkedScan();
            if(current.get(id)?.PREPARED?.binding_sha256!==digest||current.get(id).COMPLETED)return false;
          }
          return active&&!finished&&await authorizeDecision(binding)===true
            &&await host.assertStoppedPublisher(binding)===true
            &&await host.assertExclusive(binding)===true&&active&&!finished;
        };
        if(await assertExclusive(binding)!==true)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
        async function checkedScan(){
          const current=await scan();
          if(await host.verifyReceiptState(receiptState(current),binding)!==true)
            fail("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED");
          return current;
        }
        async function publish(current,phase){
          // Advance the host's durable compare-and-swap first. A crash or
          // missing file after this point must require reconciliation.
          const previous=receiptState(current);
          current.set(id,{...current.get(id),[phase]:{binding_sha256:digest}});
          const next=receiptState(current);
          if(await host.advanceReceiptState(previous,next,binding,phase)!==true)
            fail("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED");
          if(await assertExclusive(binding)!==true)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
          await writeReceipt(binding,phase);
          const observed=await checkedScan();
          if(receiptState(observed).records_sha256!==next.records_sha256)
            fail("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED");
        }
        const records=await checkedScan();
        if([...records.values()].some(p=>!p.COMPLETED))fail("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED");
        if(records.has(id))fail("PROJECT_CHECKPOINT_RECOVERY_DECISION_REPLAY");
        if(records.size>=5000)fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_LIMIT");
        if(await assertExclusive(binding)!==true)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
        result=await run(Object.freeze({
          assertExclusive,
          async recordPrepared(candidate){
            if(stage!==null||await assertExclusive(candidate)!==true)return false;
            // Claim stage before the first await that can create a receipt.
            if(stage!==null)return false;stage="PREPARING";
            const latest=await checkedScan();
            if(latest.has(id)||[...latest.values()].some(p=>!p.COMPLETED))fail("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED");
            if(await assertExclusive(candidate)!==true)return false;
            await publish(latest,"PREPARED");stage="PREPARED";return true;
          },
          async recordCompleted(candidate){
            if(stage!=="PREPARED"||await assertExclusive(candidate)!==true)return false;
            if(stage!=="PREPARED")return false;stage="COMPLETING";
            const latest=await checkedScan(),pair=latest.get(id);
            if(pair?.PREPARED?.binding_sha256!==digest||pair.COMPLETED
              ||[...latest.entries()].some(([k,p])=>k!==id&&!p.COMPLETED))
              fail("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT");
            if(await assertExclusive(candidate)!==true)return false;
            await publish(latest,"COMPLETED");stage="COMPLETED";return true;
          },
        }));
        if(stage!=="COMPLETED")fail("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED");
        finished=true;
      });
      if(!finished)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
      return result;
    }finally{active=false;}
  };
}

function createScopedCheckpointRecoveryInspector({graph,authorizeInspect,withRecoveryAuthority}={}) {
  if(typeof authorizeInspect!=="function")
    throw checkpointError("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED","Explicit recovery inspection authorization is required.");
  createProjectCheckpointReadService({graph});
  const {project_id:project,repository_id:repository,project_revision:revision,layout,services}=graph;
  const {transaction:tx,workstream}=services;
  if(typeof tx?.assertCaptureFence!=="function")
    throw checkpointError("PROJECT_CHECKPOINT_BINDING_REQUIRED","Project transaction observer is required.");
  const state=layout.state_root,root=layout.checkpoint_root;
  const same=(a,b)=>typeof a==="string"&&typeof b==="string"&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
  const fail=code=>{throw checkpointError(code,code);};
  const signature=s=>["dev","ino","size","mtimeNs","ctimeNs","nlink"].map(k=>String(s[k])).join(":");
  async function directory(target){
    try{
      const s=await lstat(target,{bigint:true});
      if(!s.isDirectory()||s.isSymbolicLink()||s.ino===0n||!same(await realpath(target),target))fail("CHECKPOINT_STORE_CORRUPT");
      return signature(s);
    }catch(e){if(e.code==="ENOENT")return null;throw e;}
  }
  async function file(target,max){
    if(await directory(path.dirname(target))===null)return null;
    let a;
    try{a=await lstat(target,{bigint:true});}catch(e){if(e.code==="ENOENT")return null;throw e;}
    if(!a.isFile()||a.isSymbolicLink()||a.nlink!==1n||a.ino===0n||a.size>BigInt(max)
      ||!same(await realpath(target),target))fail("CHECKPOINT_STORE_CORRUPT");
    const handle=await open(target,"r");
    try{
      const mark=signature(a);
      if(signature(await handle.stat({bigint:true}))!==mark)fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
      const data=Buffer.alloc(Number(a.size)+1);let n=0;
      while(n<data.length){const part=await handle.read(data,n,data.length-n,n);if(!part.bytesRead)break;n+=part.bytesRead;}
      if(BigInt(n)!==a.size||signature(await handle.stat({bigint:true}))!==mark
        ||signature(await lstat(target,{bigint:true}))!==mark||!same(await realpath(target),target))
        fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
      const bytes=data.subarray(0,n);
      return {bytes,sha256:sha256Buffer(bytes),mark};
    }finally{await handle.close();}
  }
  async function inspectEvidence(input,request={}){
    assertObjectKeys(request,"project checkpoint recovery inspection",new Set(["checkpoint_id","review_history"]));
    if(request.review_history!==undefined&&typeof request.review_history!=="boolean")fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
    const reviewHistory=request.review_history===true;
    const codec=reviewHistory?await import("./mcp-development-journal-tools.mjs"):null;
    const historyValidator=reviewHistory?(await import("./pi-execution-state-store.mjs")).createPiExecutionHistoryValidator({projectScope:graph}):null;
    const checkpointId=request.checkpoint_id===undefined?null:assertCheckpointId(request.checkpoint_id);
    if(!isObject(input)||Object.keys(input).sort().join(",")!=="project_id,project_revision,repository_id,workspace_id,workspace_revision,workstream_id"
      ||input.project_id!==project||input.repository_id!==repository||input.project_revision!==revision
      ||!workspaceIdPattern.test(input.workspace_id??"")||!workstreamIdPattern.test(input.workstream_id??"")
      ||!Number.isSafeInteger(input.workspace_revision)||input.workspace_revision<1)
      fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
    const scope=Object.freeze({...input});
    let ownerHash;
    async function guard(){
      if(await tx.assertCaptureFence(scope)!==true)fail("PROJECT_CHECKPOINT_FENCE_REQUIRED");
      if(await authorizeInspect(scope)!==true)fail("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED");
      const v=await workstream.readOwnershipSnapshot(scope.workspace_id),o=v?.owner;
      if(v?.project_id!==project||v.repository_id!==repository||v.project_revision!==revision
        ||!sha256Pattern.test(v.registry_sha256??"")||(ownerHash!==undefined&&ownerHash!==v.registry_sha256)
        ||o?.project_id!==project||o.repository_id!==repository||o.workspace_id!==scope.workspace_id
        ||o.workstream_id!==scope.workstream_id||o.revision!==scope.workspace_revision
        ||!same(o.root,path.join(layout.worktree_root,scope.workspace_id)))fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      ownerHash=v.registry_sha256;
      if(await tx.assertCaptureFence(scope)!==true)fail("PROJECT_CHECKPOINT_FENCE_REQUIRED");
    }
    async function scan(){
      const marks=[],takeDir=async p=>{const m=await directory(p);marks.push(m);return m!==null;};
      const takeFile=async(p,max)=>{const f=await file(p,max);marks.push(f?[f.mark,f.sha256]:null);return f;};
      if(!await takeDir(state))fail("PROJECT_CHECKPOINT_BINDING_REQUIRED");
      if(!await takeDir(layout.journal_root)||!await takeDir(path.join(layout.journal_root,"events")))fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
      const head=await takeFile(path.join(layout.journal_root,"head.json"),65536);
      if(!head)fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
      let history=null;
      if(reviewHistory){
        // Refuse even a preexisting append lock; do not adopt or remove it.
        if(await takeFile(path.join(layout.journal_root,"append.lock"),4096))fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
        const eventsDir=path.join(layout.journal_root,"events"),names=(await readdir(eventsDir)).sort();
        if(names.length>10000)fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
        const entries=[];let total=0;
        for(const name of names){
          if(!/^\d{12}-dev_journal_event_[a-f0-9]{32}\.json$/u.test(name))fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
          await guard();
          const f=await takeFile(path.join(eventsDir,name),codec.DEV_JOURNAL_MAX_EXECUTION_EVENT_BYTES);
          if(!f||(total+=f.bytes.length)>64*1024*1024)fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
          entries.push({name,text:f.bytes.toString("utf8")});
        }
        history=codec.validateDevJournalRecoveryEvidence({headText:head.bytes.toString("utf8"),entries});
        const owners=new Map([[scope.workspace_id,scope.workstream_id]]);
        for(const e of history.events){
          if(owners.has(e.workspace_id)&&owners.get(e.workspace_id)!==e.workstream_id)fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
          owners.set(e.workspace_id,e.workstream_id);
          if(e.operation_type==="pi_execution_projection"&&e.stage==="operation_completed"&&e.execution_projection===undefined)
            fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
        }
        historyValidator(history.events.filter(e=>e.execution_projection!==undefined));
        for(const [id,stream] of owners){
          const v=await workstream.readOwnershipSnapshot(id),o=v?.owner;
          if(v?.project_id!==project||v.repository_id!==repository||v.project_revision!==revision||v.registry_sha256!==ownerHash
            ||o?.project_id!==project||o.repository_id!==repository||o.workspace_id!==id||o.workstream_id!==stream
            ||!Number.isSafeInteger(o.revision)||o.revision<1||!same(o.root,path.join(layout.worktree_root,id))
            ||(id===scope.workspace_id&&o.revision!==scope.workspace_revision))fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
        }
        if(await takeFile(path.join(layout.journal_root,"append.lock"),4096))fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
      }
      const exists=await takeDir(root),missing=[];
      const required=["blobs","blobs/sha256","manifests","manifests/content","manifests/checkpoints"];
      for(const rel of required)if(!await takeDir(path.join(root,rel)))missing.push(rel);
      const lock=await takeFile(path.join(root,"maintenance.lock"),4096);
      const registryFile=await takeFile(path.join(root,"registry.json"),4*1024*1024);
      const registry=registryFile?validateRegistry(JSON.parse(registryFile.bytes.toString("utf8"))):null;
      const entry=checkpointId?registry?.checkpoints.find(e=>e.checkpoint_id===checkpointId):null;
      if(entry&&(entry.workspace_id!==scope.workspace_id||entry.workstream_id!==scope.workstream_id))
        fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      let candidate=null;
      if(checkpointId){
        const identityFile=await takeFile(path.join(root,"manifests","checkpoints",checkpointId+".json"),DEV_CHECKPOINT_MAX_MANIFEST_BYTES);
        if(identityFile){
          const identity=validateIdentityManifest(JSON.parse(identityFile.bytes.toString("utf8")));
          if(identity.checkpoint_id!==checkpointId||identity.workspace_id!==scope.workspace_id
            ||identity.workstream_id!==scope.workstream_id||identity.internal_purpose)
            fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
          if(entry){
            const expected=registryEntryFromIdentity(identity);
            if(Object.keys(expected).some(k=>canonicalJson(entry[k]??null)!==canonicalJson(expected[k]??null)))
              fail("CHECKPOINT_STORE_CORRUPT");
          }
          const cf=await takeFile(path.join(root,"manifests","content",identity.checkpoint_content_id+".json"),DEV_CHECKPOINT_MAX_MANIFEST_BYTES);
          let verifiedBlobs=0,missingBlobs=0,contentVerified=false;
          if(cf){
            const content=validateContentManifest(JSON.parse(cf.bytes.toString("utf8")),identity.checkpoint_content_id).manifest;
            if(content.git_head!==identity.git_head||content.workspace_snapshot_id!==identity.workspace_snapshot_id
              ||content.artifacts.length!==identity.artifact_count||content.artifacts.length>DEV_CHECKPOINT_MAX_ARTIFACTS)
              fail("CHECKPOINT_STORE_CORRUPT");
            const descriptors=new Map();let logical=0;
            for(const a of content.artifacts)if(a.blob){
              const b=a.blob;logical+=b.bytes;
              if(b.bytes>DEV_CHECKPOINT_MAX_FILE_BYTES||logical>DEV_CHECKPOINT_MAX_LOGICAL_BYTES
                ||(descriptors.has(b.sha256)&&descriptors.get(b.sha256).bytes!==b.bytes))fail("CHECKPOINT_STORE_CORRUPT");
              descriptors.set(b.sha256,b);
            }
            if(logical!==identity.logical_bytes)fail("CHECKPOINT_STORE_CORRUPT");
            for(const [hash,b] of descriptors){
              const f=await takeFile(path.join(root,"blobs","sha256",hash.slice(0,2),hash),DEV_CHECKPOINT_MAX_FILE_BYTES);
              if(!f){missingBlobs++;continue;}
              if(f.bytes.length!==b.bytes||f.sha256!==hash)fail("CHECKPOINT_STORE_CORRUPT");
              verifiedBlobs++;
            }
            contentVerified=true;
          }
          candidate={checkpoint_id:checkpointId,manifest_identity:identity.manifest_identity,
            checkpoint_content_id:identity.checkpoint_content_id,provenance_operation_id:identity.provenance_operation_id,
            git_head:identity.git_head,workspace_snapshot_id:identity.workspace_snapshot_id,
            registry_entry_present:!!entry,identity_sha256:identityFile.sha256,content_verified:contentVerified,
            verified_blob_count:verifiedBlobs,missing_blob_count:missingBlobs};
        }else candidate={checkpoint_id:checkpointId,registry_entry_present:!!entry,identity_sha256:null,content_verified:false};
      }
      let journalReview=null;
      if(history){
        const candidateOp=candidate?.provenance_operation_id?history.operations.get(candidate.provenance_operation_id):null;
        const start=candidateOp?.start,terminal=candidateOp?.terminal;
        const unresolved=[...history.operations.values()].filter(op=>!op.terminal
          ||op.terminal.result?.outcome==="ambiguous_effect"||op.terminal.result?.reconciliation_required===true);
        let classification="manual_review_required";
        if(candidateOp){
          if(start.operation_type!=="checkpoint_create"||start.tool_name!=="dev_workspace_create_checkpoint"
            ||start.workspace_id!==scope.workspace_id||start.workstream_id!==scope.workstream_id
            ||start.result?.checkpoint_id!==checkpointId||start.result.git_head!==candidate.git_head
            ||start.result.workspace_snapshot_id!==candidate.workspace_snapshot_id)
            fail("PROJECT_CHECKPOINT_PROVENANCE_MISMATCH");
          if(terminal?.stage==="operation_completed"&&(terminal.result?.checkpoint_id!==checkpointId
            ||terminal.result.checkpoint_content_id!==candidate.checkpoint_content_id
            ||terminal.result.manifest_identity!==candidate.manifest_identity))fail("PROJECT_CHECKPOINT_PROVENANCE_MISMATCH");
          // Same wire format as the scoped lock writer. Only a trusted
          // host can establish which publication owned this marker.
          const validMarker=lock?.bytes.length===37
            &&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\n$/u.test(lock.bytes.toString("latin1"));
          const complete=exists&&missing.length===0&&!!registryFile&&validMarker&&candidate.content_verified===true&&candidate.missing_blob_count===0;
          if(complete&&!terminal&&!entry&&unresolved.length===1)classification="unpublished_identity_pending_terminal";
          else if(complete&&terminal?.stage==="operation_completed"&&entry&&unresolved.length===0)
            classification="published_identity_completed_terminal";
        }
        journalReview={chain_verified:true,scope_verified:true,latest_sequence:history.head.latest_sequence,
          latest_event_hash:history.head.latest_event_hash,unresolved_operation_count:unresolved.length,
          candidate_start_hash:start?.event_hash??null,candidate_terminal_hash:terminal?.event_hash??null,
          classification};
        if(await takeFile(path.join(layout.journal_root,"append.lock"),4096))fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
        const finalHead=await takeFile(path.join(layout.journal_root,"head.json"),65536);
        if(!finalHead||finalHead.sha256!==head.sha256||finalHead.mark!==head.mark)fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
      }
      // The only initial recovery candidate is a completed publication
      // with a retained lock. Verify the entire store before proposing even
      // that narrow action. Unpublished/ambiguous incidents remain manual.
      let fullStoreVerified=false,recoveryPlan=null;
      if(journalReview?.classification==="published_identity_completed_terminal"){
        const bad=()=>fail("CHECKPOINT_STORE_CORRUPT");
        async function exactNames(dir,expected){
          if(!await takeDir(dir))bad();
          const names=(await readdir(dir)).sort();
          if(names.length!==expected.length||names.some((n,i)=>n!==expected[i]))bad();
          marks.push(names);
        }
        if(registry.checkpoints.length>10000)bad();
        await exactNames(root,["blobs","maintenance.lock","manifests","registry.json"]);
        await exactNames(path.join(root,"blobs"),["sha256"]);
        await exactNames(path.join(root,"manifests"),["checkpoints","content"]);
        const ids=registry.checkpoints.map(e=>e.checkpoint_id+".json").sort();
        await exactNames(path.join(root,"manifests","checkpoints"),ids);
        const contents=new Map(),blobs=new Map(),seenOperations=new Set();
        let metadataBytes=0,physicalBytes=0;
        for(const registered of registry.checkpoints){
          await guard();
          const f=await takeFile(path.join(root,"manifests","checkpoints",registered.checkpoint_id+".json"),DEV_CHECKPOINT_MAX_MANIFEST_BYTES);
          if(!f||(metadataBytes+=f.bytes.length)>64*1024*1024)bad();
          const id=validateIdentityManifest(JSON.parse(f.bytes.toString("utf8")));
          const expected=registryEntryFromIdentity(id);
          if(id.internal_purpose||id.checkpoint_id!==registered.checkpoint_id
            ||Object.keys(expected).some(k=>canonicalJson(expected[k]??null)!==canonicalJson(registered[k]??null)))bad();
          const op=history.operations.get(id.provenance_operation_id),s=op?.start,e=op?.terminal;
          if(!s||!e||seenOperations.has(id.provenance_operation_id)||s.operation_type!=="checkpoint_create"
            ||s.tool_name!=="dev_workspace_create_checkpoint"||e.stage!=="operation_completed"
            ||s.workspace_id!==id.workspace_id||s.workstream_id!==id.workstream_id
            ||s.result?.checkpoint_id!==id.checkpoint_id||s.result.git_head!==id.git_head
            ||s.result.workspace_snapshot_id!==id.workspace_snapshot_id||e.result?.checkpoint_id!==id.checkpoint_id
            ||e.result.checkpoint_content_id!==id.checkpoint_content_id||e.result.manifest_identity!==id.manifest_identity)
            fail("PROJECT_CHECKPOINT_PROVENANCE_MISMATCH");
          seenOperations.add(id.provenance_operation_id);
          let content=contents.get(id.checkpoint_content_id);
          if(!content){
            const cf=await takeFile(path.join(root,"manifests","content",id.checkpoint_content_id+".json"),DEV_CHECKPOINT_MAX_MANIFEST_BYTES);
            if(!cf||(metadataBytes+=cf.bytes.length)>64*1024*1024)bad();
            content=validateContentManifest(JSON.parse(cf.bytes.toString("utf8")),id.checkpoint_content_id).manifest;
            contents.set(id.checkpoint_content_id,content);
          }
          if(id.git_head!==content.git_head||id.workspace_snapshot_id!==content.workspace_snapshot_id
            ||content.artifacts.length!==id.artifact_count||content.artifacts.length>DEV_CHECKPOINT_MAX_ARTIFACTS)bad();
          let logical=0;
          for(const a of content.artifacts)if(a.blob){
            const b=a.blob;logical+=b.bytes;
            if(b.bytes>DEV_CHECKPOINT_MAX_FILE_BYTES||logical>DEV_CHECKPOINT_MAX_LOGICAL_BYTES
              ||(blobs.has(b.sha256)&&blobs.get(b.sha256)!==b.bytes))bad();
            if(!blobs.has(b.sha256)){
              physicalBytes+=b.bytes;
              if(blobs.size>=10000||physicalBytes>256*1024*1024)bad();
              blobs.set(b.sha256,b.bytes);
            }
          }
          if(logical!==id.logical_bytes)bad();
        }
        await exactNames(path.join(root,"manifests","content"),[...contents.keys()].map(h=>h+".json").sort());
        const prefixes=new Map();
        for(const h of blobs.keys()){
          const prefix=h.slice(0,2);
          if(!prefixes.has(prefix))prefixes.set(prefix,[]);
          prefixes.get(prefix).push(h);
        }
        const blobRoot=path.join(root,"blobs","sha256");
        await exactNames(blobRoot,[...prefixes.keys()].sort());
        for(const [prefix,hashes] of [...prefixes].sort(([a],[b])=>a.localeCompare(b))){
          await exactNames(path.join(blobRoot,prefix),hashes.sort());
          for(const h of hashes){
            await guard();
            const f=await takeFile(path.join(blobRoot,prefix,h),DEV_CHECKPOINT_MAX_FILE_BYTES);
            if(!f||f.bytes.length!==blobs.get(h)||f.sha256!==h)bad();
          }
        }
        // Every successful checkpoint creation must be represented. No
        // historical terminal can silently disappear from the registry.
        for(const op of history.operations.values()){
          if(op.start.operation_type==="checkpoint_create"&&op.terminal?.stage==="operation_completed"
            &&!seenOperations.has(op.start.operation_id))fail("PROJECT_CHECKPOINT_PROVENANCE_MISMATCH");
        }
        if(await takeFile(path.join(layout.journal_root,"append.lock"),4096))fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
        const finalHead=await takeFile(path.join(layout.journal_root,"head.json"),65536);
        if(!finalHead||finalHead.sha256!==head.sha256||finalHead.mark!==head.mark)fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
        fullStoreVerified=true;
        recoveryPlan={action:"review_completed_publication_lock_release",checkpoint_id:checkpointId,
          checkpoint_count:registry.checkpoints.length,content_count:contents.size,blob_count:blobs.size,
          physical_blob_bytes:physicalBytes,requires_independent_host_quiescence:true,
          requires_fresh_evidence:true,effect_authorized:false};
      }
      return {marks,lockMark:lock?.mark??null,report:{scope,root_present:exists,missing_directories:missing,
        maintenance_lock_present:!!lock,maintenance_lock_sha256:lock?.sha256??null,
        registry_sha256:registryFile?.sha256??null,registry_revision:registry?.revision??null,
        journal_head_sha256:head.sha256,history_verified:!!history,full_store_verified:fullStoreVerified,
        recovery_plan:recoveryPlan,journal_review:journalReview,candidate,recovery_authorized:false,review_required:true}};
    }
    await guard();const first=await scan();await guard();const second=await scan();await guard();
    if(canonicalJson(first)!==canonicalJson(second))fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
    return {lockMark:second.lockMark,report:Object.freeze({...second.report,ownership_registry_sha256:ownerHash,
      evidence_sha256:sha256Text(canonicalJson({report:second.report,marks:second.marks,ownerHash}))})};
  }
  async function inspect(input,request={}){
    return (await inspectEvidence(input,request)).report;
  }
  async function releaseCompletedPublicationLock(input,request){
    assertObjectKeys(request,"reviewed checkpoint lock release",new Set(["checkpoint_id","expected_evidence_sha256","decision_id"]));
    if(Object.keys(request).sort().join(",")!=="checkpoint_id,decision_id,expected_evidence_sha256"
      ||typeof request.checkpoint_id!=="string"||typeof request.expected_evidence_sha256!=="string"
      ||!sha256Pattern.test(request.expected_evidence_sha256)
      ||typeof request.decision_id!=="string"||!/^gpt-[A-Za-z0-9._:-]{1,120}$/u.test(request.decision_id))
      fail("PROJECT_CHECKPOINT_RECOVERY_REQUEST_INVALID");
    const checkpointId=assertCheckpointId(request.checkpoint_id);
    const expected=request.expected_evidence_sha256,decisionId=request.decision_id;
    const query=Object.freeze({checkpoint_id:checkpointId,review_history:true});
    const initial=await inspectEvidence(input,query);
    function requirePlan(evidence){
      const r=evidence.report;
      if(r.evidence_sha256!==expected)fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
      if(r.history_verified!==true||r.full_store_verified!==true||r.maintenance_lock_present!==true
        ||!evidence.lockMark||r.recovery_plan?.action!=="review_completed_publication_lock_release"
        ||r.journal_review?.classification!=="published_identity_completed_terminal")
        fail("PROJECT_CHECKPOINT_RECOVERY_NOT_ENABLED");
    }
    requirePlan(initial);
    const scope=initial.report.scope;
    const binding=Object.freeze({schema_version:1,action:"release_completed_publication_lock",scope,
      checkpoint_id:checkpointId,decision_id:decisionId,evidence_sha256:expected,
      maintenance_lock_sha256:initial.report.maintenance_lock_sha256,
      registry_sha256:initial.report.registry_sha256,journal_head_sha256:initial.report.journal_head_sha256,
      ownership_registry_sha256:initial.report.ownership_registry_sha256});
    let entered=false,active=true,result,effectAttempted=false;
    try{
      await withRecoveryAuthority(binding,async lease=>{
        if(!active||entered)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
        entered=true;
        if(typeof lease?.assertExclusive!=="function"||typeof lease.recordPrepared!=="function"
          ||typeof lease.recordCompleted!=="function")fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
        async function assertAuthority(){
          // The host proves quiescence and reviews this exact evidence and
          // decision. The live project transaction is an independent fence.
          if(!active||await lease.assertExclusive(binding)!==true||await tx.assertCaptureFence(scope)!==true
            ||await authorizeInspect(scope)!==true)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
          if(!active||await tx.assertCaptureFence(scope)!==true)fail("PROJECT_CHECKPOINT_FENCE_REQUIRED");
        }
        await assertAuthority();
        requirePlan(await inspectEvidence(scope,query));
        await assertAuthority();
        if(await lease.recordPrepared(binding)!==true)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
        // Durable PREPARED must not modify observed project files.
        await assertAuthority();
        const fresh=await inspectEvidence(scope,query);
        requirePlan(fresh);
        await assertAuthority();
        const target=path.join(root,"maintenance.lock");
        const observed=await file(target,4096);
        if(!observed||observed.mark!==fresh.lockMark||observed.sha256!==binding.maintenance_lock_sha256)
          fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
        // The independent host lease excludes all cooperating access through
        // the non-atomic stat/unlink boundary; marker/PID is never proof.
        await assertAuthority();
        const last=await lstat(target,{bigint:true});
        if(!active||!last.isFile()||last.isSymbolicLink()||signature(last)!==observed.mark)
          fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
        effectAttempted=true;
        await unlink(target);
        if(await file(target,4096)!==null)fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
        await assertAuthority();
        if(await lease.recordCompleted(binding)!==true)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
        result=Object.freeze({action:binding.action,checkpoint_id:checkpointId,decision_id:decisionId,
          evidence_sha256:expected,maintenance_lock_released:true,receipt_recorded:true});
      });
      if(!result)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
      return result;
    }catch(error){
      // PREPARED is durable before the first attempted effect. Do not
      // recreate a lock, fabricate completion, or automatically retry.
      if(effectAttempted)throw checkpointError("PROJECT_CHECKPOINT_RECOVERY_OUTCOME_UNCERTAIN",
        "Reviewed recovery effect requires host reconciliation: "+String(error?.code??"UNKNOWN"));
      throw error;
    }finally{active=false;}
  }
  return Object.freeze({inspect,...(withRecoveryAuthority?{releaseCompletedPublicationLock}:{})});
}

function createScopedCheckpointService({graph,publisher}={}) {
  const project=graph?.project_id,repository=graph?.repository_id,revision=graph?.project_revision;
  const state=graph?.layout?.state_root,root=graph?.layout?.checkpoint_root,trees=graph?.layout?.worktree_root;
  const journal=graph?.services?.journal,workstream=graph?.services?.workstream;
  const absolute=p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p;
  const same=(a,b)=>absolute(a)&&absolute(b)&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
  const fail=code=>{throw checkpointError(code,code);};
  if(!/^nexa_project_[a-f0-9]{32}$/u.test(project??"")||!/^nexa_repository_[a-f0-9]{32}$/u.test(repository??"")
    ||!Number.isSafeInteger(revision)||revision<1||![state,root,trees,graph?.repository_root].every(absolute)
    ||path.basename(state)!==project||path.basename(trees)!==project||!same(root,path.join(state,"checkpoints"))
    ||!same(journal?.storageRoot,path.join(state,"journal"))||!same(journal.storageRoot,graph.layout.journal_root)
    ||typeof journal.verify!=="function"||typeof journal.health?.observe!=="function"
    ||workstream?.project_id!==project||workstream.repository_id!==repository||workstream.project_revision!==revision
    ||typeof workstream.readOwnershipSnapshot!=="function")
    fail("PROJECT_CHECKPOINT_BINDING_REQUIRED");
  async function validateIdentities(identities) {
    if(!identities.length)return;
    const verified=await journal.verify();
    if(!Array.isArray(verified?.events)||!verified.head||verified.dangling_operations?.length!==0
      ||verified.ambiguous_terminal_count!==0)fail("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE");
    const owners=new Map(),operations=new Map();
    for(const e of verified.events){
      if(!operations.has(e.operation_id))operations.set(e.operation_id,[]);
      operations.get(e.operation_id).push(e);
    }
    let registryHash;
    for(const identity of identities) {
      if(identity.internal_purpose)fail("PROJECT_CHECKPOINT_RECOVERY_NOT_ENABLED");
      let snapshot=owners.get(identity.workspace_id);
      if(!snapshot){snapshot=await workstream.readOwnershipSnapshot(identity.workspace_id);owners.set(identity.workspace_id,snapshot);}
      const o=snapshot?.owner;
      if(snapshot?.project_id!==project||snapshot.repository_id!==repository||snapshot.project_revision!==revision
        ||!sha256Pattern.test(snapshot.registry_sha256??"")||(registryHash!==undefined&&registryHash!==snapshot.registry_sha256)
        ||o?.project_id!==project||o.repository_id!==repository||o.workspace_id!==identity.workspace_id
        ||o.workstream_id!==identity.workstream_id||!Number.isSafeInteger(o.revision)||o.revision<1
        ||!same(o.root,path.join(trees,o.workspace_id)))fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
      registryHash=snapshot.registry_sha256;
      const events=operations.get(identity.provenance_operation_id)??[];
      const start=events.find(e=>e.stage==="operation_started"),end=events.find(e=>e.stage==="operation_completed");
      if(!start||!end||start.operation_type!=="checkpoint_create"||end.operation_type!==start.operation_type
        ||start.tool_name!=="dev_workspace_create_checkpoint"||end.tool_name!==start.tool_name
        ||[start,end].some(e=>e.workspace_id!==identity.workspace_id||e.workstream_id!==identity.workstream_id)
        ||start.result?.checkpoint_id!==identity.checkpoint_id||start.result.git_head!==identity.git_head
        ||start.result.workspace_snapshot_id!==identity.workspace_snapshot_id
        ||end.result?.checkpoint_id!==identity.checkpoint_id
        ||end.result.checkpoint_content_id!==identity.checkpoint_content_id
        ||end.result.manifest_identity!==identity.manifest_identity)
        fail("PROJECT_CHECKPOINT_PROVENANCE_MISMATCH");
    }
    // Revalidate the same Journal head and registry bytes after collecting
    // all historical owners, including retired workspaces.
    const first=identities[0],owner=owners.get(first.workspace_id).owner;
    const observed=await journal.health.observe({project_id:project,repository_id:repository,project_revision:revision,
      workspace_id:first.workspace_id,workstream_id:first.workstream_id,workspace_revision:owner.revision});
    const final=await workstream.readOwnershipSnapshot(first.workspace_id);
    if(observed?.healthy!==true||observed.effect_authorized!==false||observed.latest_sequence!==verified.head.latest_sequence
      ||observed.latest_event_hash!==verified.head.latest_event_hash||final?.registry_sha256!==registryHash
      ||final.owner?.revision!==owner.revision)fail("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE");
  }
  const deny=async()=>fail("PROJECT_CHECKPOINT_MUTATION_NOT_ENABLED");
  const raw=createDevCheckpointService({storageRoot:root,repositoryRoot:graph.repository_root,
    workspaceContextResolver:deny,recoveryContextResolver:deny,beginRecoveryWorkstream:deny,
    createRecoveryIsolated:deny,transitionRecoveryWorkspace:deny,listRecoveryWorkspaces:deny,
    journal:publisher?journal:Object.freeze({begin:deny,complete:deny,fail:deny,markDegraded:deny}),
    [projectCheckpointReadMode]:Object.freeze({state,validateIdentities,same,publisher,project,repository,revision,transaction:graph.services.transaction})});
  // Check a provisioned store without reserving an effect in the Journal.
  // The actual publisher independently verifies the transaction and grant.
  async function assertCreateReady(input){
    const scope=Object.freeze({...input});
    if(!publisher||scope.project_id!==project||scope.repository_id!==repository||scope.project_revision!==revision
      ||!workspaceIdPattern.test(scope.workspace_id??"")||!workstreamIdPattern.test(scope.workstream_id??"")
      ||!Number.isSafeInteger(scope.workspace_revision)||scope.workspace_revision<1)
      fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
    const {owner}=await workstream.readOwnershipSnapshot(scope.workspace_id);
    if(owner?.project_id!==project||owner.repository_id!==repository||owner.workspace_id!==scope.workspace_id
      ||owner.workstream_id!==scope.workstream_id||owner.revision!==scope.workspace_revision)
      fail("PROJECT_CHECKPOINT_SCOPE_MISMATCH");
    if(await publisher.authorizeCreate(scope)!==true)fail("PERMISSION_DENIED");
    if((await raw.status()).health!=="healthy")fail("PROJECT_DISPATCH_NOT_READY");
    if(await publisher.authorizeCreate(scope)!==true)fail("PERMISSION_DENIED");
    return true;
  }
  return Object.freeze({storageRoot:root,available:true,read_only:!publisher,
    get:raw.get,list:raw.list,status:raw.status,...(publisher?{create:raw.create,assertCreateReady}:{})});
}

export function createDevCheckpointService({
  storageRoot = DEV_CHECKPOINT_STORAGE_ROOT,
  repositoryRoot = projectRoot,
  workspaceContextResolver = resolveDevWorkspaceExecutionContext,
  recoveryContextResolver = resolveDevCheckpointRecoveryExecutionContext,
  beginRecoveryWorkstream = beginDevCheckpointRecoveryWorkstream,
  createRecoveryIsolated = createDevCheckpointRecoveryIsolated,
  transitionRecoveryWorkspace = transitionDevCheckpointRecoveryWorkspace,
  listRecoveryWorkspaces = listDevCheckpointRecoveryWorkspaces,
  clock = () => new Date(),
  idGenerator = generateCheckpointId,
  quotas = defaultQuotas,
  hooks = {},
  journal = null,
  verifyLegacyRecoveryAuthority = null, // trusted host-only dependency; no default authority
  [projectCheckpointReadMode]: scopedRead,
} = {}) {
  const effectiveQuotas = { ...defaultQuotas, ...quotas };
  const paths = {
    registry: path.join(storageRoot, "registry.json"),
    lock: path.join(storageRoot, "maintenance.lock"),
    blobs: path.join(storageRoot, "blobs", "sha256"),
    content: path.join(storageRoot, "manifests", "content"),
    identities: path.join(storageRoot, "manifests", "checkpoints"),
  };
  const journalApi = journal ?? {
    begin: beginDevJournalOperation,
    complete: completeDevJournalOperation,
    fail: failDevJournalOperation,
    markDegraded: markDevJournalDegraded,
  };

  async function strictDirectory(directory) {
    const info=await lstat(directory);
    if(!info.isDirectory()||info.isSymbolicLink()||!scopedRead.same(await realpath(directory),directory))
      throw checkpointError("CHECKPOINT_STORE_CORRUPT","Unsafe scoped checkpoint directory.");
  }

  async function strictBytes(target,maxBytes) {
    await strictDirectory(path.dirname(target));
    const a=await lstat(target,{bigint:true});
    if(!a.isFile()||a.isSymbolicLink()||a.nlink!==1n||a.ino===0n||a.size>BigInt(maxBytes)
      ||!scopedRead.same(await realpath(target),target))
      throw checkpointError("CHECKPOINT_STORE_CORRUPT","Unsafe scoped checkpoint file.");
    const handle=await open(target,"r");
    try{
      const identical=b=>b.isFile()&&!b.isSymbolicLink()&&["dev","ino","size","mtimeNs","ctimeNs","nlink"].every(k=>a[k]===b[k]);
      if(!identical(await handle.stat({bigint:true})))throw checkpointError("CHECKPOINT_STORE_CORRUPT","Unstable scoped checkpoint file.");
      const bytes=Buffer.alloc(Number(a.size)+1);let offset=0;
      while(offset<bytes.length){const part=await handle.read(bytes,offset,bytes.length-offset,offset);if(!part.bytesRead)break;offset+=part.bytesRead;}
      if(BigInt(offset)!==a.size||!identical(await handle.stat({bigint:true}))||!identical(await lstat(target,{bigint:true}))
        ||!scopedRead.same(await realpath(target),target))
        throw checkpointError("CHECKPOINT_STORE_CORRUPT","Unstable scoped checkpoint file.");
      return bytes.subarray(0,offset);
    }finally{await handle.close();}
  }

  async function ensureStore() {
    if(scopedRead){
      for(const dir of [scopedRead.state,storageRoot,path.join(storageRoot,"blobs"),paths.blobs,
        path.join(storageRoot,"manifests"),paths.content,paths.identities])await strictDirectory(dir);
      await strictBytes(paths.registry,4*1024*1024);
      return storageRoot;
    }
    await ensureDirectory(storageRoot);
    await ensureDirectory(path.join(storageRoot, "blobs"));
    await ensureDirectory(paths.blobs);
    await ensureDirectory(path.join(storageRoot, "manifests"));
    await ensureDirectory(paths.content);
    await ensureDirectory(paths.identities);
    return realpath(storageRoot);
  }

  async function withLock(operation, timeoutMs = 2000) {
    await ensureStore();
    if(scopedRead){
      // Scoped observation never removes a stale or foreign lock.
      let handle;
      try{handle=await open(paths.lock,"wx",0o600);}
      catch(e){if(e.code==="EEXIST")throw checkpointError("CHECKPOINT_STORE_BUSY","Scoped maintenance lock already exists.");throw e;}
      const token=Buffer.from(randomUUID()+"\n");
      let identity;
      async function assertHeld(){
        const info=await lstat(paths.lock,{bigint:true});
        if(!identity||info.dev!==identity.dev||info.ino!==identity.ino||!info.isFile()
          ||!(await strictBytes(paths.lock,256)).equals(token))
          throw checkpointError("CHECKPOINT_STORE_CORRUPT","Scoped checkpoint maintenance lock lost.");
      }
      try{
        identity=await handle.stat({bigint:true});
        if(identity.ino===0n||identity.nlink!==1n)throw checkpointError("CHECKPOINT_STORE_CORRUPT","Unverifiable maintenance lock.");
        await handle.writeFile(token);await handle.sync();await assertHeld();
      }catch(e){await handle.close();throw e;}
      // Internal publication may retain the lock after an uncertain effect.
      // Ordinary reads cannot request this through their input.
      let retain=false,succeeded=false;
      try{
        await ensureStore();
        const result=await operation(Object.freeze({assertHeld,retainOnFailure(){retain=true;}}));
        await assertHeld();succeeded=true;
        return result;
      }finally{
        if(retain&&!succeeded){await handle.close();}
        else{
          try{await assertHeld();}finally{await handle.close();}
          await assertHeld();await unlink(paths.lock);
        }
      }
    }
    const handle = await traceSpan("checkpoint.lock_wait",()=>acquireStoreLock(paths.lock, timeoutMs));
    try { return await operation(); } finally { await releaseStoreLock(handle, paths.lock); }
  }

  async function readRegistryUnlocked() {
    try {
      if(scopedRead)return validateRegistry(JSON.parse((await strictBytes(paths.registry,4*1024*1024)).toString("utf8")));
      const info = await lstat(paths.registry);
      if (info.isSymbolicLink() || !info.isFile() || info.size > 4 * 1024 * 1024) throw new Error("Checkpoint registry path is unsafe.");
      return validateRegistry(JSON.parse(await readFile(paths.registry, "utf8")));
    } catch (error) {
      if (!scopedRead && error?.code === "ENOENT") return emptyRegistry();
      throw checkpointError("CHECKPOINT_STORE_CORRUPT", error.message);
    }
  }

  async function writeRegistryUnlocked(registry) {
    if(scopedRead)throw checkpointError("PROJECT_CHECKPOINT_MUTATION_NOT_ENABLED","Read-only project checkpoint service.");
    registry.revision += 1;
    registry.updated_at = clock().toISOString();
    await atomicWrite(paths.registry, Buffer.from(encodeRegistry(registry), "utf8"));
  }

  function identityPath(checkpointId) { return path.join(paths.identities, `${checkpointId}.json`); }
  function contentPath(contentId) { return path.join(paths.content, `${contentId}.json`); }
  function blobPath(digest) { return path.join(paths.blobs, digest.slice(0, 2), digest); }

  async function readIdentity(checkpointId) {
    assertCheckpointId(checkpointId);
    const target = identityPath(checkpointId);
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink() || !info.isFile() || info.size > effectiveQuotas.maxManifestBytes) throw new Error("Checkpoint identity manifest path is unsafe.");
      const manifest = validateIdentityManifest(JSON.parse(scopedRead
        ?(await strictBytes(target,effectiveQuotas.maxManifestBytes)).toString("utf8"):await readFile(target, "utf8")));
      if (manifest.checkpoint_id !== checkpointId) throw new Error("Checkpoint identity manifest filename/ID mismatch.");
      return manifest;
    } catch (error) {
      if (error?.code === "ENOENT") throw checkpointError("CHECKPOINT_NOT_FOUND", `Unknown checkpoint: ${checkpointId}.`);
      if (error?.code?.startsWith?.("CHECKPOINT_")) throw error;
      throw checkpointError("CHECKPOINT_STORE_CORRUPT", error.message, { checkpoint_id: checkpointId });
    }
  }

  async function readContent(contentId) {
    if (!sha256Pattern.test(contentId ?? "")) throw new Error("checkpoint_content_id is invalid.");
    const target = contentPath(contentId);
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink() || !info.isFile() || info.size > effectiveQuotas.maxManifestBytes) throw new Error("Checkpoint content manifest path is unsafe.");
      return validateContentManifest(JSON.parse(scopedRead
        ?(await strictBytes(target,effectiveQuotas.maxManifestBytes)).toString("utf8"):await readFile(target, "utf8")), contentId).manifest;
    } catch (error) {
      if (error?.code === "ENOENT") throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Checkpoint content manifest is missing: ${contentId}.`);
      if (error?.code?.startsWith?.("CHECKPOINT_")) throw error;
      throw checkpointError("CHECKPOINT_STORE_CORRUPT", error.message);
    }
  }

  async function listIdentityIdsUnlocked() {
    const entries = await readdir(paths.identities, { withFileTypes: true });
    const ids = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^dev_checkpoint_[a-f0-9]{32}\.json$/u.test(entry.name)) throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Unexpected checkpoint identity store entry: ${entry.name}.`);
      ids.push(entry.name.slice(0, -5));
    }
    return ids.sort();
  }

  async function reconcileRegistryUnlocked(identityManifests = new Map()) {
    const registry = await readRegistryUnlocked();
    const identities = await listIdentityIdsUnlocked();
    const identityIds = new Set(identities);
    const byId = new Map(registry.checkpoints.map((entry) => [entry.checkpoint_id, entry]));
    let changed = false;
    const scopedIdentities=[];
    for (let offset = 0; offset < identities.length; offset += DEV_CHECKPOINT_VERIFY_CONCURRENCY) {
      const manifests = await mapCheckpointReads(identities.slice(offset, offset + DEV_CHECKPOINT_VERIFY_CONCURRENCY), readIdentity);
      for (const identity of manifests) {
        const checkpointId = identity.checkpoint_id;
        if (identityManifests.size < DEV_CHECKPOINT_MANIFEST_CACHE_ENTRIES) identityManifests.set(checkpointId, identity);
        const existing = byId.get(checkpointId);
        if(scopedRead){
          if(!existing)throw checkpointError("CHECKPOINT_STORE_CORRUPT","Unpublished scoped checkpoint identity; reviewed recovery required.");
          const expected=registryEntryFromIdentity(identity);
          if(Object.keys(expected).filter(k=>!["state","deleted_at"].includes(k))
            .some(k=>canonicalJson(existing[k]??null)!==canonicalJson(expected[k]??null)))
            throw checkpointError("CHECKPOINT_STORE_CORRUPT","Scoped checkpoint registry identity mismatch.");
          scopedIdentities.push(identity);
        }
        if (!existing) {
          const entry = registryEntryFromIdentity(identity);
          registry.checkpoints.push(entry);
          byId.set(checkpointId, entry);
          changed = true;
        } else if (existing.checkpoint_content_id !== identity.checkpoint_content_id || existing.manifest_identity !== identity.manifest_identity || existing.workstream_id !== identity.workstream_id || existing.workspace_id !== identity.workspace_id) {
          throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Checkpoint registry/manifest identity mismatch: ${checkpointId}.`);
        }
      }
    }
    for (const entry of registry.checkpoints) {
      if (!identityIds.has(entry.checkpoint_id)) throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Checkpoint registry references missing immutable identity manifest: ${entry.checkpoint_id}.`);
    }
    if(scopedRead)await scopedRead.validateIdentities(scopedIdentities);
    if (changed) await writeRegistryUnlocked(registry);
    return registry;
  }

  async function verifyBlob(descriptor) {
    const target = blobPath(descriptor.sha256);
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink() || !info.isFile() || info.size !== descriptor.bytes) throw new Error("Checkpoint blob size/type mismatch.");
      const content = scopedRead?await strictBytes(target,Math.min(descriptor.bytes,effectiveQuotas.maxFileBytes)):await readFile(target);
      if (content.length !== descriptor.bytes || sha256Buffer(content) !== descriptor.sha256) throw new Error("Checkpoint blob digest mismatch.");
      return content;
    } catch (error) {
      throw checkpointError("CHECKPOINT_STORE_CORRUPT", `${descriptor.sha256}: ${error.message}`);
    }
  }

  async function publishBlobUnlocked(descriptor, content) {
    const directory = path.dirname(blobPath(descriptor.sha256));
    await ensureDirectory(directory);
    const target = blobPath(descriptor.sha256);
    try {
      await durableWriteExclusive(target, content);
      return { stored: true, bytes: content.length };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      await verifyBlob(descriptor);
      return { stored: false, bytes: 0 };
    }
  }

  async function listBlobRecordsUnlocked({ verifyDigests = false } = {}) {
    const candidates = [];
    const prefixes = await readdir(paths.blobs, { withFileTypes: true });
    for (const prefix of prefixes) {
      if (!prefix.isDirectory() || prefix.isSymbolicLink() || !/^[a-f0-9]{2}$/u.test(prefix.name)) throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Unexpected checkpoint blob prefix: ${prefix.name}.`);
      if(scopedRead)await strictDirectory(path.join(paths.blobs,prefix.name));
      const entries = await readdir(path.join(paths.blobs, prefix.name), { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || !sha256Pattern.test(entry.name) || entry.name.slice(0, 2) !== prefix.name) throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Unexpected checkpoint blob entry: ${prefix.name}/${entry.name}.`);
        candidates.push({ sha256: entry.name, path: path.join(paths.blobs, prefix.name, entry.name) });
      }
    }
    // Bounded read-only fanout; mapCheckpointReads drains all in-flight reads
    // before the maintenance lock can be released, including on corruption.
    return mapCheckpointReads(candidates, async (candidate) => {
      const info = await lstat(candidate.path);
      if (info.isSymbolicLink() || !info.isFile()) throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Unexpected checkpoint blob type: ${candidate.sha256}.`);
      if (verifyDigests) {
        const content = scopedRead?await strictBytes(candidate.path,effectiveQuotas.maxFileBytes):await readFile(candidate.path);
        if (content.length !== info.size || sha256Buffer(content) !== candidate.sha256) {
          throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Checkpoint blob filename/digest mismatch: ${candidate.sha256}.`);
        }
      }
      return { ...candidate, bytes: info.size };
    });
  }

  async function validateCheckpointManifestsUnlocked(registry, identityManifests = new Map()) {
    // Request-local evidence only, while the same maintenance lock is held.
    // Deduplicated checkpoints share immutable content, never lifecycle state.
    const contents = new Map();
    const referenced = new Map();
    let logicalBytes = 0;
    await mapCheckpointReads(registry.checkpoints, async (entry) => {
      const identity = identityManifests.get(entry.checkpoint_id) ?? await readIdentity(entry.checkpoint_id);
      let pending = contents.get(identity.checkpoint_content_id);
      if (!pending) {
        pending = readContent(identity.checkpoint_content_id);
        if (contents.size >= DEV_CHECKPOINT_MANIFEST_CACHE_ENTRIES) contents.delete(contents.keys().next().value);
        contents.set(identity.checkpoint_content_id, pending);
      }
      const content = await pending;
      if (
        identity.checkpoint_content_id !== entry.checkpoint_content_id
        || identity.manifest_identity !== entry.manifest_identity
        || (identity.internal_purpose ?? null) !== (entry.internal_purpose ?? null)
        || (identity.internal_owner_transaction_id ?? null) !== (entry.internal_owner_transaction_id ?? null)
        || identity.git_head !== content.git_head
        || identity.workspace_snapshot_id !== content.workspace_snapshot_id
      ) {
        throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Checkpoint registry/identity/content mismatch: ${entry.checkpoint_id}.`);
      }
      if (entry.state !== "active") return;
      for (const artifact of content.artifacts) {
        if (!artifact.blob) continue;
        logicalBytes += artifact.blob.bytes;
        const prior = referenced.get(artifact.blob.sha256);
        if (prior && prior.bytes !== artifact.blob.bytes) throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Checkpoint blob descriptor collision: ${artifact.blob.sha256}.`);
        referenced.set(artifact.blob.sha256, artifact.blob);
      }
    });
    return { referenced, logicalBytes };
  }

  async function storeStatisticsUnlocked(registry, { verify = true, identityManifests = new Map() } = {}) {
    const roots = await validateCheckpointManifestsUnlocked(registry, identityManifests);
    const blobs = await listBlobRecordsUnlocked({ verifyDigests: verify });
    if (verify) {
      // The full physical scan already verified every file digest under this
      // maintenance lock, including unreferenced blobs. Check reference presence
      // and descriptor size against that same observation, without a second read.
      const verifiedByDigest = new Map(blobs.map((blob) => [blob.sha256, blob]));
      for (const descriptor of roots.referenced.values()) {
        const blob = verifiedByDigest.get(descriptor.sha256);
        if (!blob || blob.bytes !== descriptor.bytes) {
          throw checkpointError("CHECKPOINT_STORE_CORRUPT", `${descriptor.sha256}: Checkpoint blob missing or descriptor size mismatch.`);
        }
      }
    }
    const physicalBytes = blobs.reduce((sum, item) => sum + item.bytes, 0);
    const referencedPhysicalBytes = blobs.filter((item) => roots.referenced.has(item.sha256)).reduce((sum, item) => sum + item.bytes, 0);
    const reclaimable = blobs.filter((item) => !roots.referenced.has(item.sha256));
    return {
      checkpoint_count: registry.checkpoints.length,
      active_count: registry.checkpoints.filter((entry) => entry.state === "active").length,
      deleted_count: registry.checkpoints.filter((entry) => entry.state === "deleted").length,
      physical_blob_bytes: physicalBytes,
      logical_checkpoint_bytes: roots.logicalBytes,
      deduplicated_bytes_saved: Math.max(0, roots.logicalBytes - referencedPhysicalBytes),
      reclaimable_bytes: reclaimable.reduce((sum, item) => sum + item.bytes, 0),
      reclaimable_blob_count: reclaimable.length,
      reclaimable,
      blobs,
    };
  }

  async function loadCheckpoint(checkpointId, { requireActive = false, verifyBlobs = false } = {}) {
    return withLock(async () => {
      const identities = new Map();
      const registry = await reconcileRegistryUnlocked(identities);
      const entry = registry.checkpoints.find((candidate) => candidate.checkpoint_id === assertCheckpointId(checkpointId));
      if (!entry) throw checkpointError("CHECKPOINT_NOT_FOUND", `Unknown checkpoint: ${checkpointId}.`);
      if (requireActive && entry.state !== "active") throw checkpointError("CHECKPOINT_DELETED", "Deleted checkpoint is not an active recovery/read root.");
      const identity = identities.get(checkpointId) ?? await readIdentity(checkpointId);
      const content = await readContent(identity.checkpoint_content_id);
      if (identity.git_head !== content.git_head || identity.workspace_snapshot_id !== content.workspace_snapshot_id) throw checkpointError("CHECKPOINT_STORE_CORRUPT", "Checkpoint identity/content snapshot mismatch.");
      if (verifyBlobs || (scopedRead && entry.state==="active")) await mapCheckpointReads(content.artifacts.filter((artifact) => artifact.blob), async (artifact) => { await verifyBlob(artifact.blob); });
      return { entry: structuredClone(entry), identity, content };
    });
  }

  // Share the reader's physical lock, codecs and CAS verification.
  // Scoped publication never enters legacy reconciliation or recovery.
  async function createScoped(scopeInput, input, assertDispatch, reconciliation) {
    const mode=scopedRead,publisher=mode?.publisher;
    if(!publisher)throw checkpointError("PROJECT_CHECKPOINT_MUTATION_NOT_ENABLED","Scoped checkpoint mutation is disabled.");
    assertObjectKeys(input,"project checkpoint create",new Set(["label"]));
    if(!scopeInput||Object.keys(scopeInput).sort().join(",")!=="project_id,project_revision,repository_id,workspace_id,workspace_revision,workstream_id"
      ||scopeInput.project_id!==mode.project||scopeInput.repository_id!==mode.repository||scopeInput.project_revision!==mode.revision
      ||!workspaceIdPattern.test(scopeInput.workspace_id??"")||!workstreamIdPattern.test(scopeInput.workstream_id??"")
      ||!Number.isSafeInteger(scopeInput.workspace_revision)||scopeInput.workspace_revision<1)
      throw checkpointError("PROJECT_CHECKPOINT_SCOPE_MISMATCH","Invalid scoped checkpoint source.");
    const scope=Object.freeze({...scopeInput}),label=boundedLabel(input.label);
    const request=reconciliation===undefined?null:Object.freeze({...reconciliation});
    if(request){
      const {fingerprintMcpMutationRequest,normalizeMcpReconciliationKey}=await import("./mcp-operation-reconciliation-context.mjs");
      if(typeof journalApi.executeReconciled!=="function"||typeof assertDispatch!=="function"
        ||!normalizeMcpReconciliationKey(request.reconciliation_key)
        ||request.request_fingerprint_sha256!==fingerprintMcpMutationRequest("dev_workspace_create_checkpoint",
          {...input,workspace_id:scope.workspace_id}))
        throw checkpointError("PROJECT_CHECKPOINT_SCOPE_MISMATCH","Invalid checkpoint reconciliation request.");
    }
    async function admit(){
      if(await mode.transaction.assertCaptureFence(scope)!==true)
        throw checkpointError("PROJECT_CHECKPOINT_FENCE_REQUIRED","Live source lease required.");
      if(await publisher.authorizeCreate(scope)!==true || (assertDispatch!==undefined
        && (typeof assertDispatch!=="function"||await assertDispatch()!==true)))
        throw checkpointError("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED","Checkpoint creation denied.");
      if(await mode.transaction.assertCaptureFence(scope)!==true)
        throw checkpointError("PROJECT_CHECKPOINT_FENCE_REQUIRED","Live source lease lost.");
    }
    await admit();
    const prepared=await publisher.source.prepare(scope);
    const {context,snapshot,capture}=prepared;
    const checkpointId=idGenerator();assertCheckpointId(checkpointId);
    await admit();
    return withLock(async lock=>{
      let expected=await strictBytes(paths.registry,4*1024*1024);
      async function guard(){
        await admit();await lock.assertHeld();
        await ensureStore();
        if(!(await strictBytes(paths.registry,4*1024*1024)).equals(expected))
          throw checkpointError("CHECKPOINT_STORE_CORRUPT","Registry changed during scoped publication.");
        await lock.assertHeld();await admit();
      }
      async function exclusive(target,bytes,maxBytes){
        await guard();await strictDirectory(path.dirname(target));
        await durableWriteExclusive(target,bytes);
        if(!(await strictBytes(target,maxBytes)).equals(bytes))
          throw checkpointError("CHECKPOINT_STORE_CORRUPT","Scoped publication bytes mismatch.");
        await guard();
      }
      const identities=new Map(),registry=await reconcileRegistryUnlocked(identities);
      const count=field=>registry.checkpoints.filter(e=>e.state==="active"&&e[field]===context[field]).length;
      if(count("workspace_id")>=effectiveQuotas.maxCheckpointsPerWorkspace||count("workstream_id")>=effectiveQuotas.maxCheckpointsPerWorkstream)
        throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED","Checkpoint count quota exceeded.");
      const stats=await storeStatisticsUnlocked(registry,{verify:true,identityManifests:identities});
      const descriptors=new Map(capture.artifacts.filter(a=>a.blob).map(a=>[a.blob.sha256,a.blob]));
      const existing=new Set(stats.blobs.map(b=>b.sha256));
      const missing=[...descriptors.values()].filter(d=>!existing.has(d.sha256)).reduce((sum,d)=>sum+d.bytes,0);
      if(stats.physical_blob_bytes+missing>effectiveQuotas.maxPhysicalBlobBytes)
        throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED","Checkpoint physical blob quota exceeded.");
      const content={schema_version:DEV_CHECKPOINT_SCHEMA_VERSION,format:"git-head-overlay-v1",
        git_head:snapshot.head,workspace_snapshot_id:snapshot.workspace_snapshot_id,
        artifacts:capture.artifacts,capture_coverage:capture.coverage};
      const {contentId}=validateContentManifest(content),encodedContent=Buffer.from(canonicalJson(content)+"\n");
      if(encodedContent.length>effectiveQuotas.maxManifestBytes)throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED","Manifest quota exceeded.");
      await prepared.assertUnchanged();await guard();
      const createdAt=clock().toISOString();
      function publicationBytes(provenance){
        const base={schema_version:DEV_CHECKPOINT_SCHEMA_VERSION,checkpoint_id:checkpointId,
          checkpoint_content_id:contentId,workstream_id:context.workstream_id,workspace_id:context.workspace_id,
          workstream_base_head:context.base_head,git_head:snapshot.head,workspace_snapshot_id:snapshot.workspace_snapshot_id,
          created_at:createdAt,label,internal_purpose:null,state:"active",
          artifact_count:capture.artifacts.length,logical_bytes:capture.logicalBytes,provenance_operation_id:provenance};
        const identity=validateIdentityManifest({...base,manifest_identity:sha256Text(canonicalJson(base))});
        const encodedIdentity=Buffer.from(canonicalJson(identity)+"\n");
        if(encodedIdentity.length>effectiveQuotas.maxManifestBytes)
          throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED","Identity quota exceeded.");
        if(registry.checkpoints.length>=10000||!Number.isSafeInteger(registry.revision+1))
          throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED","Registry capacity exceeded.");
        const encodedRegistry=Buffer.from(encodeRegistry({...registry,revision:registry.revision+1,updated_at:createdAt,
          checkpoints:[...registry.checkpoints,registryEntryFromIdentity(identity)]}));
        if(encodedRegistry.length>4*1024*1024)
          throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED","Registry quota exceeded.");
        return {identity,encodedIdentity,encodedRegistry};
      }
      // Size only. Operation IDs and digests have fixed encoded widths. Discard
      // these buffers and re-encode with the authoritative child receipt below.
      publicationBytes("dev_operation_"+"0".repeat(32));
      // Keep both leases across admission. Known source and quota errors
      // must not leave an ambiguous parent without a physical child.
      async function publish(){
        if(request){await prepared.assertUnchanged();await guard();}
        let operation,storedBytes=0,reusedBytes=0;
        // Even a throwing I/O call may have published an effect. Retain the
        // maintenance lock from the first Journal append on uncertainty.
        lock.retainOnFailure();
        try{
          operation=await journalApi.begin({operation_type:"checkpoint_create",tool_name:"dev_workspace_create_checkpoint",
            workstream_id:context.workstream_id,workspace_id:context.workspace_id,
            links:[{relation:"used_by",workspace_snapshot_id:snapshot.workspace_snapshot_id}],
            result:{checkpoint_id:checkpointId,git_head:snapshot.head,workspace_snapshot_id:snapshot.workspace_snapshot_id}},scope);
          for(const descriptor of descriptors.values()){
            const target=blobPath(descriptor.sha256),dir=path.dirname(target),bytes=capture.buffers.get(descriptor.sha256);
            if(!Buffer.isBuffer(bytes)||bytes.length!==descriptor.bytes||sha256Buffer(bytes)!==descriptor.sha256)
              throw checkpointError("CHECKPOINT_SOURCE_CHANGED","Captured blob changed.");
            await guard();await strictDirectory(paths.blobs);
            try{await strictDirectory(dir);}catch(e){
              if(e.code!=="ENOENT")throw e;
              await guard();await strictDirectory(paths.blobs);
              try{await mkdir(dir,{recursive:false});}catch(e){if(e.code!=="EEXIST")throw e;}
              await strictDirectory(dir);
            }
            try{await exclusive(target,bytes,effectiveQuotas.maxFileBytes);storedBytes+=bytes.length;}
            catch(e){if(e.code!=="EEXIST")throw e;await verifyBlob(descriptor);await guard();reusedBytes+=bytes.length;}
          }
          await prepared.assertUnchanged();await guard();
          try{await exclusive(contentPath(contentId),encodedContent,effectiveQuotas.maxManifestBytes);}
          catch(e){if(e.code!=="EEXIST")throw e;await readContent(contentId);await guard();}
          const {identity,encodedIdentity,encodedRegistry}=publicationBytes(operation.operation_id);
          await prepared.assertUnchanged();await guard();
          await exclusive(identityPath(checkpointId),encodedIdentity,effectiveQuotas.maxManifestBytes);
          const temp=paths.registry+"."+randomUUID()+".tmp";
          await exclusive(temp,encodedRegistry,4*1024*1024);
          await prepared.assertUnchanged();await guard();await strictDirectory(storageRoot);
          await rename(temp,paths.registry);expected=encodedRegistry;await guard();
          await journalApi.complete(operation.operation_id,{links:[
            {relation:"used_by",workspace_snapshot_id:snapshot.workspace_snapshot_id},{relation:"produced",checkpoint_id:checkpointId}],
            result:{checkpoint_id:checkpointId,checkpoint_content_id:contentId,manifest_identity:identity.manifest_identity,
              artifact_count:identity.artifact_count,logical_bytes:identity.logical_bytes,stored_bytes:storedBytes,deduped_bytes:reusedBytes}},scope);
          await mode.validateIdentities([identity]);await guard();
          return {...structuredClone(identity),stored_bytes:storedBytes,deduped_bytes:reusedBytes,capture_coverage:structuredClone(content.capture_coverage)};
        }catch(error){
          // Preserve uncertain files and lock. Never synthesize a successful
          // terminal for partial publication. Degradation is best effort only.
          if(operation?.operation_id)try{
            await admit();await lock.assertHeld();
            await journalApi.markDegraded("Scoped checkpoint publication requires reviewed recovery",operation.operation_id,scope);
          }catch{}
          throw error;
        }
      }
      if(!request)return publish();
      return journalApi.executeReconciled({context:scope,tool_name:"dev_workspace_create_checkpoint",
        reconciliation_key:request.reconciliation_key,request_fingerprint_sha256:request.request_fingerprint_sha256,
        resolve_workspace_scope:async()=>{
          await guard();
          return {workspace_id:scope.workspace_id,workstream_id:scope.workstream_id};
        }},async()=>{
          const value=await publish();
          return {content:[{type:"text",text:JSON.stringify(value)}],isError:false};
        });
    });
  }

  async function create(input = {}, internal = {}, assertDispatch, reconciliation) {
    if(scopedRead)return createScoped(input,internal,assertDispatch,reconciliation);
    assertObjectKeys(input, "dev_workspace_create_checkpoint input", new Set(["workspace_id", "label"]));
    const workspaceId = assertWorkspaceId(input.workspace_id);
    const label = boundedLabel(input.label);
    const internalPurpose = internal.internalPurpose ?? null;
    if (internalPurpose !== null && internalPurpose !== "transaction_recovery") throw new Error("Unsupported internal checkpoint purpose.");
    const internalOwnerTransactionId = internalPurpose === "transaction_recovery" ? internal.transactionId ?? null : null;
    if (internalPurpose === "transaction_recovery" && !transactionIdPattern.test(internalOwnerTransactionId ?? "")) throw new Error("Internal transaction recovery checkpoint requires a valid server-issued transaction owner.");
    const context = internal.context ?? await workspaceContextResolver({ workspace_id: workspaceId }, {
      mutation: true,
      transactionId: internal.transactionId ?? null,
    });
    if (context.workspace_id !== workspaceId) throw new Error("Internal checkpoint context does not match workspace_id.");
    if (context.workspace_type !== "isolated_worktree" || context.lifecycle_state !== "active" || !context.healthy) throw checkpointError("CHECKPOINT_INVALID_WORKSPACE", "Checkpoint source must be a healthy active isolated workspace.");
    const gitTools = createDevGitTools({ repositoryRoot: context.root });
    const gitStatus = await gitTools.status({ includeUntracked: true });
    if (!gitStatus.execution_ok || gitStatus.exit_code !== 0) throw checkpointError("CHECKPOINT_SOURCE_UNAVAILABLE", "Could not read source workspace Git status.");
    if (gitStatus.staged.length > 0 || gitStatus.conflicted.length > 0) throw checkpointError("CHECKPOINT_UNSUPPORTED_INDEX_STATE", "Checkpoint v1 refuses staged or conflicted index state.", { staged_count: gitStatus.staged.length, conflicted_count: gitStatus.conflicted.length });
    await assertNoGitOperation(context);
    let initialSnapshot;
    try {
      initialSnapshot = await computeWorkspaceSnapshot(context);
    } catch (error) {
      if (/symbolic link|junction|outside the workspace root/iu.test(String(error?.message ?? error))) {
        throw checkpointError("CHECKPOINT_INCOMPLETE_SOURCE", String(error.message ?? error));
      }
      throw error;
    }
    if (initialSnapshot.head !== context.current_head) throw checkpointError("CHECKPOINT_SOURCE_CHANGED", "Workspace HEAD changed before checkpoint capture began.");
    if (hooks.afterInitialSnapshot) await hooks.afterInitialSnapshot({ context, snapshot: initialSnapshot });
    const capture = await captureOverlay(context, initialSnapshot, effectiveQuotas);
    if (hooks.afterCapture) await hooks.afterCapture({ context, snapshot: initialSnapshot, capture });
    const checkpointId = idGenerator();
    assertCheckpointId(checkpointId);
    const journalOperation = await journalApi.begin({
      operation_type: internal.operationType ?? "checkpoint_create",
      tool_name: internal.toolName ?? "dev_workspace_create_checkpoint",
      workstream_id: context.workstream_id,
      workspace_id: context.workspace_id,
      parent_operation_id: internal.parentOperationId ?? null,
      links: [{ relation: "used_by", workspace_snapshot_id: initialSnapshot.workspace_snapshot_id }],
      result: {
        checkpoint_id: checkpointId,
        git_head: initialSnapshot.head,
        workspace_snapshot_id: initialSnapshot.workspace_snapshot_id,
      },
    });
    let identityPublished = false;
    let maintenanceCallbackEntered = false;
    let storedBytes = 0;
    let reusedBytes = 0;
    try {
      const result = await withLock(async () => {
        maintenanceCallbackEntered = true;
        const identityManifests = new Map();
        const registry = await reconcileRegistryUnlocked(identityManifests);
        const activeWorkspaceCount = registry.checkpoints.filter((entry) => entry.state === "active" && entry.workspace_id === context.workspace_id).length;
        const activeWorkstreamCount = registry.checkpoints.filter((entry) => entry.state === "active" && entry.workstream_id === context.workstream_id).length;
        if (activeWorkspaceCount >= effectiveQuotas.maxCheckpointsPerWorkspace || activeWorkstreamCount >= effectiveQuotas.maxCheckpointsPerWorkstream) throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED", "Checkpoint count quota exceeded; explicit deletion is required before creating more checkpoints.");
        const statistics = await storeStatisticsUnlocked(registry, { verify: true, identityManifests });
        const uniqueDescriptors = new Map(capture.artifacts.filter((artifact) => artifact.blob).map((artifact) => [artifact.blob.sha256, artifact.blob]));
        const blobRecords = statistics.blobs;
        const existing = new Set(blobRecords.map((item) => item.sha256));
        const missingBytes = [...uniqueDescriptors.values()].filter((descriptor) => !existing.has(descriptor.sha256)).reduce((sum, descriptor) => sum + descriptor.bytes, 0);
        if (statistics.physical_blob_bytes + missingBytes > effectiveQuotas.maxPhysicalBlobBytes) throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED", "Checkpoint physical blob-store quota exceeded; no automatic retention deletion is permitted.");
        for (const descriptor of uniqueDescriptors.values()) {
          const published = await publishBlobUnlocked(descriptor, capture.buffers.get(descriptor.sha256));
          if (published.stored) storedBytes += descriptor.bytes;
          else reusedBytes += descriptor.bytes;
          if (hooks.afterEachBlobPublish) await hooks.afterEachBlobPublish({ checkpointId, descriptor: structuredClone(descriptor), stored: published.stored });
        }
        if (hooks.afterBlobPublish) await hooks.afterBlobPublish({ checkpointId });
        const finalSnapshot = await computeWorkspaceSnapshot(context);
        const finalDirectories = await collectEmptyDevelopmentDirectories(context.root, effectiveQuotas);
        if (finalSnapshot.workspace_snapshot_id !== initialSnapshot.workspace_snapshot_id || canonicalJson(finalDirectories) !== canonicalJson(capture.emptyDirectories)) throw checkpointError("CHECKPOINT_SOURCE_CHANGED", "Workspace changed while checkpoint content was being captured.");
        const contentManifest = {
          schema_version: DEV_CHECKPOINT_SCHEMA_VERSION,
          format: "git-head-overlay-v1",
          git_head: initialSnapshot.head,
          workspace_snapshot_id: initialSnapshot.workspace_snapshot_id,
          artifacts: capture.artifacts,
          capture_coverage: capture.coverage,
        };
        const encodedContent = Buffer.from(`${canonicalJson(contentManifest)}\n`, "utf8");
        if (encodedContent.length > effectiveQuotas.maxManifestBytes) throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED", "Checkpoint content manifest exceeds the bounded manifest size.");
        const checkpointContentId = sha256Text(canonicalJson(contentManifest));
        try { await durableWriteExclusive(contentPath(checkpointContentId), encodedContent); } catch (error) {
          if (error?.code !== "EEXIST") throw error;
          await readContent(checkpointContentId);
        }
        const createdAt = clock().toISOString();
        const identityBase = {
          schema_version: DEV_CHECKPOINT_SCHEMA_VERSION,
          checkpoint_id: checkpointId,
          checkpoint_content_id: checkpointContentId,
          workstream_id: context.workstream_id,
          workspace_id: context.workspace_id,
          workstream_base_head: context.base_head,
          git_head: initialSnapshot.head,
          workspace_snapshot_id: initialSnapshot.workspace_snapshot_id,
          created_at: createdAt,
          label,
          internal_purpose: internalPurpose,
          ...(internalPurpose === "transaction_recovery"
            ? { internal_owner_transaction_id: internalOwnerTransactionId }
            : {}),
          state: "active",
          artifact_count: capture.artifacts.length,
          logical_bytes: capture.logicalBytes,
          provenance_operation_id: journalOperation.operation_id,
        };
        const identity = { ...identityBase, manifest_identity: sha256Text(canonicalJson(identityBase)) };
        const encodedIdentity = Buffer.from(`${canonicalJson(identity)}\n`, "utf8");
        if (encodedIdentity.length > effectiveQuotas.maxManifestBytes) throw checkpointError("CHECKPOINT_QUOTA_EXCEEDED", "Checkpoint identity manifest exceeds the bounded manifest size.");
        await durableWriteExclusive(identityPath(checkpointId), encodedIdentity);
        identityPublished = true;
        if (hooks.afterIdentityPublishBeforeRegistry) await hooks.afterIdentityPublishBeforeRegistry({ checkpointId, identity });
        registry.checkpoints.push(registryEntryFromIdentity(identity));
        await writeRegistryUnlocked(registry);
        return { identity, contentManifest };
      });
      try {
        await journalApi.complete(journalOperation.operation_id, {
          links: [
            { relation: "used_by", workspace_snapshot_id: initialSnapshot.workspace_snapshot_id },
            { relation: "produced", checkpoint_id: checkpointId },
          ],
          result: {
            checkpoint_id: checkpointId,
            checkpoint_content_id: result.identity.checkpoint_content_id,
            artifact_count: result.identity.artifact_count,
            logical_bytes: result.identity.logical_bytes,
            stored_bytes: storedBytes,
            deduped_bytes: reusedBytes,
            manifest_identity: result.identity.manifest_identity,
          },
        });
      } catch (error) {
        await journalApi.markDegraded(`checkpoint create terminal append failed: ${error.message}`, journalOperation.operation_id);
        throw checkpointError("JOURNAL_TERMINAL_APPEND_FAILED", `Checkpoint is durable but provenance completion failed: ${error.message}`);
      }
      return {
        checkpoint_id: checkpointId,
        checkpoint_content_id: result.identity.checkpoint_content_id,
        schema_version: DEV_CHECKPOINT_SCHEMA_VERSION,
        workstream_id: context.workstream_id,
        workspace_id: context.workspace_id,
        workstream_base_head: context.base_head,
        git_head: result.identity.git_head,
        workspace_snapshot_id: result.identity.workspace_snapshot_id,
        created_at: result.identity.created_at,
        label,
        state: "active",
        artifact_count: result.identity.artifact_count,
        logical_bytes: result.identity.logical_bytes,
        stored_bytes: storedBytes,
        deduped_bytes: reusedBytes,
        manifest_identity: result.identity.manifest_identity,
        provenance_operation_id: journalOperation.operation_id,
        capture_coverage: structuredClone(result.contentManifest.capture_coverage),
      };
    } catch (error) {
      try {
        if (identityPublished) {
          await journalApi.complete(journalOperation.operation_id, {
            links: [{ relation: "produced", checkpoint_id: checkpointId }],
            result: { checkpoint_id: checkpointId, checkpoint_visible: true, registry_reconciliation_required: true, reason: String(error.message).slice(0, 512) },
          });
        } else {
          // "No effect" refers to this checkpoint publication, not an
          // assertion that lock maintenance or directory initialization did
          // not touch filesystem metadata. Once the callback entered, any
          // failure is conservatively left to the normal reconciliation path.
          const prepublicationLockTimeout = !maintenanceCallbackEntered &&
            storedBytes === 0 && reusedBytes === 0 &&
            storeLockAcquisitionTimeouts.has(error) && error.code === "CHECKPOINT_STORE_BUSY";
          await journalApi.fail(journalOperation.operation_id, {
            result: { checkpoint_id: checkpointId, checkpoint_visible: false,
              reason: String(error.message).slice(0, 512),
              ...(prepublicationLockTimeout ? {
                outcome: "failed_no_effect", reconciliation_required: false,
                error_code: "CHECKPOINT_STORE_BUSY",
                failure_phase: "before_maintenance_callback",
                maintenance_callback_entered: false,
              } : {}) },
          });
        }
      } catch (journalError) {
        await journalApi.markDegraded(`checkpoint create failure terminal append failed: ${journalError.message}`, journalOperation.operation_id);
      }
      throw error;
    }
  }

  async function get(input = {}) {
    assertObjectKeys(input, "dev_workspace_get_checkpoint input", new Set(["checkpoint_id"]));
    const loaded = await loadCheckpoint(assertCheckpointId(input.checkpoint_id), { requireActive: false, verifyBlobs: false });
    if (loaded.entry.internal_purpose) throw checkpointError("CHECKPOINT_INTERNAL", "Internal transaction recovery checkpoints are not exposed through the public checkpoint detail surface.");
    let health = "healthy";
    if (loaded.entry.state === "active") {
      if(!scopedRead)try { await mapCheckpointReads(loaded.content.artifacts.filter((artifact) => artifact.blob), async (artifact) => { await verifyBlob(artifact.blob); }); } catch { health = "corrupt"; }
    } else health = "degraded";
    return {
      ...structuredClone(loaded.entry),
      schema_version: DEV_CHECKPOINT_SCHEMA_VERSION,
      workstream_base_head: loaded.identity.workstream_base_head,
      artifact_count: loaded.identity.artifact_count,
      logical_bytes: loaded.identity.logical_bytes,
      capture_coverage: structuredClone(loaded.content.capture_coverage),
      artifacts: loaded.content.artifacts.map(publicArtifact),
      health,
    };
  }

  async function list(input = {}) {
    assertObjectKeys(input, "dev_workspace_list_checkpoints input", new Set(["workstream_id", "workspace_id", "state", "limit", "after"]));
    if (input.workstream_id !== undefined && !workstreamIdPattern.test(input.workstream_id)) throw new Error("workstream_id is invalid.");
    if (input.workspace_id !== undefined) assertWorkspaceId(input.workspace_id);
    if (input.state !== undefined && !checkpointStateSet.has(input.state)) throw new Error("state is invalid.");
    const limit = input.limit ?? DEV_CHECKPOINT_MAX_LIST_RESULTS;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEV_CHECKPOINT_MAX_LIST_RESULTS) throw new Error(`limit must be 1-${DEV_CHECKPOINT_MAX_LIST_RESULTS}.`);
    const after = input.after ?? null;
    if (after !== null) assertCheckpointId(after);
    return withLock(async () => {
      const registry = await reconcileRegistryUnlocked();
      let entries = registry.checkpoints
        .filter((entry) => !entry.internal_purpose)
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.checkpoint_id.localeCompare(b.checkpoint_id));
      if (input.workstream_id) entries = entries.filter((entry) => entry.workstream_id === input.workstream_id);
      if (input.workspace_id) entries = entries.filter((entry) => entry.workspace_id === input.workspace_id);
      if (input.state) entries = entries.filter((entry) => entry.state === input.state);
      if (after) {
        const index = entries.findIndex((entry) => entry.checkpoint_id === after);
        if (index === -1) throw new Error("after must reference a checkpoint in the filtered result set.");
        entries = entries.slice(index + 1);
      }
      const total = entries.length;
      const page = entries.slice(0, limit);
      return { total, returned: page.length, truncated: total > limit, next_after: total > limit ? page.at(-1)?.checkpoint_id ?? null : null, checkpoints: structuredClone(page) };
    });
  }

  async function snapshotArtifactsForCompare(workspaceId) {
    const context = await workspaceContextResolver({ workspace_id: assertWorkspaceId(workspaceId) }, { mutation: false });
    const snapshot = await computeWorkspaceSnapshot(context);
    const capture = await captureOverlay(context, snapshot, effectiveQuotas);
    return { context, snapshot, artifacts: capture.artifacts };
  }

  async function compare(input = {}) {
    assertObjectKeys(input, "dev_workspace_compare_checkpoint input", new Set(["checkpoint_id", "workspace_id", "other_checkpoint_id"]));
    const checkpointId = assertCheckpointId(input.checkpoint_id);
    const selectorCount = [input.workspace_id !== undefined, input.other_checkpoint_id !== undefined].filter(Boolean).length;
    if (selectorCount !== 1) throw new Error("Exactly one comparison target is required: workspace_id or other_checkpoint_id.");
    const left = await loadCheckpoint(checkpointId, { requireActive: true, verifyBlobs: false });
    let rightHead;
    let rightSnapshotId;
    let rightContentId = null;
    let rightArtifacts;
    let target;
    if (input.other_checkpoint_id !== undefined) {
      const right = await loadCheckpoint(assertCheckpointId(input.other_checkpoint_id), { requireActive: true, verifyBlobs: false });
      rightHead = right.identity.git_head;
      rightSnapshotId = right.identity.workspace_snapshot_id;
      rightContentId = right.identity.checkpoint_content_id;
      rightArtifacts = right.content.artifacts;
      target = { type: "checkpoint", checkpoint_id: right.identity.checkpoint_id };
      if (left.identity.checkpoint_content_id === rightContentId) {
        return { checkpoint_id: checkpointId, target, head_relation: await headRelation(repositoryRoot, left.identity.git_head, rightHead), left_snapshot_id: left.identity.workspace_snapshot_id, right_snapshot_id: rightSnapshotId, left_content_id: left.identity.checkpoint_content_id, right_content_id: rightContentId, identical: true, added_paths: [], modified_paths: [], deleted_paths: [], changes: [], summary: { added: 0, modified: 0, deleted: 0 } };
      }
    } else {
      const right = await snapshotArtifactsForCompare(input.workspace_id);
      rightHead = right.snapshot.head;
      rightSnapshotId = right.snapshot.workspace_snapshot_id;
      rightArtifacts = right.artifacts;
      target = { type: "workspace", workspace_id: input.workspace_id };
      if (
        left.identity.workspace_snapshot_id === rightSnapshotId
        && canonicalJson(left.content.artifacts) === canonicalJson(rightArtifacts)
      ) {
        return { checkpoint_id: checkpointId, target, head_relation: await headRelation(repositoryRoot, left.identity.git_head, rightHead), left_snapshot_id: left.identity.workspace_snapshot_id, right_snapshot_id: rightSnapshotId, left_content_id: left.identity.checkpoint_content_id, right_content_id: null, identical: true, added_paths: [], modified_paths: [], deleted_paths: [], changes: [], summary: { added: 0, modified: 0, deleted: 0 } };
      }
    }
    const leftMap = changedArtifactMap(left.content.artifacts);
    const rightMap = changedArtifactMap(rightArtifacts);
    const allPaths = [...new Set([...leftMap.keys(), ...rightMap.keys()])].sort();
    const changes = [];
    for (const artifactPath of allPaths) {
      const oldValue = leftMap.get(artifactPath) ?? null;
      const newValue = rightMap.get(artifactPath) ?? null;
      if (canonicalJson(oldValue) === canonicalJson(newValue)) continue;
      const change = oldValue === null ? "added" : newValue === null ? "deleted" : "modified";
      changes.push({ path: artifactPath, change, old_sha256: oldValue?.blob?.sha256 ?? null, old_bytes: oldValue?.blob?.bytes ?? null, new_sha256: newValue?.blob?.sha256 ?? null, new_bytes: newValue?.blob?.bytes ?? null });
    }
    return {
      checkpoint_id: checkpointId,
      target,
      head_relation: await headRelation(repositoryRoot, left.identity.git_head, rightHead),
      left_snapshot_id: left.identity.workspace_snapshot_id,
      right_snapshot_id: rightSnapshotId,
      left_content_id: left.identity.checkpoint_content_id,
      right_content_id: rightContentId,
      identical: false,
      added_paths: changes.filter((item) => item.change === "added").map((item) => item.path),
      modified_paths: changes.filter((item) => item.change === "modified").map((item) => item.path),
      deleted_paths: changes.filter((item) => item.change === "deleted").map((item) => item.path),
      changes: changes.slice(0, DEV_CHECKPOINT_MAX_ARTIFACTS),
      summary: { added: changes.filter((item) => item.change === "added").length, modified: changes.filter((item) => item.change === "modified").length, deleted: changes.filter((item) => item.change === "deleted").length },
    };
  }

  async function readCheckpointFile(input = {}) {
    assertObjectKeys(input, "dev_workspace_read_checkpoint_file input", new Set(["checkpoint_id", "path"]));
    const relativePath = normalizeRelativePath(input.path);
    const loaded = await loadCheckpoint(assertCheckpointId(input.checkpoint_id), { requireActive: true, verifyBlobs: false });
    assertCheckpointDevelopmentPath(relativePath, repositoryRoot);
    const artifact = loaded.content.artifacts.find((candidate) => candidate.path === relativePath);
    if (!artifact) throw checkpointError("CHECKPOINT_PATH_ABSENT", "Path is not part of the checkpoint overlay.");
    if (artifact.state === "deleted") throw checkpointError("CHECKPOINT_PATH_DELETED", "Path is deleted in this checkpoint.");
    if (artifact.artifact_type === "directory") throw checkpointError("CHECKPOINT_PATH_DIRECTORY", "Path is a directory in this checkpoint.");
    if (artifact.blob.bytes > DEV_CHECKPOINT_MAX_READ_BYTES) throw checkpointError("CHECKPOINT_READ_TOO_LARGE", `Checkpoint file exceeds ${DEV_CHECKPOINT_MAX_READ_BYTES} bytes.`);
    const content = await verifyBlob(artifact.blob);
    const text = decodeText(content, "checkpoint file");
    return { checkpoint_id: loaded.identity.checkpoint_id, checkpoint_content_id: loaded.identity.checkpoint_content_id, path: relativePath, sha256: artifact.blob.sha256, bytes: artifact.blob.bytes, content: text };
  }

  async function ensureParentDirectories(root, relativePath) {
    const parentRelative = path.posix.dirname(relativePath);
    if (parentRelative === ".") return;
    const segments = parentRelative.split("/");
    let current = root;
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink() || !info.isDirectory()) throw checkpointError("CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED", `Recovery parent path is unsafe: ${relativePath}.`);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        await mkdir(current, { recursive: false });
      }
    }
  }

  async function materializeArtifact(context, checkpoint, artifact) {
    const relativePath = assertCheckpointDevelopmentPath(artifact.path, context.root);
    const target = path.resolve(context.root, relativePath);
    if (artifact.state === "directory") {
      await ensureParentDirectories(context.root, relativePath);
      try {
        const info = await lstat(target);
        if (info.isSymbolicLink() || !info.isDirectory()) throw checkpointError("CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED", `Recovery directory target is unsafe: ${relativePath}.`);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        await mkdir(target, { recursive: false });
      }
      return;
    }
    if (artifact.state === "deleted") {
      try {
        const info = await lstat(target);
        if (info.isSymbolicLink() || !info.isFile()) throw checkpointError("CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED", `Recovery delete target is unsafe: ${relativePath}.`);
        await unlink(target);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      return;
    }
    const desired = await verifyBlob(artifact.blob);
    await ensureParentDirectories(context.root, relativePath);
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink() || !info.isFile()) throw checkpointError("CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED", `Recovery file target is unsafe: ${relativePath}.`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      if (artifact.state === "modified") throw checkpointError("CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED", `Tracked recovery target unexpectedly disappeared: ${relativePath}.`);
    }
    const handle = await open(target, "w");
    try { await handle.writeFile(desired); await handle.sync(); } finally { await handle.close(); }
    const observed = await readFile(target);
    if (sha256Buffer(observed) !== artifact.blob.sha256 || observed.length !== artifact.blob.bytes) throw checkpointError("CHECKPOINT_RECOVERY_MATERIALIZATION_FAILED", `Recovery file verification failed: ${relativePath}.`);
  }

  async function materializeRecovery(checkpoint, recoveryWorkspaceId) {
    let context = await recoveryContextResolver({ workspace_id: recoveryWorkspaceId });
    if (context.current_head !== checkpoint.identity.git_head) throw checkpointError("CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED", "Recovery workspace HEAD does not match checkpoint git_head.");
    for (const artifact of checkpoint.content.artifacts) await materializeArtifact(context, checkpoint, artifact);
    await transitionRecoveryWorkspace({ workspace_id: recoveryWorkspaceId, state: "verifying", last_error: null });
    context = await recoveryContextResolver({ workspace_id: recoveryWorkspaceId });
    const snapshot = await computeWorkspaceSnapshot(context);
    const expectedDirectories = checkpoint.content.artifacts
      .filter((artifact) => artifact.state === "directory")
      .map((artifact) => artifact.path)
      .sort((a, b) => a.localeCompare(b));
    const actualDirectories = await collectEmptyDevelopmentDirectories(context.root, effectiveQuotas);
    if (
      snapshot.workspace_snapshot_id !== checkpoint.identity.workspace_snapshot_id
      || canonicalJson(actualDirectories) !== canonicalJson(expectedDirectories)
    ) {
      await transitionRecoveryWorkspace({ workspace_id: recoveryWorkspaceId, state: "verification_failed", last_error: "Recovered workspace snapshot or empty-directory set does not match checkpoint." });
      throw checkpointError("CHECKPOINT_RECOVERY_VERIFICATION_FAILED", "Recovered workspace state does not exactly match checkpoint snapshot and directory coverage.", { expected: checkpoint.identity.workspace_snapshot_id, actual: snapshot.workspace_snapshot_id });
    }
    await transitionRecoveryWorkspace({ workspace_id: recoveryWorkspaceId, state: "active", last_error: null });
    return { snapshot, context };
  }

  async function recover(input = {}) {
    assertObjectKeys(input, "dev_workspace_recover_checkpoint input", new Set(["checkpoint_id", "label"]));
    const checkpoint = await loadCheckpoint(assertCheckpointId(input.checkpoint_id), { requireActive: true, verifyBlobs: true });
    if (!await gitObjectExists(repositoryRoot, `${checkpoint.identity.git_head}^{commit}`)) throw checkpointError("CHECKPOINT_RECOVERY_BASE_MISSING", "Checkpoint git_head is not available in the local project object database.");
    const journalOperation = await journalApi.begin({
      operation_type: "checkpoint_recovery",
      tool_name: "dev_workspace_recover_checkpoint",
      workstream_id: checkpoint.identity.workstream_id,
      workspace_id: checkpoint.identity.workspace_id,
      links: [
        { relation: "used", checkpoint_id: checkpoint.identity.checkpoint_id },
        { relation: "derived_from", workstream_id: checkpoint.identity.workstream_id },
      ],
      result: {
        checkpoint_id: checkpoint.identity.checkpoint_id,
        git_head: checkpoint.identity.git_head,
        workspace_snapshot_id: checkpoint.identity.workspace_snapshot_id,
      },
    });
    let recoveryWorkstream = null;
    let recoveryWorkspace = null;
    try {
      recoveryWorkstream = await beginRecoveryWorkstream({
        checkpoint_id: checkpoint.identity.checkpoint_id,
        source_workstream_id: checkpoint.identity.workstream_id,
        base_head: checkpoint.identity.git_head,
        label: boundedLabel(input.label) ?? `Recovery from ${checkpoint.identity.checkpoint_id}`,
        recovery_operation_id: journalOperation.operation_id,
      });
      recoveryWorkspace = await createRecoveryIsolated({
        workstream_id: recoveryWorkstream.workstream_id,
        expected_workstream_revision: recoveryWorkstream.revision,
      });
      const restored = await materializeRecovery(checkpoint, recoveryWorkspace.workspace_id);
      await journalApi.complete(journalOperation.operation_id, {
        links: [
          { relation: "used", checkpoint_id: checkpoint.identity.checkpoint_id },
          { relation: "derived_from", workstream_id: checkpoint.identity.workstream_id },
          { relation: "produced", workstream_id: recoveryWorkstream.workstream_id },
          { relation: "produced", workspace_id: recoveryWorkspace.workspace_id },
        ],
        result: {
          checkpoint_id: checkpoint.identity.checkpoint_id,
          recovery_workstream_id: recoveryWorkstream.workstream_id,
          recovery_workspace_id: recoveryWorkspace.workspace_id,
          workspace_snapshot_id: restored.snapshot.workspace_snapshot_id,
          recovered: true,
        },
      });
      return {
        checkpoint_id: checkpoint.identity.checkpoint_id,
        recovery_workstream_id: recoveryWorkstream.workstream_id,
        recovery_workspace_id: recoveryWorkspace.workspace_id,
        git_head: checkpoint.identity.git_head,
        workspace_snapshot_id: restored.snapshot.workspace_snapshot_id,
        workspace_state: "active",
        original_workstream_id: checkpoint.identity.workstream_id,
        original_workspace_id: checkpoint.identity.workspace_id,
        operation_id: journalOperation.operation_id,
      };
    } catch (error) {
      try {
        if (recoveryWorkspace) {
          if (error?.code === "CHECKPOINT_RECOVERY_VERIFICATION_FAILED") {
            // materializeRecovery already persisted verification_failed.
          } else if (error?.code === "CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED" || error?.code === "CHECKPOINT_STORE_CORRUPT") {
            await transitionRecoveryWorkspace({ workspace_id: recoveryWorkspace.workspace_id, state: "reconciliation_required", last_error: String(error.message).slice(0, 1024) }).catch(() => {});
          } else {
            await transitionRecoveryWorkspace({ workspace_id: recoveryWorkspace.workspace_id, state: "materialization_failed", last_error: String(error.message).slice(0, 1024) }).catch(() => {});
          }
        }
        await journalApi.fail(journalOperation.operation_id, {
          links: [{ relation: "used", checkpoint_id: checkpoint.identity.checkpoint_id }],
          result: {
            checkpoint_id: checkpoint.identity.checkpoint_id,
            recovery_workstream_id: recoveryWorkstream?.workstream_id ?? null,
            recovery_workspace_id: recoveryWorkspace?.workspace_id ?? null,
            reason: String(error.message).slice(0, 512),
          },
        });
      } catch (journalError) { await journalApi.markDegraded(`checkpoint recovery failure terminal append failed: ${journalError.message}`, journalOperation.operation_id); }
      throw error;
    }
  }

  async function deleteCheckpoint(input = {}) {
    assertObjectKeys(input, "dev_workspace_delete_checkpoint input", new Set(["checkpoint_id"]));
    const checkpointId = assertCheckpointId(input.checkpoint_id);
    const loaded = await loadCheckpoint(checkpointId, { requireActive: true, verifyBlobs: false });
    if (loaded.entry.internal_purpose) throw checkpointError("CHECKPOINT_INTERNAL", "Internal transaction recovery checkpoints cannot be deleted through the public checkpoint surface.");
    const { assertDevWorkspaceTransactionAvailable } = await import("./mcp-development-transaction-tools.mjs");
    await assertDevWorkspaceTransactionAvailable(loaded.identity.workspace_id);
    const operation = await journalApi.begin({ operation_type: "checkpoint_delete", tool_name: "dev_workspace_delete_checkpoint", workstream_id: loaded.identity.workstream_id, workspace_id: loaded.identity.workspace_id, links: [{ relation: "retires", checkpoint_id: checkpointId }], result: { checkpoint_id: checkpointId } });
    try {
      const result = await withLock(async () => {
        const registry = await reconcileRegistryUnlocked();
        const entry = registry.checkpoints.find((candidate) => candidate.checkpoint_id === checkpointId);
        if (!entry || entry.state !== "active") throw checkpointError("CHECKPOINT_DELETED", "Checkpoint is already deleted or unavailable.");
        entry.state = "deleted";
        entry.deleted_at = clock().toISOString();
        await writeRegistryUnlocked(registry);
        return structuredClone(entry);
      });
      await journalApi.complete(operation.operation_id, { links: [{ relation: "retires", checkpoint_id: checkpointId }], result: { checkpoint_id: checkpointId, deleted: true } });
      return { ...result, operation_id: operation.operation_id, physical_objects_deleted: false };
    } catch (error) {
      try { await journalApi.fail(operation.operation_id, { result: { checkpoint_id: checkpointId, reason: String(error.message).slice(0, 512) } }); } catch (journalError) { await journalApi.markDegraded(`checkpoint delete terminal append failed: ${journalError.message}`, operation.operation_id); }
      throw error;
    }
  }

  // Internal transaction inspection shares one fresh, locked checkpoint observation.
  // Never expose owner identities through the public status tool or cache across requests.
  async function inspectStatusWithRecoveryOwners({ startup = false } = {}) {
    try {
      return await withLock(async () => {
        const identityManifests = new Map();
        const registry = await reconcileRegistryUnlocked(identityManifests);
        const statistics = await storeStatisticsUnlocked(registry, { verify: true, identityManifests });
        const { reclaimable, blobs, ...publicStats } = statistics;
        const activeRecoveryOwners = new Map();
        for (const entry of registry.checkpoints) {
          if (entry.state !== "active" || entry.internal_purpose !== "transaction_recovery") continue;
          const owner = entry.internal_owner_transaction_id;
          activeRecoveryOwners.set(owner, (activeRecoveryOwners.get(owner) ?? 0) + 1);
        }
        return { status: { schema_version: DEV_CHECKPOINT_SCHEMA_VERSION, health: "healthy", registry_revision: registry.revision, storage: "server_owned_content_addressed_checkpoint_store", ...publicStats }, activeRecoveryOwners };
      }, startup ? 30_000 : 2000);
    } catch (error) {
      return { status: { schema_version: DEV_CHECKPOINT_SCHEMA_VERSION, health: error.code === "CHECKPOINT_STORE_BUSY" ? "degraded" : "corrupt", registry_revision: null, storage: "server_owned_content_addressed_checkpoint_store", checkpoint_count: null, active_count: null, deleted_count: null, physical_blob_bytes: null, logical_checkpoint_bytes: null, deduplicated_bytes_saved: null, reclaimable_bytes: null, reclaimable_blob_count: null, last_health_error: String(error.message).slice(0, 1024), last_health_error_code: error.code ?? null }, activeRecoveryOwners: null };
    }
  }

  async function status() {
    return (await inspectStatusWithRecoveryOwners()).status;
  }

  async function gc(input = {}) {
    assertObjectKeys(input, "dev_workspace_checkpoint_gc input", new Set(["dryRun"]));
    const dryRun = input.dryRun ?? false;
    if (typeof dryRun !== "boolean") throw new Error("dryRun must be boolean.");
    const operation = await journalApi.begin({ operation_type: "checkpoint_gc", tool_name: "dev_workspace_checkpoint_gc", workspace_id: "dev_workspace_shared_repository_v1", result: { dry_run: dryRun } });
    try {
      const result = await withLock(async () => {
        const identityManifests = new Map();
        const registry = await reconcileRegistryUnlocked(identityManifests);
        const statistics = await storeStatisticsUnlocked(registry, { verify: true, identityManifests });
        let reclaimedBytes = 0;
        let reclaimedCount = 0;
        if (!dryRun) {
          for (const blob of statistics.reclaimable) {
            const content = await readFile(blob.path);
            if (content.length !== blob.bytes || sha256Buffer(content) !== blob.sha256) throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Reclaimable blob failed validation: ${blob.sha256}.`);
            await rm(blob.path);
            reclaimedBytes += blob.bytes;
            reclaimedCount += 1;
          }
        }
        return { dry_run: dryRun, reclaimable_blob_count: statistics.reclaimable_blob_count, reclaimable_bytes: statistics.reclaimable_bytes, reclaimed_blob_count: reclaimedCount, reclaimed_bytes: reclaimedBytes };
      });
      await journalApi.complete(operation.operation_id, { result });
      return { ...result, operation_id: operation.operation_id };
    } catch (error) {
      try { await journalApi.fail(operation.operation_id, { result: { dry_run: dryRun, reason: String(error.message).slice(0, 512) } }); } catch (journalError) { await journalApi.markDegraded(`checkpoint GC terminal append failed: ${journalError.message}`, operation.operation_id); }
      throw error;
    }
  }

  async function verifyActiveRecovery(checkpoint, workspaceId) {
    const context = await workspaceContextResolver({ workspace_id: workspaceId }, { mutation: false });
    const snapshot = await computeWorkspaceSnapshot(context);
    const expectedDirectories = checkpoint.content.artifacts
      .filter((artifact) => artifact.state === "directory")
      .map((artifact) => artifact.path)
      .sort((a, b) => a.localeCompare(b));
    const actualDirectories = await collectEmptyDevelopmentDirectories(context.root, effectiveQuotas);
    return snapshot.workspace_snapshot_id === checkpoint.identity.workspace_snapshot_id
      && canonicalJson(actualDirectories) === canonicalJson(expectedDirectories);
  }

  async function reconcileRecoveryEffect(record) {
    const checkpoint = await loadCheckpoint(record.checkpoint_id, { requireActive: true, verifyBlobs: true });
    let current = { ...record };
    if (!current.workspace_id) {
      const created = await createRecoveryIsolated({
        workstream_id: current.workstream_id,
        expected_workstream_revision: current.workstream_revision,
      });
      current = {
        ...current,
        workspace_id: created.workspace_id,
        workspace_state: created.state,
        workstream_revision: created.workstream_revision,
      };
    }
    if (current.workspace_state === "active") {
      if (!await verifyActiveRecovery(checkpoint, current.workspace_id)) {
        throw checkpointError("CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED", "Active recovery workspace no longer matches its checkpoint.");
      }
      return { checkpoint, record: current, workspace_snapshot_id: checkpoint.identity.workspace_snapshot_id };
    }
    if (!["materializing", "verifying"].includes(current.workspace_state)) {
      throw checkpointError("CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED", `Recovery workspace is not safely resumable from state ${current.workspace_state}.`);
    }
    const restored = await materializeRecovery(checkpoint, current.workspace_id);
    return { checkpoint, record: { ...current, workspace_state: "active" }, workspace_snapshot_id: restored.snapshot.workspace_snapshot_id };
  }

  async function resumeRecovery(record) {
    const operation = await journalApi.begin({
      operation_type: "checkpoint_recovery_reconcile",
      tool_name: "initialize_dev_checkpoint_runtime",
      workstream_id: record.workstream_id,
      workspace_id: record.workspace_id ?? "dev_workspace_shared_repository_v1",
      links: [{ relation: "used", checkpoint_id: record.checkpoint_id }, { relation: "derived_from", workstream_id: record.derived_from_workstream_id }],
      result: { checkpoint_id: record.checkpoint_id, recovery_workstream_id: record.workstream_id, recovery_workspace_id: record.workspace_id },
    });
    try {
      const restored = await reconcileRecoveryEffect(record);
      await journalApi.complete(operation.operation_id, {
        links: [
          { relation: "used", checkpoint_id: record.checkpoint_id },
          { relation: "produced", workstream_id: record.workstream_id },
          { relation: "produced", workspace_id: restored.record.workspace_id },
        ],
        result: {
          checkpoint_id: record.checkpoint_id,
          recovery_workstream_id: record.workstream_id,
          recovery_workspace_id: restored.record.workspace_id,
          workspace_snapshot_id: restored.workspace_snapshot_id,
          reconciled: true,
        },
      });
      return true;
    } catch (error) {
      if (record.workspace_id) {
        await transitionRecoveryWorkspace({ workspace_id: record.workspace_id, state: "reconciliation_required", last_error: String(error.message).slice(0, 1024) }).catch(() => {});
      }
      try { await journalApi.fail(operation.operation_id, { result: { checkpoint_id: record.checkpoint_id, reason: String(error.message).slice(0, 512) } }); } catch (journalError) { await journalApi.markDegraded(`checkpoint recovery reconciliation terminal append failed: ${journalError.message}`, operation.operation_id); }
      return false;
    }
  }

  async function initialize() {
    // A ready peer may legitimately hold the shared lock longer than an ordinary
    // tool's two-second wait. Wait before recovery starts; never rerun a failed
    // recovery or revoke a live owner to make a new stdio child ready.
    await withLock(async () => { await reconcileRegistryUnlocked(); }, 30_000);
    const recoveries = await listRecoveryWorkspaces();
    let resumed = 0;
    let reconciliationRequired = 0;
    for (const record of recoveries) {
      if (!["creating", "materializing", "verifying"].includes(record.workspace_state)) continue;
      if (await resumeRecovery(record)) resumed += 1;
      else reconciliationRequired += 1;
    }
    return { initialized: true, resumed_recoveries: resumed, reconciliation_required: reconciliationRequired };
  }

  async function reconcileDanglingGc(started) {
    if (started.result?.dry_run === true) return { outcome: "no_effect_observed", reconciliation_required: false };
    try {
      await withLock(async () => {
        const registry = await reconcileRegistryUnlocked();
        const statistics = await storeStatisticsUnlocked(registry, { verify: true });
        for (const blob of statistics.reclaimable) {
          const content = await readFile(blob.path);
          if (content.length !== blob.bytes || sha256Buffer(content) !== blob.sha256) throw checkpointError("CHECKPOINT_STORE_CORRUPT", `Reclaimable blob failed validation: ${blob.sha256}.`);
          await rm(blob.path);
        }
      });
      return { outcome: "intended_effect_observed", reconciliation_required: false };
    } catch {
      return { outcome: "ambiguous_effect", reconciliation_required: true };
    }
  }

  async function reconcileDanglingRecovery(started) {
    const checkpointId = started.result?.checkpoint_id;
    if (!checkpointIdPattern.test(checkpointId ?? "")) return { outcome: "ambiguous_effect", reconciliation_required: true };
    try {
      const recoveries = await listRecoveryWorkspaces();
      let candidates;
      if (started.operation_type === "checkpoint_recovery") {
        candidates = recoveries.filter((record) => record.recovery_operation_id === started.operation_id);
      } else {
        const recoveryWorkstreamId = started.result?.recovery_workstream_id;
        candidates = recoveries.filter((record) => record.workstream_id === recoveryWorkstreamId && record.checkpoint_id === checkpointId);
      }
      if (candidates.length === 0) return { outcome: "no_effect_observed", reconciliation_required: false };
      if (candidates.length !== 1) return { outcome: "ambiguous_effect", reconciliation_required: true };
      await reconcileRecoveryEffect(candidates[0]);
      return { outcome: "intended_effect_observed", reconciliation_required: false };
    } catch {
      return { outcome: "ambiguous_effect", reconciliation_required: true };
    }
  }

  // Host-only, read-only observation. Never call reconcileRegistryUnlocked()
  // or ensureStore(): both may write. Only a temporary maintenance lock is
  // created. A trusted outer lease must keep all publishers quiescent even
  // after the lock is released, until the separate Journal recovery decision.
  async function inspectLegacyRecoveryStore(history, lease) {
    if (typeof verifyLegacyRecoveryAuthority !== "function" ||
        typeof lease?.assertExclusive !== "function" ||
        !isObject(history) || !checkpointIdPattern.test(history.checkpoint_id ?? "") ||
        !sha256Pattern.test(history.terminal_hash ?? "") ||
        typeof history.workspace_id !== "string" ||
        typeof history.operation_id !== "string" || typeof history.child_operation_id !== "string") {
      throw checkpointError("HOST_RECOVERY_AUTHORITY_REQUIRED", "Trusted legacy checkpoint recovery authority is required.");
    }
    // Only the reviewed history inspector may supply this immutable binding.
    const target = Object.freeze({
      operation_id: history.operation_id, child_operation_id: history.child_operation_id,
      checkpoint_id: history.checkpoint_id, workspace_id: history.workspace_id,
      workstream_id: history.workstream_id, terminal_hash: history.terminal_hash,
      journal_head_hash: history.journal_head_hash, journal_head_sequence: history.journal_head_sequence,
    });
    const assertAuthority = async () => {
      if (await lease.assertExclusive() !== true) throw checkpointError("HOST_RECOVERY_AUTHORITY_REQUIRED", "Recovery lease is not exclusive.");
      const proof = await verifyLegacyRecoveryAuthority(target, lease);
      if (proof?.original_owner_quiescent !== true || proof.publishers_quiescent !== true ||
          proof.produced_link_absent !== true || proof.terminal_hash !== target.terminal_hash ||
          proof.journal_head_hash !== target.journal_head_hash) {
        throw checkpointError("HOST_RECOVERY_AUTHORITY_REQUIRED", "Recovery authority or Journal provenance is incomplete.");
      }
    };
    await assertAuthority();
    for (const dir of [storageRoot, path.join(storageRoot,"blobs"), paths.blobs,
      path.join(storageRoot,"manifests"), paths.identities, paths.content]) {
      await safeDirectory(dir);
      const resolved = await realpath(dir), expected = path.resolve(dir);
      if (process.platform === "win32" ? resolved.toLowerCase() !== expected.toLowerCase() : resolved !== expected)
        throw checkpointError("CHECKPOINT_STORE_CORRUPT", "Recovery observation refuses aliased store paths.");
    }
    let handle;
    try {
      handle = await open(paths.lock, "wx");
    } catch (error) {
      if (["EEXIST","EPERM","EBUSY"].includes(error?.code))
        throw checkpointError("CHECKPOINT_STORE_BUSY", "Recovery observation refuses an existing maintenance lock.");
      throw error;
    }
    try {
      await handle.writeFile(JSON.stringify({pid:process.pid,hostname:os.hostname(),acquired_at:clock().toISOString()})+"\n","utf8");
      await handle.sync();
      await assertAuthority();
      const registryFile = await lstat(paths.registry); // missing is not an empty healthy store
      if (!registryFile.isFile() || registryFile.isSymbolicLink() || registryFile.nlink !== 1)
        throw checkpointError("CHECKPOINT_STORE_CORRUPT", "Unsafe recovery registry file.");
      const registry = await readRegistryUnlocked();
      const ids = await listIdentityIdsUnlocked();
      const byId = new Map(registry.checkpoints.map(entry=>[entry.checkpoint_id,entry]));
      if (ids.length !== registry.checkpoints.length || ids.some(id=>!byId.has(id)) ||
          ids.includes(target.checkpoint_id) || byId.has(target.checkpoint_id))
        throw checkpointError("LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE", "Identity/registry mismatch or target checkpoint exists.");
      const identityManifests = new Map(), contentIds = new Set();
      for (const id of ids) {
        const identity = await readIdentity(id), entry = byId.get(id);
        const expected = registryEntryFromIdentity(identity);
        if (canonicalJson({...entry,state:"active",deleted_at:null}) !== canonicalJson(expected) ||
            [target.operation_id,target.child_operation_id].includes(identity.provenance_operation_id))
          throw checkpointError("LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE", "Unexpected checkpoint provenance or registry mismatch.");
        contentIds.add(identity.checkpoint_content_id);
        if(identityManifests.size < DEV_CHECKPOINT_MANIFEST_CACHE_ENTRIES) identityManifests.set(id,identity);
      }
      const contentEntries = await readdir(paths.content,{withFileTypes:true});
      if (contentEntries.length !== contentIds.size || contentEntries.some(entry=>
          !entry.isFile() || entry.isSymbolicLink() || !/^[a-f0-9]{64}\.json$/u.test(entry.name) ||
          !contentIds.has(entry.name.slice(0,-5))))
        throw checkpointError("LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE", "Unexplained content manifest or missing content.");
      const statistics = await storeStatisticsUnlocked(registry,{verify:true,identityManifests});
      if (statistics.reclaimable_blob_count !== 0)
        throw checkpointError("LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE", "Unexplained unreferenced CAS blobs.");
      await assertAuthority();
      return Object.freeze({checkpoint_id:target.checkpoint_id,workspace_id:target.workspace_id,terminal_hash:target.terminal_hash,
        exclusive_store_lock:true,original_owner_quiescent:true,publishers_quiescent:true,produced_link_absent:true,
        identity_absent:true,registry_entry_absent:true,cas_integrity_verified:true,unexplained_orphans:0,
        registry_revision:registry.revision,inventory_sha256:sha256Text(canonicalJson({
          registry,content_ids:[...contentIds].sort(),blobs:statistics.blobs.map(({sha256,bytes})=>({sha256,bytes})).sort((a,b)=>a.sha256.localeCompare(b.sha256)),
        }))});
    } finally {
      await releaseStoreLock(handle,paths.lock);
    }
  }

  async function inspectOperationEffect(started) {
    if (!isObject(started)) return { outcome: "ambiguous_effect", reconciliation_required: true };
    if (started.operation_type === "checkpoint_create" || started.operation_type === "checkpoint_transaction_recovery_capture") {
      const checkpointId = started.result?.checkpoint_id;
      if (!checkpointIdPattern.test(checkpointId ?? "")) return { outcome: "ambiguous_effect", reconciliation_required: true };
      try { await readIdentity(checkpointId); return { outcome: "intended_effect_observed", reconciliation_required: false }; } catch (error) {
        if (error?.code === "CHECKPOINT_NOT_FOUND") return { outcome: "no_effect_observed", reconciliation_required: false };
        return { outcome: "ambiguous_effect", reconciliation_required: true };
      }
    }
    if (started.operation_type === "checkpoint_delete") {
      const checkpointId = started.result?.checkpoint_id;
      try {
        return await withLock(async () => {
          const registry = await reconcileRegistryUnlocked();
          const entry = registry.checkpoints.find((candidate) => candidate.checkpoint_id === checkpointId);
          if (!entry) return { outcome: "ambiguous_effect", reconciliation_required: true };
          return { outcome: entry.state === "deleted" ? "intended_effect_observed" : "no_effect_observed", reconciliation_required: false };
        });
      } catch { return { outcome: "ambiguous_effect", reconciliation_required: true }; }
    }
    if (started.operation_type === "checkpoint_gc") return reconcileDanglingGc(started);
    if (started.operation_type === "checkpoint_recovery" || started.operation_type === "checkpoint_recovery_reconcile") {
      return reconcileDanglingRecovery(started);
    }
    return { outcome: "no_effect_observed", reconciliation_required: false };
  }

  async function captureInternalTransactionRecovery({ context, transactionId, parentOperationId = null }) {
    if (!context || context.workspace_id === undefined) throw new Error("Internal transaction checkpoint capture requires a resolved workspace context.");
    return create({
      workspace_id: context.workspace_id,
      label: `Internal transaction recovery ${transactionId}`,
    }, {
      context,
      transactionId,
      internalPurpose: "transaction_recovery",
      operationType: "checkpoint_transaction_recovery_capture",
      toolName: "dev_workspace_restore_checkpoint_in_place",
      parentOperationId,
    });
  }

  async function loadInternalTransactionCheckpoint(checkpointId, { verifyBlobs = true } = {}) {
    return loadCheckpoint(assertCheckpointId(checkpointId), { requireActive: true, verifyBlobs });
  }

  async function readInternalBlob(descriptor) {
    return verifyBlob(descriptor);
  }

  async function verifyWorkspaceAgainstCheckpointInternal(context, checkpointId) {
    const checkpoint = await loadCheckpoint(assertCheckpointId(checkpointId), { requireActive: true, verifyBlobs: true });
    const snapshot = await computeWorkspaceSnapshot(context);
    const expectedDirectories = checkpoint.content.artifacts
      .filter((artifact) => artifact.state === "directory")
      .map((artifact) => artifact.path)
      .sort((a, b) => a.localeCompare(b));
    const actualDirectories = await collectEmptyDevelopmentDirectories(context.root, effectiveQuotas);
    return {
      matches: snapshot.workspace_snapshot_id === checkpoint.identity.workspace_snapshot_id
        && canonicalJson(actualDirectories) === canonicalJson(expectedDirectories),
      snapshot,
      expected_directories: expectedDirectories,
      actual_directories: actualDirectories,
      checkpoint,
    };
  }

  async function retireInternalTransactionCheckpoint(checkpointId) {
    return withLock(async () => {
      const registry = await reconcileRegistryUnlocked();
      const entry = registry.checkpoints.find((candidate) => candidate.checkpoint_id === assertCheckpointId(checkpointId));
      if (!entry) throw checkpointError("CHECKPOINT_NOT_FOUND", `Unknown checkpoint: ${checkpointId}.`);
      if (entry.internal_purpose !== "transaction_recovery") throw checkpointError("CHECKPOINT_INTERNAL_PURPOSE_MISMATCH", "Only transaction recovery checkpoints may be retired by the transaction runtime.");
      if (entry.state === "deleted") return structuredClone(entry);
      entry.state = "deleted";
      entry.deleted_at = clock().toISOString();
      await writeRegistryUnlocked(registry);
      return structuredClone(entry);
    });
  }

  async function listInternalTransactionCheckpointsByOwner(transactionId) {
    if (!transactionIdPattern.test(transactionId ?? "")) throw checkpointError("CHECKPOINT_INTERNAL_OWNER_INVALID", "Internal checkpoint owner must be a server-issued transaction ID.");
    return withLock(async () => {
      const registry = await reconcileRegistryUnlocked();
      return registry.checkpoints
        .filter((entry) => entry.internal_purpose === "transaction_recovery" && entry.internal_owner_transaction_id === transactionId)
        .map((entry) => structuredClone(entry));
    });
  }

  async function retireInternalTransactionCheckpointsByOwner(transactionId) {
    if (!transactionIdPattern.test(transactionId ?? "")) throw checkpointError("CHECKPOINT_INTERNAL_OWNER_INVALID", "Internal checkpoint owner must be a server-issued transaction ID.");
    return withLock(async () => {
      const registry = await reconcileRegistryUnlocked();
      const matches = registry.checkpoints.filter((entry) => entry.internal_purpose === "transaction_recovery" && entry.internal_owner_transaction_id === transactionId);
      const retired = [];
      for (const entry of matches) {
        if (entry.state === "active") {
          entry.state = "deleted";
          entry.deleted_at = clock().toISOString();
          retired.push(entry.checkpoint_id);
        }
      }
      if (retired.length > 0) await writeRegistryUnlocked(registry);
      return { transaction_id: transactionId, matched_count: matches.length, retired_count: retired.length, retired_checkpoint_ids: retired };
    });
  }

  return {
    create,
    get,
    list,
    compare,
    readCheckpointFile,
    recover,
    deleteCheckpoint,
    gc,
    status,
    inspectStatusWithRecoveryOwners,
    initialize,
    inspectOperationEffect,
    inspectLegacyRecoveryStore,
    captureInternalTransactionRecovery,
    loadInternalTransactionCheckpoint,
    readInternalBlob,
    verifyWorkspaceAgainstCheckpointInternal,
    retireInternalTransactionCheckpoint,
    listInternalTransactionCheckpointsByOwner,
    retireInternalTransactionCheckpointsByOwner,
    storageRoot,
  };
}

const defaultCheckpointService = createDevCheckpointService();

export const dev_workspace_create_checkpoint = (input) => defaultCheckpointService.create(input);
export const dev_workspace_get_checkpoint = (input) => defaultCheckpointService.get(input);
export const dev_workspace_list_checkpoints = (input) => defaultCheckpointService.list(input);
export const dev_workspace_compare_checkpoint = (input) => defaultCheckpointService.compare(input);
export const dev_workspace_read_checkpoint_file = (input) => defaultCheckpointService.readCheckpointFile(input);
export const dev_workspace_recover_checkpoint = (input) => defaultCheckpointService.recover(input);
export const dev_workspace_delete_checkpoint = (input) => defaultCheckpointService.deleteCheckpoint(input);
export const dev_workspace_checkpoint_gc = (input) => defaultCheckpointService.gc(input);
export const dev_workspace_checkpoint_status = () => defaultCheckpointService.status();
export const inspectDevCheckpointStatusWithRecoveryOwners = (options) => defaultCheckpointService.inspectStatusWithRecoveryOwners(options);
export const initializeDevCheckpointRuntime = () => defaultCheckpointService.initialize();
export const inspectDevCheckpointOperationEffect = (started) => defaultCheckpointService.inspectOperationEffect(started);
export const captureDevTransactionRecoveryCheckpoint = (input) => defaultCheckpointService.captureInternalTransactionRecovery(input);
export const loadDevCheckpointInternal = (checkpointId, options) => defaultCheckpointService.loadInternalTransactionCheckpoint(checkpointId, options);
export const readDevCheckpointBlobInternal = (descriptor) => defaultCheckpointService.readInternalBlob(descriptor);
export const verifyDevWorkspaceAgainstCheckpointInternal = (context, checkpointId) => defaultCheckpointService.verifyWorkspaceAgainstCheckpointInternal(context, checkpointId);
export const retireDevTransactionRecoveryCheckpoint = (checkpointId) => defaultCheckpointService.retireInternalTransactionCheckpoint(checkpointId);
export const listDevTransactionRecoveryCheckpointsByOwner = (transactionId) => defaultCheckpointService.listInternalTransactionCheckpointsByOwner(transactionId);
export const retireDevTransactionRecoveryCheckpointsByOwner = (transactionId) => defaultCheckpointService.retireInternalTransactionCheckpointsByOwner(transactionId);
