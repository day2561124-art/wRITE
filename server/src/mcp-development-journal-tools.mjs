import {REVIEWED_INDEX_REFRESH,validateIndexRefreshRecovery} from './mcp-startup-index-refresh-recovery.mjs';
import {decodeGitOutputStrict,parseGitPorcelainV1Z} from './git-status-porcelain.mjs';
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {traceSpan} from "./mcp-request-tracing.mjs";
import {validPiBootstrapPolicyBinding} from "./pi-workstream-bootstrap.mjs";
import { promisify } from "node:util";
import { controlledProcessEnvironment, redactProcessOutput } from "./process-control.mjs";
import {ISOLATION_RESOLUTION,ISOLATION_RESOLUTION_TOOL,inspectIsolationEvidence,validateIsolationResolution,isolationTarget,assertIsolationOwnerDead,isolationJson} from './mcp-workspace-isolation-resolution.mjs';
import { readIsolationBeforeDispatchProof } from './mcp-workstream-prewrite-failure.mjs';
import { isWorkstreamPrewriteFailure } from "./mcp-workstream-prewrite-failure.mjs";
import { WORKSTREAM_STALE_RESOLUTION, validateWorkstreamStaleResolution, inspectWorkstreamStaleResolution } from "./mcp-workstream-stale-resolution.mjs";
import { WORKSTREAM_METADATA_LIMIT_RESOLUTION, validateWorkstreamMetadataLimitResolution, inspectWorkstreamMetadataLimitResolution } from "./mcp-workstream-metadata-limit-resolution.mjs";
import { WORKSTREAM_COMMITTED_RESOLUTION, validateWorkstreamCommittedResolution, inspectWorkstreamCommittedResolution } from "./mcp-workstream-committed-resolution.mjs";
import { POWERSHELL_EFFECT_RESOLUTION, REVIEWED_POWERSHELL_EFFECT_PROFILE, isPowerShellOperation, isUnprovenPowerShellRecovery, validatePowershellEffectResolution, inspectPowershellEffectResolution, archivedPowerShellCwdResolution } from "./mcp-powershell-recovery-resolution.mjs";
import { REVIEWED_PI_WORKER_REFRESH, isReviewedPiWorkerRefresh, reviewedPiWorkerRefreshResult } from "./mcp-pi-worker-refresh-recovery.mjs";
import { TRPG_LAUNCH_RESOLUTION, TRPG_LAUNCH_RESOLUTION_TOOL, TRPG_LAUNCH_OUTCOME, validateTrpgLaunchResolution } from "./mcp-trpg-interrupted-launch-resolution.mjs";
import { restartResolutionKind, restartResolutionTool, restartParentId, restartChildId, validateRestartProof, validateRestartResolution } from "./mcp-trpg-gateway-restart-resolution.mjs";
import { TRPG_RESUME_KIND, TRPG_RESUME_TOOL, TRPG_RESUME_RESULT, trpgResumeProofs, validateTrpgResumeResolution, verifyTrpgResumeEvidence } from "./mcp-trpg-supervisor-resume-resolution.mjs";
import { isPowerShellPreDispatchFailure } from "./mcp-powershell-predispatch-failure.mjs";
import { SCOPED_TEST_REJECTION_KIND, SCOPED_TEST_REJECTION_TOOL, validateScopedTestRejectionResolution, inspectReviewedScopedTestSource } from "./mcp-scoped-test-rejection-recovery.mjs";
import { isJournalIsolationFailure, journalIncident, journalIsolationError, journalIsolationOverlaps,
  journalOperationScope } from "./mcp-development-journal-isolation.mjs";
import { projectPaths, projectRoot } from "./project-paths.mjs";
import { createWorkspaceSnapshotAuthorityIpcClient } from "./mcp-workspace-snapshot-authority-ipc.mjs";
import { normalizeExactWorkspaceSnapshot } from "./mcp-workspace-snapshot-authority.mjs";
import {
  getMcpOperationReconciliationContext,
  runWithMcpOperationReconciliationContext,
  MCP_RECONCILIATION_KEY_PATTERN_SOURCE,
  normalizeMcpReconciliationKey,
  fingerprintMcpMutationRequest,
} from "./mcp-operation-reconciliation-context.mjs";

import { createFixedReviewedGitExecFile } from "./nexa-appcontainer-pipe-drain.mjs";
const execFileAsync = createFixedReviewedGitExecFile(promisify(execFile));
const parentWorkspaceSnapshotAuthorityIpcClient =
  process.env.WRITER_WORKBENCH_PARENT_SNAPSHOT_AUTHORITY === "1"
    && typeof process.send === "function"
    ? createWorkspaceSnapshotAuthorityIpcClient()
    : null;

// One reviewed launcher exited zero, but its detached waiter's inherited pipe
// held the outer call past its deadline. This is not a general timeout override.
export const REVIEWED_INTERRUPTED_LAUNCHER = Object.freeze({
  operation_id:"dev_operation_cfbd683c22734ae9a45470ab235f5a31",
  start_hash:"06d5ecdbd65a56b14d895070df1eed2f864587476dfa67d6bdbe28d0fc006b56",
  terminal_hash:"ae06b5db04cb677cd2c91285db3c88eceb2250ff4a232c14eb42af5904206edd",
  child_terminal_hash:"dd17b15402d2c3dec46ffb25381c89ee271a88f5348276b03944ab0de564c9e8",
  command_sha256:"aad6eb02a03fc798001241de10218f9013d5c58d6baf9d9dc76e9a5913be825a",
});
export function isReviewedInterruptedLauncherReceipt(started,done,input) {
  const p=REVIEWED_INTERRUPTED_LAUNCHER;
  return input.operation_id===p.operation_id&&started?.event_hash===p.start_hash
    &&input.expected_terminal_hash===p.terminal_hash&&done?.event_hash===p.child_terminal_hash
    &&input.expected_child_terminal_hash===p.child_terminal_hash&&input.expected_command_sha256===p.command_sha256
    &&done.result?.command_sha256===p.command_sha256&&done.result?.timed_out===true
    &&done.result?.execution_ok===true&&done.result?.exit_code===0&&input.observed_exit_code===0;
}
export const INTEGRATION_PREFLIGHT_RESOLUTION = "integration_preflight_before_completion";
const reviewedIntegrationPreflightSources = new Set([
  "115451a8cfb65c097ff3db87c5618997e13bf3bb11463c447884c97e7e2233be",
  // Scoped terminal publication alone changed in this reviewed revision.
  "aa8ac6a2facf3083bd75463d591c5c51f508d525a9c3548ffb49408d7f4200b4",
  // Reviewed #139: read-only candidate context and exact Git risk-plan query;
  // preflight's before-write guard and recovery checks are unchanged.
  "eaee85a399d88db017e159f4a371ba8def9e0188a3dc7d809116af9fbec47efe",
  // Independent adoption changes validation/apply only; preflight guard unchanged.
  "ad06ee4efb8fa62e3c4ac7131c0cc4ca7ad75e1d8f7e90df6448bda73fdc8212",
  // Independent interruption recovery only; original preflight guard unchanged.
  "0c00c1fa46317c9b616a1764c159bc269413688dd7a55092664adbd41d53a06e",
  // Reviewed #147: worktree recovery registration matching only; preflight guard unchanged.
  "eb80eaee0f8597e74910a9f252fc3c569fadb7c4eece1efcac3d1c5394dc4ef9",
  // Reviewed #178: default service consumer binding only; preflight guard unchanged.
  "00cf31053a8526c1dd175cfbe5da027e648689cdb22506973980e53710719d49",
]);
export const DEV_JOURNAL_SCHEMA_VERSION = 1;
export const DEV_JOURNAL_HEALTH = Object.freeze(["healthy", "recovering", "degraded", "corrupt"]);
export const DEV_JOURNAL_STAGES = Object.freeze([
  "operation_started",
  "operation_completed",
  "operation_failed",
  "operation_recovered",
]);
export const DEV_JOURNAL_LINK_TYPES = Object.freeze([
  "derived_from",
  "used",
  "produced_by",
  "validated_by",
  "committed_by",
  "integrated_by",
  "used_by",
  "produced",
  "retires",
  "related_to",
]);
export const DEV_JOURNAL_MAX_EVENT_BYTES = 128 * 1024;
export const DEV_JOURNAL_MAX_EXECUTION_EVENT_BYTES = 1024 * 1024;
export const DEV_JOURNAL_MAX_TARGETS = 100;
export const DEV_JOURNAL_MAX_LINKS = 100;
export const DEV_JOURNAL_MAX_QUERY_RESULTS = 100;
export const DEV_JOURNAL_MAX_RECOVERY_SCAN = 100_000;
export const DEV_JOURNAL_ARTIFACT_MAX_BYTES = 16 * 1024 * 1024;
export const DEV_JOURNAL_LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
export const DEV_JOURNAL_LOCK_RETRY_MIN_MS = 25;
export const DEV_JOURNAL_LOCK_RETRY_MAX_MS = 200;
export const DEV_JOURNAL_VERIFY_MAX_CATCHUP_PASSES = 8;
export const DEV_JOURNAL_VERIFY_CONCURRENCY = 16;
export const DEV_WORKSPACE_SNAPSHOT_MAX_CONSISTENCY_ATTEMPTS = 3;
export const DEV_WORKSPACE_SNAPSHOT_RETRY_DELAY_MS = 25;
export const DEV_WORKSPACE_SNAPSHOT_CAPTURE_CONCURRENCY = 4;
export const DEV_WORKSPACE_SNAPSHOT_MAX_CAPTURE_CONCURRENCY = 16;
export const DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_WORKSPACES = 32;
export const DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_ARTIFACTS = 20_000;
export const DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_RACY_WINDOW_MS = 1_000;
export const DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_SCHEMA_VERSION = 1;

export const DEV_OPERATION_ID_PATTERN_SOURCE = "^dev_operation_[a-f0-9]{32}$";
export const DEV_JOURNAL_EVENT_ID_PATTERN_SOURCE = "^dev_journal_event_[a-f0-9]{32}$";
export const DEV_RECONCILIATION_KEY_PATTERN_SOURCE = MCP_RECONCILIATION_KEY_PATTERN_SOURCE;
const operationIdPattern = new RegExp(DEV_OPERATION_ID_PATTERN_SOURCE, "u");
const eventIdPattern = new RegExp(DEV_JOURNAL_EVENT_ID_PATTERN_SOURCE, "u");
const workspaceIdPattern = /^(?:dev_workspace_[a-f0-9]{24}|dev_workspace_shared_repository_v1)$/u;
const workstreamIdPattern = /^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u;
const checkpointIdPattern = /^dev_checkpoint_[a-f0-9]{32}$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const gitSha1Pattern = /^[a-f0-9]{40}$/u;
const stageSet = new Set(DEV_JOURNAL_STAGES);
const linkTypeSet = new Set(DEV_JOURNAL_LINK_TYPES);
const terminalStageSet = new Set(["operation_completed", "operation_failed", "operation_recovered"]);
const recoveryAttemptLimit = 3;
const recoveryConcurrency = 4;
const recoveryObservationType = "journal_recovery_observation";
const recoveryObservationTool = "nexa.journal.observe_recovery";
const manualRecoveryTypes = new Set(["pi_terminal_resolution", "integration_validation", "test_evidence"]);

function alreadyTerminal(operationId) {
  return Object.assign(new Error(`Operation already has a terminal event: ${operationId}.`), {
    code: "JOURNAL_OPERATION_ALREADY_TERMINAL",
  });
}

function scopedAdminChildOutcome(started, terminal) {
  const before = started.result;
  const after = terminal?.result;
  if (started.tool_name !== "powershell_admin_run" || started.operation_type !== "powershell_admin_maintenance"
    || !/^[a-f0-9]{32}$/u.test(before?.scoped_admin_scope_binding ?? "") || !after
    || !["operation_completed", "operation_recovered"].includes(terminal.stage)
    || after.command_sha256 !== before.command_sha256 || after.scoped_admin_scope_binding !== before.scoped_admin_scope_binding
    || after.scoped_request_id !== started.operation_id.slice("dev_operation_".length)
    || after.task_authorization_id !== before.task_authorization_id || after.service_name !== before.service_name
    || after.script_id !== before.script_id || after.script_sha256 !== before.script_sha256
    || typeof after.scoped_admin_dispatch_started !== "boolean"
    || (terminal.stage === "operation_recovered" && !/^[a-f0-9]{64}$/u.test(after.scoped_admin_receipt_sha256 ?? ""))) return null;
  if (after.execution_ok === true && after.exit_code === 0) return "intended_effect_observed";
  if (after.scoped_admin_dispatch_started === false && after.execution_ok === false
    && ["SCOPED_ADMIN_AUTHORIZATION_DENIED", "SCOPED_ADMIN_SERVICE_FAILED", "SCOPED_ADMIN_SCRIPT_FAILED"].includes(after.reason)) return "failed_no_effect";
  return null;
}

function completedAppContainerChild(started, terminal) {
  const before = started.result;
  const after = terminal?.result;
  return started.tool_name === "powershell_run" && started.operation_type === "powershell_maintenance"
    && terminal?.stage === "operation_completed" && after?.command_sha256 === before?.command_sha256
    && before?.isolation_mode === "appcontainer" && before.workspace_writes === false
    && after.isolation_mode === "appcontainer" && after.workspace_writes === false
    && /^[a-f0-9]{64}$/u.test(before.input_manifest_sha256 ?? "") && after.input_manifest_sha256 === before.input_manifest_sha256
    && after.job_terminated === true && after.cleanup_pending === false;
}

function verifiedAppContainerFailureResult(events, started, terminal) {
  if (started.operation_type !== "mcp_mutation" || started.tool_name !== "powershell_run"
    || terminal?.stage !== "operation_failed" || terminal.result.outcome !== "failed_no_effect"
    || terminal.result.reconciliation_required !== false) return null;
  const children = events.filter(event => event.parent_operation_id === started.operation_id && event.stage === "operation_started");
  if (children.length !== 1) return null;
  const [child] = children;
  const done = events.find(event => event.operation_id === child.operation_id && event.stage === "operation_completed");
  if (!completedAppContainerChild(child, done) || child.workspace_id !== started.workspace_id
    || child.workstream_id !== started.workstream_id || done.sequence >= terminal.sequence) return null;
  const { execution_ok, exit_code, timed_out, reason, isolation_mode, workspace_writes,
    input_manifest_sha256, job_terminated, cleanup_pending } = done.result;
  if (execution_ok !== true || timed_out !== false || reason !== null || !Number.isSafeInteger(exit_code) || exit_code === 0) return null;
  return { execution_ok, exit_code, timed_out, reason, isolation_mode, workspace_writes,
    input_manifest_sha256, job_terminated, cleanup_pending, shell_terminal_event_id: done.journal_event_id };
}
const fixedGitExecutable = process.platform === "win32" ? "git.exe" : "git";
const explicitWorkspaceMutationOperationTypes = new Set(["git_commit", "integration_apply"]);

function eventRepresentsWorkspaceMutation(event) {
  if (explicitWorkspaceMutationOperationTypes.has(event?.operation_type)) return true;
  return Array.isArray(event?.targets) && event.targets.some((target) => (
    target?.before !== null
    && target?.before !== undefined
    && target?.expected !== null
    && target?.expected !== undefined
    && canonicalJson(target.before) !== canonicalJson(target.expected)
  ));
}

async function invalidateParentWorkspaceSnapshotAuthority(event) {
  if (!parentWorkspaceSnapshotAuthorityIpcClient || !eventRepresentsWorkspaceMutation(event)) {
    return { attempted: false, invalidated: false };
  }
  try {
    await parentWorkspaceSnapshotAuthorityIpcClient.invalidate(
      event.workspace_id,
      `journal_mutation_started:${event.operation_type}`,
    );
    return { attempted: true, invalidated: true };
  } catch {
    // B4A never treats an unacknowledged parent authority as reusable without a
    // healthy parent-owned change clock. Keep the mutation path available and
    // let the authority remain fail-closed until B4B watcher certainty exists.
    return { attempted: true, invalidated: false };
  }
}

// A test-only group lets independent MCP child processes exercise one durable journal.
const testJournalGroup = process.env.WRITER_WORKBENCH_TEST_JOURNAL_GROUP;
if (testJournalGroup !== undefined && !/^[a-f0-9-]{36}$/u.test(testJournalGroup)) throw new Error("Invalid test journal group.");
export const DEV_JOURNAL_STORAGE_ROOT = process.env.WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL === "1"
  ? path.join(os.tmpdir(), `writer-workbench-operation-journal-test-${testJournalGroup ?? process.pid}`, "operation-journal")
  : path.join(
    projectPaths.outputLogs,
    "development_runtime",
    "operation-journal",
  );

export const DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_ROOT = process.env.WRITER_WORKBENCH_SNAPSHOT_FINGERPRINT_CACHE_ROOT
  ? path.resolve(process.env.WRITER_WORKBENCH_SNAPSHOT_FINGERPRINT_CACHE_ROOT)
  : process.env.WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL === "1"
    ? path.join(path.dirname(DEV_JOURNAL_STORAGE_ROOT), "snapshot-fingerprint-cache")
    : path.join(projectPaths.outputLogs, "development_runtime", "snapshot-fingerprint-cache");

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInside(basePath, targetPath) {
  const relative = path.relative(basePath, targetPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Canonical JSON does not allow non-finite numbers.");
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new Error("Canonical JSON supports JSON values only.");
}

function sha256Text(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function eventHashInput(event) {
  const { event_hash: ignored, ...withoutHash } = event;
  return canonicalJson(withoutHash);
}

function computeEventHash(event) {
  return sha256Text(eventHashInput(event));
}

function generateOperationId() {
  return `dev_operation_${randomUUID().replaceAll("-", "")}`;
}

function generateEventId() {
  return `dev_journal_event_${randomUUID().replaceAll("-", "")}`;
}

function assertBoundedString(value, label, max, { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-blank string.`);
  const normalized = value.trim();
  if (Array.from(normalized).length > max) throw new Error(`${label} exceeds the ${max}-character limit.`);
  if (/\u0000/u.test(normalized)) throw new Error(`${label} cannot contain NUL.`);
  return normalized;
}

function normalizeActor(actor, toolName) {
  const source = isObject(actor) ? actor : {};
  return {
    runtime: "writer_workbench",
    profile: source.profile === "chatgpt_developer" ? "chatgpt_developer" : "chatgpt_developer",
    tool_name: assertBoundedString(toolName ?? source.tool_name, "tool_name", 160),
  };
}

function normalizeLinks(links = []) {
  if (!Array.isArray(links)) throw new Error("links must be an array.");
  if (links.length > DEV_JOURNAL_MAX_LINKS) throw new Error(`links exceeds ${DEV_JOURNAL_MAX_LINKS} items.`);
  return links.map((link, index) => {
    if (!isObject(link)) throw new Error(`links[${index}] must be an object.`);
    if (!linkTypeSet.has(link.relation)) throw new Error(`links[${index}].relation must be a bounded journal relation.`);
    const normalized = { relation: link.relation };
    if (link.operation_id !== undefined && link.operation_id !== null) {
      if (!operationIdPattern.test(link.operation_id)) throw new Error(`links[${index}].operation_id is invalid.`);
      normalized.operation_id = link.operation_id;
    }
    if (link.journal_event_id !== undefined && link.journal_event_id !== null) {
      if (!eventIdPattern.test(link.journal_event_id)) throw new Error(`links[${index}].journal_event_id is invalid.`);
      normalized.journal_event_id = link.journal_event_id;
    }
    if (link.commit !== undefined && link.commit !== null) {
      const commit = String(link.commit).toLowerCase();
      if (!gitSha1Pattern.test(commit)) throw new Error(`links[${index}].commit is invalid.`);
      normalized.commit = commit;
    }
    if (link.integration_candidate_id !== undefined && link.integration_candidate_id !== null) {
      normalized.integration_candidate_id = assertBoundedString(link.integration_candidate_id, `links[${index}].integration_candidate_id`, 128);
    }
    if (link.checkpoint_id !== undefined && link.checkpoint_id !== null) {
      if (!checkpointIdPattern.test(link.checkpoint_id)) throw new Error(`links[${index}].checkpoint_id is invalid.`);
      normalized.checkpoint_id = link.checkpoint_id;
    }
    if (link.workstream_id !== undefined && link.workstream_id !== null) {
      if (!workstreamIdPattern.test(link.workstream_id)) throw new Error(`links[${index}].workstream_id is invalid.`);
      normalized.workstream_id = link.workstream_id;
    }
    if (link.workspace_id !== undefined && link.workspace_id !== null) {
      if (!workspaceIdPattern.test(link.workspace_id)) throw new Error(`links[${index}].workspace_id is invalid.`);
      normalized.workspace_id = link.workspace_id;
    }
    if (link.workspace_snapshot_id !== undefined && link.workspace_snapshot_id !== null) {
      const snapshotId = String(link.workspace_snapshot_id).toLowerCase();
      if (!sha256Pattern.test(snapshotId)) throw new Error(`links[${index}].workspace_snapshot_id is invalid.`);
      normalized.workspace_snapshot_id = snapshotId;
    }
    if (Object.keys(normalized).length === 1) throw new Error(`links[${index}] must reference a bounded provenance identity.`);
    return normalized;
  });
}

function normalizeArtifactState(state) {
  if (!isObject(state)) throw new Error("artifact state must be an object.");
  const exists = state.exists === true;
  const artifactType = exists ? state.artifact_type : null;
  if (exists && !["file", "directory"].includes(artifactType)) throw new Error("artifact_type must be file or directory when exists=true.");
  const normalized = {
    exists,
    artifact_type: artifactType,
    sha256: null,
    bytes: null,
  };
  if (artifactType === "file") {
    if (state.sha256 !== null && state.sha256 !== undefined) {
      const digest = String(state.sha256).toLowerCase();
      if (!sha256Pattern.test(digest)) throw new Error("artifact sha256 is invalid.");
      normalized.sha256 = digest;
    }
    if (Number.isSafeInteger(state.bytes) && state.bytes >= 0) normalized.bytes = state.bytes;
  }
  return normalized;
}

function normalizeTargets(targets = []) {
  if (!Array.isArray(targets)) throw new Error("targets must be an array.");
  if (targets.length > DEV_JOURNAL_MAX_TARGETS) throw new Error(`targets exceeds ${DEV_JOURNAL_MAX_TARGETS} items.`);
  return targets.map((target, index) => {
    if (!isObject(target)) throw new Error(`targets[${index}] must be an object.`);
    const pathValue = assertBoundedString(target.path, `targets[${index}].path`, 4096);
    if (path.isAbsolute(pathValue) || pathValue.split(/[\\/]+/u).includes("..")) {
      throw new Error(`targets[${index}].path must be workspace-relative.`);
    }
    return {
      path: pathValue.replaceAll("\\", "/").replace(/^\.\//u, ""),
      role: assertBoundedString(target.role ?? "target", `targets[${index}].role`, 64),
      before: target.before ? normalizeArtifactState(target.before) : null,
      expected: target.expected ? normalizeArtifactState(target.expected) : null,
      after: target.after ? normalizeArtifactState(target.after) : null,
    };
  });
}

function boundedResultMetadata(value, event) {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw new Error("result metadata must be an object.");
  const output = {};
  for (const [key, raw] of Object.entries(value).slice(0, 64)) {
    if (!/^[A-Za-z0-9_.-]{1,80}$/u.test(key)) continue;
    // This is a content-addressed identity, not checkpoint file content.
    // Preserve only the typed digest of a completed checkpoint creation.
    if (key === "checkpoint_content_id") {
      if (event?.operation_type === "checkpoint_create" && event.tool_name === "dev_workspace_create_checkpoint"
        && event.stage === "operation_completed" && typeof raw === "string" && sha256Pattern.test(raw)) output[key] = raw;
      continue;
    }
    if(key==='pre_dispatch_record'&&typeof raw==='string'&&raw.length<=2048){
      let proof;try{proof=JSON.parse(raw);}catch{throw new Error('INVALID_ISOLATION_BARRIER');}
      if(proof.protocol!=='writer-workbench/isolation-before-handler/v1'
        ||Object.keys(proof).sort().join(',')!=='hostname,operation_id,pid,protocol,reconciliation_key,request_fingerprint_sha256'
        ||!operationIdPattern.test(proof.operation_id)||!sha256Pattern.test(proof.request_fingerprint_sha256)
        ||!Number.isSafeInteger(proof.pid)||proof.pid<1||typeof proof.hostname!=='string'||!proof.hostname||proof.hostname.length>255
        ||!normalizeMcpReconciliationKey(proof.reconciliation_key,{optional:false}))
        throw new Error('INVALID_ISOLATION_BARRIER');
      output[key]=raw;continue;
    }
    if (key === "resolution_record" && typeof raw === "string" && Array.from(raw).length <= 32 * 1024) {
      let proof;
      try { proof = JSON.parse(raw); } catch { /* Keep legacy metadata handling for non-JSON values. */ }
      if (["completed_git_commit", WORKSTREAM_STALE_RESOLUTION, WORKSTREAM_COMMITTED_RESOLUTION, WORKSTREAM_METADATA_LIMIT_RESOLUTION, ISOLATION_RESOLUTION, POWERSHELL_EFFECT_RESOLUTION, INTEGRATION_PREFLIGHT_RESOLUTION].includes(proof?.resolution_kind)) { output[key] = raw; continue; }
    }
    if (raw === null || typeof raw === "boolean") output[key] = raw;
    else if (typeof raw === "number" && Number.isFinite(raw)) output[key] = raw;
    else if (typeof raw === "string" && Array.from(raw).length <= 2048 && !/(password|secret|token|credential|stdout|content|patch)/iu.test(key)) output[key] = raw;
    else if (Array.isArray(raw) && raw.length <= 100 && raw.every((item) => typeof item === "string" && Array.from(item).length <= 4096)) output[key] = raw;
  }
  return output;
}

// Typed Pi snapshots extend this journal rather than creating another event store.
// Old events retain their exact schema/hash; the optional payload is hash covered.
function normalizeExecutionProjection(value) {
  const encoded = canonicalJson(value);
  if (Buffer.byteLength(encoded, "utf8") > 768 * 1024) {
    const error = new Error("EXECUTION_PROJECTION_SIZE_LIMIT");
    error.code = "EXECUTION_PROJECTION_SIZE_LIMIT"; throw error;
  }
  const record = JSON.parse(encoded);
  if (![1, 2, 3].includes(record.schema_version) || !Number.isSafeInteger(record.revision) || record.revision < 1
    || !sha256Pattern.test(record.projection_hash) || !record.intent || !record.state
    || !/^pi_operation_[a-f0-9]{32}$/u.test(record.state.operation_id)) throw new Error("CORRUPT_STATE");
  return record;
}

function normalizeBaseEvent(input, { sequence, previousEventHash, eventId, timestamp }) {

  const operationId = input.operation_id;
  if (!operationIdPattern.test(operationId)) throw new Error("operation_id is invalid.");
  if (!stageSet.has(input.stage)) throw new Error("stage is invalid.");
  const reconciliationKey = normalizeMcpReconciliationKey(input.reconciliation_key, { optional: true });
  const requestFingerprint = input.request_fingerprint_sha256 ?? null;
  if (requestFingerprint !== null && !sha256Pattern.test(requestFingerprint)) throw new Error("request_fingerprint_sha256 is invalid.");
  if ((reconciliationKey === null) !== (requestFingerprint === null)) {
    throw new Error("reconciliation_key and request_fingerprint_sha256 must be supplied together.");
  }
  const workspaceId = input.workspace_id ?? "dev_workspace_shared_repository_v1";
  if (!workspaceIdPattern.test(workspaceId)) throw new Error("workspace_id is invalid.");
  const workstreamId = input.workstream_id ?? null;
  if (workstreamId !== null && !workstreamIdPattern.test(workstreamId)) throw new Error("workstream_id is invalid.");
  const event = {
    schema_version: DEV_JOURNAL_SCHEMA_VERSION,
    sequence,
    journal_event_id: eventId,
    operation_id: operationId,
    stage: input.stage,
    operation_type: assertBoundedString(input.operation_type, "operation_type", 160),
    tool_name: assertBoundedString(input.tool_name, "tool_name", 160),
    timestamp,
    workstream_id: workstreamId,
    workspace_id: workspaceId,
    actor: normalizeActor(input.actor, input.tool_name),
    diagnostic: { owner_pid: process.pid, hostname: os.hostname() },
    reconciliation_key: reconciliationKey,
    request_fingerprint_sha256: requestFingerprint,
    parent_operation_id: input.parent_operation_id ?? null,
    reconciles_event_id: input.reconciles_event_id ?? null,
    targets: normalizeTargets(input.targets ?? []),
    links: normalizeLinks(input.links ?? []),
    result: boundedResultMetadata(input.result ?? {}, input),
    previous_event_hash: previousEventHash,
    event_hash: null,
  };
  if (event.parent_operation_id !== null && !operationIdPattern.test(event.parent_operation_id)) throw new Error("parent_operation_id is invalid.");
  if (event.reconciles_event_id !== null && !eventIdPattern.test(event.reconciles_event_id)) throw new Error("reconciles_event_id is invalid.");
  if (input.execution_projection !== undefined) {
    if (event.operation_type !== "pi_execution_projection" || event.stage !== "operation_completed") throw new Error("Invalid Pi projection event.");
    event.execution_projection = normalizeExecutionProjection(input.execution_projection);
  }
  event.event_hash = computeEventHash(event);
  return event;
}

function eventFilename(sequence, eventId) {
  return `${String(sequence).padStart(12, "0")}-${eventId}.json`;
}

async function assertSafeDirectory(directoryPath, { allowMissing = false } = {}) {
  try {
    const info = await lstat(directoryPath);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Journal storage path is not a safe real directory.");
    return true;
  } catch (error) {
    if (allowMissing && error?.code === "ENOENT") return false;
    throw error;
  }
}

async function createSafeDirectoryIfMissing(directoryPath) {
  if (await assertSafeDirectory(directoryPath, { allowMissing: true })) return;
  try {
    await mkdir(directoryPath, { recursive: false });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  await assertSafeDirectory(directoryPath);
}

async function ensureStorageRoot(storageRoot) {
  const parent = path.dirname(storageRoot);
  if (!await assertSafeDirectory(parent, { allowMissing: true })) {
    const grandparent = path.dirname(parent);
    if (grandparent === projectPaths.outputLogs) {
      // A fresh installation may not contain generated runtime directories.
      // Create the known project-owned chain without following a junction.
      await assertSafeDirectory(projectRoot);
      for (const directory of [path.dirname(projectPaths.outputs), projectPaths.outputs, grandparent]) {
        await createSafeDirectoryIfMissing(directory);
      }
    }
    await assertSafeDirectory(grandparent);
    await createSafeDirectoryIfMissing(parent);
  }
  await createSafeDirectoryIfMissing(storageRoot);
  const eventsPath = path.join(storageRoot, "events");
  await createSafeDirectoryIfMissing(eventsPath);
  const realParent = await realpath(parent);
  const realRoot = await realpath(storageRoot);
  const realEvents = await realpath(eventsPath);
  if (!isInside(realParent, realRoot) || !isInside(realRoot, realEvents)) throw new Error("Journal storage resolved outside the server-owned runtime root.");
  return { eventsPath };
}

function emptyHead() {
  return {
    schema_version: DEV_JOURNAL_SCHEMA_VERSION,
    latest_sequence: 0,
    latest_event_id: null,
    latest_event_hash: null,
  };
}

function validateHead(head) {
  if (!isObject(head) || head.schema_version !== DEV_JOURNAL_SCHEMA_VERSION) throw new Error("Journal head schema is invalid.");
  if (!Number.isSafeInteger(head.latest_sequence) || head.latest_sequence < 0) throw new Error("Journal head sequence is invalid.");
  if (head.latest_sequence === 0) {
    if (head.latest_event_id !== null || head.latest_event_hash !== null) throw new Error("Empty journal head is inconsistent.");
  } else {
    if (!eventIdPattern.test(head.latest_event_id) || !sha256Pattern.test(head.latest_event_hash)) throw new Error("Journal head identity/hash is invalid.");
  }
  return head;
}

async function readHead(headPath, requireExisting=false) {
  try {
    const info = await lstat(headPath);
    if (info.isSymbolicLink() || !info.isFile() || info.size > 64 * 1024) throw new Error("Journal head path is unsafe.");
    return validateHead(JSON.parse(await readFile(headPath, "utf8")));
  } catch (error) {
    if (!requireExisting && error?.code === "ENOENT") return emptyHead();
    throw error;
  }
}

async function writeExclusiveDurableFile(targetPath, encoded) {
  const handle = await open(targetPath, "wx");
  try {
    await handle.writeFile(encoded, "utf8");
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
}

async function atomicWriteJson(targetPath, value) {
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  const encoded = `${canonicalJson(value)}\n`;
  await writeExclusiveDurableFile(tempPath, encoded);
  try {
    await rename(tempPath, targetPath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

async function removeJournalLockFile(lockPath, { attempts = 80 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rm(lockPath, { force: true });
      return true;
    } catch (error) {
      if (!["EPERM", "EBUSY"].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  return false;
}

function journalLockContentionError(timeoutMs) {
  const error = new Error(`Could not acquire the journal append lock within ${timeoutMs} ms because another live development operation retained it.`);
  error.code = "JOURNAL_LOCK_CONTENDED";
  return error;
}

function journalSnapshotUnstableError() {
  const error = new Error(`Journal verification could not catch up to a stable append-only snapshot within ${DEV_JOURNAL_VERIFY_MAX_CATCHUP_PASSES} passes.`);
  error.code = "JOURNAL_SNAPSHOT_UNSTABLE";
  return error;
}

function isTransientJournalVerificationError(error) {
  return ["JOURNAL_LOCK_CONTENDED", "JOURNAL_SNAPSHOT_UNSTABLE", "JOURNAL_LOCK_RELEASE_FAILED"].includes(error?.code);
}

async function acquireJournalLock(lockPath, { timeoutMs = DEV_JOURNAL_LOCK_ACQUIRE_TIMEOUT_MS, provisioned=false } = {}) {
  const startedAt = Date.now();
  let attempt = 0;
  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, hostname: os.hostname(), acquired_at: new Date().toISOString() })}\n`, "utf8");
      return handle;
    } catch (error) {
      if (!["EEXIST", "EPERM", "EBUSY"].includes(error?.code)) throw error;
      if(provisioned)throw journalLockContentionError(timeoutMs);
      try {
        const record = JSON.parse(await readFile(lockPath, "utf8"));
        if (record.hostname === os.hostname() && !isProcessRunning(record.pid)) {
          if (await removeJournalLockFile(lockPath)) continue;
        }
      } catch {
        // Missing, unreadable, or transiently inaccessible lock fails closed until the bounded retry completes.
      }
      const elapsedMs = Date.now() - startedAt;
      const remainingMs = timeoutMs - elapsedMs;
      if (remainingMs <= 0) throw journalLockContentionError(timeoutMs);
      const retryMs = Math.min(
        DEV_JOURNAL_LOCK_RETRY_MAX_MS,
        DEV_JOURNAL_LOCK_RETRY_MIN_MS * (2 ** Math.min(attempt, 3)),
        remainingMs,
      );
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

async function releaseJournalLock(handle, lockPath) {
  if (!handle) return;
  await handle.close();
  if (!await removeJournalLockFile(lockPath)) {
    const error = new Error("Could not release the journal append lock within 2 seconds.");
    error.code = "JOURNAL_LOCK_RELEASE_FAILED";
    throw error;
  }
}

function parseEvent(raw) {
  const event = JSON.parse(raw);
  if (!isObject(event) || event.schema_version !== DEV_JOURNAL_SCHEMA_VERSION) throw new Error("Journal event schema is invalid.");
  const typedExecution = event.operation_type === "pi_execution_projection" && event.stage === "operation_completed"
    && event.execution_projection !== undefined;
  if (Buffer.byteLength(raw, "utf8") > (typedExecution ? DEV_JOURNAL_MAX_EXECUTION_EVENT_BYTES : DEV_JOURNAL_MAX_EVENT_BYTES)) {
    throw new Error("Journal event size is invalid.");
  }
  if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) throw new Error("Journal event sequence is invalid.");
  if (!eventIdPattern.test(event.journal_event_id) || !operationIdPattern.test(event.operation_id)) throw new Error("Journal event identity is invalid.");
  if (!stageSet.has(event.stage)) throw new Error("Journal event stage is invalid.");
  if (typeof event.timestamp !== "string" || !Number.isFinite(Date.parse(event.timestamp))) throw new Error("Journal event timestamp is invalid.");
  if (event.previous_event_hash !== null && !sha256Pattern.test(event.previous_event_hash)) throw new Error("Journal previous_event_hash is invalid.");
  if (!sha256Pattern.test(event.event_hash) || computeEventHash(event) !== event.event_hash) throw new Error("Journal event hash mismatch.");
  const reconciliationKey = normalizeMcpReconciliationKey(event.reconciliation_key, { optional: true });
  const requestFingerprint = event.request_fingerprint_sha256 ?? null;
  if (requestFingerprint !== null && !sha256Pattern.test(requestFingerprint)) throw new Error("Journal request fingerprint is invalid.");
  if ((reconciliationKey === null) !== (requestFingerprint === null)) throw new Error("Journal reconciliation identity is incomplete.");
  normalizeTargets(event.targets ?? []);
  normalizeLinks(event.links ?? []);
  if (event.execution_projection !== undefined) {
    if (event.operation_type !== "pi_execution_projection" || event.stage !== "operation_completed") throw new Error("Invalid Pi projection event.");
    normalizeExecutionProjection(event.execution_projection);
  }
  return event;
}

// Pure codec for a host-selected read-only recovery evidence snapshot.
// The caller must prove physical stability and ownership. No I/O, lock,
// health mutation, resolution, or admission is performed by this codec.
export function validateDevJournalRecoveryEvidence({headText,entries}={}) {
  const head=validateHead(JSON.parse(headText));
  if(!Array.isArray(entries)||entries.length>10000||entries.length!==head.latest_sequence)
    throw new Error("RECOVERY_JOURNAL_CARDINALITY_MISMATCH");
  let previous=null,totalBytes=0;
  const events=[],operations=new Map(),keys=new Set(),eventIds=new Set();
  for(const item of entries){
    if(typeof item?.text!=="string"||typeof item.name!=="string")throw new Error("RECOVERY_JOURNAL_EVIDENCE_INVALID");
    totalBytes+=Buffer.byteLength(item.text,"utf8");
    if(totalBytes>64*1024*1024)throw new Error("RECOVERY_JOURNAL_EVIDENCE_LIMIT");
    const event=parseEvent(item.text);
    if(event.sequence!==events.length+1||event.previous_event_hash!==previous
      ||item.name!==eventFilename(event.sequence,event.journal_event_id)||eventIds.has(event.journal_event_id))
      throw new Error("RECOVERY_JOURNAL_CHAIN_MISMATCH");
    if(!/^dev_workspace_[a-f0-9]{24}$/u.test(event.workspace_id??"")||!workstreamIdPattern.test(event.workstream_id??""))
      throw new Error("RECOVERY_JOURNAL_SCOPE_MISMATCH");
    // Historical terminal resolutions require their own specialized proof.
    // Refuse rather than interpreting them as ordinary successful effects.
    if(event.operation_type==="pi_terminal_resolution"||event.stage==="operation_recovered")
      throw new Error("RECOVERY_JOURNAL_REVIEW_UNSUPPORTED");
    if(event.stage==="operation_started"){
      if(operations.has(event.operation_id)||event.reconciliation_key&&keys.has(event.reconciliation_key))
        throw new Error("RECOVERY_JOURNAL_ADMISSION_MISMATCH");
      operations.set(event.operation_id,{start:event,terminal:null});
      if(event.reconciliation_key)keys.add(event.reconciliation_key);
    }else{
      const op=operations.get(event.operation_id),start=op?.start;
      if(!start||op.terminal||!terminalStageSet.has(event.stage)
        ||["workspace_id","workstream_id","operation_type","tool_name","parent_operation_id"].some(k=>event[k]!==start[k])
        ||(event.reconciliation_key??null)!==(start.reconciliation_key??null)
        ||(event.request_fingerprint_sha256??null)!==(start.request_fingerprint_sha256??null))
        throw new Error("RECOVERY_JOURNAL_OPERATION_MISMATCH");
      op.terminal=event;
    }
    previous=event.event_hash;eventIds.add(event.journal_event_id);events.push(event);
  }
  if(head.latest_event_hash!==previous||head.latest_event_id!==(events.at(-1)?.journal_event_id??null))
    throw new Error("RECOVERY_JOURNAL_HEAD_MISMATCH");
  for(const {start} of operations.values()){
    if(start.parent_operation_id!==null&&(!operations.has(start.parent_operation_id)
      ||operations.get(start.parent_operation_id).start.sequence>=start.sequence))
      throw new Error("RECOVERY_JOURNAL_PARENT_MISMATCH");
  }
  return {head,events,operations};
}

async function listEventFiles(eventsPath) {
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(eventsPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d{12}-dev_journal_event_[a-f0-9]{32}\.json$/u.test(entry.name)) {
      throw new Error(`Unexpected journal event directory entry: ${entry.name}.`);
    }
  }
  return entries.map((entry) => entry.name).sort();
}

// Keep both in-flight I/O and worker promises bounded. Drain workers even on failure;
// the caller consumes outcomes in filename order, preserving deterministic errors.
async function mapJournalFilesBounded(files, callback) {
  const results = new Array(files.length);
  let cursor = 0;
  async function worker() {
    while (cursor < files.length) {
      const index = cursor++;
      try {
        results[index] = { value: await callback(files[index], index) };
      } catch (error) {
        results[index] = { error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(DEV_JOURNAL_VERIFY_CONCURRENCY, files.length) }, worker));
  return results;
}

export function createDevOperationJournalService({
  storageRoot = DEV_JOURNAL_STORAGE_ROOT,
  projectStorageGuard,
  projectAppendGuard,
  clock = () => new Date(),
  operationIdGenerator = generateOperationId,
  eventIdGenerator = generateEventId,
  eventReader = readFile,
  lockAcquireTimeoutMs = DEV_JOURNAL_LOCK_ACQUIRE_TIMEOUT_MS,
  executionPublicationHook,
  lifecycleEffectInspector,
  scopedAdminEffectInspector,
  resolutionContextResolver,
  resolutionEvidenceRoot = projectRoot,
  isolationRecoveryAuthority,
  isolationResolutionPublicationHook,
  powershellResolutionPublicationHook,
  powershellEffectProfile = REVIEWED_POWERSHELL_EFFECT_PROFILE,
  indexRefreshRecoveryProfile = REVIEWED_INDEX_REFRESH,
  backgroundRecovery = false,
  verificationTimingObserver = process.env.NEXA_JOURNAL_VERIFY_TIMING === "1"
    ? (record) => console.error("[nexa-journal-verify-timing] " + JSON.stringify(record))
    : undefined,
} = {}) {
  if (!Number.isSafeInteger(lockAcquireTimeoutMs) || lockAcquireTimeoutMs < 1) {
    throw new Error("lockAcquireTimeoutMs must be a positive safe integer.");
  }
  const headPath = path.join(storageRoot, "head.json");
  const lockPath = path.join(storageRoot, "append.lock");
  async function storage(){
    if(!projectStorageGuard)return ensureStorageRoot(storageRoot);
    await projectStorageGuard();
    return {eventsPath:path.join(storageRoot,"events")};
  }
  async function lockJournal(){
    await projectStorageGuard?.();
    return acquireJournalLock(lockPath,{timeoutMs:lockAcquireTimeoutMs,provisioned:!!projectStorageGuard});
  }
  async function assertLock(handle){
    if(!projectStorageGuard)return;
    await projectStorageGuard();
    const expected=await handle.stat({bigint:true}),actual=await lstat(lockPath,{bigint:true});
    if(!actual.isFile()||actual.nlink!==1n||!actual.ino||actual.dev!==expected.dev||actual.ino!==expected.ino)
      throw Object.assign(new Error("Project journal lock replaced"),{code:"JOURNAL_LOCK_LOST"});
  }
  async function unlockJournal(handle){
    if(!projectStorageGuard)return releaseJournalLock(handle,lockPath);
    try{await assertLock(handle);}catch(error){await handle.close();throw error;}
    // No stale-lock removal or delayed delete against a replacement.
    try{await rm(lockPath);}finally{await handle.close();}
  }
  let runtimeHealth = "healthy";
  let reconciliationRequired = false;
  let lastHealthError = null;
  let explicitDegraded = false;
  // Only successfully classified snapshots are cached; public results never alias them.
  let verifiedSnapshot = null;
  let verificationInFlight = null;

  // Opt-in numeric observations only. No paths, identities, event contents, or
  // policy data. Observer failures cannot influence verification decisions.
  function publishVerificationTiming(timing) {
    if (!timing) return;
    try { verificationTimingObserver(Object.freeze({ ...timing })); } catch {}
  }
  const workspaceMutationState = new Map();
  const recoveringOperations = new Map();
  let recoveryTimer = null;
  let recoveryWakeAt = Infinity;
  let recoveryRunning = false;

  function mutationStateFor(workspaceId) {
    let state = workspaceMutationState.get(workspaceId);
    if (!state) {
      state = { generation: 0, active_operation_ids: new Set() };
      workspaceMutationState.set(workspaceId, state);
    }
    return state;
  }

  function getMutationToken(workspaceId) {
    if (!workspaceIdPattern.test(workspaceId)) throw new Error("workspace_id is invalid.");
    const state = workspaceMutationState.get(workspaceId);
    return {
      generation: state?.generation ?? 0,
      active_mutation_count: state?.active_operation_ids.size ?? 0,
    };
  }

  function noteMutationStarted(event) {
    if (!eventRepresentsWorkspaceMutation(event)) return;
    const state = mutationStateFor(event.workspace_id);
    state.generation += 1;
    state.active_operation_ids.add(event.operation_id);
  }

  function noteMutationTerminal(event) {
    const state = workspaceMutationState.get(event.workspace_id);
    if (!state?.active_operation_ids.has(event.operation_id)) return;
    state.active_operation_ids.delete(event.operation_id);
    state.generation += 1;
  }

  function snapshotsEqual(left, right) {
    if (left.head.latest_sequence !== right.head.latest_sequence
      || left.head.latest_event_id !== right.head.latest_event_id
      || left.head.latest_event_hash !== right.head.latest_event_hash
      || left.files.length !== right.files.length) return false;
    return left.files.every((fileName, index) => fileName === right.files[index]);
  }

  async function captureSnapshot(eventsPath, timing) {
    const lockStart = timing && performance.now();
    const lockHandle = await lockJournal();
    if (timing) timing.lock_wait_ms += performance.now() - lockStart;
    try {
      const head = await readHead(headPath,!!projectStorageGuard);
      const listStart = timing && performance.now();
      const files = await listEventFiles(eventsPath);
      if (timing) {
        timing.enumeration_ms += performance.now() - listStart;
        timing.enumerated_files += files.length;
        timing.capture_count += 1;
      }
      if (files.length > DEV_JOURNAL_MAX_RECOVERY_SCAN) throw new Error(`Journal scan exceeds ${DEV_JOURNAL_MAX_RECOVERY_SCAN} events.`);
      if (files.length !== head.latest_sequence) {
        throw new Error("Journal event-file snapshot cardinality does not match the captured head sequence.");
      }
      if (head.latest_sequence > 0) {
        const tailPrefix = `${String(head.latest_sequence).padStart(12, "0")}-${head.latest_event_id}`;
        if (!files.at(-1)?.startsWith(tailPrefix)) throw new Error("Journal captured head does not identify the event-file snapshot tail.");
      }
      return { head, files };
    } finally {
      await unlockJournal(lockHandle);
    }
  }

  async function verifySnapshotExtension({ eventsPath, base, snapshot, timing }) {
    if (snapshot.files.length < base.files.length) throw new Error("Journal event-file snapshot moved backwards during verification.");
    for (let index = 0; index < base.files.length; index += 1) {
      if (snapshot.files[index] !== base.files[index]) throw new Error("Journal event-file snapshot changed a previously captured immutable prefix.");
    }
    // Names/head alone cannot prove that an immutable prefix survived. Check every
    // cached file's identity and nanosecond metadata, including on catch-up passes.
    const prefixStart = timing && performance.now();
    // Bound intermediate results as well as in-flight filesystem operations.
    const batchSize = DEV_JOURNAL_VERIFY_CONCURRENCY * 16;
    for (let offset = 0; offset < base.files.length; offset += batchSize) {
      const prefixChecks = await mapJournalFilesBounded(base.files.slice(offset, offset + batchSize), async (fileName, index) => {
        const info = await lstat(path.join(eventsPath, fileName), { bigint: true });
        if (info.isSymbolicLink() || !info.isFile()
          || snapshotArtifactVersionToken(info) !== base.versions[offset + index]) {
          throw new Error(`Journal event-file snapshot changed a previously verified immutable prefix: ${fileName}.`);
        }
      });
      if (timing) timing.prefix_files_checked += prefixChecks.length;
      for (const check of prefixChecks) if (check.error) throw check.error;
    }
    if (timing) timing.prefix_metadata_ms += performance.now() - prefixStart;
    // A fully rechecked, unchanged prefix needs no replacement history arrays.
    // Do not accept a changed head merely because the file count is unchanged.
    if (snapshot.files.length === base.files.length) {
      if (snapshot.head.latest_sequence !== base.head.latest_sequence
        || snapshot.head.latest_event_hash !== base.head.latest_event_hash
        || snapshot.head.latest_event_id !== (base.events.at(-1)?.journal_event_id ?? null)) {
        throw new Error("Journal head does not match the verified event tail.");
      }
      return base;
    }
    let previousHash = base.head.latest_event_hash;
    let previousSequence = base.head.latest_sequence;
    const events = [...base.events];
    const versions = [...base.versions];
    const seenSequence = new Set(events.map((event) => event.sequence));
    const suffix = snapshot.files.slice(base.files.length);
    const suffixStart = timing && performance.now();
    for (let offset = 0; offset < suffix.length; offset += batchSize) {
      const batch = suffix.slice(offset, offset + batchSize);
      const loaded = await mapJournalFilesBounded(batch, async (fileName) => {
        const filePath = path.join(eventsPath, fileName);
        const beforeInfo = await lstat(filePath, { bigint: true });
        if (beforeInfo.isSymbolicLink() || !beforeInfo.isFile() || beforeInfo.size > DEV_JOURNAL_MAX_EXECUTION_EVENT_BYTES) throw new Error(`Unsafe journal event file: ${fileName}.`);
        const event = parseEvent(await eventReader(filePath, "utf8"));
        const afterInfo = await lstat(filePath, { bigint: true });
        const version = snapshotArtifactVersionToken(afterInfo);
        if (!afterInfo.isFile()
          || afterInfo.isSymbolicLink()
          || version === null
          || snapshotArtifactVersionToken(beforeInfo) !== version) {
          throw new Error(`Journal event file changed while its immutable snapshot was being verified: ${fileName}.`);
        }
        return { event, version };
      });
      if (timing) timing.suffix_files_loaded += batch.length;
      // Parallel loading never decides sequence, chain, or the first failing event.
      for (let index = 0; index < batch.length; index += 1) {
        const fileName = batch[index];
        if (loaded[index].error) throw loaded[index].error;
        const { event, version } = loaded[index].value;
        if (seenSequence.has(event.sequence)) throw new Error(`Duplicate journal sequence ${event.sequence}.`);
        seenSequence.add(event.sequence);
        if (event.sequence !== previousSequence + 1) throw new Error(`Journal sequence gap or reorder at ${event.sequence}.`);
        if (event.previous_event_hash !== previousHash) throw new Error(`Journal previous hash mismatch at ${event.sequence}.`);
        if (!fileName.startsWith(`${String(event.sequence).padStart(12, "0")}-${event.journal_event_id}`)) throw new Error(`Journal filename/event identity mismatch at ${event.sequence}.`);
        previousSequence = event.sequence;
        previousHash = event.event_hash;
        events.push(event);
        versions.push(version);
      }
    }
    if (timing) timing.suffix_load_ms += performance.now() - suffixStart;
    if (snapshot.head.latest_sequence !== previousSequence
      || snapshot.head.latest_event_hash !== previousHash
      || snapshot.head.latest_event_id !== (events.at(-1)?.journal_event_id ?? null)) {
      throw new Error("Journal head does not match the verified event tail.");
    }
    return { head: snapshot.head, files: snapshot.files, events, versions };
  }


  // Host-only repair for create/patch. Also recognize the single PowerShell
  // receipt already published by the November 13 host repair.
  function validateNoChildResolution(events, input) {
    const started=events.find(e=>e.operation_id===input.operation_id&&e.stage==="operation_started");
    const terminal=events.find(e=>e.operation_id===input.operation_id&&terminalStageSet.has(e.stage));
    const archived = archivedPowerShellCwdResolution(events, started, terminal);
    if (!started || !terminal || started.operation_type!=="mcp_mutation"
      || (!["dev_create_file","dev_apply_patch"].includes(started.tool_name) && !archived)
      || started.targets.length || terminal.targets.length || terminal.stage!=="operation_failed"
      || terminal.result?.outcome!=="ambiguous_effect" || terminal.result?.reconciliation_required!==true
      || terminal.event_hash!==input.expected_terminal_hash
      || started.request_fingerprint_sha256!==input.request_fingerprint_sha256
      || events.some(e=>e.parent_operation_id===started.operation_id&&e.stage==="operation_started"
        && e.operation_type!=="pi_terminal_resolution")
      || input.decision_owner!=="GPT" || !/^gpt-[A-Za-z0-9._:-]{1,120}$/u.test(input.decision_id??"")
      || typeof input.reason!=="string" || !input.reason.trim() || input.reason.length>1024) {
      throw Object.assign(new Error("UNSAFE_TERMINAL_RESOLUTION"),{code:"UNSAFE_TERMINAL_RESOLUTION"});
    }
    return {started,terminal,archived};
  }

  function validateCompletedChildResolution(events, input) {
    const started=events.find(e=>e.operation_id===input.operation_id&&e.stage==="operation_started");
    const terminal=events.find(e=>e.operation_id===input.operation_id&&terminalStageSet.has(e.stage));
    const children=events.filter(e=>e.parent_operation_id===input.operation_id&&e.stage==="operation_started"&&e.operation_type!=="pi_terminal_resolution");
    const child=children[0];
    const done=child&&events.find(e=>e.operation_id===child.operation_id&&terminalStageSet.has(e.stage));
    if(!started||!terminal||started.operation_type!=="mcp_mutation"||started.tool_name!=="dev_create_file"
      ||started.targets.length||terminal.targets.length||!["operation_failed","operation_recovered"].includes(terminal.stage)
      ||terminal.result?.outcome!=="ambiguous_effect"||terminal.result?.reconciliation_required!==true
      ||terminal.event_hash!==input.expected_terminal_hash||started.request_fingerprint_sha256!==input.request_fingerprint_sha256
      ||children.length!==1||child.operation_type!=="filesystem_create"||child.tool_name!==started.tool_name
      ||child.workspace_id!==started.workspace_id||child.workstream_id!==started.workstream_id
      ||done?.stage!=="operation_completed"||done.event_hash!==input.expected_child_terminal_hash
      ||done.workspace_id!==started.workspace_id||done.workstream_id!==started.workstream_id
      ||child.targets.length!==1||done.targets.length!==1||done.result?.created!==true
      ||done.result.after_sha256!==input.observed_sha256||child.targets[0].before.exists!==false
      ||child.targets[0].path!==done.targets[0].path||child.targets[0].expected.sha256!==input.observed_sha256
      ||canonicalJson(child.targets[0].expected)!==canonicalJson(done.targets[0].after)
      ||events.some(e=>e.parent_operation_id===child.operation_id&&e.stage==="operation_started")
      ||input.decision_owner!=="GPT"||!/^gpt-[A-Za-z0-9._:-]{1,120}$/u.test(input.decision_id??"")
      ||typeof input.reason!=="string"||!input.reason.trim()||input.reason.length>1024)
      throw new Error("UNSAFE_COMPLETED_CHILD_RESOLUTION");
    return {started,terminal,child,done};
  }
  function validateCompletedPowershellResolution(events,input) {
    const started=events.find(e=>e.operation_id===input.operation_id&&e.stage==="operation_started");
    const terminal=events.find(e=>e.operation_id===input.operation_id&&terminalStageSet.has(e.stage));
    const children=events.filter(e=>e.parent_operation_id===input.operation_id&&e.stage==="operation_started"&&e.operation_type!=="pi_terminal_resolution");
    const child=children[0];
    const done=child&&events.find(e=>e.operation_id===child.operation_id&&terminalStageSet.has(e.stage));
    const expectedElevated=started?.tool_name==="powershell_admin_run";
    if(!started||!terminal||started.operation_type!=="mcp_mutation"
      ||!["powershell_run","powershell_admin_run"].includes(started.tool_name)
      ||started.targets.length||terminal.targets.length||terminal.stage!=="operation_failed"
      ||terminal.result?.outcome!=="ambiguous_effect"||terminal.result?.reconciliation_required!==true
      ||terminal.event_hash!==input.expected_terminal_hash||started.request_fingerprint_sha256!==input.request_fingerprint_sha256
      ||children.length!==1||child.operation_type!=="powershell_maintenance"||child.tool_name!==started.tool_name
      ||child.workspace_id!==started.workspace_id||child.workstream_id!==started.workstream_id
      ||done?.stage!=="operation_completed"||done.event_hash!==input.expected_child_terminal_hash
      ||done.workspace_id!==started.workspace_id||done.workstream_id!==started.workstream_id
      ||!sha256Pattern.test(input.expected_command_sha256??"")||!Number.isSafeInteger(input.observed_exit_code)
      ||child.result?.command_sha256!==input.expected_command_sha256||done.result?.command_sha256!==input.expected_command_sha256
      ||child.result?.cwd!==done.result?.cwd||child.result?.elevated!==expectedElevated||done.result?.elevated!==expectedElevated
      ||child.result?.timeout_ms!==done.result?.timeout_ms||done.result?.execution_ok!==true||(done.result?.timed_out!==false&&!isReviewedInterruptedLauncherReceipt(started,done,input)&&!isReviewedPiWorkerRefresh(events,started,terminal,child,done,input))
      ||done.result?.exit_code!==input.observed_exit_code
      ||events.some(e=>e.parent_operation_id===child.operation_id&&e.stage==="operation_started")
      ||input.decision_owner!=="GPT"||!/^gpt-[A-Za-z0-9._:-]{1,120}$/u.test(input.decision_id??"")
      ||typeof input.reason!=="string"||!input.reason.trim()||input.reason.length>1024)
      throw new Error("UNSAFE_COMPLETED_POWERSHELL_RESOLUTION");
    return {started,terminal,child,done};
  }
  function validateCompletedGitCommitResolution(events, input) {
    const started = events.find(e => e.operation_id === input.operation_id && e.stage === "operation_started");
    const terminal = events.find(e => e.operation_id === input.operation_id && terminalStageSet.has(e.stage));
    const manifest = input.precommit_manifest;
    const paths = started?.result?.requested_paths;
    if (!started || !terminal || started.operation_type !== "git_commit" || started.tool_name !== "dev_git_commit"
      || !["operation_failed", "operation_recovered"].includes(terminal.stage)
      || terminal.result?.outcome !== "ambiguous_effect" || terminal.result?.reconciliation_required !== true
      || terminal.event_hash !== input.expected_terminal_hash
      || started.request_fingerprint_sha256 !== input.request_fingerprint_sha256
      || !gitSha1Pattern.test(input.observed_commit ?? "") || input.observed_commit === started.result.before_head
      || !gitSha1Pattern.test(started.result.before_head ?? "") || !sha256Pattern.test(started.result.workspace_snapshot_id ?? "")
      || !Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length
      || !Array.isArray(manifest) || manifest.length !== paths.length
      || canonicalJson([...paths].sort()) !== canonicalJson(manifest.map(e => e.path).sort())
      || manifest.some(e => !isObject(e) || Object.keys(e).sort().join(",") !== "artifact_type,bytes,path,sha256,state"
        || e.artifact_type !== "file" || !["modified", "added", "untracked"].includes(e.state)
        || !sha256Pattern.test(e.sha256 ?? "") || !Number.isSafeInteger(e.bytes) || e.bytes < 0)
      || sha256Text(canonicalJson({head: started.result.before_head, manifest})) !== started.result.workspace_snapshot_id
      || started.targets.length !== paths.length || started.targets.some(t => t.role !== "commit_path" || !paths.includes(t.path))
      || events.some(e => e.parent_operation_id === started.operation_id && e.stage === "operation_started" && e.operation_type !== "pi_terminal_resolution")
      || input.decision_owner !== "GPT" || !/^gpt-[A-Za-z0-9._:-]{1,120}$/u.test(input.decision_id ?? "")
      || typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 1024) {
      throw new Error("UNSAFE_COMPLETED_GIT_COMMIT_RESOLUTION");
    }
    return {started, terminal};
  }

  async function inspectCompletedGitCommit(started, terminal, input) {
    const resolve = resolutionContextResolver ?? (async workspace_id => {
      const {resolveDevWorkspaceExecutionContext} = await import("./mcp-development-workstream-tools.mjs");
      return resolveDevWorkspaceExecutionContext({workspace_id}, {mutation:false});
    });
    const context = await resolve(started.workspace_id);
    if (context.workspace_id !== started.workspace_id || context.workstream_id !== started.workstream_id)
      throw new Error("RESOLUTION_WORKSPACE_MISMATCH");
    const git = async args => (await execFileAsync(fixedGitExecutable, ["--no-optional-locks", ...args], {
      cwd:context.root, env:controlledProcessEnvironment(), timeout:10_000, maxBuffer:1024 * 1024,
    })).stdout.trim();
    const checkHead = async () => {
      if (await git(["rev-parse", "HEAD"]) !== input.observed_commit
        || await git(["status", "--porcelain=v1", "--untracked-files=all"]))
        throw new Error("RESOLUTION_PHYSICAL_STATE_CHANGED");
    };
    await checkHead();
    const metadata = (await git(["show", "-s", "--format=%P%n%ct", input.observed_commit])).split(/\r?\n/u);
    const committedAt = Number(metadata[1]) * 1000;
    if (metadata[0] !== started.result.before_head || !Number.isSafeInteger(committedAt)
      || committedAt < Math.floor(Date.parse(started.timestamp) / 1000) * 1000
      || committedAt > Date.parse(terminal.timestamp)) throw new Error("RESOLUTION_GIT_HISTORY_MISMATCH");
    const changed = (await git(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", input.observed_commit])).split("\0").filter(Boolean).sort();
    if (canonicalJson(changed) !== canonicalJson([...started.result.requested_paths].sort()))
      throw new Error("RESOLUTION_GIT_PATHS_MISMATCH");
    const reflog = (await git(["reflog", "-2", "--format=%H%x00%gs%x00%ct", "HEAD"])).split(/\r?\n/u).map(line => line.split("\0"));
    if (reflog[0]?.[0] !== input.observed_commit || !reflog[0]?.[1]?.startsWith("commit: ")
      || reflog[1]?.[0] !== started.result.before_head || Number(reflog[0]?.[2]) * 1000 !== committedAt)
      throw new Error("RESOLUTION_GIT_REFLOG_MISMATCH");
    for (const entry of input.precommit_manifest) {
      const actual = await captureDevArtifactState(context.root, entry.path);
      if (!actual.exists || actual.artifact_type !== "file" || actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes)
        throw new Error("RESOLUTION_PHYSICAL_STATE_CHANGED");
    }
    await checkHead();
  }

  // Exact before-write guard: resolveSource rejects active workstreams before
  // preflight can create a candidate. Historical event decoding stays physical-I/O free.
  function validateIntegrationPreflightResolution(events,input) {
    const own=events.filter(e=>e.operation_id===input.operation_id);
    const started=own.find(e=>e.stage==="operation_started");
    const terminal=own.find(e=>terminalStageSet.has(e.stage));
    const r=input.original_request,w=input.observed_workstream;
    const fail=()=>{throw new Error("UNSAFE_INTEGRATION_PREFLIGHT_RESOLUTION");};
    if(!started||!terminal||own.length!==2||started.operation_type!=="mcp_mutation"
      ||started.tool_name!=="dev_workspace_integration_preflight"||terminal.stage!=="operation_failed"
      ||terminal.operation_type!==started.operation_type||terminal.tool_name!==started.tool_name
      ||started.workspace_id!=="dev_workspace_shared_repository_v1"||started.workstream_id!==null
      ||terminal.workspace_id!==started.workspace_id||terminal.workstream_id!==started.workstream_id
      ||terminal.reconciliation_key!==started.reconciliation_key
      ||terminal.request_fingerprint_sha256!==started.request_fingerprint_sha256
      ||terminal.result?.outcome!=="ambiguous_effect"||terminal.result?.reconciliation_required!==true
      ||started.targets.length||terminal.targets.length||terminal.event_hash!==input.expected_terminal_hash
      ||started.request_fingerprint_sha256!==input.request_fingerprint_sha256
      ||!isObject(r)||Object.keys(r).sort().join(',')!=="expected_workstream_revision,workstream_id"
      ||!/^dev_workstream_\d{8}-\d{6}_[a-f0-9]{12}$/u.test(r.workstream_id??"")
      ||!Number.isSafeInteger(r.expected_workstream_revision)||r.expected_workstream_revision<1
      ||fingerprintMcpMutationRequest(started.tool_name,r)!==input.request_fingerprint_sha256
      ||!isObject(w)||Object.keys(w).sort().join(',')!=="revision,state,updated_at,workstream_id"
      ||w.workstream_id!==r.workstream_id||w.state!=="active"||w.revision!==r.expected_workstream_revision
      ||!Number.isFinite(Date.parse(w.updated_at))||Date.parse(w.updated_at)>=Date.parse(started.timestamp)
      ||!sha256Pattern.test(input.registry_sha256??"")||!sha256Pattern.test(input.integration_registry_sha256??"")
      ||!reviewedIntegrationPreflightSources.has(input.source_contract_sha256)
      ||started.diagnostic.hostname!==terminal.diagnostic.hostname||started.diagnostic.owner_pid!==terminal.diagnostic.owner_pid
      ||!Number.isFinite(Date.parse(started.timestamp))||!Number.isFinite(Date.parse(terminal.timestamp))
      ||Date.parse(terminal.timestamp)<Date.parse(started.timestamp)||Date.parse(terminal.timestamp)-Date.parse(started.timestamp)>60000
      ||events.some(e=>e.parent_operation_id===started.operation_id&&e.stage==="operation_started"&&e.operation_type!=="pi_terminal_resolution")
      ||input.decision_owner!=="GPT"||!/^gpt-[A-Za-z0-9._:-]{1,120}$/u.test(input.decision_id??"")
      ||typeof input.reason!=="string"||!input.reason.trim()||input.reason.length>1024)fail();
    return {started,terminal};
  }
  async function inspectIntegrationPreflightEvidence(input) {
    const fail=()=>{throw new Error("UNSAFE_INTEGRATION_PREFLIGHT_RESOLUTION");};
    const base=await realpath(resolutionEvidenceRoot);
    const read=async relative=>{
      let current=base;const parts=relative.split('/');
      for(const [i,part] of parts.entries()){
        current=path.join(current,part);const info=await lstat(current);
        if(info.isSymbolicLink()||(i<parts.length-1?!info.isDirectory():!info.isFile()||info.size>4*1024*1024))fail();
      }
      return readFile(current);
    };
    if(sha256Text((await read('server/src/mcp-development-integration-tools.mjs')).toString('utf8').replaceAll('\r\n','\n'))!==input.source_contract_sha256)fail();
    const registry=async(name,field,digest)=>{
      const bytes=await read('data/outputs/logs/development_runtime/'+name+'_registry.json');
      if(createHash('sha256').update(bytes).digest('hex')!==digest)fail();
      const r=JSON.parse(bytes.toString('utf8'));
      const payload={schema_version:r.schema_version,revision:r.revision,updated_at:r.updated_at,[field]:r[field]};
      if(r.schema_version!==1||!Number.isSafeInteger(r.revision)||r.revision<0||!Array.isArray(r[field])
        ||(r.revision===0&&r[field].length===0?r.checksum_sha256!==null:sha256Text(JSON.stringify(payload))!==r.checksum_sha256))fail();
      return r[field];
    };
    const ws=(await registry('workstream','workstreams',input.registry_sha256)).filter(w=>w.workstream_id===input.original_request.workstream_id);
    if(ws.length!==1||canonicalJson(Object.fromEntries(Object.keys(input.observed_workstream).map(k=>[k,ws[0][k]])))!==canonicalJson(input.observed_workstream))fail();
    if((await registry('integration','candidates',input.integration_registry_sha256)).some(c=>c.workstream_id===input.original_request.workstream_id))fail();
  }

  async function inspectInterruptedLauncherEvidence(events,input) {
    const fail=()=>{throw new Error("UNSAFE_INTERRUPTED_LAUNCHER_RESOLUTION");};
    if(input.operation_id!==REVIEWED_INTERRUPTED_LAUNCHER.operation_id||isProcessRunning(7564)
      ||events.some(e=>e.sequence>59601&&e.stage==="operation_started"&&e.diagnostic?.owner_pid===7564))fail();
    const base=await realpath(resolutionEvidenceRoot);
    const pins=[
      ["data/outputs/logs/pi-upgrade-20261107/prepare-integration-f05ced8c3cbb.mjs","0744e4d8decc58d006536bac886eaae121d233b6f29aa0bee32e163895bdce85"],
      ["data/outputs/logs/pi-upgrade-20261107/integration-f05ced8c3cbb.status.json","e03ce0af34c96fc4fc156c0a3c05f191066a812a0f5e657324c0e5b8dfb614cd"],
      ["data/outputs/logs/development_runtime/workstream_registry.json","683622fb7f24c20e78d2f69e9188e16b61ee6e616970b4baa0084bd3f1a50879"],
      ["data/outputs/logs/development_runtime/integration_registry.json","cba8a1d2f3e90e7bb6b7a0b11ded02b1a8b26297d5ecda6d9932dfaadd8e1a24"],
    ];
    for(const [relative,digest] of pins){
      let current=base;const parts=relative.split('/');
      for(const [i,part] of parts.entries()){
        current=path.join(current,part);const info=await lstat(current);
        if(info.isSymbolicLink()||(i<parts.length-1?!info.isDirectory():!info.isFile()||info.size>4*1024*1024))fail();
      }
      if(createHash('sha256').update(await readFile(current)).digest('hex')!==digest)fail();
    }
    const head=await execFileAsync(fixedGitExecutable,["rev-parse","HEAD"],{cwd:base,env:controlledProcessEnvironment(),timeout:10000,windowsHide:true});
    if(head.stdout.trim()!=="570563664d351017d87dd0f13961ed5f7d34e4ab")fail();
  }

  const validateResolution=(events,input)=>input?.resolution_kind===SCOPED_TEST_REJECTION_KIND
    ?validateScopedTestRejectionResolution(events,input)
    :input?.resolution_kind===TRPG_RESUME_KIND
    ?validateTrpgResumeResolution(events,input)
    :input?.resolution_kind===TRPG_LAUNCH_RESOLUTION
    ?validateTrpgLaunchResolution(events,input)
    :input?.resolution_kind===INTEGRATION_PREFLIGHT_RESOLUTION
    ?validateIntegrationPreflightResolution(events,input)
    :input?.resolution_kind===POWERSHELL_EFFECT_RESOLUTION
    ?validatePowershellEffectResolution(events,input,powershellEffectProfile)
    :input?.resolution_kind===ISOLATION_RESOLUTION
    ?validateIsolationResolution(events,input)
    :input?.resolution_kind===WORKSTREAM_COMMITTED_RESOLUTION
    ?validateWorkstreamCommittedResolution(events,input)
    :input?.resolution_kind===WORKSTREAM_METADATA_LIMIT_RESOLUTION
    ?validateWorkstreamMetadataLimitResolution(events,input)
    :input?.resolution_kind===WORKSTREAM_STALE_RESOLUTION
    ?validateWorkstreamStaleResolution(events,input)
    :input?.resolution_kind==="completed_git_commit"
    ?validateCompletedGitCommitResolution(events,input)
    :input?.resolution_kind==="completed_child_create"
    ?validateCompletedChildResolution(events,input)
    :input?.resolution_kind==="completed_powershell_observation"
      ?validateCompletedPowershellResolution(events,input):validateNoChildResolution(events,input);

  function resolvedTerminals(events) {
    const resolved=new Map();
    for(const event of events) {
      if(event.operation_type!=="pi_terminal_resolution"||!terminalStageSet.has(event.stage))continue;
      if(event.stage!=="operation_completed")continue;
      const proof=JSON.parse(event.result?.resolution_record??"null");
      if (proof?.resolution_kind === restartResolutionKind) {
        validateRestartProof(proof);
        validateRestartResolution({ events, receipt: event,
          admission: events.find(e => e.operation_id === event.operation_id && e.stage === "operation_started"),
          proofText: canonicalJson(proof), proofHash: sha256Text(canonicalJson(proof)) });
        if (resolved.has(restartParentId) || resolved.has(restartChildId)) throw Error("DUPLICATE_TRPG_RESTART_RESOLUTION");
        resolved.set(restartParentId, event);
        resolved.set(restartChildId, event);
        continue;
      }
      const {started,terminal,archived}=validateResolution(
        proof?.resolution_kind === TRPG_RESUME_KIND ? events.filter(entry => entry.sequence < event.sequence) : events,
        proof??{});
      const admission=events.find(e=>e.operation_id===event.operation_id&&e.stage==="operation_started");
      const workerRefresh=proof.resolution_kind==="completed_powershell_observation"&&proof.operation_id===REVIEWED_PI_WORKER_REFRESH.operation_id;
      if (archived && (event !== archived.receipt || admission !== archived.admission))
        throw new Error("INVALID_TERMINAL_RESOLUTION");
      if(([SCOPED_TEST_REJECTION_KIND, "completed_git_commit", WORKSTREAM_STALE_RESOLUTION, WORKSTREAM_COMMITTED_RESOLUTION, WORKSTREAM_METADATA_LIMIT_RESOLUTION, ISOLATION_RESOLUTION, POWERSHELL_EFFECT_RESOLUTION, INTEGRATION_PREFLIGHT_RESOLUTION, TRPG_LAUNCH_RESOLUTION, TRPG_RESUME_KIND].includes(proof.resolution_kind) || proof.resolution_kind==="completed_powershell_observation"&&[REVIEWED_INTERRUPTED_LAUNCHER.operation_id,REVIEWED_PI_WORKER_REFRESH.operation_id].includes(proof.operation_id)) && (
        admission?.reconciliation_key !== "resolution:" + started.operation_id
        || admission?.request_fingerprint_sha256 !== sha256Text(canonicalJson(proof))
        || admission?.tool_name !== (proof.resolution_kind === SCOPED_TEST_REJECTION_KIND ? SCOPED_TEST_REJECTION_TOOL : proof.resolution_kind === TRPG_RESUME_KIND ? TRPG_RESUME_TOOL : proof.resolution_kind === TRPG_LAUNCH_RESOLUTION ? TRPG_LAUNCH_RESOLUTION_TOOL : proof.resolution_kind === "completed_powershell_observation" ? "pi.journal.resolve_completed_powershell" : proof.resolution_kind === INTEGRATION_PREFLIGHT_RESOLUTION ? "pi.journal.resolve_integration_preflight" : proof.resolution_kind === ISOLATION_RESOLUTION ? ISOLATION_RESOLUTION_TOOL : proof.resolution_kind === POWERSHELL_EFFECT_RESOLUTION ? "pi.journal.resolve_powershell_effect" : proof.resolution_kind === WORKSTREAM_COMMITTED_RESOLUTION
          ? "pi.journal.resolve_workstream_committed" : proof.resolution_kind === WORKSTREAM_METADATA_LIMIT_RESOLUTION ? "pi.journal.resolve_workstream_metadata_limit" : proof.resolution_kind === WORKSTREAM_STALE_RESOLUTION
          ? "pi.journal.resolve_workstream_stale" : "pi.journal.resolve_completed_git_commit")
        || event.tool_name !== admission.tool_name || admission.sequence <= terminal.sequence || event.sequence <= admission.sequence
        || event.result.reconciliation_required !== false
        || (proof.resolution_kind === "completed_git_commit"
          && !event.links.some(link => link.relation === "committed_by" && link.commit === proof.observed_commit))
      ))throw new Error("INVALID_TERMINAL_RESOLUTION");
      if(!admission || admission.result?.resolution_record!==canonicalJson(proof)
        || event.parent_operation_id!==started.operation_id || admission.parent_operation_id!==started.operation_id
        || event.workspace_id!==started.workspace_id || admission.workspace_id!==started.workspace_id
        || event.workstream_id!==started.workstream_id || admission.workstream_id!==started.workstream_id
        || event.reconciles_event_id!==terminal.journal_event_id || event.result.outcome!==(proof.resolution_kind===TRPG_RESUME_KIND ? TRPG_RESUME_RESULT.outcome : proof.resolution_kind===TRPG_LAUNCH_RESOLUTION ? TRPG_LAUNCH_OUTCOME : workerRefresh?"failed_intended_effect_observed":
          (["completed_child_create","completed_powershell_observation","completed_git_commit",WORKSTREAM_COMMITTED_RESOLUTION,POWERSHELL_EFFECT_RESOLUTION].includes(proof.resolution_kind) || proof.resolution_kind===ISOLATION_RESOLUTION&&proof.observation.classification==="completed")
            ?"intended_effect_observed":"no_effect_observed")
        || (workerRefresh&&Object.entries(reviewedPiWorkerRefreshResult).some(([key,value])=>event.result[key]!==value))
        || (proof.resolution_kind===POWERSHELL_EFFECT_RESOLUTION && (event.result.observed_effect!=="detached_all_gate_completed"
          ||event.result.shell_exit_code_observed!==false||Object.hasOwn(event.result,"exit_code")))
        || (proof.resolution_kind===TRPG_LAUNCH_RESOLUTION &&
          (event.result.shell_exit_code_observed!==false || Object.hasOwn(event.result,"exit_code")))
        || (proof.resolution_kind===TRPG_RESUME_KIND && (Object.hasOwn(event.result,"exit_code")
          || Object.entries(TRPG_RESUME_RESULT).some(([key,value]) => event.result[key] !== value)))
        || resolved.has(started.operation_id))throw new Error("INVALID_TERMINAL_RESOLUTION");
      resolved.set(started.operation_id,event);
    }
    return resolved;
  }

  function classifyVerifiedSnapshot({ head, events }) {
    for (const event of events) validateIndexRefreshRecovery(events,event,indexRefreshRecoveryProfile);
    const byOperation = new Map();
    const keys = new Set();
    for (const event of events) {
      if (event.stage === "operation_started" && event.reconciliation_key) {
        if (keys.has(event.reconciliation_key)) throw new Error("Duplicate reconciliation admission.");
        keys.add(event.reconciliation_key);
      }
      const list = byOperation.get(event.operation_id) ?? [];
      list.push(event);
      byOperation.set(event.operation_id, list);
    }
    const dangling = [];
    const active = [];
    for (const [operationId, operationEvents] of byOperation.entries()) {
      const starts = operationEvents.filter((event) => event.stage === "operation_started");
      const terminals = operationEvents.filter((event) => terminalStageSet.has(event.stage));
      if (starts.length !== 1) throw new Error(`Operation ${operationId} has invalid STARTED cardinality.`);
      if (operationEvents.some((event) =>
        (event.reconciliation_key ?? null) !== (starts[0].reconciliation_key ?? null)
        || (event.request_fingerprint_sha256 ?? null) !== (starts[0].request_fingerprint_sha256 ?? null))) {
        throw new Error("Operation reconciliation identity changed.");
      }
      if (terminals.length > 1) throw new Error(`Operation ${operationId} has multiple terminal events.`);
      if (terminals.length === 0) {
        const diagnostic = starts[0].diagnostic;
        const ownerActive = diagnostic?.hostname === os.hostname() && isProcessRunning(diagnostic?.owner_pid);
        if (ownerActive) active.push(operationId);
        else dangling.push(operationId);
      }
    }
    const resolutions = resolvedTerminals(events);
    // Legacy shell declarations remain legal history, never fresh physical
    // proof. getOperation independently refuses their replay/reinitiation.
    const ambiguousTerminalEvents = events.filter((event) => (
      !resolutions.has(event.operation_id) &&
      terminalStageSet.has(event.stage)
      && (event.result?.outcome === "ambiguous_effect" || event.result?.reconciliation_required === true)
    ));
    const ambiguousTerminal = ambiguousTerminalEvents.length > 0;
    const ambiguousByOperation = new Map(ambiguousTerminalEvents.map(event => [event.operation_id, event]));
    const incidentIds = [...dangling, ...ambiguousByOperation.keys()];
    const incidentIdSet = new Set(incidentIds);
    const relatedStarts = new Map();
    for (const started of incidentIds.length ? events : []) {
      if (started.stage !== "operation_started" || !incidentIdSet.has(started.parent_operation_id)) continue;
      const related = relatedStarts.get(started.parent_operation_id) ?? [];
      related.push(started);
      relatedStarts.set(started.parent_operation_id, related);
    }
    const incidents = incidentIds.map(id => journalIncident(byOperation.get(id)[0], ambiguousByOperation.get(id), relatedStarts.get(id)));
    incidents.sort((left, right) => left.event_sequence - right.event_sequence);
    const chainDegraded = dangling.length > 0 || ambiguousTerminal;
    runtimeHealth = explicitDegraded || chainDegraded ? "degraded" : "healthy";
    reconciliationRequired = explicitDegraded || chainDegraded;
    if (!explicitDegraded) {
      lastHealthError = dangling.length > 0
        ? "dangling_operations_require_reconciliation"
        : (ambiguousTerminal ? "ambiguous_terminal_operation_requires_reconciliation" : null);
    }
    return {
      head,
      events,
      dangling_operations: dangling,
      active_operations: active,
      isolated_operations: incidents,
      ambiguous_terminal: ambiguousTerminal,
      ambiguous_terminal_count: ambiguousTerminalEvents.length,
      ambiguous_terminal_operations: ambiguousTerminalEvents.slice(0, DEV_JOURNAL_MAX_QUERY_RESULTS).map(event => ({
        operation_id: event.operation_id,
        operation_type: event.operation_type,
        tool_name: event.tool_name,
        workspace_id: event.workspace_id,
        workstream_id: event.workstream_id,
        terminal_event_id: event.journal_event_id,
        terminal_sequence: event.sequence,
      })),
    };
  }

  async function verifyStableSnapshot() {
    const startedAt = performance.now();
    const timing = typeof verificationTimingObserver === "function" ? {
      schema_version: 1, warm: verifiedSnapshot !== null, completed: false,
      passes: 0, capture_count: 0, enumerated_files: 0, prefix_files_checked: 0,
      suffix_files_loaded: 0, lock_wait_ms: 0, enumeration_ms: 0,
      prefix_metadata_ms: 0, suffix_load_ms: 0, classification_ms: 0,
    } : null;
    try {
      const { eventsPath } = await storage();
      let verified = verifiedSnapshot ?? { head: emptyHead(), files: [], events: [], versions: [] };
      let snapshot = await captureSnapshot(eventsPath, timing);
      for (let pass = 0; pass < DEV_JOURNAL_VERIFY_MAX_CATCHUP_PASSES; pass += 1) {
        if (timing) timing.passes += 1;
        verified = await verifySnapshotExtension({ eventsPath, base: verified, snapshot, timing });
        const confirmation = await captureSnapshot(eventsPath, timing);
        if (snapshotsEqual(snapshot, confirmation)) {
          const classificationStart = timing && performance.now();
          const result = classifyVerifiedSnapshot(verified);
          if (timing) {
            timing.classification_ms += performance.now() - classificationStart;
            timing.completed = true;
          }
          verifiedSnapshot = verified;
          return result;
        }
        snapshot = confirmation;
      }
      throw journalSnapshotUnstableError();
    } catch (error) {
      verifiedSnapshot = null;
      if (isTransientJournalVerificationError(error)) throw error;
      runtimeHealth = "corrupt";
      reconciliationRequired = true;
      lastHealthError = error.message;
      throw error;
    } finally {
      if (timing) {
        timing.total_ms = performance.now() - startedAt;
        publishVerificationTiming(timing);
      }
    }
  }

  // This private result never leaves the service without a detached copy.
  // Narrow readers may select records before copying; all callers still
  // participate in a fresh physical verification with live head confirmation.
  async function verifyShared() {
    verificationInFlight ??= traceSpan('journal.full_verify',()=>verifyStableSnapshot()).finally(() => {
      verificationInFlight = null;
    });
    return verificationInFlight;
  }

  async function verify() {
    return structuredClone(await verifyShared());
  }

  async function append(input, {beforeAppend, initialVerification} = {}) {
    if (runtimeHealth === "corrupt") throw new Error(`JOURNAL_CORRUPT: ${lastHealthError ?? "journal integrity failure"}`);
    const { eventsPath } = await storage();
    // Reuse the verified immutable snapshot and the same head-CAS contract as
    // Pi projection publication. No event-body I/O runs under the append lock.
    for (let pass = 0; pass < DEV_JOURNAL_VERIFY_MAX_CATCHUP_PASSES; pass += 1) {
      // begin()/terminal() already obtained a fresh, detached physical
      // verification for this very append. Consume it only for the first CAS
      // attempt; never cache it for a later operation or accept it from MCP.
      // On head drift, repeat full physical verification as before.
      const verification = pass === 0 && initialVerification ? initialVerification : await verify();
      const lockHandle = await lockJournal();
      try {
        if (runtimeHealth === "corrupt") throw new Error(`JOURNAL_CORRUPT: ${lastHealthError ?? "journal integrity failure"}`);
        const head = await readHead(headPath,!!projectStorageGuard);
        if (canonicalJson(head) !== canonicalJson(verification.head)) continue;
        await beforeAppend?.(verification);
        if (input.stage === "operation_started" && input.operation_type !== "pi_terminal_resolution" && explicitDegraded) {
          const error = new Error(`JOURNAL_${runtimeHealth.toUpperCase()}: development mutation is blocked until journal reconciliation succeeds.`);
          error.code = `JOURNAL_${runtimeHealth.toUpperCase()}`;
          throw error;
        }
        // The durable lookup and STARTED append share the cross-process append lock.
        const key = normalizeMcpReconciliationKey(input.reconciliation_key);
        if (input.stage === "operation_started" && key) {
          const existing = verification.events.find((event) => event.stage === "operation_started" && event.reconciliation_key === key);
          if (existing) {
            const same = existing.request_fingerprint_sha256 === input.request_fingerprint_sha256
              && existing.tool_name === input.tool_name;
            const error = new Error(same ? "RECONCILIATION_EXISTING_OPERATION" : "RECONCILIATION_KEY_CONFLICT");
            error.code = same ? "RECONCILIATION_EXISTING_OPERATION" : "RECONCILIATION_KEY_CONFLICT";
            error.operation_id = existing.operation_id;
            throw error;
          }
        }
        if (terminalStageSet.has(input.stage)) {
          for (let index = verification.events.length - 1; index >= 0; index -= 1) {
            const event = verification.events[index];
            if (event.operation_id === input.operation_id && event.stage === "operation_started") break;
            if (event.operation_id === input.operation_id && terminalStageSet.has(event.stage)) {
              throw alreadyTerminal(input.operation_id);
            }
          }
        }
        const sequence = head.latest_sequence + 1;
        const eventId = eventIdGenerator();
        if (!eventIdPattern.test(eventId)) throw new Error("Journal event ID generator returned an invalid ID.");
        const timestamp = clock().toISOString();
        const event = normalizeBaseEvent(input, {
          sequence,
          previousEventHash: head.latest_event_hash,
          eventId,
          timestamp,
        });
        if (event.stage === "operation_started" && event.operation_type !== "pi_terminal_resolution") {
          const scope = journalOperationScope(event);
          const conflict = verification.isolated_operations.find(incident => journalIsolationOverlaps(incident.scope, scope));
          if (conflict) throw journalIsolationError(conflict);
        }
        if(projectAppendGuard){
          event.project_scope=await projectAppendGuard(event,verification.events);
          // Only the validated physical child can supply the digest. The
          // general metadata filter continues to discard arbitrary content.
          if(event.operation_type==="mcp_mutation"&&event.stage==="operation_completed"
            &&event.tool_name==="dev_workspace_create_checkpoint"){
            const matches=verification.events.filter(e=>e.stage==="operation_started"
              &&e.parent_operation_id===event.operation_id);
            const child=matches[0],proof=event.result;
            const terminal=verification.events.find(e=>e.operation_id===child?.operation_id&&e.stage==="operation_completed");
            const digest=terminal?.result?.checkpoint_content_id;
            if(matches.length!==1||child.operation_type!=="checkpoint_create"||child.tool_name!==event.tool_name
              ||child.operation_id!==proof.provenance_operation_id||child.result?.checkpoint_id!==proof.checkpoint_id
              ||child.result?.workspace_snapshot_id!==proof.workspace_snapshot_id
              ||terminal?.result?.checkpoint_id!==proof.checkpoint_id||terminal?.result?.manifest_identity!==proof.manifest_identity
              ||typeof digest!=="string"||!sha256Pattern.test(digest)||digest!==input.result?.checkpoint_content_id
              ||!child.project_scope||!terminal.project_scope
              ||canonicalJson(child.project_scope)!==canonicalJson(event.project_scope)
              ||canonicalJson(terminal.project_scope)!==canonicalJson(event.project_scope))
              throw new Error("PROJECT_CHECKPOINT_RECEIPT_MISMATCH");
            proof.checkpoint_content_id=digest;
          }
          event.event_hash=computeEventHash(event);
        }
        const encoded = `${canonicalJson(event)}\n`;
        if (Buffer.byteLength(encoded, "utf8") > DEV_JOURNAL_MAX_EVENT_BYTES) throw new Error(`Journal event exceeds ${DEV_JOURNAL_MAX_EVENT_BYTES} bytes.`);
        const eventPath = path.join(eventsPath, eventFilename(sequence, eventId));
        await assertLock(lockHandle);
        await writeExclusiveDurableFile(eventPath, encoded);
        await assertLock(lockHandle);
        if(input.tool_name===ISOLATION_RESOLUTION_TOOL)await isolationResolutionPublicationHook?.('after_event_before_head',{stage:input.stage});
        if(input.tool_name==="pi.journal.resolve_powershell_effect")await powershellResolutionPublicationHook?.('after_event_before_head',{stage:input.stage});
        await atomicWriteJson(headPath, {
          schema_version: DEV_JOURNAL_SCHEMA_VERSION,
          latest_sequence: sequence,
          latest_event_id: eventId,
          latest_event_hash: event.event_hash,
        });
        return event;
      } finally {
        await unlockJournal(lockHandle);
      }
    }
    throw journalSnapshotUnstableError();
  }

  function executionProjectionEvents(events) {
    for (const event of events) {
      if (event.operation_type === "pi_execution_projection" && event.stage === "operation_completed"
        && event.execution_projection === undefined) throw new Error("CORRUPT_STATE");
    }
    return events.filter(event => event.execution_projection !== undefined);
  }
  // Recover only a provably unpublished schema-2 execution or schema-3 observation transaction.
  // No event is rewritten/deleted; unknown tails and physical mutations remain fail-safe.
  async function recoverExecutionPublication({ validateHistory } = {}) {
    if (typeof validateHistory !== "function" || explicitDegraded) throw new Error("CORRUPT_STATE");
    const { eventsPath } = await storage();
    const handle = await lockJournal();
    try {
      const head = await readHead(headPath,!!projectStorageGuard);
      const files = await listEventFiles(eventsPath);
      const count = files.length - head.latest_sequence;
      if (count === 0) return { recovered: false };
      if (![1, 2].includes(count) || files.length > DEV_JOURNAL_MAX_RECOVERY_SCAN) throw new Error("CORRUPT_STATE");
      const tailPath = path.join(eventsPath, files.at(-1));
      const info = await lstat(tailPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > DEV_JOURNAL_MAX_EXECUTION_EVENT_BYTES) throw new Error("CORRUPT_STATE");
      const last = parseEvent(await eventReader(tailPath, "utf8"));
      const physicalHead = { schema_version: DEV_JOURNAL_SCHEMA_VERSION, latest_sequence: last.sequence,
        latest_event_id: last.journal_event_id, latest_event_hash: last.event_hash };
      let verified = await verifySnapshotExtension({ eventsPath,
        base: { head: emptyHead(), files: [], events: [], versions: [] },
        snapshot: { head: physicalHead, files } });
      const prefix = verified.events.slice(0, head.latest_sequence);
      const prefixTail = prefix.at(-1);
      if (head.latest_event_id !== (prefixTail?.journal_event_id ?? null)
        || head.latest_event_hash !== (prefixTail?.event_hash ?? null)) throw new Error("CORRUPT_STATE");
      classifyVerifiedSnapshot({ head, events: prefix });
      const history = executionProjectionEvents(prefix);
      const latest = validateHistory(history);
      const tail = verified.events.slice(head.latest_sequence);
      const started = tail[0];
      if (started.stage !== "operation_started" || started.operation_type !== "pi_execution_projection"
        || started.tool_name !== "pi.execution.persist" || started.targets.length
        || started.reconciliation_key !== null || ![2, 3].includes(started.result?.execution_schema_version)
        || started.diagnostic?.hostname !== os.hostname()
        || !Number.isSafeInteger(started.diagnostic.owner_pid) || started.diagnostic.owner_pid < 1
        || isProcessRunning(started.diagnostic.owner_pid)) throw new Error("CORRUPT_STATE");
      const prior = latest.get(started.result.logical_operation_id)?.execution_projection;
      if (started.result.state_revision !== (prior?.revision ?? 0) + 1
        || started.result.state_before !== (prior?.state.status ?? null)) throw new Error("CORRUPT_STATE");
      if (prior) {
        if (prior.schema_version !== started.result.execution_schema_version || started.result.input_hash !== prior.state.intent_hash
          || started.result.intent_id !== prior.intent.intent_id || started.workspace_id !== prior.state.workspace_id
          || started.workstream_id !== prior.state.workstream_id) throw new Error("CORRUPT_STATE");
      } else if (started.result.action_type !== (started.result.execution_schema_version === 3 ? "shadow_planned" : "operation_created")
        || started.result.state_after !== (started.result.execution_schema_version === 3 ? "PREPARING" : "CREATED")
        || [...latest.values()].some(e => e.execution_projection.intent.intent_id === started.result.intent_id)) {
        throw new Error("CORRUPT_STATE");
      }
      let terminalEvent = tail[1];
      if (terminalEvent) {
        if (terminalEvent.operation_id !== started.operation_id || terminalEvent.operation_type !== started.operation_type
          || terminalEvent.tool_name !== started.tool_name || terminalEvent.workspace_id !== started.workspace_id
          || terminalEvent.workstream_id !== started.workstream_id || terminalEvent.targets.length
          || terminalEvent.reconciliation_key !== null) throw new Error("CORRUPT_STATE");
        if (terminalEvent.stage === "operation_completed") {
          if (terminalEvent.execution_projection?.schema_version !== started.result.execution_schema_version
            || canonicalJson(terminalEvent.result) !== canonicalJson(started.result)) throw new Error("CORRUPT_STATE");
          validateHistory([...history, terminalEvent]);
        } else if (terminalEvent.stage === "operation_recovered") {
          const expected = { ...started.result, outcome: "no_effect_observed", recovery_reason: "PI_STATE_NOT_PUBLISHED" };
          if (terminalEvent.execution_projection !== undefined || canonicalJson(terminalEvent.result) !== canonicalJson(expected))
            throw new Error("CORRUPT_STATE");
        } else throw new Error("CORRUPT_STATE");
      }
      // Recheck every immutable file version under the append lock before publishing.
      await verifySnapshotExtension({ eventsPath, base: verified, snapshot: { head: physicalHead, files } });
      if (!terminalEvent) {
        terminalEvent = normalizeBaseEvent({
          operation_id: started.operation_id, operation_type: started.operation_type, tool_name: started.tool_name,
          workstream_id: started.workstream_id, workspace_id: started.workspace_id, links: started.links, targets: [],
          stage: "operation_recovered", result: { ...started.result, outcome: "no_effect_observed",
            recovery_reason: "PI_STATE_NOT_PUBLISHED" },
        }, { sequence: started.sequence + 1, previousEventHash: started.event_hash,
          eventId: eventIdGenerator(), timestamp: clock().toISOString() });
        const encoded = canonicalJson(terminalEvent) + "\n";
        if (Buffer.byteLength(encoded) > DEV_JOURNAL_MAX_EVENT_BYTES) throw new Error("CORRUPT_STATE");
        await writeExclusiveDurableFile(path.join(eventsPath, eventFilename(terminalEvent.sequence, terminalEvent.journal_event_id)), encoded);
        await executionPublicationHook?.("after_recovery_event");
      }
      classifyVerifiedSnapshot({ head: physicalHead, events: [...prefix, started, terminalEvent] });
      await executionPublicationHook?.("before_recovery_head");
      await atomicWriteJson(headPath, { schema_version: DEV_JOURNAL_SCHEMA_VERSION,
        latest_sequence: terminalEvent.sequence, latest_event_id: terminalEvent.journal_event_id,
        latest_event_hash: terminalEvent.event_hash });
      verifiedSnapshot = null;
      await executionPublicationHook?.("after_recovery_head");
      return { recovered: true, outcome: terminalEvent.stage === "operation_completed" ? "published" : "not_published",
        operation_id: started.operation_id };
    } finally { await unlockJournal(handle); }
  }

  async function readProductionRoutes() {
    return structuredClone((await verifyShared()).events.filter(event =>
      event.operation_type === "pi_production_route" && event.stage === "operation_completed"));
  }

  // Route decisions reuse the Development Journal append lock and durable hash chain.
  // A partial publication fails closed; no caller or transport metadata can select a route.
  async function appendProductionRoute(record, { expected_revision, validateHistory, validateGate } = {}) {
    if (!Number.isSafeInteger(expected_revision) || expected_revision < 0
      || typeof validateHistory !== "function" || typeof validateGate !== "function") throw new Error("Invalid production route authority.");
    await assertMutationAllowed();
    for (let pass = 0; pass < DEV_JOURNAL_VERIFY_MAX_CATCHUP_PASSES; pass += 1) {
      const verification = await verify();
      const { eventsPath } = await storage();
      const handle = await lockJournal();
      try {
        const head = await readHead(headPath,!!projectStorageGuard);
        if (canonicalJson(head) !== canonicalJson(verification.head)) continue;
        const history = verification.events.filter(event => event.operation_type === "pi_production_route" && event.stage === "operation_completed");
        const prior = validateHistory(history);
        const duplicate = history.find(event => JSON.parse(event.result.route_record).decision_id === record.decision_id);
        if (duplicate) {
          const stored = JSON.parse(duplicate.result.route_record);
          if (stored.revision !== record.revision || stored.mode !== record.mode || stored.gate_hash !== record.gate_hash) {
            const error = new Error("ROUTE_DECISION_CONFLICT"); error.code = "ROUTE_DECISION_CONFLICT"; throw error;
          }
          return duplicate;
        }
        if (prior.revision !== expected_revision || record.revision !== expected_revision + 1 || record.previous_route_hash !== prior.route_hash) {
          const error = new Error("ROUTE_REVISION_CONFLICT"); error.code = "ROUTE_REVISION_CONFLICT"; throw error;
        }
        if (await validateGate({ verification, history, record }) !== true) {
          const error = new Error("CUTOVER_GATE_FAILED"); error.code = "CUTOVER_GATE_FAILED"; throw error;
        }
        const operationId = operationIdGenerator();
        const timestamp = clock().toISOString();
        const base = { operation_id: operationId, operation_type: "pi_production_route", tool_name: "pi.route.persist",
          targets: [], links: [], result: { route_revision: record.revision, route_hash: record.route_hash, route_record: canonicalJson(record) } };
        const started = normalizeBaseEvent({ ...base, stage: "operation_started" }, {
          sequence: head.latest_sequence + 1, previousEventHash: head.latest_event_hash, eventId: eventIdGenerator(), timestamp });
        const completed = normalizeBaseEvent({ ...base, stage: "operation_completed" }, {
          sequence: started.sequence + 1, previousEventHash: started.event_hash, eventId: eventIdGenerator(), timestamp });
        validateHistory([...history, completed]);
        await executionPublicationHook?.("route_before_events");
        await writeExclusiveDurableFile(path.join(eventsPath, eventFilename(started.sequence, started.journal_event_id)), canonicalJson(started) + "\n");
        await executionPublicationHook?.("route_after_started");
        await writeExclusiveDurableFile(path.join(eventsPath, eventFilename(completed.sequence, completed.journal_event_id)), canonicalJson(completed) + "\n");
        await executionPublicationHook?.("route_after_completed");
        await atomicWriteJson(headPath, { schema_version: DEV_JOURNAL_SCHEMA_VERSION,
          latest_sequence: completed.sequence, latest_event_id: completed.journal_event_id, latest_event_hash: completed.event_hash });
        await executionPublicationHook?.("route_after_head");
        return completed;
      } finally { await unlockJournal(handle); }
    }
    throw journalSnapshotUnstableError();
  }

  async function readExecutionProjections() {
    return structuredClone(executionProjectionEvents((await verifyShared()).events));
  }

  // STARTED + COMPLETED share the existing append lock and one head publication.
  // Partial publication fails the existing cardinality/hash checks after restart.
  // No long-lived development operation is retained for a logical Pi lifecycle.
  async function appendExecutionProjection(value, options = {}) {
    return appendExecutionProjectionInternal(value, options);
  }

  // Host-only non-admission transition. Derive the next record from the exact
  // freshly verified history inside this append attempt; never accept a caller
  // snapshot or a cache token. The callback receives detached history and is
  // repeated only if the head CAS loses to a concurrent publication.
  async function transitionExecutionProjection(deriveRecord, options = {}) {
    if (typeof deriveRecord !== "function" || !Number.isSafeInteger(options.expected_revision)
      || options.expected_revision < 1 || options.admissionGuard !== undefined
      || typeof options.recoverOnReadFailure !== "boolean") throw new Error("Invalid Pi transition binding.");
    return appendExecutionProjectionInternal(undefined, options, deriveRecord);
  }

  async function appendExecutionProjectionInternal(value, { expected_revision, validateHistory, admissionGuard,
    recoverOnReadFailure = false, bootstrapPolicyBinding } = {}, deriveRecord) {
    const suppliedRecord = deriveRecord ? null : normalizeExecutionProjection(value);
    if (!Number.isSafeInteger(expected_revision) || expected_revision < 0
      || typeof validateHistory !== "function") throw new Error("Invalid Pi persistence binding.");
    if (bootstrapPolicyBinding !== undefined && (expected_revision !== 0 || !suppliedRecord?.intent.bootstrap
      || typeof admissionGuard !== "function" || !validPiBootstrapPolicyBinding(bootstrapPolicyBinding))) {
      throw new Error("Invalid Pi bootstrap policy binding.");
    }
    for (let pass = 0; pass < DEV_JOURNAL_VERIFY_MAX_CATCHUP_PASSES; pass += 1) {
      // Preserve the writer's original read-time recovery semantics, but never
      // replay a callback or publication after a write error. A recovery is
      // attempted only on the initial physical read, before deriving anything.
      let verification;
      if (deriveRecord && pass === 0 && recoverOnReadFailure) {
        let verified;
        try { verified = await verify(); }
        catch (error) {
          if (error?.code === "JOURNAL_APPEND_BUSY" || isTransientJournalVerificationError(error)) throw error;
          try {
            await recoverExecutionPublication({validateHistory});
            verified = await verify();
          } catch { throw Object.assign(new Error("CORRUPT_STATE"), {code:"CORRUPT_STATE"}); }
        }
        verification = checkVerifiedMutationAllowed(verified);
      } else {
        verification = await verifyMutationAllowed();
      }
      const { eventsPath } = await storage();
      // Validate the captured immutable history and candidate before taking the
      // append lock. Exact head CAS below discards this work on any publication.
      const history = executionProjectionEvents(verification.events);
      const latest = validateHistory(history);
      const record = deriveRecord
        ? normalizeExecutionProjection(await deriveRecord(structuredClone({events:history,latest})))
        : suppliedRecord;
      const existing = [...latest.values()].find(event => event.execution_projection.intent.intent_id === record.intent.intent_id);
      function conflict(code) { const error = new Error(code); error.code = code; throw error; }
      let publication = null, publicationFailure = null;
      try {
      if (!(expected_revision === 0 && existing)) {
        const previous = latest.get(record.state.operation_id)?.execution_projection ?? null;
        if ((previous?.revision ?? 0) !== expected_revision) conflict("STATE_REVISION_CONFLICT");
        if (record.revision !== expected_revision + 1
          || record.previous_projection_hash !== (previous?.projection_hash ?? null)) conflict("STATE_REVISION_CONFLICT");
        if (previous && previous.state.intent_hash !== record.state.intent_hash) conflict("INTENT_ID_CONFLICT");
        const operationId = operationIdGenerator();
        const timestamp = clock().toISOString();
        const metadata = {
          logical_operation_id: record.state.operation_id, intent_id: record.intent.intent_id,
          action_type: record.action_type, state_revision: record.revision, projection_hash: record.projection_hash,
          ...([2, 3].includes(record.schema_version) ? { execution_schema_version: record.schema_version } : {}),
          ...(bootstrapPolicyBinding === undefined ? {} : {
            bootstrap_policy_sha256: bootstrapPolicyBinding.policy_sha256,
            bootstrap_principal_sha256: bootstrapPolicyBinding.principal_sha256,
          }),
          state_before: previous?.state.status ?? null, state_after: record.state.status,
          step_id: record.state.current_step, input_hash: record.state.intent_hash,
          result_hash: sha256Text(canonicalJson(record.state)),
        };
        const checkpoint = record.action_type === "checkpoint_saved" ? record.state.checkpoint : null;
        const links = checkpoint?.workspace_checkpoint_id ? [{
          relation: "used", checkpoint_id: checkpoint.workspace_checkpoint_id,
          workspace_id: record.state.workspace_id, workspace_snapshot_id: checkpoint.workspace_snapshot_id,
        }] : [];
        const base = {
          operation_id: operationId, operation_type: "pi_execution_projection", tool_name: "pi.execution.persist",
          workstream_id: record.state.workstream_id, workspace_id: record.state.workspace_id,
          result: metadata, links, targets: [],
        };
        const started = normalizeBaseEvent({ ...base, stage: "operation_started" }, {
          sequence: verification.head.latest_sequence + 1, previousEventHash: verification.head.latest_event_hash,
          eventId: eventIdGenerator(), timestamp,
        });
        const completed = normalizeBaseEvent({ ...base, stage: "operation_completed", execution_projection: record }, {
          sequence: started.sequence + 1, previousEventHash: started.event_hash,
          eventId: eventIdGenerator(), timestamp,
        });
        validateHistory([...history, completed]);
        const encoded = [started, completed].map(event => canonicalJson(event) + "\n");
        if (encoded.some(text => Buffer.byteLength(text, "utf8") > DEV_JOURNAL_MAX_EXECUTION_EVENT_BYTES)) conflict("EXECUTION_PROJECTION_SIZE_LIMIT");
        publication = { started, completed, encoded };
      }
      } catch (error) {
        // Preserve the original locked Admission-before-candidate error order.
        // A semantic capacity rejection is not evidence of corrupt history.
        // On head drift the stale candidate result is discarded, as before.
        publicationFailure = { error };
      }
      const handle = await lockJournal();
      try {
        if (runtimeHealth === "corrupt") throw new Error(`JOURNAL_CORRUPT: ${lastHealthError ?? "journal integrity failure"}`);
        if (explicitDegraded) throw Object.assign(new Error(`JOURNAL_${runtimeHealth.toUpperCase()}: development mutation is blocked until journal reconciliation succeeds.`), {code:`JOURNAL_${runtimeHealth.toUpperCase()}`});
        const head = await readHead(headPath,!!projectStorageGuard);
        if (canonicalJson(head) !== canonicalJson(verification.head)) continue;
        // Trusted host admission authority runs inside the same CAS/append lock as publication.
        if (expected_revision === 0 && admissionGuard !== undefined) {
          if (typeof admissionGuard !== "function") conflict("INVALID_ADMISSION_AUTHORITY");
          await admissionGuard({ history, latest, existing, record, allEvents: verification.events });
        }
        if (expected_revision === 0 && existing) {
          if (existing.execution_projection.state.intent_hash !== record.state.intent_hash) conflict("INTENT_ID_CONFLICT");
          return existing;
        }
        if (publicationFailure) throw publicationFailure.error;
        const { started, completed, encoded } = publication;
        await projectAppendGuard?.(completed,verification.events);
        await assertLock(handle);
        await executionPublicationHook?.("before_events");
        await writeExclusiveDurableFile(path.join(eventsPath, eventFilename(started.sequence, started.journal_event_id)), encoded[0]);
        await executionPublicationHook?.("after_started");
        await assertLock(handle);
        await writeExclusiveDurableFile(path.join(eventsPath, eventFilename(completed.sequence, completed.journal_event_id)), encoded[1]);
        await executionPublicationHook?.("after_completed");
        await assertLock(handle);
        await atomicWriteJson(headPath, { schema_version: DEV_JOURNAL_SCHEMA_VERSION,
          latest_sequence: completed.sequence, latest_event_id: completed.journal_event_id, latest_event_hash: completed.event_hash });
        await executionPublicationHook?.("after_head");
        return completed;
      } finally {
        await unlockJournal(handle);
      }
    }
    throw journalSnapshotUnstableError();
  }

  function artifactStatesEqual(left, right) {
    if (!left || !right) return false;
    return left.exists === right.exists
      && left.artifact_type === right.artifact_type
      && left.sha256 === right.sha256
      && left.bytes === right.bytes;
  }

  async function reconcileDangling({ contextResolver } = {}) {
    const verification = await verify();
    if (verification.dangling_operations.length === 0) return verification;
    await recoverDanglingSnapshot(verification, contextResolver);
    return verify();
  }

  const resolveRecoveryContext = async (workspaceId) => {
    const { resolveDevWorkspaceExecutionContext } = await import("./mcp-development-workstream-tools.mjs");
    return resolveDevWorkspaceExecutionContext({ workspace_id: workspaceId }, { mutation: false });
  };

  function recoveryGraph(verification) {
    const dangling = new Set(verification.dangling_operations);
    const unsettled = new Set([...dangling, ...verification.active_operations]);
    const starts = [];
    const children = new Map();
    for (const event of verification.events) {
      if (event.stage !== "operation_started" || !unsettled.has(event.operation_id)) continue;
      if (dangling.has(event.operation_id)) starts.push(event);
      if (!event.parent_operation_id) continue;
      const siblings = children.get(event.parent_operation_id) ?? [];
      siblings.push(event.operation_id);
      children.set(event.parent_operation_id, siblings);
    }
    return { starts, unsettled, children };
  }

  function recoveryAttemptsFrom(verification) {
    const attempts = new Map();
    const admitted = new Map();
    for (const event of verification.events) {
      if (event.operation_type !== recoveryObservationType || event.tool_name !== recoveryObservationTool) continue;
      if (event.stage === "operation_started") {
        const { logical_operation_id: original, recovery_attempt: count, retry_after_ms: due } = event.result;
        if (!operationIdPattern.test(original ?? "") || !Number.isSafeInteger(count) || count < 1 || count > recoveryAttemptLimit
          || !Number.isSafeInteger(due) || due < 0) continue;
        const record = { count, due, id: event.operation_id, code: null };
        attempts.set(original, record);
        admitted.set(event.operation_id, record);
      } else {
        const record = admitted.get(event.operation_id);
        const code = event.result.recovery_error_code;
        if (record && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code ?? "")) record.code = code;
      }
    }
    return attempts;
  }

  function activeRecoveryScopes(starts, attempts, active) {
    return starts.filter(started => active.has(attempts.get(started.operation_id)?.id))
      .map(journalOperationScope);
  }

  async function observeScheduledRecovery(started, resolveContext, prior) {
    const operationId = started.operation_id;
    if (started.operation_type === recoveryObservationType) {
      // This orphan records a previous inspection of some other operation.
      // Close its observation without repeating that inspection here.
      return terminal(operationId, "operation_recovered", {
        reconciles_event_id: started.journal_event_id,
        result: { outcome: "no_effect_observed", recovery_error_code: "RECOVERY_OBSERVATION_INTERRUPTED" },
      });
    }
    const observationId = operationIdGenerator();
    if (!operationIdPattern.test(observationId)) throw new Error("Operation ID generator returned an invalid ID.");
    if (!isLocalOrphan(started)) throw new Error("JOURNAL_RECOVERY_OWNER_NOT_PROVEN_DEAD");
    const count = (prior?.count ?? 0) + 1;
    const observation = await append({
      operation_id: observationId,
      stage: "operation_started",
      operation_type: recoveryObservationType,
      tool_name: recoveryObservationTool,
      workspace_id: started.workspace_id,
      workstream_id: started.workstream_id,
      links: [{ relation: "related_to", operation_id: operationId }],
      result: { logical_operation_id: operationId, recovery_attempt: count, retry_after_ms: Date.now() + 500 * 2 ** (count - 1) },
    }, { beforeAppend: current => {
      const attempts = recoveryAttemptsFrom(current);
      const latest = attempts.get(operationId);
      if (!current.dangling_operations.includes(operationId) || latest?.id !== prior?.id
        || current.active_operations.includes(latest?.id)
        || activeRecoveryScopes(recoveryGraph(current).starts, attempts, new Set(current.active_operations))
          .some(scope => journalIsolationOverlaps(scope, journalOperationScope(started)))) {
        throw Object.assign(new Error("The operation already has a current observer."), { code: "JOURNAL_RECOVERY_OBSERVER_CHANGED" });
      }
    } });
    let observed;
    try {
      observed = await recoverDanglingOperation(started, resolveContext);
    } catch (error) {
      const code = /^[A-Z][A-Z0-9_]{0,63}$/u.test(error?.code ?? "") ? error.code : "RECOVERY_OBSERVATION_FAILED";
      await fail(observation.operation_id, { result: { recovery_error_code: code, outcome: "failed_no_effect" } });
      throw error;
    }
    await complete(observation.operation_id, { result: { observed_terminal_event_id: observed.journal_event_id,
      observed_outcome: observed.result.outcome } });
  }

  function trackRecovery(started, observe) {
    const id = started.operation_id;
    let entry = recoveringOperations.get(id);
    if (!entry) {
      entry = { scope: journalOperationScope(started),
        promise: observe().finally(() => recoveringOperations.delete(id)) };
      recoveringOperations.set(id, entry);
    }
    return entry.promise;
  }

  async function recoverDanglingSnapshot(verification, resolveContext = resolveRecoveryContext) {
    if (explicitDegraded) return;
    const { starts, unsettled, children } = recoveryGraph(verification);
    // Recover inner operations before their boundary admission.
    for (const started of starts.reverse()) {
      const operationId = started.operation_id;
      if (!canObserveRecovery(started) || children.get(operationId)?.some(id => unsettled.has(id))) continue;
      try {
        await trackRecovery(started, () => recoverDanglingOperation(started, resolveContext));
      } catch (error) {
        if (runtimeHealth === "corrupt") throw error;
        if (error?.code !== "JOURNAL_OPERATION_ALREADY_TERMINAL") continue;
        // Another process may have appended a receipt from the same observation.
        // Re-verify its terminal before dropping this recovery attempt.
        const current = await verify();
        if (current.dangling_operations.includes(operationId)) throw error;
      }
      unsettled.delete(operationId);
    }
  }

  function isLocalOrphan(started) {
    const owner = started.diagnostic;
    return owner?.hostname === os.hostname() && Number.isSafeInteger(owner.owner_pid)
      && owner.owner_pid > 0 && !isProcessRunning(owner.owner_pid);
  }

  function canObserveRecovery(started) {
    // Interrupted validation and reviewed resolution have separate evidence
    // owners, and cannot be concluded from a generic workspace snapshot.
    const interruptedGc = started.operation_type === "checkpoint_gc" && started.result?.dry_run !== true;
    return !interruptedGc && !manualRecoveryTypes.has(started.operation_type) && isLocalOrphan(started);
  }

  function recoveryPlan(verification) {
    const ready = [];
    let due = Infinity;
    const capacity = recoveryConcurrency - recoveringOperations.size;
    if (capacity <= 0 || verification.dangling_operations.length === 0) return { ready, due };
    const { starts, children, unsettled } = recoveryGraph(verification);
    const attempts = recoveryAttemptsFrom(verification);
    const occupied = [...recoveringOperations.values()].map(entry => entry.scope);
    const active = new Set(verification.active_operations);
    const remoteScopes = activeRecoveryScopes(starts, attempts, active);
    const now = Date.now();
    for (const started of starts.reverse()) {
      const id = started.operation_id;
      if (recoveringOperations.has(id) || children.has(id) || !canObserveRecovery(started)) continue;
      const prior = attempts.get(id);
      if (active.has(prior?.id)) {
        due = Math.min(due, now + 30_000);
        continue;
      }
      if ((prior?.count ?? 0) >= recoveryAttemptLimit || unsettled.has(prior?.id)) continue;
      const scope = journalOperationScope(started);
      if (occupied.some(other => journalIsolationOverlaps(other, scope))) continue;
      if (remoteScopes.some(other => journalIsolationOverlaps(other, scope))) {
        due = Math.min(due, now + 30_000);
        continue;
      }
      if ((prior?.due ?? 0) > now) {
        due = Math.min(due, prior.due);
        continue;
      }
      ready.push({ started, prior });
      occupied.push(scope);
      due = now;
      if (ready.length >= capacity) break;
    }
    return { ready, due };
  }

  function revisitRecovery() {
    void verify().then(scheduleRecovery).catch(() => {
      // A verified admission or restart can recheck the queue if storage is unavailable.
    });
  }

  function scheduleRecovery(verification) {
    if (!backgroundRecovery || recoveryRunning || explicitDegraded) return;
    const { due } = recoveryPlan(verification);
    if (due >= recoveryWakeAt) return;
    clearTimeout(recoveryTimer);
    recoveryWakeAt = due;
    recoveryTimer = setTimeout(async () => {
      recoveryTimer = null;
      recoveryWakeAt = Infinity;
      recoveryRunning = true;
      let latest;
      try {
        latest = await verify();
        if (explicitDegraded) return;
        for (const { started, prior } of recoveryPlan(latest).ready) {
          const recovery = trackRecovery(started, () =>
            observeScheduledRecovery(started, resolutionContextResolver ?? resolveRecoveryContext, prior));
          void recovery.then(revisitRecovery, revisitRecovery);
        }
      } catch {
        // Storage/integrity failures keep the existing shared write gate.
      } finally {
        recoveryRunning = false;
      }
      if (latest) scheduleRecovery(latest);
    }, Math.max(25, due - Date.now()));
    recoveryTimer.unref();
  }

  async function recoverDanglingOperation(started, resolveContext) {
      const operationId = started.operation_id;
      const transactionOperation = started.operation_type === "checkpoint_restore_transaction_create"
        || started.operation_type.startsWith("transaction_");
      const requiresWorkspaceContext = !started.operation_type.startsWith("checkpoint_")
        && !transactionOperation
        && (
          started.operation_type === "git_commit"
          || (started.operation_type !== "integration_apply" && started.targets.length > 0)
        );
      let context = null;
      if (requiresWorkspaceContext) {
        context = await resolveContext(started.workspace_id);
      }

      let outcome = "no_effect_observed";
      let ambiguous = false;
      let observedTargets = [];
      let lifecycleFacts={};
      if (isPowerShellOperation(started)) {
        // Catch the outer boundary before generic child/no-effect inference too.
        // A legacy child's declaration cannot prove a future shell had no effect.
        outcome = "ambiguous_effect";
        ambiguous = true;
        if (started.tool_name === "powershell_admin_run" && started.result?.scoped_admin_scope_binding) {
          try {
            const { inspectScopedAdminRecovery } = await import("./mcp-powershell-maintenance-tools.mjs");
            const result = await (scopedAdminEffectInspector ?? inspectScopedAdminRecovery)(started);
            const observed = scopedAdminChildOutcome(started, { stage: "operation_recovered", result });
            if (observed) { outcome = observed; ambiguous = false; lifecycleFacts = result; }
          } catch { /* Preserve ambiguity if the protected result is unavailable. */ }
        } else if (started.tool_name === "powershell_admin_run" && started.operation_type === "mcp_mutation") {
          const current = await verify();
          const children = current.events.filter(event => event.parent_operation_id === operationId && event.stage === "operation_started");
          if (children.length === 1 && children[0].workspace_id === started.workspace_id && children[0].workstream_id === started.workstream_id) {
            const child = children[0];
            const childTerminal = current.events.find(event => event.operation_id === child.operation_id && terminalStageSet.has(event.stage));
            const observed = scopedAdminChildOutcome(child, childTerminal);
            if (observed) {
              outcome = observed;
              ambiguous = false;
              lifecycleFacts = { scoped_admin_child_terminal_id: childTerminal.journal_event_id,
                execution_ok: childTerminal.result.execution_ok, exit_code: childTerminal.result.exit_code,
                reason: childTerminal.result.reason, timed_out: false };
            }
          }
        }
      } else if (started.operation_type === "mcp_mutation") {
        // Absence of child evidence never proves that an arbitrary handler had no effect.
        const current = await verify();
        const children = current.events.filter((event) => event.parent_operation_id === operationId
          && event.stage === "operation_started");
        const terminals = children.map((event) => current.events.find((candidate) =>
          candidate.operation_id === event.operation_id && terminalStageSet.has(candidate.stage)));
        const noEffect = children.length > 0 && terminals.every((event) =>
          event && ["failed_no_effect", "no_effect_observed"].includes(event.result?.outcome));
        outcome = noEffect ? "no_effect_observed" : "ambiguous_effect";
        ambiguous = !noEffect;
        if(ambiguous && children.length===0 && ["dev_workspace_begin_workstream","dev_workspace_create_isolated"].includes(started.tool_name)) {
          try {
            const {inspectPiLifecycleOperationEffect}=await import("./mcp-development-workstream-tools.mjs");
            const observed=await (lifecycleEffectInspector??inspectPiLifecycleOperationEffect)(started);
            if(observed.outcome==="intended_effect_observed" && observed.reconciliation_required===false) {
              lifecycleFacts=observed;outcome=observed.outcome;ambiguous=false;
            }
          } catch { /* Preserve ambiguous state and escalate. */ }
        }
      } else if (transactionOperation) {
        try {
          const { inspectDevTransactionOperationEffect } = await import("./mcp-development-transaction-tools.mjs");
          const inspection = await inspectDevTransactionOperationEffect(started);
          outcome = inspection.outcome;
          ambiguous = inspection.reconciliation_required === true || outcome === "ambiguous_effect";
        } catch {
          outcome = "ambiguous_effect";
          ambiguous = true;
        }
      } else if (started.operation_type.startsWith("checkpoint_")) {
        try {
          const { inspectDevCheckpointOperationEffect } = await import("./mcp-development-checkpoint-tools.mjs");
          const inspection = await inspectDevCheckpointOperationEffect(started);
          outcome = inspection.outcome;
          ambiguous = inspection.reconciliation_required === true || outcome === "ambiguous_effect";
        } catch {
          outcome = "ambiguous_effect";
          ambiguous = true;
        }
      } else if (started.operation_type === "integration_apply") {
        const targetHead = started.result?.target_head ?? null;
        const integrationCommit = started.result?.integration_commit ?? null;
        const actualMainHead = (await runSnapshotGit(projectRoot, ["rev-parse", "--verify", "HEAD"])).trim().toLowerCase();
        if (targetHead && actualMainHead === targetHead) outcome = "no_effect_observed";
        else if (integrationCommit && actualMainHead === integrationCommit) outcome = "intended_effect_observed";
        else {
          outcome = "ambiguous_effect";
          ambiguous = true;
        }
      } else if (started.operation_type === "git_commit") {
        const beforeHead = started.result?.before_head ?? null;
        if (beforeHead && context.current_head === beforeHead) {
          outcome = "no_effect_observed";
        } else {
          outcome = "ambiguous_effect";
          ambiguous = true;
        }
      } else if (started.targets.length === 0) {
        outcome = "no_effect_observed";
      } else {
        let allBefore = true;
        let allExpected = true;
        for (const target of started.targets) {
          const observed = await captureDevArtifactState(context.root, target.path);
          observedTargets.push({ ...target, after: observed });
          allBefore = allBefore && artifactStatesEqual(observed, target.before);
          allExpected = allExpected && artifactStatesEqual(observed, target.expected);
        }
        if (allBefore) outcome = "no_effect_observed";
        else if (allExpected) outcome = "intended_effect_observed";
        else {
          outcome = "ambiguous_effect";
          ambiguous = true;
        }
      }

      return terminal(operationId, "operation_recovered", {
        beforeAppend: latest => {
          if (!isLocalOrphan(started)) throw new Error("JOURNAL_RECOVERY_OWNER_NOT_PROVEN_DEAD");
          const pending = new Set([...latest.active_operations, ...latest.dangling_operations]);
          if (latest.events.some(event => event.parent_operation_id === operationId
            && event.stage === "operation_started" && pending.has(event.operation_id))) {
            throw new Error("JOURNAL_CHILD_RECOVERY_PENDING");
          }
        },
        reconciles_event_id: started.journal_event_id,
        targets: observedTargets.length > 0 ? observedTargets : started.targets,
        links: started.links,
        result: {
          outcome,
          reconciliation_required: ambiguous,
          recovered_from_started_event_id: started.journal_event_id,
          ...lifecycleFacts,
        },
      });
  }

  async function verifyMutationAllowed() {
    return checkVerifiedMutationAllowed(await verify());
  }

  function checkVerifiedMutationAllowed(verified) {
    if (explicitDegraded) {
      const error = new Error(`JOURNAL_${runtimeHealth.toUpperCase()}: development mutation is blocked until journal reconciliation succeeds.`);
      error.code = `JOURNAL_${runtimeHealth.toUpperCase()}`;
      throw error;
    }
    scheduleRecovery(verified);
    return verified;
  }

  async function assertMutationAllowed() {
    await verifyMutationAllowed();
  }

  async function begin(input = {}) {
    const verification = await verifyMutationAllowed();
    const operationId = operationIdGenerator();
    if (!operationIdPattern.test(operationId)) throw new Error("Operation ID generator returned an invalid ID.");
    const context = getMcpOperationReconciliationContext();
    const identity = context?.operation_id
      ? { parent_operation_id: context.operation_id }
      : {
        reconciliation_key: context?.reconciliation_key ?? input.reconciliation_key,
        request_fingerprint_sha256: context?.request_fingerprint_sha256 ?? input.request_fingerprint_sha256,
      };
    const event = await append({
      ...input,
      ...identity,
      operation_id: operationId,
      stage: "operation_started",
    }, {initialVerification:verification});
    if (context?.reconciliation_key && !context.operation_id) context.operation_id = operationId;
    noteMutationStarted(event);
    await invalidateParentWorkspaceSnapshotAuthority(event);
    return { operation_id: operationId, started_event_id: event.journal_event_id, started_sequence: event.sequence };
  }

  async function terminal(operationId, stage, input = {}) {
    if (!operationIdPattern.test(operationId)) throw new Error("operation_id is invalid.");
    const verification = await verify();
    const operationEvents = verification.events.filter((event) => event.operation_id === operationId);
    const started = operationEvents.find((event) => event.stage === "operation_started");
    if (!started) throw new Error(`Unknown operation: ${operationId}.`);
    if (operationEvents.some((event) => terminalStageSet.has(event.stage))) throw alreadyTerminal(operationId);
    const event = await append({
      operation_id: operationId,
      stage,
      operation_type: started.operation_type,
      tool_name: started.tool_name,
      workstream_id: started.workstream_id,
      workspace_id: started.workspace_id,
      actor: started.actor,
      reconciliation_key: started.reconciliation_key,
      request_fingerprint_sha256: started.request_fingerprint_sha256,
      parent_operation_id: started.parent_operation_id,
      reconciles_event_id: input.reconciles_event_id ?? null,
      targets: input.targets ?? started.targets,
      links: input.links ?? started.links,
      result: input.result ?? {},
    }, {beforeAppend:input.beforeAppend, initialVerification:verification});
    noteMutationTerminal(event);
    return event;
  }

  async function complete(operationId, input = {}) {
    return terminal(operationId, "operation_completed", input);
  }

  async function fail(operationId, input = {}) {
    return terminal(operationId, "operation_failed", input);
  }

  async function recover(operationId, input = {}) {
    return terminal(operationId, "operation_recovered", input);
  }


  // Host-only: no MCP tool exposes this profile-bound adjudication. The native
  // maintenance entry supplies project-lock exclusion and its durable audit.
  async function inspectPowershellTarget(events,input){
    const facts=validatePowershellEffectResolution(events,input,powershellEffectProfile);
    const owners=[facts.parent,facts.child,facts.parentTerminal,facts.childTerminal,facts.testStarted,facts.testDone];
    if(owners.some(e=>e.diagnostic.hostname!==os.hostname()||isProcessRunning(e.diagnostic.owner_pid)))throw Error("RESOLUTION_OWNER_STILL_ACTIVE");
    const resolve=resolutionContextResolver??(async workspace_id=>{
      const {resolveDevWorkspaceExecutionContext}=await import("./mcp-development-workstream-tools.mjs");
      return resolveDevWorkspaceExecutionContext({workspace_id},{mutation:false});
    });
    const context=await resolve(facts.started.workspace_id),snapshot=await computeWorkspaceSnapshot(context);
    return inspectPowershellEffectResolution(facts,powershellEffectProfile,events,{context,snapshot});
  }
  function assertPowershellResolutionQuiescent(snapshot,input){
    if([...snapshot.active_operations,...snapshot.dangling_operations].some(id=>{
      const event=snapshot.events.find(e=>e.operation_id===id&&e.stage==='operation_started');
      return event?.operation_type!=='pi_terminal_resolution'||event.tool_name!=="pi.journal.resolve_powershell_effect"
        ||event.parent_operation_id!==input.operation_id||event.result?.resolution_record!==canonicalJson(input)
        ||event.diagnostic.hostname!==os.hostname()||event.diagnostic.owner_pid!==process.pid&&isProcessRunning(event.diagnostic.owner_pid);
    }))throw Error('POWERSHELL_COMPETING_OPERATION');
  }
  // Publish only an exact, semantically valid resolver event already durable on
  // disk. Recheck original identities, dead owners, profile and frozen physical
  // evidence before head CAS. No generic missing-file/no-child inference.
  async function recoverTerminalResolutionTail(proofs, { tool, assertEvidence }) {
    const {eventsPath}=await ensureStorageRoot(storageRoot);
    const handle=await acquireJournalLock(lockPath,{timeoutMs:lockAcquireTimeoutMs});
    try{
      const head=await readHead(headPath),files=await listEventFiles(eventsPath);
      if(files.length!==head.latest_sequence+1)throw Error('UNSAFE_TERMINAL_RESOLUTION_PUBLICATION_TAIL');
      const last=parseEvent(await eventReader(path.join(eventsPath,files.at(-1)),'utf8'));
      const proof=proofs.find(item=>canonicalJson(item)===last.result?.resolution_record);
      if(!proof)throw Error('UNSAFE_TERMINAL_RESOLUTION_PUBLICATION_TAIL');
      const physicalHead={schema_version:DEV_JOURNAL_SCHEMA_VERSION,latest_sequence:last.sequence,latest_event_id:last.journal_event_id,latest_event_hash:last.event_hash};
      const snapshot=await verifySnapshotExtension({eventsPath,base:{head:emptyHead(),files:[],events:[],versions:[]},snapshot:{head:physicalHead,files}});
      const prefix=snapshot.events.slice(0,head.latest_sequence),prefixLast=prefix.at(-1);
      if(head.latest_event_hash!==(prefixLast?.event_hash??null)||head.latest_event_id!==(prefixLast?.journal_event_id??null)
        ||last.operation_type!=='pi_terminal_resolution'||last.tool_name!==tool
        ||last.result?.resolution_record!==canonicalJson(proof)||last.parent_operation_id!==proof.operation_id
        ||last.diagnostic.hostname!==os.hostname()||isProcessRunning(last.diagnostic.owner_pid)
        ||!['operation_started','operation_completed'].includes(last.stage))throw Error('UNSAFE_TERMINAL_RESOLUTION_PUBLICATION_TAIL');
      await assertEvidence(classifyVerifiedSnapshot({head,events:prefix}),snapshot.events,proof);
      classifyVerifiedSnapshot({head:physicalHead,events:snapshot.events});
      await verifySnapshotExtension({eventsPath,base:snapshot,snapshot:{head:physicalHead,files}});
      await atomicWriteJson(headPath,physicalHead);verifiedSnapshot=null;
    }finally{await releaseJournalLock(handle,lockPath);}
  }

  async function assertTrpgResumeEvidence(snapshot, proof, options) {
    const facts = validateTrpgResumeResolution(snapshot.events, proof, options);
    const hostname = os.hostname().toLowerCase();
    if (facts.owners.some(event => event.diagnostic.hostname.toLowerCase() !== hostname
      || isProcessRunning(event.diagnostic.owner_pid))) throw new Error("RESOLUTION_OWNER_STILL_ACTIVE");
    for (const id of [...snapshot.active_operations, ...snapshot.dangling_operations]) {
      const start = snapshot.events.find(event => event.operation_id === id && event.stage === "operation_started");
      if (start?.tool_name !== TRPG_RESUME_TOOL || start.parent_operation_id !== proof.operation_id
        || start.result.resolution_record !== canonicalJson(proof) || start.diagnostic.hostname.toLowerCase() !== hostname
        || start.diagnostic.owner_pid !== process.pid && isProcessRunning(start.diagnostic.owner_pid)) {
        throw new Error("RESOLUTION_OWNER_STILL_ACTIVE");
      }
    }
    await verifyTrpgResumeEvidence();
  }

  async function resolveTerminalMutation(input={}, resolutionKind=null, {dryRun=false,isolationLease=null}={}) {
    const isolation=resolutionKind===ISOLATION_RESOLUTION;
    const scopedTestRejection=resolutionKind===SCOPED_TEST_REJECTION_KIND;
    const completedChild=resolutionKind==="completed_child_create";
    const completedPowershell=resolutionKind==="completed_powershell_observation";
    const completedGit=resolutionKind==="completed_git_commit";
    const workstreamMetadata=resolutionKind===WORKSTREAM_METADATA_LIMIT_RESOLUTION;
    const workstreamStale=workstreamMetadata||resolutionKind===WORKSTREAM_STALE_RESOLUTION;
    const workstreamCommitted=resolutionKind===WORKSTREAM_COMMITTED_RESOLUTION;
    const powershellEffect=resolutionKind===POWERSHELL_EFFECT_RESOLUTION;
    const trpgResume=resolutionKind===TRPG_RESUME_KIND;
    const integrationPreflight=resolutionKind===INTEGRATION_PREFLIGHT_RESOLUTION;
    const interruptedLauncher=completedPowershell&&input.operation_id===REVIEWED_INTERRUPTED_LAUNCHER.operation_id;
    const evidenceBound=scopedTestRejection||completedGit||workstreamStale||workstreamCommitted||powershellEffect||integrationPreflight||interruptedLauncher;
    const resolutionFields=scopedTestRejection?["resolution_kind"]:trpgResume?["resolution_kind","supervisor_log_sha256"]:isolation?["resolution_kind","original_request","observation","observation_sha256","authority_receipt"]:completedChild?["resolution_kind","expected_child_terminal_hash","observed_sha256"]
      :completedPowershell?["resolution_kind","expected_child_terminal_hash","expected_command_sha256","observed_exit_code"]
        :powershellEffect?["resolution_kind","parent_operation_id","parent_terminal_hash","child_operation_id","child_terminal_hash",
          "pi_claim_event_hash","test_started_event_hash","test_terminal_event_hash","profile_id"]
        :integrationPreflight?["resolution_kind","original_request","registry_sha256","integration_registry_sha256","source_contract_sha256","observed_workstream"]
        :completedGit?["resolution_kind","observed_commit","precommit_manifest"]
          :workstreamCommitted?["resolution_kind","original_request","transaction_id","transaction_sha256",
            "audit_transaction_id","audit_transaction_sha256","audit_line_sha256","registry_sha256","pi_claim_event_hash"]
          :workstreamMetadata?["resolution_kind","original_request","transaction_id","transaction_sha256",
            "registry_sha256","observed_workstream_revision","source_contract_sha256","audit_transaction_id","audit_transaction_sha256","audit_line_sha256"]
          :workstreamStale?["resolution_kind","original_request","transaction_id","transaction_sha256",
            "registry_sha256","observed_workstream_revision","source_contract_sha256"]:[];
    const allowed=new Set(["operation_id","expected_terminal_hash","request_fingerprint_sha256","decision_owner","decision_id","reason",...resolutionFields]);
    if(resolutionKind!==null&&input.resolution_kind!==resolutionKind)throw new Error("INVALID_TERMINAL_RESOLUTION");
    if(!isObject(input)||Object.keys(input).some(k=>!allowed.has(k)))throw new Error("INVALID_TERMINAL_RESOLUTION");
    let verification=await verify();
    const {started,terminal,done:childDone}=validateResolution(verification.events,input);
    const checkIsolation=async snapshot=>{
      if(!isolation)return;
      if(!isolationLease||typeof isolationLease.assertExclusive!=='function'||await isolationLease.assertExclusive()!==true)
        throw new Error('HOST_RECOVERY_AUTHORITY_REQUIRED');
      validateIsolationResolution(snapshot.events,input);assertIsolationOwnerDead(started,terminal);
      if([...snapshot.active_operations,...snapshot.dangling_operations].some(id=>{
        const e=snapshot.events.find(e=>e.operation_id===id&&e.stage==='operation_started');
        return e?.operation_type!=='pi_terminal_resolution'||e.parent_operation_id!==started.operation_id
          ||e.tool_name!==ISOLATION_RESOLUTION_TOOL||e.result?.resolution_record!==canonicalJson(input)
          ||e.diagnostic.hostname!==os.hostname()||e.diagnostic.owner_pid!==process.pid&&isProcessRunning(e.diagnostic.owner_pid);
      }))throw new Error('ISOLATION_COMPETING_OPERATION');
      const observed=await inspectIsolationEvidence(resolutionEvidenceRoot,snapshot.events,input);
      if(observed.observation_sha256!==input.observation_sha256||isolationJson(observed.observation)!==isolationJson(input.observation))
        throw new Error('ISOLATION_PHYSICAL_STATE_CHANGED');
    };
    const existing=resolvedTerminals(verification.events).get(started.operation_id);
    if(existing) {
      if(existing.result.resolution_record!==canonicalJson(input))throw new Error("RESOLUTION_DECISION_CONFLICT");
      return {reconciled:true,event:existing};
    }
    const checkTrpgResume = snapshot => assertTrpgResumeEvidence(snapshot, input);
    if (trpgResume) await checkTrpgResume(verification);
    await checkIsolation(verification);
    if(!trpgResume&&(terminal.diagnostic.hostname!==os.hostname()||isProcessRunning(terminal.diagnostic.owner_pid)))
      throw new Error("RESOLUTION_OWNER_STILL_ACTIVE");
    const checkRecoveryEvidence=async snapshot=>{
      if(!integrationPreflight&&!interruptedLauncher&&!scopedTestRejection)return;
      validateResolution(snapshot.events,input);
      if(started.diagnostic.hostname!==os.hostname()||terminal.diagnostic.hostname!==os.hostname()
        ||isProcessRunning(started.diagnostic.owner_pid)||isProcessRunning(terminal.diagnostic.owner_pid)
        ||[...snapshot.active_operations,...snapshot.dangling_operations].some(id=>{
          const e=snapshot.events.find(e=>e.operation_id===id&&e.stage==="operation_started");
          return e?.operation_type!=="pi_terminal_resolution"||e.parent_operation_id!==started.operation_id
            ||e.tool_name!==(scopedTestRejection?SCOPED_TEST_REJECTION_TOOL:interruptedLauncher?"pi.journal.resolve_completed_powershell":"pi.journal.resolve_integration_preflight")||e.result?.resolution_record!==canonicalJson(input)
            ||e.diagnostic.hostname!==os.hostname()||e.diagnostic.owner_pid!==process.pid&&isProcessRunning(e.diagnostic.owner_pid);
        }))throw new Error("RESOLUTION_OWNER_STILL_ACTIVE");
      if(scopedTestRejection)await inspectReviewedScopedTestSource();
      else if(interruptedLauncher)await inspectInterruptedLauncherEvidence(snapshot.events,input);
      else await inspectIntegrationPreflightEvidence(input);
    };
    const inspectShell=()=>inspectPowershellTarget(verification.events,input);
    const checkShell=async snapshot=>{
      if(!powershellEffect)return;
      assertPowershellResolutionQuiescent(snapshot,input);
      await inspectPowershellTarget(snapshot.events,input);
    };
    if(evidenceBound) {
      const unrelatedPending = [...verification.active_operations, ...verification.dangling_operations].some(id => {
        const event = verification.events.find(e => e.operation_id === id && e.stage === "operation_started");
        return event?.operation_type !== "pi_terminal_resolution" || event.parent_operation_id !== started.operation_id
          || event.result?.resolution_record !== canonicalJson(input);
      });
      if(started.diagnostic.hostname!==os.hostname()||isProcessRunning(started.diagnostic.owner_pid)
        ||unrelatedPending)
        throw new Error("RESOLUTION_OWNER_STILL_ACTIVE");
      if(integrationPreflight||interruptedLauncher||scopedTestRejection)await checkRecoveryEvidence(verification);
      else if(powershellEffect) await inspectShell();
      else if(completedGit) await inspectCompletedGitCommit(started,terminal,input);
      else if(workstreamCommitted) await inspectWorkstreamCommittedResolution(resolutionEvidenceRoot,started,terminal,input,verification.events);
      else await (workstreamMetadata?inspectWorkstreamMetadataLimitResolution:inspectWorkstreamStaleResolution)(resolutionEvidenceRoot,started,terminal,input);
    }
    if(completedChild) {
      const resolve=resolutionContextResolver??(async workspace_id=>{
        const {resolveDevWorkspaceExecutionContext}=await import("./mcp-development-workstream-tools.mjs");
        return resolveDevWorkspaceExecutionContext({workspace_id},{mutation:false});
      });
      const context=await resolve(started.workspace_id);
      if(context.workspace_id!==started.workspace_id||context.workstream_id!==started.workstream_id)
        throw new Error("RESOLUTION_WORKSPACE_MISMATCH");
      const actual=await captureDevArtifactState(context.root,childDone.targets[0].path);
      if(canonicalJson(actual)!==canonicalJson(childDone.targets[0].after))throw new Error("RESOLUTION_PHYSICAL_STATE_CHANGED");
    }
    if(dryRun)return {verified:true,operation_id:started.operation_id,
      ...(scopedTestRejection?{observed_effect:"scoped_test_rejected_before_execution"}:{}),
      ...(trpgResume?TRPG_RESUME_RESULT:powershellEffect?{observed_effect:"detached_all_gate_completed",shell_exit_code_observed:false}
        :(workstreamStale||workstreamCommitted)?{transaction_id:input.transaction_id}:{observed_commit:input.observed_commit})};
    const key="resolution:"+started.operation_id;
    const fingerprint=sha256Text(canonicalJson(input));
    if(Array.from(canonicalJson(input)).length>((evidenceBound||isolation)?32*1024:2048))throw new Error("RESOLUTION_RECORD_LIMIT");
    let admission=verification.events.find(e=>e.reconciliation_key===key&&e.stage==="operation_started");
    if(!admission)try {
      admission=await append({operation_id:operationIdGenerator(),stage:"operation_started",
        operation_type:"pi_terminal_resolution",tool_name:scopedTestRejection?SCOPED_TEST_REJECTION_TOOL:trpgResume?TRPG_RESUME_TOOL:integrationPreflight?"pi.journal.resolve_integration_preflight":isolation?ISOLATION_RESOLUTION_TOOL:powershellEffect?"pi.journal.resolve_powershell_effect":completedChild?"pi.journal.resolve_completed_child_create"
          :completedPowershell?"pi.journal.resolve_completed_powershell"
            :completedGit?"pi.journal.resolve_completed_git_commit"
              :workstreamCommitted?"pi.journal.resolve_workstream_committed"
              :workstreamMetadata?"pi.journal.resolve_workstream_metadata_limit":workstreamStale?"pi.journal.resolve_workstream_stale":"pi.journal.resolve_no_child_create",
        workspace_id:started.workspace_id,workstream_id:started.workstream_id,parent_operation_id:started.operation_id,
        reconciliation_key:key,request_fingerprint_sha256:fingerprint,result:{resolution_record:canonicalJson(input)}}, {beforeAppend:trpgResume?checkTrpgResume:(integrationPreflight||interruptedLauncher||scopedTestRejection)?checkRecoveryEvidence:powershellEffect?checkShell:checkIsolation});
      if(isolation)await isolationResolutionPublicationHook?.("after_admission");
      if(powershellEffect)await powershellResolutionPublicationHook?.("after_admission");
    }catch(error){if(error.code!=="RECONCILIATION_EXISTING_OPERATION")throw error;
      verification=await verify();admission=verification.events.find(e=>e.operation_id===error.operation_id&&e.stage==="operation_started");}
    if(admission.request_fingerprint_sha256!==fingerprint)throw new Error("RESOLUTION_DECISION_CONFLICT");
    verification=await verify();
    const done=resolvedTerminals(verification.events).get(started.operation_id);
    if(done)return {reconciled:true,event:done};
    validateResolution(verification.events,input);
    await checkIsolation(verification);
    if(completedGit)await inspectCompletedGitCommit(started,terminal,input);
    if(workstreamStale || workstreamCommitted || powershellEffect || integrationPreflight || interruptedLauncher || scopedTestRejection) {
      if(isProcessRunning(started.diagnostic.owner_pid) || isProcessRunning(terminal.diagnostic.owner_pid)
        || [...verification.active_operations,...verification.dangling_operations].some(id => {
          const event=verification.events.find(e=>e.operation_id===id&&e.stage==="operation_started");
          return event?.operation_type!=="pi_terminal_resolution" || event.parent_operation_id!==started.operation_id
            || event.result?.resolution_record!==canonicalJson(input);
        })) throw new Error("RESOLUTION_OWNER_STILL_ACTIVE");
      if(integrationPreflight||interruptedLauncher||scopedTestRejection)await checkRecoveryEvidence(verification);
      else if(powershellEffect) await inspectShell();
      else if(workstreamCommitted) await inspectWorkstreamCommittedResolution(resolutionEvidenceRoot,started,terminal,input,verification.events);
      else await (workstreamMetadata?inspectWorkstreamMetadataLimitResolution:inspectWorkstreamStaleResolution)(resolutionEvidenceRoot,started,terminal,input);
    }
    let event;
    try{event=await complete(admission.operation_id,{reconciles_event_id:terminal.journal_event_id,
      result:{outcome:(completedChild||completedPowershell||completedGit||workstreamCommitted||powershellEffect||isolation&&input.observation.classification==='completed')?"intended_effect_observed":"no_effect_observed",reconciliation_required:false,resolution_record:canonicalJson(input),
        ...(trpgResume?TRPG_RESUME_RESULT:{}),
        ...(isolation&&input.observation.classification==='completed'?input.observation.witness.binding:{}),
        ...(powershellEffect?{observed_effect:"detached_all_gate_completed",shell_exit_code_observed:false}:{})},
      ...(trpgResume?{beforeAppend:checkTrpgResume}:(integrationPreflight||interruptedLauncher||scopedTestRejection)?{beforeAppend:checkRecoveryEvidence}:isolation?{beforeAppend:checkIsolation}:powershellEffect?{beforeAppend:checkShell}:{}),
      ...(completedGit?{links:[{relation:"committed_by",commit:input.observed_commit}]}:{})});}
    catch(error){verification=await verify();event=resolvedTerminals(verification.events).get(started.operation_id);if(!event)throw error;}
    if(isolation)await isolationResolutionPublicationHook?.("after_completed");
    if(powershellEffect)await powershellResolutionPublicationHook?.("after_completed");
    await verify();return {reconciled:false,event};
  }

  const resolveScopedTestRejectionMutation=input=>resolveTerminalMutation(input,SCOPED_TEST_REJECTION_KIND);
  const inspectScopedTestRejectionMutation=input=>resolveTerminalMutation(input,SCOPED_TEST_REJECTION_KIND,{dryRun:true});
  const resolveIntegrationPreflightMutation=input=>resolveTerminalMutation(input,INTEGRATION_PREFLIGHT_RESOLUTION);
  const inspectIntegrationPreflightMutation=input=>resolveTerminalMutation(input,INTEGRATION_PREFLIGHT_RESOLUTION,{dryRun:true});
  const resolveNoChildMutation=input=>resolveTerminalMutation(input);
  const resolveCompletedChildMutation=input=>resolveTerminalMutation(input,"completed_child_create");
  const resolveCompletedPowershellMutation=input=>resolveTerminalMutation(input,"completed_powershell_observation");
  const inspectCompletedPowershellMutation=input=>resolveTerminalMutation(input,"completed_powershell_observation",{dryRun:true});
  const resolveCompletedGitCommitMutation=input=>resolveTerminalMutation(input,"completed_git_commit");
  const inspectCompletedGitCommitMutation=input=>resolveTerminalMutation(input,"completed_git_commit",{dryRun:true});
  const resolveWorkstreamStaleMutation=input=>resolveTerminalMutation(input,WORKSTREAM_STALE_RESOLUTION);
  const inspectWorkstreamStaleMutation=input=>resolveTerminalMutation(input,WORKSTREAM_STALE_RESOLUTION,{dryRun:true});
  const resolveWorkstreamMetadataLimitMutation=input=>resolveTerminalMutation(input,WORKSTREAM_METADATA_LIMIT_RESOLUTION);
  const inspectWorkstreamMetadataLimitMutation=input=>resolveTerminalMutation(input,WORKSTREAM_METADATA_LIMIT_RESOLUTION,{dryRun:true});
  const resolveWorkstreamCommittedMutation=input=>resolveTerminalMutation(input,WORKSTREAM_COMMITTED_RESOLUTION);
  const inspectWorkstreamCommittedMutation=input=>resolveTerminalMutation(input,WORKSTREAM_COMMITTED_RESOLUTION,{dryRun:true});

  // Recover only an exact unpublished resolver event. Never delete a tail,
  // change its payload, reinterpret a foreign event or infer a tool outcome.
  async function recoverIsolationResolutionTail(proof,lease){
    const {eventsPath}=await ensureStorageRoot(storageRoot);
    const handle=await acquireJournalLock(lockPath,{timeoutMs:lockAcquireTimeoutMs});
    try{
      const head=await readHead(headPath),files=await listEventFiles(eventsPath);
      if(files.length!==head.latest_sequence+1)throw new Error('UNSAFE_ISOLATION_PUBLICATION_TAIL');
      const last=parseEvent(await eventReader(path.join(eventsPath,files.at(-1)),'utf8'));
      const physicalHead={schema_version:DEV_JOURNAL_SCHEMA_VERSION,latest_sequence:last.sequence,latest_event_id:last.journal_event_id,latest_event_hash:last.event_hash};
      const snapshot=await verifySnapshotExtension({eventsPath,base:{head:emptyHead(),files:[],events:[],versions:[]},snapshot:{head:physicalHead,files}});
      const prefix=snapshot.events.slice(0,head.latest_sequence),prefixLast=prefix.at(-1);
      if(head.latest_event_hash!==(prefixLast?.event_hash??null)||head.latest_event_id!==(prefixLast?.journal_event_id??null)
        ||last.operation_type!=='pi_terminal_resolution'||last.tool_name!==ISOLATION_RESOLUTION_TOOL
        ||last.result?.resolution_record!==canonicalJson(proof)||last.parent_operation_id!==proof.operation_id
        ||last.diagnostic.hostname!==os.hostname()||isProcessRunning(last.diagnostic.owner_pid)
        ||!['operation_started','operation_completed'].includes(last.stage))throw new Error('UNSAFE_ISOLATION_PUBLICATION_TAIL');
      const {started,terminal}=validateIsolationResolution(snapshot.events,proof);assertIsolationOwnerDead(started,terminal);
      if(await lease.assertExclusive()!==true)throw new Error('HOST_RECOVERY_AUTHORITY_REQUIRED');
      const classified=classifyVerifiedSnapshot({head,events:prefix});
      if([...classified.active_operations,...classified.dangling_operations].some(id=>{
        const e=prefix.find(e=>e.operation_id===id&&e.stage==='operation_started');
        return e?.tool_name!==ISOLATION_RESOLUTION_TOOL||e.result?.resolution_record!==canonicalJson(proof)
          ||e.diagnostic.hostname!==os.hostname()||isProcessRunning(e.diagnostic.owner_pid);
      }))throw new Error('ISOLATION_COMPETING_OPERATION');
      const observed=await inspectIsolationEvidence(resolutionEvidenceRoot,snapshot.events,proof);
      if(observed.observation_sha256!==proof.observation_sha256)throw new Error('ISOLATION_PHYSICAL_STATE_CHANGED');
      classifyVerifiedSnapshot({head:physicalHead,events:snapshot.events});
      await verifySnapshotExtension({eventsPath,base:snapshot,snapshot:{head:physicalHead,files}});
      if(await lease.assertExclusive()!==true)throw new Error('HOST_RECOVERY_AUTHORITY_REQUIRED');
      await atomicWriteJson(headPath,physicalHead);verifiedSnapshot=null;
    }finally{await releaseJournalLock(handle,lockPath);}
  }

  async function inspectWorkspaceIsolationMutation(input){
    const verified=await verify();
    return inspectIsolationEvidence(resolutionEvidenceRoot,verified.events,input);
  }
  async function resolveWorkspaceIsolationMutation(input){
    const fields=['resolution_kind','operation_id','expected_terminal_hash','request_fingerprint_sha256','original_request',
      'decision_owner','decision_id','reason','observation','observation_sha256'];
    if(!isObject(input)||Object.keys(input).sort().join(',')!==fields.sort().join(','))throw new Error('INVALID_ISOLATION_RESOLUTION_INPUT');
    input=JSON.parse(canonicalJson(input));
    const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
    freeze(input);
    if(typeof isolationRecoveryAuthority!=='function')throw new Error('HOST_RECOVERY_AUTHORITY_REQUIRED');
    return isolationRecoveryAuthority(input,async lease=>{
      if(!lease||typeof lease.assertExclusive!=='function'||await lease.assertExclusive()!==true)throw new Error('HOST_RECOVERY_AUTHORITY_REQUIRED');
      const proof=freeze(JSON.parse(canonicalJson({...input,authority_receipt:lease.authorityReceipt})));
      try{await verify();}catch(error){
        if(isTransientJournalVerificationError(error))throw error;
        await recoverIsolationResolutionTail(proof,lease);
      }
      return resolveTerminalMutation(proof,ISOLATION_RESOLUTION,{isolationLease:lease});
    });
  }
  async function resolvePowershellEffectMutation(input){
    const fields=["resolution_kind","operation_id","expected_terminal_hash","request_fingerprint_sha256","decision_owner","decision_id","reason",
      "parent_operation_id","parent_terminal_hash","child_operation_id","child_terminal_hash","pi_claim_event_hash","test_started_event_hash","test_terminal_event_hash","profile_id"];
    if(!isObject(input)||Object.keys(input).sort().join(',')!==fields.sort().join(',')||input.resolution_kind!==POWERSHELL_EFFECT_RESOLUTION)throw Error('INVALID_TERMINAL_RESOLUTION');
    input=JSON.parse(canonicalJson(input));
    const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};freeze(input);
    try{await verify();}catch(error){if(isTransientJournalVerificationError(error))throw error;
      await recoverTerminalResolutionTail([input],{tool:"pi.journal.resolve_powershell_effect",assertEvidence:async(snapshot,events)=>{
        assertPowershellResolutionQuiescent(snapshot,input);await inspectPowershellTarget(events,input);
      }});}
    return resolveTerminalMutation(input,POWERSHELL_EFFECT_RESOLUTION);
  }
  const inspectPowershellEffectMutation=input=>resolveTerminalMutation(input,POWERSHELL_EFFECT_RESOLUTION,{dryRun:true});

  async function reconcileTrpgResume({ apply = false } = {}) {
    const proofs = trpgResumeProofs();
    if (!apply) {
      const snapshot = await verify();
      const resolved = resolvedTerminals(snapshot.events);
      for (const proof of proofs) {
        if (!resolved.has(proof.operation_id)) await assertTrpgResumeEvidence(snapshot, proof, { requireChildReceipt: false });
      }
      return { observations: proofs.map(proof => ({ operation_id: proof.operation_id,
        resolution_event_id: resolved.get(proof.operation_id)?.journal_event_id ?? null })), status: statusFromVerification(snapshot) };
    }
    try { await verify(); }
    catch (error) {
      if (isTransientJournalVerificationError(error)) throw error;
      await recoverTerminalResolutionTail(proofs,{tool:TRPG_RESUME_TOOL,
        assertEvidence:(snapshot,events,proof)=>assertTrpgResumeEvidence(snapshot,proof)});
    }
    const observations = [];
    for (const proof of proofs) {
      const result = await resolveTerminalMutation(proof, TRPG_RESUME_KIND);
      observations.push({ operation_id: proof.operation_id, resolution_event_id: result.event?.journal_event_id ?? null });
    }
    return { observations, status: await status() };
  }

  async function markDegraded(reason = "terminal_journal_append_failed", operationId) {
    const details = redactProcessOutput(String(reason)).slice(0, 512);
    if (typeof operationId === "string" && operationIdPattern.test(operationId)) {
      try {
        const first = await getOperation({ operation_id: operationId });
        if (first.terminal) return;
        if (first.operation_id) {
          try {
            await fail(operationId, { result: { outcome: "ambiguous_effect", reconciliation_required: true,
              failure_code: "TERMINAL_PUBLICATION_FAILED", reason: details } });
            return;
          } catch {
            // Another writer may have published the terminal before our failed append.
            if ((await getOperation({ operation_id: operationId })).terminal) return;
          }
        }
      } catch { /* Shared integrity or availability is unconfirmed. */ }
    }
    explicitDegraded = true;
    runtimeHealth = "degraded";
    reconciliationRequired = true;
    lastHealthError = details;
  }

  function statusFromVerification(verification) {
    const recoveryAttempts = verification.dangling_operations.length ? recoveryAttemptsFrom(verification) : new Map();
    const isolated = verification.isolated_operations.slice(0, DEV_JOURNAL_MAX_QUERY_RESULTS).map(incident => {
      const attempt = recoveryAttempts.get(incident.operation_id);
      if (incident.code !== "DANGLING_OPERATION") return { ...incident, recovery: { state: "operator_review" } };
      if (recoveringOperations.has(incident.operation_id) || attempt && verification.active_operations.includes(attempt.id)) return {
        ...incident, recovery: { state: "recovering", attempt: attempt?.count ?? null },
      };
      if (!attempt) return incident;
      const exhausted = attempt.count >= recoveryAttemptLimit;
      return { ...incident, recovery: { state: exhausted ? "operator_review" : "scheduled", attempt: attempt.count,
        retry_after_ms: exhausted ? null : attempt.due, last_error_code: attempt.code ?? null } };
    });
    return {
      schema_version: DEV_JOURNAL_SCHEMA_VERSION,
      health: runtimeHealth,
      chain_verified: runtimeHealth !== "corrupt",
      writes_available: !explicitDegraded && runtimeHealth !== "corrupt",
      latest_sequence: verification.head.latest_sequence,
      latest_event_id: verification.head.latest_event_id,
      latest_event_hash: verification.head.latest_event_hash,
      dangling_operation_count: verification.dangling_operations.length,
      dangling_operations: verification.dangling_operations.slice(0, DEV_JOURNAL_MAX_QUERY_RESULTS),
      active_operation_count: verification.active_operations.length,
      active_operations: verification.active_operations.slice(0, DEV_JOURNAL_MAX_QUERY_RESULTS),
      ambiguous_terminal_count: verification.ambiguous_terminal_count,
      ambiguous_terminal_operations: verification.ambiguous_terminal_operations,
      isolated_operation_count: verification.isolated_operations.length,
      isolated_operations: isolated,
      reconciliation_required: reconciliationRequired,
      last_health_error: lastHealthError,
      storage: "server_owned_per_event_files",
    };
  }

  async function initialize() {
    try {
      if (backgroundRecovery) {
        const verification = await verify();
        scheduleRecovery(verification);
        return statusFromVerification(verification);
      }
      return statusFromVerification(await reconcileDangling());
    } catch {
      // Preserve read-only diagnosis and mutation gates on recovery failure.
      return status();
    }
  }

  async function status() {
    try {
      // Verify against the authoritative physical snapshot, then detach only
      // the bounded public projection rather than cloning all historical events.
      return structuredClone(statusFromVerification(await verifyShared()));
    } catch (error) {
      if (isTransientJournalVerificationError(error) && runtimeHealth !== "corrupt") {
        return {
          schema_version: DEV_JOURNAL_SCHEMA_VERSION,
          health: runtimeHealth === "degraded" ? "degraded" : "recovering",
          chain_verified: false,
          writes_available: false,
          latest_sequence: null,
          latest_event_id: null,
          latest_event_hash: null,
          dangling_operation_count: null,
          dangling_operations: [],
          active_operation_count: null,
          active_operations: [],
          ambiguous_terminal_count: null,
          ambiguous_terminal_operations: [],
          reconciliation_required: reconciliationRequired,
          last_health_error: `${error.code}: ${error.message}`,
          storage: "server_owned_per_event_files",
        };
      }
      return {
        schema_version: DEV_JOURNAL_SCHEMA_VERSION,
        health: "corrupt",
        chain_verified: false,
        writes_available: false,
        latest_sequence: null,
        latest_event_id: null,
        latest_event_hash: null,
        dangling_operation_count: null,
        dangling_operations: [],
        active_operation_count: null,
        active_operations: [],
        ambiguous_terminal_count: null,
        ambiguous_terminal_operations: [],
        reconciliation_required: true,
        last_health_error: lastHealthError,
        storage: "server_owned_per_event_files",
      };
    }
  }

// A refused dispatch has no test child. The only accepted proof is the
// exact scoped failed parent with a consumed launch capability.
function verifiedUndispatchedTest(events,started,terminal){
  const r=terminal?.result;
  if(!started.project_scope||started.tool_name!=="dev_run_tests"||started.operation_type!=="mcp_mutation"
    ||terminal?.stage!=="operation_failed"||terminal.operation_id!==started.operation_id
    ||terminal.tool_name!==started.tool_name||terminal.operation_type!==started.operation_type
    ||terminal.workspace_id!==started.workspace_id||terminal.workstream_id!==started.workstream_id
    ||!terminal.project_scope||canonicalJson(started.project_scope)!==canonicalJson(terminal.project_scope)
    ||events.some(e=>e.parent_operation_id===started.operation_id)
    ||!["mcp_multi_project_core","mcp_multi_project_git"].includes(r?.suite)
    ||typeof r.input_manifest_sha256!=="string"||!sha256Pattern.test(r.input_manifest_sha256)
    ||started.request_fingerprint_sha256!==fingerprintMcpMutationRequest(started.tool_name,
      {suite:r.suite,workspace_id:started.workspace_id}))return null;
  const proof={outcome:"failed_no_effect",verification_aborted:"GRANT_LOST",passed:false,suite:r.suite,
    input_manifest_sha256:r.input_manifest_sha256,launch_prevented:true,cleanup_pending:false,
    workspace_writes:false,reconciliation_required:false};
  if(canonicalJson(r)!==canonicalJson(proof))return null;
  return {...proof,parent_operation_id:started.operation_id,parent_started_hash:started.event_hash,
    parent_terminal_hash:terminal.event_hash};
}

// Pure projection from the caller's freshly VERIFIED immutable Journal snapshot.
// A full test response may exceed Pi's bounded receipt or be lost in transport.
// Only the exact completed MCP parent and one bound complete test child can
// supply result facts; no test is dispatched, exit code inferred or event edited.
function verifiedMcpTestResult(events,started,terminal) {
  const aborted=started.project_scope&&terminal?.result?.outcome==="verification_aborted";
  if(started.operation_type!=='mcp_mutation'||started.tool_name!=='dev_run_tests'
    ||terminal?.stage!=='operation_completed'||(!aborted&&terminal.result?.outcome!=='intended_effect_observed'))return null;
  const children=events.filter(e=>e.parent_operation_id===started.operation_id&&e.stage==='operation_started');
  if(children.length!==1)return null;
  const child=children[0],own=events.filter(e=>e.operation_id===child.operation_id),done=own.find(e=>e.stage!=='operation_started');
  if(own.length!==2||child.operation_type!=='test_evidence'||child.tool_name!=='dev_run_tests'
    ||done?.stage!=='operation_completed'||done.operation_type!==child.operation_type||done.tool_name!==child.tool_name
    ||![child,done].every(e=>e.workspace_id===started.workspace_id&&e.workstream_id===started.workstream_id)
    ||!(started.sequence<child.sequence&&child.sequence<done.sequence&&done.sequence<terminal.sequence))return null;
  const a=child.result,r=done.result;
  if(aborted){
    const proof=terminal.result,prevented=r?.launch_prevented===true;
    if(proof.verification_aborted!=="GRANT_LOST"||proof.passed!==false||proof.child_terminal_hash!==done.event_hash
      ||proof.child_operation_id!==child.operation_id||done.parent_operation_id!==started.operation_id
      ||![child,done,terminal].every(e=>e.project_scope&&canonicalJson(e.project_scope)===canonicalJson(started.project_scope))
      ||!["mcp_multi_project_core","mcp_multi_project_git"].includes(a?.suite)||r?.suite!==a.suite
      ||!gitSha1Pattern.test(a.head??"")||a.head!==r.head||!sha256Pattern.test(a.workspace_snapshot_id??"")
      ||a.workspace_snapshot_id!==r.workspace_snapshot_id||!sha256Pattern.test(r.input_manifest_sha256??"")
      ||r.cleanup_pending!==false||r.workspace_writes!==false
      ||(prevented?r.job_terminated!==undefined||r.verification_aborted!=="GRANT_LOST":r.job_terminated!==true)
      ||(r.verification_aborted==="GRANT_LOST"?r.passed!==false:
        !sha256Pattern.test(r.verification_manifest_sha256??"")||r.isolation_mode!=="appcontainer")
      ||started.request_fingerprint_sha256!==fingerprintMcpMutationRequest("dev_run_tests",{suite:a.suite,workspace_id:started.workspace_id}))return null;
    return {suite:a.suite,head:r.head,workspace_snapshot_id:r.workspace_snapshot_id,
      verification_aborted:"GRANT_LOST",passed:false,launch_prevented:prevented,
      ...(prevented?{}:{job_terminated:true}),cleanup_pending:false,workspace_writes:false,
      input_manifest_sha256:r.input_manifest_sha256,test_operation_id:child.operation_id,
      test_started_event_hash:child.event_hash,test_terminal_event_hash:done.event_hash,
      parent_operation_id:started.operation_id,parent_terminal_hash:terminal.event_hash};
  }
  if(typeof a?.suite!=='string'||!a.suite||a.suite.length>64||r?.suite!==a.suite
    ||!/^[a-f0-9]{40}$/.test(a.head??'')||r.head!==a.head
    ||!/^[a-f0-9]{64}$/.test(a.workspace_snapshot_id??'')||r.workspace_snapshot_id!==a.workspace_snapshot_id
    ||!/^[a-f0-9]{64}$/.test(r.verification_manifest_sha256??'')
    ||!['passed','failed'].includes(r.verification_manifest_gate_result)
    ||typeof r.passed!=='boolean'||typeof r.execution_ok!=='boolean'||typeof r.timed_out!=='boolean'
    ||(r.passed&&r.execution_ok&&!r.timed_out)!==(r.verification_manifest_gate_result==='passed'))return null;
  const fingerprints=[fingerprintMcpMutationRequest('dev_run_tests',{suite:a.suite,workspace_id:started.workspace_id})];
  if(started.workspace_id==='dev_workspace_shared_repository_v1')fingerprints.push(fingerprintMcpMutationRequest('dev_run_tests',{suite:a.suite}));
  if(!fingerprints.includes(started.request_fingerprint_sha256))return null;
  let isolation;
  if(started.project_scope){
    const git=a.suite==="mcp_multi_project_git";
    if((!git&&a.suite!=="mcp_multi_project_core")
      ||![child,done,terminal].every(e=>e.project_scope&&canonicalJson(e.project_scope)===canonicalJson(started.project_scope))
      ||done.parent_operation_id!==started.operation_id||r.verification_route!=="fixed_appcontainer"
      ||r.isolation_mode!=="appcontainer"||r.workspace_writes!==false||r.cleanup_pending!==false
      ||r.job_terminated!==true||typeof r.post_snapshot_verified!=="boolean"||typeof r.stdout_truncated!=="boolean"||typeof r.stderr_truncated!=="boolean"
      ||!sha256Pattern.test(r.input_manifest_sha256??"")||r.input_file_count!==(git?57:64)
      ||r.runner_mode!==(git?"fixed-multi-project-git":"fixed-multi-project-core")
      ||r.execution_mode!==(git?"fixed_node_git":"fixed_node")||r.toolchain!==(git?"node+reviewed_git":"node")
      ||(git?(!sha256Pattern.test(r.git_toolchain_manifest_sha256??"")
        ||r.approved_git_toolchain_manifest_sha256!==r.git_toolchain_manifest_sha256)
        :(r.git_toolchain_manifest_sha256!==undefined||r.approved_git_toolchain_manifest_sha256!==undefined))
      ||!Number.isSafeInteger(r.duration_ms)||r.duration_ms<0
      ||(r.execution_ok?(!Number.isSafeInteger(r.exit_code)||r.timed_out):r.exit_code!==null)
      ||r.passed!==(r.execution_ok&&r.exit_code===0&&r.post_snapshot_verified&&!r.stdout_truncated&&!r.stderr_truncated))return null;
    isolation={verification_route:r.verification_route,runner_mode:r.runner_mode,input_file_count:r.input_file_count,
      input_manifest_sha256:r.input_manifest_sha256,exit_code:r.exit_code,duration_ms:r.duration_ms,
      post_snapshot_verified:r.post_snapshot_verified,stdout_truncated:r.stdout_truncated,stderr_truncated:r.stderr_truncated,
      ...(git?{git_toolchain_manifest_sha256:r.git_toolchain_manifest_sha256}:{})};
  }
  return {...isolation,suite:r.suite,passed:r.passed,execution_ok:r.execution_ok,timed_out:r.timed_out,
    head:r.head,workspace_snapshot_id:r.workspace_snapshot_id,
    verification_manifest_sha256:r.verification_manifest_sha256,
    verification_manifest_gate_result:r.verification_manifest_gate_result,
    test_operation_id:child.operation_id,test_started_event_id:child.journal_event_id,
    test_started_event_hash:child.event_hash,test_terminal_event_id:done.journal_event_id,
    test_terminal_event_hash:done.event_hash};
}

  async function getOperation(input = {}) {
    const allowed = new Set(["operation_id", "reconciliation_key", "request_fingerprint_sha256"]);
    if (!isObject(input) || Object.keys(input).some((key) => !allowed.has(key))) throw new Error("Unsupported operation lookup fields.");
    const key = normalizeMcpReconciliationKey(input.reconciliation_key);
    if (Boolean(key) === Boolean(input.operation_id)) throw new Error("Supply exactly one operation_id or reconciliation_key.");
    if (input.operation_id && !operationIdPattern.test(input.operation_id)) throw new Error("operation_id must be a server-issued operation ID.");
    if (input.request_fingerprint_sha256 !== undefined && !sha256Pattern.test(input.request_fingerprint_sha256)) throw new Error("Invalid request fingerprint.");
    const verification = await verify();
    const started = verification.events.find((event) => event.stage === "operation_started"
      && (key ? event.reconciliation_key === key : event.operation_id === input.operation_id));
    if (!started) {
      if (!key) throw new Error("Unknown operation: " + input.operation_id);
      // This is an observation, never an admission: begin() must still acquire the lock.
      return { reconciliation_key: key, operation_id: null, reconciliation_state: "not_admitted",
        safe_to_reinitiate: true, reinitiate_requires_same_key: true, automatic_replay_allowed: false };
    }
    if (input.request_fingerprint_sha256 && started.request_fingerprint_sha256 !== input.request_fingerprint_sha256) {
      const error = new Error("RECONCILIATION_KEY_CONFLICT");
      error.code = "RECONCILIATION_KEY_CONFLICT";
      throw error;
    }
    const events = verification.events.filter((event) => event.operation_id === started.operation_id);
    const terminal = events.find((event) => terminalStageSet.has(event.stage));
    const resolution = resolvedTerminals(verification.events).get(started.operation_id);
    const observedTerminal = resolution ?? terminal;
    const ambiguous = !resolution && (terminal?.result?.outcome === "ambiguous_effect" || terminal?.result?.reconciliation_required === true || isUnprovenPowerShellRecovery(terminal));
    const noEffect = ["failed_no_effect", "no_effect_observed"].includes(observedTerminal?.result?.outcome);
    const observedFailedRefresh = resolution?.result?.observed_effect === reviewedPiWorkerRefreshResult.observed_effect;
    const intended = !observedFailedRefresh && (terminal?.stage === "operation_completed"
      || ["intended_effect_observed", "failed_intended_effect_observed"].includes(observedTerminal?.result?.outcome));
    const state = ambiguous ? "recovery_required" : observedFailedRefresh ? "failed_observed" : noEffect ? "no_effect" : intended ? "completed"
      : terminal ? "recovery_required" : verification.active_operations.includes(started.operation_id) ? "active" : "dangling";
    const childResult = resolution ? null : state === "completed" ? verifiedMcpTestResult(verification.events, started, terminal)
      : state === "no_effect" ? (started.project_scope&&started.tool_name==="dev_run_tests"
        ?verifiedUndispatchedTest(verification.events,started,terminal)
        :verifiedAppContainerFailureResult(verification.events, started, terminal)) : null;
    const originalResult = started.project_scope && started.tool_name === "dev_run_tests" ? childResult
      : childResult ? {...observedTerminal.result,...childResult} : observedTerminal?.result ?? null;
    return {
      operation_id: started.operation_id, operation_type: started.operation_type, tool_name: started.tool_name,
      workstream_id: started.workstream_id, workspace_id: started.workspace_id,
      reconciliation_key: started.reconciliation_key ?? null,
      request_fingerprint_sha256: started.request_fingerprint_sha256 ?? null,
      terminal: Boolean(terminal), outcome: terminal?.stage ?? "dangling",
      reconciliation_state: resolution?.tool_name === TRPG_RESUME_TOOL ? "partial_effect_observed"
        : resolution?.tool_name === restartResolutionTool ? "failed_observed" : state, recovered: terminal?.stage === "operation_recovered",
      safe_to_reinitiate: resolution?.tool_name !== restartResolutionTool && noEffect && !ambiguous, reinitiate_requires_new_key: resolution?.tool_name !== restartResolutionTool && noEffect && !ambiguous,
      automatic_replay_allowed: false, original_result: originalResult,
      resolution_event_id: resolution?.journal_event_id ?? null, events,
    };
  }

  async function executeReconciled(context, callback) {
    return runWithMcpOperationReconciliationContext(context, async () => {
      // Fast lookup permits successful reconciliation even when another operation degraded the journal.
      const existing = await getOperation({
        reconciliation_key: context.reconciliation_key,
        request_fingerprint_sha256: context.request_fingerprint_sha256,
      });
      if (existing.operation_id) return { reconciled: true, operation: existing };
      let admission;
      try {
        const scope = typeof context.resolve_workspace_scope === "function" ? await context.resolve_workspace_scope() : {};
        admission = await begin({ operation_type: "mcp_mutation", tool_name: context.tool_name,
          workspace_id: scope.workspace_id, workstream_id: scope.workstream_id,
          targets: context.admission_details?.targets, result: context.admission_details?.result });
      } catch (error) {
        if (error.code !== "RECONCILIATION_EXISTING_OPERATION") throw error;
        return { reconciled: true, operation: await getOperation({ operation_id: error.operation_id }) };
      }
      let value;
      const shell = isPowerShellOperation({tool_name: context.tool_name, operation_type: "mcp_mutation"});
      const childStarts = events => events.filter(event => event.parent_operation_id === admission.operation_id
        && event.stage === "operation_started");
      const witnessedNoEffectChild = (events, children) => {
        if (children.length !== 1) return false;
        const [child] = children;
        const terminal = events.find(event => event.operation_id === child.operation_id && event.stage === "operation_completed");
        if (!terminal || terminal.result.command_sha256 !== child.result?.command_sha256) return false;
        if (child.tool_name === "powershell_admin_run") return scopedAdminChildOutcome(child, terminal) === "failed_no_effect";
        return completedAppContainerChild(child, terminal);
      };
      const dispatchEvidenceChanged = new Error("POWERSHELL_DISPATCH_EVIDENCE_CHANGED");
      const recordFailure = async (noEffect, childWitness = false) => {
        try {
          return await fail(admission.operation_id, {
            result: { outcome: noEffect ? "failed_no_effect" : "ambiguous_effect", reconciliation_required: !noEffect },
            beforeAppend: shell && noEffect ? snapshot => {
              const children = childStarts(snapshot.events);
              if (childWitness ? !witnessedNoEffectChild(snapshot.events, children) : children.length !== 0) throw dispatchEvidenceChanged;
            } : undefined,
          });
        } catch (error) {
          if (error !== dispatchEvidenceChanged) throw error;
          return fail(admission.operation_id, {
            result: { outcome: "ambiguous_effect", reconciliation_required: true },
          });
        }
      };
      const checkpointFailure = context.tool_name === "dev_workspace_create_checkpoint";
      // The adapter consumes only a freshly verified server-side snapshot.
      const recordCheckpointFailureHere = async (verification, errorOrResult) => {
        const { recordCheckpointFailure } = await import("./nexa-checkpoint-failure-adapter.mjs");
        return recordCheckpointFailure({events:verification.events, parentOperationId:admission.operation_id,
          fail, isolationRejected:isJournalIsolationFailure(errorOrResult)});
      };
      try {
        value = await callback();
      } catch (error) {
        const barrier=readIsolationBeforeDispatchProof(error);
        if(barrier){
          const child=await begin({operation_type:'workspace_isolation_dispatch_barrier',tool_name:'mcp.isolation.before_dispatch',
            result:{pre_dispatch_record:canonicalJson(barrier)}});
          await complete(child.operation_id,{result:{pre_dispatch_record:canonicalJson(barrier),outcome:'no_effect_observed'}});
        }
        const verification = await verify();
        if (shell) {
          await recordFailure((isPowerShellPreDispatchFailure(error, admission) || isJournalIsolationFailure(error))
            && !childStarts(verification.events).length);
          throw error;
        }
        if (checkpointFailure) {
          await recordCheckpointFailureHere(verification, error);
          throw error;
        }
        const beforeChild = ["dev_create_file", "dev_apply_patch"].includes(context.tool_name) && !verification.events.some(event =>
          event.parent_operation_id === admission.operation_id && event.stage === "operation_started");
        const registryPrewrite = isWorkstreamPrewriteFailure(error, {tool_name: context.tool_name, operation_id: admission.operation_id})
          && !verification.events.some(event => event.parent_operation_id === admission.operation_id && event.stage === "operation_started");
        const noEffect = beforeChild || registryPrewrite || !!barrier
          || (isJournalIsolationFailure(error) && !childStarts(verification.events).length);
        await recordFailure(noEffect);
        throw error;
      }
      let payload;
      try { payload = JSON.parse(value?.content?.[0]?.text ?? "{}"); } catch { payload = {}; }
      const completedCommandObservation=shell
        && payload?.execution_ok===true&&payload?.timed_out===false&&Number.isSafeInteger(payload?.exit_code)
        && (payload.isolation_mode !== "appcontainer" || payload.ok === true);
      if (value?.isError === true || (!completedCommandObservation && (payload?.ok === false || payload?.execution_ok === false))) {
        const verification = await verify();
        const children = childStarts(verification.events);
        if (checkpointFailure) {
          await recordCheckpointFailureHere(verification, value);
        } else {
        const childWitness = shell && witnessedNoEffectChild(verification.events, children);
        const isolationRejected = children.length === 0 && isJournalIsolationFailure(value);
        const noEffect = isolationRejected || (shell ? childWitness || children.length === 0 && isPowerShellPreDispatchFailure(value, admission)
          : (children.length === 0 && ["dev_create_file", "dev_apply_patch"].includes(context.tool_name))
          || (children.length === 0 && isWorkstreamPrewriteFailure(value, {tool_name: context.tool_name, operation_id: admission.operation_id}))
          || children.length > 0 && children.every((child) => verification.events.some((event) =>
          event.operation_id === child.operation_id && terminalStageSet.has(event.stage)
          && ["failed_no_effect", "no_effect_observed"].includes(event.result?.outcome))));
        await recordFailure(noEffect, childWitness);
        }
      } else {
        const verification = await verify();
        const children = verification.events.filter((event) => event.parent_operation_id === admission.operation_id
          && event.stage === "operation_started");
        const uncertain = children.some((child) => {
          const terminal = verification.events.find((event) => event.operation_id === child.operation_id
            && terminalStageSet.has(event.stage));
          return !terminal || terminal.result?.reconciliation_required === true || terminal.result?.outcome === "ambiguous_effect";
        });
        // A failed/no-effect child must not be converted to a successful
        // outer checkpoint receipt merely because the callback returned JSON.
        const checkpointSuccess = !checkpointFailure || (children.length === 1 &&
          children[0].operation_type === "checkpoint_create" &&
          children[0].tool_name === context.tool_name &&
          checkpointIdPattern.test(payload.checkpoint_id ?? "") &&
          children[0].result?.checkpoint_id === payload.checkpoint_id &&
          verification.events.some(event => event.operation_id === children[0].operation_id &&
            event.stage === "operation_completed" &&
            event.result?.checkpoint_id === payload.checkpoint_id &&
            event.result?.registry_reconciliation_required !== true &&
            event.links?.some(link => link.relation === "produced" && link.checkpoint_id === payload.checkpoint_id)));
        if (uncertain || !checkpointSuccess) {
          await fail(admission.operation_id, { result: { outcome: "ambiguous_effect", reconciliation_required: true } });
          throw new Error("RECONCILIATION_RECOVERY_REQUIRED");
        }
        const lifecycle=["dev_workspace_begin_workstream","dev_workspace_create_isolated"].includes(context.tool_name)
          && workstreamIdPattern.test(payload.workstream_id??"") && workspaceIdPattern.test(payload.workspace_id??"");
        const binding=lifecycle?{workstream_id:payload.workstream_id,workspace_id:payload.workspace_id,
          workstream_revision:payload.workstream_revision??payload.revision,base_head:payload.base_head,
          ...(payload.state?{state:payload.state}:{})}:{};
        // Persist only bounded candidate facts for the managed lifecycle route.
        // A blocked/stale/failed candidate may be a completed registry effect,
        // but the Pi adapter independently requires positive success evidence.
        // begin() returns a receipt, not the authoritative started event.
        const admittedEvent = verification.events.find(event => event.operation_id === admission.operation_id
          && event.stage === "operation_started");
        const integrationPreparation = ["dev_workspace_integration_preflight", "dev_workspace_validate_integration"].includes(context.tool_name)
          && workstreamIdPattern.test(payload.workstream_id ?? "") && workspaceIdPattern.test(payload.workspace_id ?? "")
          && payload.workstream_id === admittedEvent?.workstream_id && payload.workspace_id === admittedEvent?.workspace_id
          && /^dev_integration_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(payload.integration_candidate_id ?? "")
          && Number.isSafeInteger(payload.revision) && payload.revision > 0;
        const candidateBinding = integrationPreparation ? {
          workstream_id: payload.workstream_id, workspace_id: payload.workspace_id,
          integration_candidate_id: payload.integration_candidate_id, revision: payload.revision,
          state: payload.state, strategy: payload.strategy,
          integration_commit: payload.integration_commit,
          candidate_cleanup_pending: payload.integration_workspace?.cleanup_pending,
          candidate_workspace_state: payload.integration_workspace?.state,
          candidate_validation_passed: payload.validation_report?.passed,
          candidate_validation_execution_ok: payload.validation_report?.execution_ok,
          candidate_validation_timed_out: payload.validation_report?.timed_out,
          candidate_validation_commit: payload.validation_report?.integration_commit,
        } : {};
        const checkpointBinding=projectAppendGuard&&checkpointFailure?{
          checkpoint_id:payload.checkpoint_id,checkpoint_content_id:payload.checkpoint_content_id,
          workspace_snapshot_id:payload.workspace_snapshot_id,manifest_identity:payload.manifest_identity,
          provenance_operation_id:payload.provenance_operation_id
        }:{};
        if(projectAppendGuard&&checkpointFailure&&(
          payload.workspace_id!==admittedEvent?.workspace_id||payload.workstream_id!==admittedEvent?.workstream_id
          ||children[0].operation_id!==payload.provenance_operation_id
          ||children[0].result?.workspace_snapshot_id!==payload.workspace_snapshot_id
          ||!verification.events.some(e=>e.operation_id===children[0].operation_id&&e.stage==="operation_completed"
            &&e.result?.manifest_identity===payload.manifest_identity&&e.result?.checkpoint_content_id===payload.checkpoint_content_id)
          ||![payload.manifest_identity,payload.checkpoint_content_id,payload.workspace_snapshot_id]
            .every(id=>typeof id==="string"&&sha256Pattern.test(id)))){
          await fail(admission.operation_id,{result:{outcome:"ambiguous_effect",reconciliation_required:true}});
          throw new Error("RECONCILIATION_RECOVERY_REQUIRED");
        }
        await complete(admission.operation_id, {result:{outcome:"intended_effect_observed",...binding,...candidateBinding,...checkpointBinding},
          links:lifecycle?[{relation:"produced",workstream_id:payload.workstream_id,workspace_id:payload.workspace_id}]
            :integrationPreparation?[{relation:"related_to",integration_candidate_id:payload.integration_candidate_id}]:[]});
      }
      return { reconciled: false, value, operation: await getOperation({ operation_id: admission.operation_id }) };
    });
  }

  async function listOperations(input = {}) {
    const allowed = new Set(["workstream_id", "workspace_id", "operation_type", "outcome", "limit", "after_sequence"]);
    if (!isObject(input) || Object.keys(input).some((key) => !allowed.has(key))) throw new Error("dev_workspace_list_operations received unsupported filters.");
    const limit = input.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEV_JOURNAL_MAX_QUERY_RESULTS) throw new Error(`limit must be 1-${DEV_JOURNAL_MAX_QUERY_RESULTS}.`);
    if (input.workstream_id !== undefined && !workstreamIdPattern.test(input.workstream_id)) throw new Error("workstream_id is invalid.");
    if (input.workspace_id !== undefined && !workspaceIdPattern.test(input.workspace_id)) throw new Error("workspace_id is invalid.");
    if (input.operation_type !== undefined) assertBoundedString(input.operation_type, "operation_type", 160);
    if (input.outcome !== undefined && !new Set(["completed", "failed", "recovered", "dangling"]).has(input.outcome)) throw new Error("outcome is invalid.");
    const afterSequence = input.after_sequence ?? 0;
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) throw new Error("after_sequence must be a non-negative safe integer.");
    const verification = await verify();
    const grouped = new Map();
    for (const event of verification.events) {
      const events = grouped.get(event.operation_id) ?? [];
      events.push(event);
      grouped.set(event.operation_id, events);
    }
    let operations = [...grouped.entries()].map(([operationId, events]) => {
      const startedEvent = events.find((event) => event.stage === "operation_started");
      if (!startedEvent) throw new Error(`Operation ${operationId} has no STARTED event.`);
      const terminalEvent = events.find((event) => terminalStageSet.has(event.stage));
      const outcome = terminalEvent ? terminalEvent.stage.replace("operation_", "") : "dangling";
      return {
        operation_id: operationId,
        operation_type: startedEvent.operation_type,
        tool_name: startedEvent.tool_name,
        workstream_id: startedEvent.workstream_id,
        workspace_id: startedEvent.workspace_id,
        started_sequence: startedEvent.sequence,
        terminal_sequence: terminalEvent?.sequence ?? null,
        outcome,
      };
    }).filter((item) => item.started_sequence > afterSequence);
    if (input.workstream_id !== undefined) operations = operations.filter((item) => item.workstream_id === input.workstream_id);
    if (input.workspace_id !== undefined) operations = operations.filter((item) => item.workspace_id === input.workspace_id);
    if (input.operation_type !== undefined) operations = operations.filter((item) => item.operation_type === input.operation_type);
    if (input.outcome !== undefined) operations = operations.filter((item) => item.outcome === input.outcome);
    operations.sort((a, b) => a.started_sequence - b.started_sequence);
    const total = operations.length;
    const page = operations.slice(0, limit);
    return {
      total,
      returned: page.length,
      truncated: total > limit,
      next_after_sequence: total > limit ? page.at(-1)?.started_sequence ?? null : null,
      operations: page,
    };
  }

  async function getProvenance(input = {}) {
    const allowed = new Set(["workspace_id", "workstream_id", "path", "commit", "integration_candidate_id", "checkpoint_id", "limit"]);
    if (!isObject(input) || Object.keys(input).some((key) => !allowed.has(key))) throw new Error("dev_workspace_get_provenance received unsupported filters.");
    const selectors = [
      input.path !== undefined,
      input.commit !== undefined,
      input.integration_candidate_id !== undefined,
      input.checkpoint_id !== undefined,
      input.workstream_id !== undefined,
    ].filter(Boolean).length;
    if (selectors !== 1) throw new Error("Exactly one provenance selector is required: path, commit, integration_candidate_id, checkpoint_id, or workstream_id.");
    if (input.workspace_id !== undefined && !workspaceIdPattern.test(input.workspace_id)) throw new Error("workspace_id is invalid.");
    if (input.workstream_id !== undefined && !workstreamIdPattern.test(input.workstream_id)) throw new Error("workstream_id is invalid.");
    if (input.path !== undefined && input.workspace_id === undefined) throw new Error("workspace_id is required when querying provenance by path.");
    const limit = input.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEV_JOURNAL_MAX_QUERY_RESULTS) throw new Error(`limit must be 1-${DEV_JOURNAL_MAX_QUERY_RESULTS}.`);
    const verification = await verify();
    let matching = verification.events;
    if (input.workspace_id !== undefined) matching = matching.filter((event) => event.workspace_id === input.workspace_id);
    if (input.path !== undefined) {
      const normalizedPath = assertBoundedString(input.path, "path", 4096).replaceAll("\\", "/").replace(/^\.\//u, "");
      if (path.isAbsolute(normalizedPath) || normalizedPath.split("/").includes("..")) throw new Error("path must be workspace-relative.");
      matching = matching.filter((event) => event.targets.some((target) => target.path === normalizedPath));
    } else if (input.commit !== undefined) {
      const commit = String(input.commit).toLowerCase();
      if (!gitSha1Pattern.test(commit)) throw new Error("commit must be an exact Git SHA-1.");
      matching = matching.filter((event) => (
        event.result?.commit === commit
        || event.result?.after_head === commit
        || event.result?.integration_commit === commit
        || event.links.some((link) => link.commit === commit)
      ));
    } else if (input.integration_candidate_id !== undefined) {
      const candidateId = assertBoundedString(input.integration_candidate_id, "integration_candidate_id", 128);
      matching = matching.filter((event) => event.result?.integration_candidate_id === candidateId || event.links.some((link) => link.integration_candidate_id === candidateId));
    } else if (input.checkpoint_id !== undefined) {
      if (!checkpointIdPattern.test(input.checkpoint_id)) throw new Error("checkpoint_id must be a server-issued checkpoint ID.");
      matching = matching.filter((event) => (
        event.result?.checkpoint_id === input.checkpoint_id
        || event.result?.recovery_source_checkpoint_id === input.checkpoint_id
        || event.links.some((link) => link.checkpoint_id === input.checkpoint_id)
      ));
    } else {
      matching = matching.filter((event) => (
        event.workstream_id === input.workstream_id
        || event.links.some((link) => link.workstream_id === input.workstream_id)
      ));
    }

    const eventsByOperation = new Map();
    const operationsByCommit = new Map();
    const operationsByCandidate = new Map();
    const reverseOperationLinks = new Map();
    const addIndex = (map, key, operationId) => {
      if (!key) return;
      const set = map.get(key) ?? new Set();
      set.add(operationId);
      map.set(key, set);
    };
    for (const event of verification.events) {
      const operationEvents = eventsByOperation.get(event.operation_id) ?? [];
      operationEvents.push(event);
      eventsByOperation.set(event.operation_id, operationEvents);
      for (const commit of [event.result?.commit, event.result?.after_head, event.result?.integration_commit]) {
        if (typeof commit === "string" && gitSha1Pattern.test(commit)) addIndex(operationsByCommit, commit, event.operation_id);
      }
      if (typeof event.result?.integration_candidate_id === "string") addIndex(operationsByCandidate, event.result.integration_candidate_id, event.operation_id);
      for (const link of event.links) {
        if (link.commit) addIndex(operationsByCommit, link.commit, event.operation_id);
        if (link.integration_candidate_id) addIndex(operationsByCandidate, link.integration_candidate_id, event.operation_id);
        if (link.operation_id) addIndex(reverseOperationLinks, link.operation_id, event.operation_id);
      }
    }

    const seedOperationIds = [...new Set(matching.map((event) => event.operation_id))];
    const visited = new Set();
    const queue = [...seedOperationIds];
    while (queue.length > 0 && visited.size < DEV_JOURNAL_MAX_QUERY_RESULTS) {
      const operationId = queue.shift();
      if (!operationId || visited.has(operationId)) continue;
      visited.add(operationId);
      const operationEvents = eventsByOperation.get(operationId) ?? [];
      const neighbors = new Set(reverseOperationLinks.get(operationId) ?? []);
      for (const event of operationEvents) {
        for (const link of event.links) {
          if (link.operation_id) neighbors.add(link.operation_id);
          if (link.commit) for (const linkedOperation of operationsByCommit.get(link.commit) ?? []) neighbors.add(linkedOperation);
          if (link.integration_candidate_id) for (const linkedOperation of operationsByCandidate.get(link.integration_candidate_id) ?? []) neighbors.add(linkedOperation);
        }
        for (const commit of [event.result?.commit, event.result?.after_head, event.result?.integration_commit]) {
          if (typeof commit === "string" && gitSha1Pattern.test(commit)) {
            for (const linkedOperation of operationsByCommit.get(commit) ?? []) neighbors.add(linkedOperation);
          }
        }
        if (typeof event.result?.integration_candidate_id === "string") {
          for (const linkedOperation of operationsByCandidate.get(event.result.integration_candidate_id) ?? []) neighbors.add(linkedOperation);
        }
      }
      for (const neighbor of neighbors) if (!visited.has(neighbor)) queue.push(neighbor);
    }

    const expanded = verification.events
      .filter((event) => visited.has(event.operation_id))
      .sort((a, b) => a.sequence - b.sequence);
    return {
      matched_operation_count: seedOperationIds.length,
      causal_operation_count: visited.size,
      operation_ids: [...visited],
      returned_event_count: Math.min(expanded.length, limit),
      truncated: expanded.length > limit || queue.length > 0,
      events: expanded.slice(0, limit),
    };
  }

  return {
    initialize,
    verify,
    reconcileDangling,
    status,
    assertMutationAllowed,
    begin,
    complete,
    fail,
    recover,
    resolveScopedTestRejectionMutation,
    inspectScopedTestRejectionMutation,
    resolveIntegrationPreflightMutation,
    inspectIntegrationPreflightMutation,
    resolveNoChildMutation,
    resolveCompletedChildMutation,
    resolveCompletedPowershellMutation,
    inspectCompletedPowershellMutation,
    resolveCompletedGitCommitMutation,
    inspectCompletedGitCommitMutation,
    resolveWorkstreamStaleMutation,
    inspectWorkstreamStaleMutation,
    resolveWorkstreamMetadataLimitMutation,
    inspectWorkstreamMetadataLimitMutation,
    resolveWorkstreamCommittedMutation,
    inspectWorkstreamCommittedMutation,
    inspectWorkspaceIsolationMutation,
    resolveWorkspaceIsolationMutation,
    resolvePowershellEffectMutation,
    inspectPowershellEffectMutation,
    reconcileTrpgResume,
    markDegraded,
    getOperation,
    executeReconciled,
    listOperations,
    getProvenance,
    getMutationToken,
    readProductionRoutes,
    appendProductionRoute,
    readExecutionProjections,
    appendExecutionProjection,
    transitionExecutionProjection,
    recoverExecutionPublication,
    storageRoot,
  };
}

const defaultJournal = createDevOperationJournalService({ backgroundRecovery: true });
export const recoverDevExecutionPublication = options => defaultJournal.recoverExecutionPublication(options);
export const readDevProductionRoutes = () => defaultJournal.readProductionRoutes();
export const appendDevProductionRoute = (record, options) => defaultJournal.appendProductionRoute(record, options);
export const readDevExecutionProjections = () => defaultJournal.readExecutionProjections();
export const appendDevExecutionProjection = (value, options) => defaultJournal.appendExecutionProjection(value, options);
export const transitionDevExecutionProjection = (deriveRecord, options) => defaultJournal.transitionExecutionProjection(deriveRecord, options);
const snapshotFingerprintCacheByWorkspace = new Map();
const snapshotFingerprintStateSet = new Set(["modified", "added", "untracked"]);

function snapshotArtifactVersionToken(info) {
  if (!info || typeof info !== "object") return null;
  const keys = ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs", "birthtimeNs"];
  if (keys.some((key) => typeof info[key] !== "bigint")) return null;
  return keys.map((key) => `${key}:${info[key].toString()}`).join("|");
}

function snapshotFingerprintCacheFilePath(workspaceId) {
  if (!workspaceIdPattern.test(workspaceId)) throw new Error("workspace_id is invalid.");
  return path.join(DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_ROOT, `${workspaceId}.json`);
}

function normalizeSnapshotFingerprintCacheEntry(value) {
  if (!isObject(value)) return null;
  const artifactPath = typeof value.path === "string" ? value.path : "";
  if (!artifactPath || artifactPath.length > 4096 || artifactPath.includes("\u0000")) return null;
  if (!snapshotFingerprintStateSet.has(value.state)) return null;
  if (typeof value.version_token !== "string" || !value.version_token || value.version_token.length > 512) return null;
  if (!isObject(value.artifact) || value.artifact.exists !== true || value.artifact.artifact_type !== "file") return null;
  if (!sha256Pattern.test(String(value.artifact.sha256 ?? ""))) return null;
  if (!Number.isSafeInteger(value.artifact.bytes) || value.artifact.bytes < 0 || value.artifact.bytes > DEV_JOURNAL_ARTIFACT_MAX_BYTES) return null;
  if (!Number.isSafeInteger(value.stable_since_ms) || value.stable_since_ms < 0) return null;
  return {
    path: artifactPath,
    state: value.state,
    version_token: value.version_token,
    artifact: {
      exists: true,
      artifact_type: "file",
      sha256: value.artifact.sha256,
      bytes: value.artifact.bytes,
    },
    stable_since_ms: value.stable_since_ms,
  };
}

function normalizeSnapshotFingerprintCachePayload(value, workspaceId, head) {
  if (!isObject(value)
    || value.schema_version !== DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_SCHEMA_VERSION
    || value.workspace_id !== workspaceId
    || value.head !== head
    || !Number.isSafeInteger(value.published_at_ms)
    || value.published_at_ms < 0
    || !Array.isArray(value.entries)
    || value.entries.length > DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_ARTIFACTS) return null;
  const entries = new Map();
  for (const rawEntry of value.entries) {
    const entry = normalizeSnapshotFingerprintCacheEntry(rawEntry);
    if (!entry || entries.has(entry.path)) return null;
    entries.set(entry.path, entry);
  }
  return { head, entries, published_at_ms: value.published_at_ms };
}

async function readPersistentSnapshotFingerprintCache(workspaceId, head) {
  const cachePath = snapshotFingerprintCacheFilePath(workspaceId);
  try {
    const info = await lstat(cachePath);
    if (info.isSymbolicLink() || !info.isFile() || info.size > DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_BYTES) return null;
    const parsed = JSON.parse(await readFile(cachePath, "utf8"));
    return normalizeSnapshotFingerprintCachePayload(parsed, workspaceId, head);
  } catch {
    return null;
  }
}

async function getSnapshotFingerprintCache(workspaceId, head, generation, { allowMemory = true } = {}) {
  if (allowMemory) {
    const cached = snapshotFingerprintCacheByWorkspace.get(workspaceId);
    if (cached && cached.head === head) {
      if (cached.generation !== generation) {
        snapshotFingerprintCacheByWorkspace.delete(workspaceId);
        return null;
      }
      snapshotFingerprintCacheByWorkspace.delete(workspaceId);
      snapshotFingerprintCacheByWorkspace.set(workspaceId, cached);
      return { ...cached, source: "memory" };
    }
  }
  const persistent = await readPersistentSnapshotFingerprintCache(workspaceId, head);
  if (!persistent) return null;
  const cached = { ...persistent, generation };
  snapshotFingerprintCacheByWorkspace.delete(workspaceId);
  snapshotFingerprintCacheByWorkspace.set(workspaceId, cached);
  while (snapshotFingerprintCacheByWorkspace.size > DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_WORKSPACES) {
    const oldestWorkspaceId = snapshotFingerprintCacheByWorkspace.keys().next().value;
    snapshotFingerprintCacheByWorkspace.delete(oldestWorkspaceId);
  }
  return { ...cached, source: "persistent" };
}

async function writePersistentSnapshotFingerprintCache(workspaceId, head, entries) {
  const cachePath = snapshotFingerprintCacheFilePath(workspaceId);
  const payload = {
    schema_version: DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_SCHEMA_VERSION,
    workspace_id: workspaceId,
    head,
    published_at_ms: Date.now(),
    entries: [...entries.entries()].map(([artifactPath, entry]) => ({
      path: artifactPath,
      state: entry.state,
      version_token: entry.version_token,
      artifact: entry.artifact,
      stable_since_ms: entry.stable_since_ms,
    })),
  };
  const encoded = `${canonicalJson(payload)}\n`;
  if (Buffer.byteLength(encoded, "utf8") > DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_BYTES) return false;
  try {
    await mkdir(DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_ROOT, { recursive: true });
    await atomicWriteJson(cachePath, payload);
    return true;
  } catch {
    return false;
  }
}

async function publishSnapshotFingerprintCache(workspaceId, head, generation, entries) {
  if (!(entries instanceof Map) || entries.size > DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_ARTIFACTS) {
    snapshotFingerprintCacheByWorkspace.delete(workspaceId);
    return { memory: false, persistent: false };
  }
  const cached = { head, generation, entries, published_at_ms: Date.now() };
  snapshotFingerprintCacheByWorkspace.delete(workspaceId);
  snapshotFingerprintCacheByWorkspace.set(workspaceId, cached);
  while (snapshotFingerprintCacheByWorkspace.size > DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_CACHE_MAX_WORKSPACES) {
    const oldestWorkspaceId = snapshotFingerprintCacheByWorkspace.keys().next().value;
    snapshotFingerprintCacheByWorkspace.delete(oldestWorkspaceId);
  }
  const persistent = await writePersistentSnapshotFingerprintCache(workspaceId, head, entries);
  return { memory: true, persistent };
}

function workspaceSnapshotUnstableError(reason, pathValue = null) {
  const suffix = pathValue ? ` (${pathValue})` : "";
  const error = new Error(`Workspace snapshot artifact changed during capture: ${reason}${suffix}.`);
  error.code = "WORKSPACE_SNAPSHOT_ARTIFACT_CHANGED";
  error.consistency_reason = reason;
  error.artifact_path = pathValue;
  return error;
}

export async function initializeDevJournalRuntime() {
  return defaultJournal.initialize();
}

export const dev_workspace_journal_status = () => defaultJournal.status();
export const dev_workspace_get_operation = (input) => defaultJournal.getOperation(input);
export const dev_workspace_list_operations = (input) => defaultJournal.listOperations(input);
export const dev_workspace_get_provenance = (input) => defaultJournal.getProvenance(input);
export const executeReconciledMcpMutation = (context, callback) => defaultJournal.executeReconciled(context, callback);
export const beginDevJournalOperation = (input) => defaultJournal.begin(input);
export const completeDevJournalOperation = (operationId, input) => defaultJournal.complete(operationId, input);
export const failDevJournalOperation = (operationId, input) => defaultJournal.fail(operationId, input);
export const recoverDevJournalOperation = (operationId, input) => defaultJournal.recover(operationId, input);
export const verifyDevJournal = () => defaultJournal.verify();
export const assertDevJournalMutationAllowed = () => defaultJournal.assertMutationAllowed();
export const markDevJournalDegraded = (reason, operationId) => defaultJournal.markDegraded(reason, operationId);

async function captureDevArtifactStateWithinRoot(repositoryRoot, realRepositoryRoot, relativePath) {
  const target = path.resolve(repositoryRoot, relativePath);
  if (!isInside(repositoryRoot, target)) throw new Error("Artifact path escapes the workspace root.");
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, artifact_type: null, sha256: null, bytes: null };
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error("Artifact provenance refuses symbolic links or junctions.");
  const realTarget = await realpath(target);
  if (!isInside(realRepositoryRoot, realTarget)) throw new Error("Artifact provenance resolved outside the workspace root.");
  if (info.isDirectory()) return { exists: true, artifact_type: "directory", sha256: null, bytes: null };
  if (!info.isFile()) throw new Error("Artifact provenance supports regular files and directories only.");
  if (info.size > DEV_JOURNAL_ARTIFACT_MAX_BYTES) return { exists: true, artifact_type: "file", sha256: null, bytes: info.size };
  const content = await readFile(target);
  return {
    exists: true,
    artifact_type: "file",
    sha256: createHash("sha256").update(content).digest("hex"),
    bytes: content.length,
  };
}

async function captureSnapshotArtifactStateWithinRoot(
  repositoryRoot,
  realRepositoryRoot,
  relativePath,
  cachedEntry = null,
  racyWindowMs = DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_RACY_WINDOW_MS,
) {
  const target = path.resolve(repositoryRoot, relativePath);
  if (!isInside(repositoryRoot, target)) throw new Error("Artifact path escapes the workspace root.");

  let info;
  try {
    info = await lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") throw workspaceSnapshotUnstableError("artifact_missing_during_capture", relativePath);
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error("Artifact provenance refuses symbolic links or junctions.");
  if (info.isDirectory()) {
    const realTarget = await realpath(target);
    if (!isInside(realRepositoryRoot, realTarget)) throw new Error("Artifact provenance resolved outside the workspace root.");
    return {
      artifact: { exists: true, artifact_type: "directory", sha256: null, bytes: null },
      version_token: null,
      stable_since_ms: null,
      cache_reused: false,
      cache_racy_miss: false,
      exact_hashed: false,
    };
  }
  if (!info.isFile()) throw new Error("Artifact provenance supports regular files and directories only.");

  const bytes = Number(info.size);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Artifact size exceeds the supported numeric range.");
  if (info.size > BigInt(DEV_JOURNAL_ARTIFACT_MAX_BYTES)) {
    const realTarget = await realpath(target);
    if (!isInside(realRepositoryRoot, realTarget)) throw new Error("Artifact provenance resolved outside the workspace root.");
    return {
      artifact: { exists: true, artifact_type: "file", sha256: null, bytes },
      version_token: snapshotArtifactVersionToken(info),
      stable_since_ms: null,
      cache_reused: false,
      cache_racy_miss: false,
      exact_hashed: false,
    };
  }

  const versionToken = snapshotArtifactVersionToken(info);
  const cacheTokenMatched = Boolean(
    versionToken !== null
    && cachedEntry?.state
    && cachedEntry.version_token === versionToken
    && cachedEntry.artifact?.artifact_type === "file"
    && sha256Pattern.test(String(cachedEntry.artifact.sha256 ?? ""))
    && cachedEntry.artifact.bytes === bytes
    && Number.isSafeInteger(cachedEntry.stable_since_ms)
    && cachedEntry.stable_since_ms >= 0
  );
  const cacheStable = cacheTokenMatched
    && Date.now() - cachedEntry.stable_since_ms >= racyWindowMs;
  if (cacheStable) {
    return {
      artifact: { ...cachedEntry.artifact },
      version_token: versionToken,
      stable_since_ms: cachedEntry.stable_since_ms,
      cache_reused: true,
      cache_racy_miss: false,
      exact_hashed: false,
    };
  }

  const realTarget = await realpath(target);
  if (!isInside(realRepositoryRoot, realTarget)) throw new Error("Artifact provenance resolved outside the workspace root.");
  const content = await readFile(target);
  let postInfo;
  try {
    postInfo = await lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") throw workspaceSnapshotUnstableError("artifact_missing_after_hash", relativePath);
    throw error;
  }
  const postVersionToken = snapshotArtifactVersionToken(postInfo);
  if (
    postInfo.isSymbolicLink()
    || !postInfo.isFile()
    || versionToken === null
    || postVersionToken === null
    || postVersionToken !== versionToken
    || content.length !== bytes
  ) {
    throw workspaceSnapshotUnstableError("artifact_version_changed_during_hash", relativePath);
  }

  return {
    artifact: {
      exists: true,
      artifact_type: "file",
      sha256: createHash("sha256").update(content).digest("hex"),
      bytes: content.length,
    },
    version_token: versionToken,
    stable_since_ms: Date.now(),
    cache_reused: false,
    cache_racy_miss: cacheTokenMatched && !cacheStable,
    exact_hashed: true,
  };
}

async function recheckSnapshotArtifactVersionWithinRoot(repositoryRoot, realRepositoryRoot, entry) {
  if (!entry?.version_token) return true;
  const target = path.resolve(repositoryRoot, entry.path);
  if (!isInside(repositoryRoot, target)) return false;
  let info;
  try {
    info = await lstat(target, { bigint: true });
  } catch {
    return false;
  }
  if (info.isSymbolicLink() || !info.isFile()) return false;
  let realTarget;
  try {
    realTarget = await realpath(target);
  } catch {
    return false;
  }
  if (!isInside(realRepositoryRoot, realTarget)) return false;
  return snapshotArtifactVersionToken(info) === entry.version_token;
}

export async function captureDevArtifactState(repositoryRoot, relativePath) {
  const resolvedRepositoryRoot = path.resolve(repositoryRoot);
  const realRepositoryRoot = await realpath(resolvedRepositoryRoot);
  return captureDevArtifactStateWithinRoot(resolvedRepositoryRoot, realRepositoryRoot, relativePath);
}

async function runSnapshotGit(repositoryRoot, args) {
  const { stdout } = await execFileAsync(fixedGitExecutable, ["--no-pager", "-c", "core.fsmonitor=false", ...args], {
    cwd: repositoryRoot,
    env: controlledProcessEnvironment({
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_PAGER: "cat",
      PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    }),
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
    shell: false,
    encoding: "buffer",
  });
  return decodeGitOutputStrict(stdout);
}


function elapsedSnapshotMs(startedAt) {
  return Math.max(0, performance.now() - startedAt);
}

async function mapSnapshotArtifactsBounded(items, concurrency, mapper) {
  if (!Array.isArray(items)) throw new Error("Snapshot capture items must be an array.");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > DEV_WORKSPACE_SNAPSHOT_MAX_CAPTURE_CONCURRENCY) {
    throw new Error(`Snapshot capture concurrency must be between 1 and ${DEV_WORKSPACE_SNAPSHOT_MAX_CAPTURE_CONCURRENCY}.`);
  }
  if (items.length === 0) return { results: [], peak_concurrency: 0 };

  const results = new Array(items.length);
  const workerCount = Math.min(concurrency, items.length);
  let nextIndex = 0;
  let active = 0;
  let peakConcurrency = 0;
  let stopped = false;

  async function worker() {
    while (!stopped) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      active += 1;
      peakConcurrency = Math.max(peakConcurrency, active);
      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        stopped = true;
        throw error;
      } finally {
        active -= 1;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { results, peak_concurrency: peakConcurrency };
}

async function computeWorkspaceSnapshotAttempt(context, {
  captureConcurrency,
  attempt,
  generation,
  racyWindowMs,
  allowMemoryFingerprintCache,
  afterArtifactCaptured,
  scoped,
}) {
  const snapshotGit=scoped?.git ?? runSnapshotGit;
  const attemptStartedAt = performance.now();
  let gitHeadMs = 0;
  let gitStatusMs = 0;
  let head;
  let rawStatus;
  try {
    const headStartedAt = performance.now();
    head = (await snapshotGit(context.root, ["rev-parse", "--verify", "HEAD"])).trim().toLowerCase();
    gitHeadMs = elapsedSnapshotMs(headStartedAt);
    const statusStartedAt = performance.now();
    rawStatus = await snapshotGit(context.root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    gitStatusMs = elapsedSnapshotMs(statusStartedAt);
  } catch (error) {
    const fixtureHead = String(context.current_head ?? "").toLowerCase();
    if (!scoped && /^0{40}$/u.test(fixtureHead)) {
      const payload = { head: fixtureHead, manifest: [] };
      return {
        raw_status: "",
        snapshot: {
          workspace_snapshot_id: sha256Text(canonicalJson(payload)),
          head: fixtureHead,
          changed_artifact_count: 0,
          manifest: [],
          synthetic_test_fixture: true,
          diagnostics: {
            total_ms: elapsedSnapshotMs(attemptStartedAt),
            git_head_ms: gitHeadMs,
            git_status_ms: gitStatusMs,
            root_resolve_ms: 0,
            artifact_capture_ms: 0,
            capture_concurrency_limit: captureConcurrency,
            capture_peak_concurrency: 0,
            capture_task_count: 0,
            fingerprint_cache_eligible: false,
            fingerprint_cache_source: "none",
            fingerprint_cache_persistent_loaded: false,
            fingerprint_cache_source_entry_count: 0,
            fingerprint_cache_hit_count: 0,
            fingerprint_cache_miss_count: 0,
            fingerprint_cache_racy_miss_count: 0,
            fingerprint_cache_reused_bytes: 0,
            fingerprint_versioned_artifact_count: 0,
            fingerprint_version_recheck_ms: 0,
            fingerprint_version_recheck_count: 0,
            fingerprint_cache_published: false,
            fingerprint_cache_persistent_published: false,
            manifest_finalize_ms: 0,
            status_bytes: 0,
            hashed_artifact_count: 0,
            hashed_bytes: 0,
            unhashed_file_count: 0,
            directory_count: 0,
            modified_count: 0,
            added_count: 0,
            deleted_count: 0,
            untracked_count: 0,
          },
        },
      };
    }
    throw error;
  }
  if (!gitSha1Pattern.test(head)) throw new Error("Workspace snapshot could not read a valid HEAD.");

  const statusLines = parseGitPorcelainV1Z(rawStatus);
  const resolvedRepositoryRoot = path.resolve(context.root);
  let realRepositoryRoot = resolvedRepositoryRoot;
  let rootResolveMs = 0;
  if (statusLines.length > 0) {
    const rootResolveStartedAt = performance.now();
    realRepositoryRoot = await realpath(resolvedRepositoryRoot);
    rootResolveMs = elapsedSnapshotMs(rootResolveStartedAt);
  }
  const entries = statusLines.map((line, statusIndex) => {
    const xy = line.status;
    const artifactPath = line.path;
    let state = "modified";
    if (xy === "??") state = "untracked";
    else if (xy.includes("D")) state = "deleted";
    else if (xy.includes("A")) state = "added";
    return { statusIndex, path: artifactPath, state };
  });

  let modifiedCount = 0;
  let addedCount = 0;
  let deletedCount = 0;
  let untrackedCount = 0;
  for (const entry of entries) {
    if (entry.state === "modified") modifiedCount += 1;
    else if (entry.state === "added") addedCount += 1;
    else if (entry.state === "deleted") deletedCount += 1;
    else if (entry.state === "untracked") untrackedCount += 1;
  }

  const captureEntries = entries.filter((entry) => entry.state !== "deleted");
  const fingerprintCache = scoped ? null : await getSnapshotFingerprintCache(
    context.workspace_id,
    head,
    generation,
    { allowMemory: allowMemoryFingerprintCache },
  );
  const fingerprintEntries = new Map();
  const artifactVersionChecks = [];
  let fingerprintCacheHitCount = 0;
  let fingerprintCacheMissCount = 0;
  let fingerprintCacheRacyMissCount = 0;
  let fingerprintCacheReusedBytes = 0;
  const artifactsByStatusIndex = new Array(entries.length);
  const artifactCaptureStartedAt = performance.now();
  const capture = await mapSnapshotArtifactsBounded(
    captureEntries,
    captureConcurrency,
    async (entry) => {
      const cachedEntry = fingerprintCache?.entries.get(entry.path);
      const captured = await captureSnapshotArtifactStateWithinRoot(
        resolvedRepositoryRoot,
        realRepositoryRoot,
        entry.path,
        cachedEntry?.state === entry.state ? cachedEntry : null,
        racyWindowMs,
      );
      const artifact = captured.artifact;
      if (captured.cache_reused) {
        fingerprintCacheHitCount += 1;
        fingerprintCacheReusedBytes += artifact.bytes ?? 0;
      } else if (captured.exact_hashed) {
        fingerprintCacheMissCount += 1;
      }
      if (captured.cache_racy_miss) fingerprintCacheRacyMissCount += 1;
      if (captured.version_token !== null && artifact.sha256 !== null) {
        fingerprintEntries.set(entry.path, {
          state: entry.state,
          version_token: captured.version_token,
          artifact: { ...artifact },
          stable_since_ms: captured.stable_since_ms,
        });
        artifactVersionChecks.push({ path: entry.path, version_token: captured.version_token });
      }
      if (afterArtifactCaptured) {
        await afterArtifactCaptured({
          attempt,
          path: entry.path,
          state: entry.state,
          artifact,
          cache_reused: captured.cache_reused,
        });
      }
      return { statusIndex: entry.statusIndex, artifact };
    },
  );
  for (const captured of capture.results) {
    artifactsByStatusIndex[captured.statusIndex] = captured.artifact;
  }
  const artifactCaptureMs = elapsedSnapshotMs(artifactCaptureStartedAt);

  const manifest = [];
  let hashedArtifactCount = 0;
  let hashedBytes = 0;
  let unhashedFileCount = 0;
  let directoryCount = 0;
  for (const entry of entries) {
    const artifact = entry.state === "deleted"
      ? { exists: false, artifact_type: null, sha256: null, bytes: null }
      : artifactsByStatusIndex[entry.statusIndex];
    if (!artifact) throw new Error(`Workspace snapshot capture did not resolve ${entry.path}.`);
    if (artifact.sha256 !== null) {
      hashedArtifactCount += 1;
      hashedBytes += artifact.bytes ?? 0;
    } else if (artifact.artifact_type === "file") {
      unhashedFileCount += 1;
    } else if (artifact.artifact_type === "directory") {
      directoryCount += 1;
    }
    manifest.push({ path: entry.path, state: entry.state, sha256: artifact.sha256, bytes: artifact.bytes, artifact_type: artifact.artifact_type });
  }

  const manifestFinalizeStartedAt = performance.now();
  manifest.sort((a, b) => a.path.localeCompare(b.path) || a.state.localeCompare(b.state));
  const payload = { head, manifest };
  const workspaceSnapshotId = sha256Text(canonicalJson(payload));
  const manifestFinalizeMs = elapsedSnapshotMs(manifestFinalizeStartedAt);
  return {
    raw_status: rawStatus,
    fingerprint_entries: fingerprintEntries,
    artifact_version_checks: artifactVersionChecks,
    resolved_repository_root: resolvedRepositoryRoot,
    real_repository_root: realRepositoryRoot,
    snapshot: {
      workspace_snapshot_id: workspaceSnapshotId,
      head,
      changed_artifact_count: manifest.length,
      manifest,
      diagnostics: {
        total_ms: elapsedSnapshotMs(attemptStartedAt),
        git_head_ms: gitHeadMs,
        git_status_ms: gitStatusMs,
        root_resolve_ms: rootResolveMs,
        artifact_capture_ms: artifactCaptureMs,
        capture_concurrency_limit: captureConcurrency,
        capture_peak_concurrency: capture.peak_concurrency,
        capture_task_count: captureEntries.length,
        fingerprint_cache_eligible: fingerprintCache !== null,
        fingerprint_cache_source: fingerprintCache?.source ?? "none",
        fingerprint_cache_persistent_loaded: fingerprintCache?.source === "persistent",
        fingerprint_cache_source_entry_count: fingerprintCache?.entries.size ?? 0,
        fingerprint_cache_hit_count: fingerprintCacheHitCount,
        fingerprint_cache_miss_count: fingerprintCacheMissCount,
        fingerprint_cache_racy_miss_count: fingerprintCacheRacyMissCount,
        fingerprint_cache_reused_bytes: fingerprintCacheReusedBytes,
        fingerprint_versioned_artifact_count: artifactVersionChecks.length,
        manifest_finalize_ms: manifestFinalizeMs,
        status_bytes: Buffer.byteLength(rawStatus, "utf8"),
        hashed_artifact_count: hashedArtifactCount,
        hashed_bytes: hashedBytes,
        unhashed_file_count: unhashedFileCount,
        directory_count: directoryCount,
        modified_count: modifiedCount,
        added_count: addedCount,
        deleted_count: deletedCount,
        untracked_count: untrackedCount,
      },
    },
  };
}

function addSnapshotAttemptTimings(total, diagnostics) {
  total.git_head_ms += diagnostics.git_head_ms ?? 0;
  total.git_status_ms += diagnostics.git_status_ms ?? 0;
  total.root_resolve_ms += diagnostics.root_resolve_ms ?? 0;
  total.artifact_capture_ms += diagnostics.artifact_capture_ms ?? 0;
  total.manifest_finalize_ms += diagnostics.manifest_finalize_ms ?? 0;
}

async function delaySnapshotRetry(attempt) {
  const delayMs = DEV_WORKSPACE_SNAPSHOT_RETRY_DELAY_MS * attempt;
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

function snapshotAuthorityClientFor(options) {
  if (options.workspaceSnapshotAuthorityClient !== undefined) {
    const candidate = options.workspaceSnapshotAuthorityClient;
    if (candidate === null) return null;
    if (!candidate || typeof candidate.tryReuse !== "function" || typeof candidate.publishExact !== "function") {
      throw new Error("workspaceSnapshotAuthorityClient must expose tryReuse and publishExact.");
    }
    return candidate;
  }
  return parentWorkspaceSnapshotAuthorityIpcClient;
}

function emptySnapshotAuthorityTelemetry(available) {
  return {
    authority_available: available,
    authority_query_attempted: false,
    authority_reused: false,
    authority_source: "none",
    authority_miss_reason: available ? "not_queried" : "parent_authority_unavailable",
    authority_watch_state: "unknown",
    authority_epoch: null,
    authority_workspace_epoch: null,
    authority_query_ms: 0,
    authority_sync_attempted: false,
    authority_sync_started: false,
    authority_sync_completed: false,
    authority_sync_reason: available ? "not_attempted" : "parent_authority_unavailable",
    authority_sync_change_epoch: null,
    authority_published: false,
    authority_publish_ms: 0,
  };
}

async function tryReuseWorkspaceSnapshotFromAuthority(context, options, captureConcurrency) {
  const client = snapshotAuthorityClientFor(options);
  const telemetry = emptySnapshotAuthorityTelemetry(client !== null);
  if (!client) return { snapshot: null, telemetry };
  if (options.allowParentSnapshotAuthority === false) {
    telemetry.authority_miss_reason = "authority_disabled";
    return { snapshot: null, telemetry };
  }
  if (options.afterArtifactCapture || options.afterArtifactCaptured) {
    telemetry.authority_miss_reason = "deterministic_capture_hook_present";
    return { snapshot: null, telemetry };
  }

  const generationStart = defaultJournal.getMutationToken(context.workspace_id);
  if (generationStart.active_mutation_count > 0) {
    telemetry.authority_miss_reason = "active_local_mutation";
    return { snapshot: null, telemetry };
  }

  telemetry.authority_query_attempted = true;
  const queryStartedAt = performance.now();
  let response;
  try {
    response = await client.tryReuse(context.workspace_id);
  } catch {
    telemetry.authority_query_ms = elapsedSnapshotMs(queryStartedAt);
    telemetry.authority_miss_reason = "parent_authority_unavailable";
    return { snapshot: null, telemetry };
  }
  telemetry.authority_query_ms = elapsedSnapshotMs(queryStartedAt);
  telemetry.authority_watch_state = typeof response?.watch_state === "string"
    ? response.watch_state
    : "unknown";
  telemetry.authority_epoch = Number.isSafeInteger(response?.authority_epoch)
    ? response.authority_epoch
    : null;
  telemetry.authority_workspace_epoch = Number.isSafeInteger(response?.workspace_epoch)
    ? response.workspace_epoch
    : null;

  const generationEnd = defaultJournal.getMutationToken(context.workspace_id);
  if (generationEnd.active_mutation_count > 0 || generationEnd.generation !== generationStart.generation) {
    telemetry.authority_miss_reason = "local_mutation_generation_changed";
    return { snapshot: null, telemetry };
  }
  if (response?.hit !== true || !response.snapshot) {
    telemetry.authority_miss_reason = typeof response?.reason === "string"
      ? response.reason.slice(0, 160)
      : "authority_miss";
    return { snapshot: null, telemetry };
  }

  let normalized;
  try {
    normalized = normalizeExactWorkspaceSnapshot(response.snapshot);
  } catch {
    telemetry.authority_miss_reason = "authority_snapshot_invalid";
    return { snapshot: null, telemetry };
  }
  const structure = normalized.structural_diagnostics;
  telemetry.authority_reused = true;
  telemetry.authority_source = "mcp_http_parent";
  telemetry.authority_miss_reason = null;
  return {
    snapshot: {
      workspace_snapshot_id: normalized.workspace_snapshot_id,
      head: normalized.head,
      changed_artifact_count: normalized.changed_artifact_count,
      manifest: normalized.manifest,
      diagnostics: {
        total_ms: telemetry.authority_query_ms,
        git_head_ms: 0,
        git_status_ms: 0,
        root_resolve_ms: 0,
        artifact_capture_ms: 0,
        capture_concurrency_limit: captureConcurrency,
        capture_peak_concurrency: 0,
        capture_task_count: 0,
        fingerprint_cache_eligible: false,
        fingerprint_cache_source: "none",
        fingerprint_cache_persistent_loaded: false,
        fingerprint_cache_source_entry_count: 0,
        fingerprint_cache_hit_count: 0,
        fingerprint_cache_miss_count: 0,
        fingerprint_cache_racy_miss_count: 0,
        fingerprint_cache_reused_bytes: 0,
        fingerprint_versioned_artifact_count: 0,
        fingerprint_version_recheck_ms: 0,
        fingerprint_version_recheck_count: 0,
        fingerprint_cache_published: false,
        fingerprint_cache_persistent_published: false,
        manifest_finalize_ms: 0,
        consistency_attempt_count: 0,
        consistency_retry_count: 0,
        consistency_recheck_ms: 0,
        mutation_generation_start: generationStart.generation,
        mutation_generation_end: generationEnd.generation,
        status_bytes: 0,
        ...structure,
        ...telemetry,
      },
    },
    telemetry,
  };
}

async function beginWorkspaceSnapshotAuthoritySynchronization(context, options, telemetry) {
  const client = snapshotAuthorityClientFor(options);
  if (!client || options.allowParentSnapshotAuthority === false || typeof client.beginSynchronization !== "function") {
    telemetry.authority_sync_reason = client ? "change_clock_sync_unavailable" : "parent_authority_unavailable";
    return { token: null, telemetry };
  }
  if (options.afterArtifactCapture || options.afterArtifactCaptured) {
    telemetry.authority_sync_reason = "deterministic_capture_hook_present";
    return { token: null, telemetry };
  }
  telemetry.authority_sync_attempted = true;
  let response;
  try {
    response = await client.beginSynchronization(context.workspace_id);
  } catch {
    telemetry.authority_sync_reason = "parent_authority_unavailable";
    return { token: null, telemetry };
  }
  telemetry.authority_watch_state = typeof response?.watch_state === "string"
    ? response.watch_state
    : telemetry.authority_watch_state;
  telemetry.authority_epoch = Number.isSafeInteger(response?.authority_epoch)
    ? response.authority_epoch
    : telemetry.authority_epoch;
  telemetry.authority_workspace_epoch = Number.isSafeInteger(response?.workspace_epoch)
    ? response.workspace_epoch
    : telemetry.authority_workspace_epoch;
  telemetry.authority_sync_started = response?.started === true && response?.token !== null;
  telemetry.authority_sync_reason = telemetry.authority_sync_started
    ? null
    : typeof response?.reason === "string"
      ? response.reason.slice(0, 160)
      : "change_clock_sync_not_started";
  telemetry.authority_sync_change_epoch = Number.isSafeInteger(response?.token?.change_epoch)
    ? response.token.change_epoch
    : null;
  return {
    token: telemetry.authority_sync_started ? structuredClone(response.token) : null,
    telemetry,
  };
}

async function publishWorkspaceSnapshotToAuthority(context, snapshot, options, telemetry, synchronizationToken = null) {
  const client = snapshotAuthorityClientFor(options);
  if (!client || options.allowParentSnapshotAuthority === false || snapshot.synthetic_test_fixture === true) {
    return telemetry;
  }
  const publishStartedAt = performance.now();
  try {
    const result = await client.publishExact(context.workspace_id, {
      workspace_snapshot_id: snapshot.workspace_snapshot_id,
      head: snapshot.head,
      changed_artifact_count: snapshot.changed_artifact_count,
      manifest: snapshot.manifest,
    }, synchronizationToken);
    telemetry.authority_published = result?.stored === true;
    telemetry.authority_watch_state = typeof result?.watch_state === "string"
      ? result.watch_state
      : telemetry.authority_watch_state;
    telemetry.authority_epoch = Number.isSafeInteger(result?.authority_epoch)
      ? result.authority_epoch
      : telemetry.authority_epoch;
    telemetry.authority_workspace_epoch = Number.isSafeInteger(result?.workspace_epoch)
      ? result.workspace_epoch
      : telemetry.authority_workspace_epoch;
    telemetry.authority_sync_completed = result?.synchronization_completed === true;
    if (telemetry.authority_sync_started) {
      telemetry.authority_sync_reason = telemetry.authority_sync_completed
        ? null
        : typeof result?.synchronization_reason === "string"
          ? result.synchronization_reason.slice(0, 160)
          : "change_clock_sync_not_completed";
    }
  } catch {
    telemetry.authority_published = false;
  }
  telemetry.authority_publish_ms = elapsedSnapshotMs(publishStartedAt);
  return telemetry;
}

export async function computeWorkspaceSnapshot(context, options = {}) {
  // Nonlegacy callers must use the explicitly bound host snapshot service.
  if (context?.project_id !== undefined && context.project_id !== "writer_workbench")
    throw Object.assign(new Error("PROJECT_SNAPSHOT_BINDING_REQUIRED"),{code:"PROJECT_SNAPSHOT_BINDING_REQUIRED"});
  return computeWorkspaceSnapshotInternal(context,options);
}

// Host-only, explicit project capture. Reuse the legacy exact hash algorithm
// without using the global mutation generation, parent authority, persistent
// or memory cache, synthetic fixture fallback, or caller-selected root.
// The caller must hold a separately admitted capture fence throughout.
export function createProjectWorkspaceSnapshotService({graph,gitRunner,assertCaptureFence}={}) {
  const project=graph?.project_id,repository=graph?.repository_id,revision=graph?.project_revision;
  const trees=graph?.layout?.worktree_root,state=graph?.layout?.state_root;
  const journal=graph?.services?.journal,workstream=graph?.services?.workstream;
  const fail=code=>{throw Object.assign(new Error(code),{code});};
  const absolute=p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p;
  const same=(a,b)=>absolute(a)&&absolute(b)&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
  const keys=["project_id","repository_id","project_revision","workspace_id","workspace_revision","workstream_id"];
  if(!/^nexa_project_[a-f0-9]{32}$/u.test(project??"")||!/^nexa_repository_[a-f0-9]{32}$/u.test(repository??"")
    ||!Number.isSafeInteger(revision)||revision<1||![trees,state].every(absolute)
    ||path.basename(trees)!==project||path.basename(state)!==project
    ||!same(journal?.storageRoot,path.join(state,"journal"))||!same(graph.layout.journal_root,journal.storageRoot)
    ||typeof journal.verify!=="function"||typeof journal.health?.observe!=="function"
    ||workstream?.project_id!==project||workstream.repository_id!==repository||workstream.project_revision!==revision
    ||typeof workstream.resolveExecutionContext!=="function"||typeof gitRunner!=="function"||typeof assertCaptureFence!=="function")
    fail("PROJECT_SNAPSHOT_BINDING_REQUIRED");
  async function capture(context) {
    if(!context||Object.keys(context).sort().join(",")!==[...keys].sort().join(",")
      ||context.project_id!==project||context.repository_id!==repository||context.project_revision!==revision
      ||!/^dev_workspace_[a-f0-9]{24}$/u.test(context.workspace_id??"")
      ||!/^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(context.workstream_id??"")
      ||!Number.isSafeInteger(context.workspace_revision)||context.workspace_revision<1)
      fail("PROJECT_SNAPSHOT_SCOPE_MISMATCH");
    const c=Object.freeze({...context}),root=path.join(trees,c.workspace_id);
    async function guard() {
      if(await assertCaptureFence(c)!==true)fail("PROJECT_SNAPSHOT_FENCE_REQUIRED");
      for(const dir of [trees,root]){
        const info=await lstat(dir);
        if(!info.isDirectory()||info.isSymbolicLink()||!same(await realpath(dir),dir))
          fail("PROJECT_SNAPSHOT_SCOPE_MISMATCH");
      }
    }
    await guard();
    const live=await workstream.resolveExecutionContext({workspace_id:c.workspace_id},{mutation:false});
    if(live?.workspace_id!==c.workspace_id||live.workstream_id!==c.workstream_id||!same(live.root,root)
      ||live.workspace_type!=="isolated_worktree"||live.lifecycle_state!=="active"||live.healthy!==true
      ||!gitSha1Pattern.test(live.current_head??"")||/^0{40}$/u.test(live.current_head))
      fail("PROJECT_SNAPSHOT_SCOPE_MISMATCH");
    async function readToken() {
      await guard();
      const health=await journal.health.observe(c),verified=await journal.verify();
      if(health?.healthy!==true||health.effect_authorized!==false||!Array.isArray(verified?.events)
        ||!Array.isArray(verified.active_operations)||verified.head?.latest_sequence!==health.latest_sequence
        ||verified.head.latest_event_hash!==health.latest_event_hash)
        fail("PROJECT_SNAPSHOT_JOURNAL_UNSTABLE");
      const active=new Set(verified.active_operations);
      const mutationCount=verified.events.filter(e=>e.workspace_id===c.workspace_id
        &&e.stage==="operation_started"&&active.has(e.operation_id)&&eventRepresentsWorkspaceMutation(e)).length;
      await guard();
      return {generation:verified.head.latest_sequence,head_hash:verified.head.latest_event_hash,active_mutation_count:mutationCount};
    }
    async function git(cwd,args) {
      if(!same(cwd,root)||!Array.isArray(args)||![
        '["rev-parse","--verify","HEAD"]','["status","--porcelain=v1","-z","--untracked-files=all"]'
      ].includes(JSON.stringify(args)))fail("PROJECT_SNAPSHOT_SCOPE_MISMATCH");
      await guard();
      const result=await gitRunner(Object.freeze([...args]),Object.freeze({cwd:root}));
      if(typeof result?.stdout!=="string"||Buffer.byteLength(result.stdout,"utf8")>2*1024*1024
        ||result.exit_code!==0||result.execution_ok===false||result.signal!=null||result.timed_out
        ||result.truncated||result.stdout_truncated||result.stderr_truncated)
        fail("PROJECT_SNAPSHOT_GIT_OBSERVATION_INVALID");
      return result.stdout;
    }
    const snapshot=await computeWorkspaceSnapshotInternal({...live,...c},{},Object.freeze({readToken,git}));
    await guard();
    if(snapshot.head!==live.current_head)fail("PROJECT_SNAPSHOT_SOURCE_CHANGED");
    return snapshot;
  }
  return Object.freeze({capture});
}

async function computeWorkspaceSnapshotInternal(context, options, scoped) {
  if (!context?.root || !workspaceIdPattern.test(context.workspace_id)) throw new Error("A resolved workspace execution context is required for snapshot identity.");
  if (!isObject(options)) throw new Error("Workspace snapshot options must be an object.");
  if (options.afterArtifactCapture !== undefined && typeof options.afterArtifactCapture !== "function") {
    throw new Error("afterArtifactCapture must be a function when provided.");
  }
  if (options.afterArtifactCaptured !== undefined && typeof options.afterArtifactCaptured !== "function") {
    throw new Error("afterArtifactCaptured must be a function when provided.");
  }
  const captureConcurrency = options.captureConcurrency ?? DEV_WORKSPACE_SNAPSHOT_CAPTURE_CONCURRENCY;
  if (
    !Number.isSafeInteger(captureConcurrency)
    || captureConcurrency < 1
    || captureConcurrency > DEV_WORKSPACE_SNAPSHOT_MAX_CAPTURE_CONCURRENCY
  ) {
    throw new Error(`captureConcurrency must be between 1 and ${DEV_WORKSPACE_SNAPSHOT_MAX_CAPTURE_CONCURRENCY}.`);
  }
  const fingerprintRacyWindowMs = options.fingerprintRacyWindowMs ?? DEV_WORKSPACE_SNAPSHOT_FINGERPRINT_RACY_WINDOW_MS;
  if (!Number.isSafeInteger(fingerprintRacyWindowMs) || fingerprintRacyWindowMs < 0 || fingerprintRacyWindowMs > 60_000) {
    throw new Error("fingerprintRacyWindowMs must be an integer between 0 and 60000.");
  }
  if (options.allowMemoryFingerprintCache !== undefined && typeof options.allowMemoryFingerprintCache !== "boolean") {
    throw new Error("allowMemoryFingerprintCache must be a boolean when provided.");
  }
  if (options.allowParentSnapshotAuthority !== undefined && typeof options.allowParentSnapshotAuthority !== "boolean") {
    throw new Error("allowParentSnapshotAuthority must be a boolean when provided.");
  }
  // Integration roots share the source workspace ID, not its snapshot authority.
  // Capture the actual candidate locally and never publish into the source cache.
  if (context.workspace_type === "integration_worktree") {
    options = { ...options, allowParentSnapshotAuthority: false };
  }
  if (scoped) options={...options,workspaceSnapshotAuthorityClient:null,allowParentSnapshotAuthority:false};
  const allowMemoryFingerprintCache = !scoped && options.allowMemoryFingerprintCache !== false;
  const snapshotGit=scoped?.git ?? runSnapshotGit;

  const snapshotStartedAt = performance.now();
  const authorityAttempt = await tryReuseWorkspaceSnapshotFromAuthority(
    context,
    options,
    captureConcurrency,
  );
  if (authorityAttempt.snapshot) {
    return {
      ...authorityAttempt.snapshot,
      diagnostics: {
        ...authorityAttempt.snapshot.diagnostics,
        total_ms: elapsedSnapshotMs(snapshotStartedAt),
      },
    };
  }
  const authorityTelemetry = authorityAttempt.telemetry;
  const authoritySynchronization = await beginWorkspaceSnapshotAuthoritySynchronization(
    context,
    options,
    authorityTelemetry,
  );
  const authoritySynchronizationToken = authoritySynchronization.token;

  const timingTotals = {
    git_head_ms: 0,
    git_status_ms: 0,
    root_resolve_ms: 0,
    artifact_capture_ms: 0,
    manifest_finalize_ms: 0,
    consistency_recheck_ms: 0,
    fingerprint_version_recheck_ms: 0,
    fingerprint_version_recheck_count: 0,
  };
  let lastConsistencyReason = "unknown";

  for (let attempt = 1; attempt <= DEV_WORKSPACE_SNAPSHOT_MAX_CONSISTENCY_ATTEMPTS; attempt += 1) {
    const generationStart = scoped ? await scoped.readToken() : defaultJournal.getMutationToken(context.workspace_id);
    if (generationStart.active_mutation_count > 0) {
      lastConsistencyReason = "active_mutation_at_start";
      if (attempt < DEV_WORKSPACE_SNAPSHOT_MAX_CONSISTENCY_ATTEMPTS) {
        await delaySnapshotRetry(attempt);
        continue;
      }
      break;
    }

    let attempted;
    try {
      attempted = await computeWorkspaceSnapshotAttempt(context, {
        captureConcurrency,
        attempt,
        generation: generationStart.generation,
        racyWindowMs: fingerprintRacyWindowMs,
        allowMemoryFingerprintCache,
        afterArtifactCaptured: options.afterArtifactCaptured,
        scoped,
      });
    } catch (error) {
      if (error?.code !== "WORKSPACE_SNAPSHOT_ARTIFACT_CHANGED") throw error;
      lastConsistencyReason = error.consistency_reason ?? "artifact_changed_during_capture";
      if (attempt < DEV_WORKSPACE_SNAPSHOT_MAX_CONSISTENCY_ATTEMPTS) {
        await delaySnapshotRetry(attempt);
        continue;
      }
      break;
    }
    addSnapshotAttemptTimings(timingTotals, attempted.snapshot.diagnostics);
    if (attempted.snapshot.synthetic_test_fixture === true) {
      return {
        ...attempted.snapshot,
        diagnostics: {
          ...attempted.snapshot.diagnostics,
          total_ms: elapsedSnapshotMs(snapshotStartedAt),
          consistency_attempt_count: attempt,
          consistency_retry_count: attempt - 1,
          consistency_recheck_ms: timingTotals.consistency_recheck_ms,
          mutation_generation_start: generationStart.generation,
          mutation_generation_end: generationStart.generation,
          ...authorityTelemetry,
        },
      };
    }

    if (options.afterArtifactCapture) {
      await options.afterArtifactCapture({
        attempt,
        head: attempted.snapshot.head,
        manifest: attempted.snapshot.manifest,
      });
    }

    const consistencyRecheckStartedAt = performance.now();
    const recheckHead = (await snapshotGit(context.root, ["rev-parse", "--verify", "HEAD"])).trim().toLowerCase();
    const recheckStatus = await snapshotGit(context.root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    timingTotals.consistency_recheck_ms += elapsedSnapshotMs(consistencyRecheckStartedAt);

    let artifactVersionsStable = true;
    if (recheckHead === attempted.snapshot.head && recheckStatus === attempted.raw_status) {
      const versionRecheckStartedAt = performance.now();
      const versionRecheck = await mapSnapshotArtifactsBounded(
        attempted.artifact_version_checks,
        captureConcurrency,
        (entry) => recheckSnapshotArtifactVersionWithinRoot(
          attempted.resolved_repository_root,
          attempted.real_repository_root,
          entry,
        ),
      );
      timingTotals.fingerprint_version_recheck_ms += elapsedSnapshotMs(versionRecheckStartedAt);
      timingTotals.fingerprint_version_recheck_count += attempted.artifact_version_checks.length;
      artifactVersionsStable = versionRecheck.results.every(Boolean);
    }

    const generationEnd = scoped ? await scoped.readToken() : defaultJournal.getMutationToken(context.workspace_id);
    let consistencyReason = null;
    if (generationEnd.active_mutation_count > 0) consistencyReason = "active_mutation_at_end";
    else if (generationEnd.generation !== generationStart.generation
      || (scoped && generationEnd.head_hash !== generationStart.head_hash)) consistencyReason = "mutation_generation_changed";
    else if (recheckHead !== attempted.snapshot.head) consistencyReason = "head_changed";
    else if (recheckStatus !== attempted.raw_status) consistencyReason = "status_changed";
    else if (!artifactVersionsStable) consistencyReason = "artifact_version_changed";

    if (consistencyReason === null) {
      const fingerprintCachePublish = scoped ? {memory:false,persistent:false} : await publishSnapshotFingerprintCache(
        context.workspace_id,
        attempted.snapshot.head,
        generationEnd.generation,
        attempted.fingerprint_entries,
      );
      const exactSnapshot = {
        ...attempted.snapshot,
        diagnostics: {
          ...attempted.snapshot.diagnostics,
          git_head_ms: timingTotals.git_head_ms,
          git_status_ms: timingTotals.git_status_ms,
          root_resolve_ms: timingTotals.root_resolve_ms,
          artifact_capture_ms: timingTotals.artifact_capture_ms,
          manifest_finalize_ms: timingTotals.manifest_finalize_ms,
          consistency_attempt_count: attempt,
          consistency_retry_count: attempt - 1,
          consistency_recheck_ms: timingTotals.consistency_recheck_ms,
          mutation_generation_start: generationStart.generation,
          mutation_generation_end: generationEnd.generation,
          fingerprint_version_recheck_ms: timingTotals.fingerprint_version_recheck_ms,
          fingerprint_version_recheck_count: timingTotals.fingerprint_version_recheck_count,
          fingerprint_cache_published: fingerprintCachePublish.memory || fingerprintCachePublish.persistent,
          fingerprint_cache_persistent_published: fingerprintCachePublish.persistent,
          ...authorityTelemetry,
        },
      };
      const publishedAuthorityTelemetry = await publishWorkspaceSnapshotToAuthority(
        context,
        exactSnapshot,
        options,
        authorityTelemetry,
        authoritySynchronizationToken,
      );
      return {
        ...exactSnapshot,
        diagnostics: {
          ...exactSnapshot.diagnostics,
          ...publishedAuthorityTelemetry,
          total_ms: elapsedSnapshotMs(snapshotStartedAt),
        },
      };
    }

    lastConsistencyReason = consistencyReason;
    if (attempt < DEV_WORKSPACE_SNAPSHOT_MAX_CONSISTENCY_ATTEMPTS) {
      await delaySnapshotRetry(attempt);
    }
  }

  const error = new Error(`Workspace snapshot remained unstable after ${DEV_WORKSPACE_SNAPSHOT_MAX_CONSISTENCY_ATTEMPTS} attempts (${lastConsistencyReason}).`);
  error.code = "WORKSPACE_SNAPSHOT_UNSTABLE";
  error.consistency_reason = lastConsistencyReason;
  error.consistency_attempt_count = DEV_WORKSPACE_SNAPSHOT_MAX_CONSISTENCY_ATTEMPTS;
  throw error;
}

export async function findLatestMatchingProducer({ workspaceId, artifactPath, sha256 }) {
  if (!workspaceIdPattern.test(workspaceId) || typeof artifactPath !== "string" || !sha256Pattern.test(String(sha256).toLowerCase())) return null;
  const verification = await defaultJournal.verify();
  const normalizedPath = artifactPath.replaceAll("\\", "/");
  const targetSha = String(sha256).toLowerCase();
  const candidates = verification.events
    .filter((event) => event.workspace_id === workspaceId)
    .filter((event) => ["operation_completed", "operation_recovered"].includes(event.stage))
    .filter((event) => event.targets.some((target) => target.path === normalizedPath && target.after?.exists === true && target.after?.sha256 === targetSha))
    .sort((a, b) => b.sequence - a.sequence);
  return candidates[0]?.operation_id ?? null;
}
