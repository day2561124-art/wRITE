import { formalClaimResponseProperties, formalClaimRelationResponseProperties } from "./world-simulation-post-encoding-claim-continuation-service.mjs";
import { formalGoalPlanIntentProperties } from "./world-simulation-formal-goal-plan-intent-contract.mjs";
import {loadTRPGGMBridge,trpgPublicToolDefinition,createWorkbenchTransportBoundary,trpgGatewayFailureCode} from './mcp-trpg-gm-bridge.mjs';
import { fingerprintMcpMutationRequest, normalizeMcpReconciliationKey, MCP_RECONCILIATION_KEY_PATTERN_SOURCE } from "./mcp-operation-reconciliation-context.mjs";
import "./mcp-stdio-guard.mjs";
import {performance} from "node:perf_hooks";
import {REQUEST_TRACE_META_KEY,attachTraceIpc,publishTrace,runRequestTrace,traceId,traceSpan} from "./mcp-request-tracing.mjs";
if(process.env.MCP_REQUEST_TRACING==='1')attachTraceIpc();
import { createRuntimeReadiness } from "./mcp-runtime-readiness.mjs";
import { attachPiInspector, createPiInspectionClient } from "./pi-durable-worker-protocol.mjs";
const parentPiInspection = process.argv.includes('--pi-parent-inspection')
  ? createPiInspectionClient(process, { timeoutMs: 90_000 })
  : null;
import { preserveWorkstreamPrewriteFailure } from "./mcp-workstream-prewrite-failure.mjs";
import { markPowerShellPreDispatchFailure, preservePowerShellPreDispatchFailure } from "./mcp-powershell-predispatch-failure.mjs";
import { chatgpt_bridge_save_settlement_report } from "./mcp-direct-pasted-chapter-settlement-wrapper.mjs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  assertExactPath,
  assertPathInside,
  projectPaths,
  projectRoot,
  resolveCandidateMarkdownPath,
  resolveGeneratedMarkdownPath,
  resolveProjectPath,
} from "./project-paths.mjs";
import {
  atomicWriteFile,
  commitFileTransaction,
} from "./file-transactions.mjs";
import {
  get_creative_task_status,
  list_creative_task_types,
  run_creative_task,
} from "./mcp-creative-task-tools.mjs";
import {
  build_gpt_writing_context,
  get_gpt_writing_context_bundle,
  list_gpt_writing_context_bundles,
} from "./mcp-gpt-writing-context-tools.mjs";
import {
  get_writing_candidate_detail,
  list_writing_candidates,
  save_chat_output_as_writing_candidate,
} from "./mcp-chat-output-candidate-tools.mjs";
import {
  build_candidate_proofing_context,
  get_candidate_proofing_context,
  get_proof_report_detail,
  list_candidate_proofing_contexts,
  list_proof_reports,
  save_chat_output_as_proof_report,
} from "./mcp-candidate-proofing-tools.mjs";
import {
  get_writing_candidate_adoption_request,
  list_writing_candidate_adoption_requests,
  request_writing_candidate_adoption,
} from "./mcp-candidate-adoption-request-tools.mjs";
import {
  get_adopted_writing_detail,
  list_adopted_writings,
} from "./mcp-adopted-writing-tools.mjs";
import {
  build_adopted_writing_settlement_context,
  build_pending_engine_candidate_from_settlement_report,
  get_adopted_writing_settlement_context,
  get_foreshadowing_settlement_surface,
  get_settlement_report_detail,
  list_adopted_writing_settlement_contexts,
  list_settlement_reports,
  save_chat_output_as_settlement_report,
} from "./mcp-adopted-writing-settlement-tools.mjs";
import {
  build_pending_engine_candidate_review,
  get_pending_engine_candidate_review,
  list_pending_engine_candidate_reviews,
  request_pending_engine_candidate_activation,
} from "./mcp-pending-engine-candidate-review-tools.mjs";
import {
  chatgpt_bridge_build_proofing_context,
  chatgpt_bridge_build_settlement_context,
  chatgpt_bridge_build_writing_context,
  chatgpt_bridge_build_full_neural_writing_handoff,
  chatgpt_bridge_begin_external_brain_writing_session,
  chatgpt_bridge_review_draft_ephemeral,
  chatgpt_bridge_use_scene_planner,
  chatgpt_bridge_use_character_simulator,
  chatgpt_bridge_use_neural_critic,
  chatgpt_bridge_use_style_drift_detector,
  chatgpt_bridge_use_over_governance_detector,
  chatgpt_bridge_use_writing_card_director,
  chatgpt_bridge_use_final_polisher,
  chatgpt_bridge_get_entity_registry_summary,
  chatgpt_bridge_search_canon_entities,
  chatgpt_bridge_get_canon_entity_detail,
  chatgpt_bridge_get_entity_conflicts,
  chatgpt_bridge_get_entity_registry_provenance,
  chatgpt_bridge_get_current_inputs,
  chatgpt_bridge_get_foreshadowing_settlement_surface,
  chatgpt_bridge_get_foreshadowing_settlement_operator_ledger_surface,
  chatgpt_bridge_get_workbench_status,
  chatgpt_bridge_request_adoption,
  chatgpt_bridge_run_full_neural_writing_pipeline,
  chatgpt_bridge_save_candidate,
  chatgpt_bridge_save_proof_report,
  chatgpt_bridge_visual_library_ui_import_flow_preview
} from "./mcp-chatgpt-bridge-tools.mjs";
import {
  chatgpt_bridge_begin_world_simulation_session,
  chatgpt_bridge_prepare_world_turn,
  chatgpt_bridge_submit_world_character_deliberation,
  chatgpt_bridge_submit_world_character_action,
  chatgpt_bridge_resolve_world_turn,
  chatgpt_bridge_use_world_scene_causal_analyzer,
  chatgpt_bridge_use_world_perception_filter,
  chatgpt_bridge_use_world_memory_retriever,
  chatgpt_bridge_use_world_character_cognition,
  chatgpt_bridge_use_world_action_proposer,
  chatgpt_bridge_use_world_agency_guard,
  chatgpt_bridge_use_world_consistency_critic,
} from "./mcp-world-simulation-tools.mjs";
import {
  isMcpResourceAllowedForProfile,
  isWorldSimulationMcpToolName,
  summarizeWorldSimulationMcpAuditArguments,
  summarizeWorldSimulationMcpAuditOutput,
} from "./world-simulation-mcp-boundary-service.mjs";
import {
  approval_queue_bridge_readiness_report,
} from "./mcp-approval-queue-readiness-tools.mjs";
import {
  chatgptBridgeGetVisualAsset,
  chatgptBridgeSearchVisualAssets,
} from "./chatgpt-visual-reference-bridge-service.mjs";
import { readonlyTools } from "./mcp-readonly-tools.mjs";
import {
  DEV_LIST_MAX_ENTRIES,
  DEV_READ_MAX_BYTES,
  DEV_READ_RANGE_MAX_START_LINE,
  DEV_SEARCH_MAX_RESULTS,
  dev_list_directory,
  dev_read_file,
  dev_read_file_range,
  dev_search_files,
} from "./mcp-development-readonly-tools.mjs";
import {
  DEV_GIT_DIFF_MODES,
  dev_git_diff,
  dev_git_diff_check,
  dev_git_status,
} from "./mcp-development-readonly-tools.mjs";
import {
  DEV_APPLY_PATCH_MAX_TEXT_CHARACTERS,
  DEV_CREATE_FILE_MAX_TEXT_CHARACTERS,
  DEV_GIT_COMMIT_MAX_PATHS,
  DEV_GIT_COMMIT_MESSAGE_MAX_CHARACTERS,
  DEV_GIT_REMOTE_STATUS_MAX_COMMITS,
  dev_apply_patch,
  dev_create_directory,
  dev_create_file,
  dev_delete_file,
  dev_get_file_info,
  dev_git_commit,
  dev_git_push,
  dev_git_remote_status,
  dev_move_path,
} from "./mcp-development-write-tools.mjs";
import {
  DEV_TEST_SUITES,
  dev_run_tests,
} from "./mcp-development-test-tools.mjs";
import { createPiProjectMcpIngress } from "./pi-project-execution-binding.mjs";
import { createPiProductionRouteStore } from "./pi-production-execution-route.mjs";
import { createPiProductionExecutionController, guardPiDirectExecution } from "./pi-production-execution-controller.mjs";
import { adaptPiEngineeringIngress } from "./pi-engineering-ingress.mjs";
import { createPiEngineeringApprovalSource, loadPiEngineeringApprovalBindings } from "./pi-engineering-approval-source.mjs";
import { createPiTaskAuthorizationStore, createPiTaskPolicy } from "./pi-task-authorization.mjs";
import { createPiStandingAuthorizationReader } from "./pi-standing-authorization.mjs";
import { createPiLifecycleScopeVerifier } from "./pi-lifecycle-scope.mjs";
import { dev_pi_runtime_status, dev_pi_execute_readonly } from "./mcp-pi-agent-tools.mjs";
import { PI_READ_ONLY_LIMITS } from "./pi-codemode-bridge.mjs";
import {
  POWERSHELL_MAINTENANCE_COMMAND_MAX_CHARACTERS,
  POWERSHELL_MAINTENANCE_DEFAULT_TIMEOUT_MS,
  POWERSHELL_MAINTENANCE_MAX_TIMEOUT_MS,
  powershell_admin_run,
  powershell_run,
  powershell_isolated_run,
  usesScopedAdminDispatcherRoot,
} from "./mcp-powershell-maintenance-tools.mjs";
import {
  DEV_WORKSTREAM_ID_PATTERN_SOURCE,
  DEV_WORKSPACE_EXECUTION_ID_PATTERN_SOURCE,
  DEV_WORKSPACE_ID_PATTERN_SOURCE,
  DEV_WORKSPACE_MAX_LIST_RESULTS,
  DEV_WORKSPACE_STATES,
  DEV_WORKSPACE_TYPES,
  DEV_WORKSTREAM_LIST_LIFECYCLES,
  DEV_WORKSTREAM_MAX_DEPENDENCIES,
  DEV_WORKSTREAM_MAX_LABEL_CHARACTERS,
  DEV_WORKSTREAM_MAX_LIST_RESULTS,
  DEV_WORKSTREAM_MAX_METADATA_PROPERTIES,
  DEV_WORKSTREAM_MAX_METADATA_STRING_CHARACTERS,
  DEV_WORKSTREAM_MAX_SCOPE_ENTRIES,
  DEV_WORKSTREAM_MAX_SCOPE_ITEM_CHARACTERS,
  DEV_WORKSTREAM_MODES,
  DEV_WORKSTREAM_MUTABLE_STATES,
  DEV_WORKSTREAM_PURPOSES,
  DEV_WORKSTREAM_TERMINAL_STATES,
  DEV_WORKSTREAM_STATES,
  dev_workspace_begin_workstream,
  dev_workspace_create_isolated,
  dev_workspace_end_workstream,
  dev_workspace_get_workspace,
  dev_workspace_get_workstream,
  dev_workspace_list_workspaces,
  dev_workspace_lock_owner_status,
  dev_workspace_list_workstreams,
  dev_workspace_lock,
  dev_workspace_remove_isolated,
  dev_workspace_status,
  dev_workspace_unlock,
  dev_workspace_update_workstream,
  resolveDevWorkspaceExecutionContext,
} from "./mcp-development-workstream-tools.mjs";
import {
  DEV_INTEGRATION_CANDIDATE_ID_PATTERN_SOURCE,
  DEV_INTEGRATION_MAX_LIST_RESULTS,
  DEV_INTEGRATION_STATES,
  dev_workspace_get_integration_candidate,
  dev_workspace_integrate,
  dev_workspace_integration_preflight,
  dev_workspace_list_integration_candidates,
  dev_workspace_validate_integration,
} from "./mcp-development-integration-tools.mjs";
import {
  DEV_JOURNAL_MAX_QUERY_RESULTS,
  executeReconciledMcpMutation,
  DEV_OPERATION_ID_PATTERN_SOURCE,
  assertDevJournalMutationAllowed,
  dev_workspace_get_operation,
  dev_workspace_get_provenance,
  dev_workspace_journal_status,
  dev_workspace_list_operations,
  initializeDevJournalRuntime,
} from "./mcp-development-journal-tools.mjs";
import { isJournalIsolationFailure, journalMutationDetails, preserveJournalIsolationFailure } from "./mcp-development-journal-isolation.mjs";
import {
  DEV_CHECKPOINT_ID_PATTERN_SOURCE,
  DEV_CHECKPOINT_MAX_LIST_RESULTS,
  DEV_CHECKPOINT_STATES,
  dev_workspace_checkpoint_gc,
  dev_workspace_checkpoint_status,
  dev_workspace_compare_checkpoint,
  dev_workspace_create_checkpoint,
  dev_workspace_delete_checkpoint,
  dev_workspace_get_checkpoint,
  dev_workspace_list_checkpoints,
  dev_workspace_read_checkpoint_file,
  dev_workspace_recover_checkpoint,
  initializeDevCheckpointRuntime,
} from "./mcp-development-checkpoint-tools.mjs";
import {
  DEV_TRANSACTION_ID_PATTERN_SOURCE,
  DEV_TRANSACTION_MAX_LIST_RESULTS,
  DEV_TRANSACTION_STATES,
  dev_workspace_get_transaction,
  dev_workspace_list_transactions,
  dev_workspace_restore_checkpoint_in_place,
  dev_workspace_transaction_status,
  initializeDevTransactionRuntime,
} from "./mcp-development-transaction-tools.mjs";
import {
  DEV_CLEANUP_MAX_ITEM_PREVIEW,
  DEV_CLEANUP_MAX_LIST_RESULTS,
  DEV_CLEANUP_PROPOSAL_ID_PATTERN_SOURCE,
  DEV_RETIREMENT_APPROVAL_ID_PATTERN_SOURCE,
  DEV_RETIREMENT_APPROVAL_STATUSES,
  DEV_RETIREMENT_MAX_CONFIRM_BATCH,
  DEV_RETIREMENT_MAX_LIST_RESULTS,
  dev_cleanup_approve_proposal,
  dev_cleanup_create_storage_proposal,
  dev_cleanup_execute_proposal,
  dev_cleanup_get_proposal,
  dev_cleanup_list_proposals,
  dev_cleanup_scan_storage,
  dev_external_brain_confirm_retirement_approvals,
  dev_external_brain_list_retirement_approvals,
  dev_external_brain_scan_retirement_approvals,
} from "./mcp-development-cleanup-tools.mjs";
import { redactProcessOutput } from "./process-control.mjs";
import { getEngineComponentsStatus } from "./engine-component-registry.mjs";
import {
  get_active_engine_dependency_status,
} from "./mcp-active-engine-dependency-tools.mjs";
import { sourceFilePath } from "./source-registry.mjs";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = projectRoot;
const toolsDir = path.join(__dirname, "tools");

const serverInfo = {
  name: "armed-academy-fiction-engine",
  version: "0.1.0",
};

process.on("uncaughtExceptionMonitor", (error, origin) => {
  console.error(
    `[mcp-server fatal] uncaughtException origin=${origin} pid=${process.pid}`,
    error,
  );
});

process.once("exit", (code) => {
  if (code !== 0) {
    console.error(`[mcp-server exit] pid=${process.pid} code=${code}`);
  }
});

let stdinEndedNormally = false;
process.stdin.once("end", () => {
  stdinEndedNormally = true;
});
process.stdin.once("close", () => {
  if (!stdinEndedNormally) {
    console.error(`[mcp-server stdin-close-unexpected] pid=${process.pid}`);
  }
});

const defaultProtocolVersion = "2024-11-05";
const maxChildOutputBytes = 20 * 1024 * 1024;
const defaultTimeoutMs = 120_000;
const outputLogsRoot = path.join(rootDir, "data", "outputs", "logs");
const mcpAuditLogPath = path.join(outputLogsRoot, "mcp_tool_audit.jsonl");
const mcpAuditIntentDir = path.join(outputLogsRoot, "mcp_audit_intents");

const dataPaths = {
  activeEngine: sourceFilePath("active_engine"),
  activeWritingCard: sourceFilePath("active_writing_card"),
  activeProofingCard: sourceFilePath("active_proofing_card"),
  activeLongline: sourceFilePath("active_longline"),
  compressedRules: sourceFilePath("compressed_error_rules"),
};

const jsonlStatePaths = [
  path.join(rootDir, "data", "error_report_db", "canon_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "character_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "dialogue_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "pacing_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "battle_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "preference_errors.jsonl"),
  path.join(rootDir, "data", "feedback_db", "pending_error_reports.jsonl"),
  path.join(rootDir, "data", "feedback_db", "accepted_drafts.jsonl"),
  path.join(rootDir, "data", "feedback_db", "rejected_drafts.jsonl"),
  path.join(rootDir, "data", "feedback_db", "revision_pairs.jsonl"),
  path.join(rootDir, "data", "feedback_db", "preference_pairs.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "draft_index.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "proof_report_index.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "settlement_proposal_index.jsonl"),
  mcpAuditLogPath,
];

const auditWatchedPaths = [
  ...Object.values(dataPaths),
  path.join(rootDir, "data", "error_report_db", "canon_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "character_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "dialogue_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "pacing_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "battle_errors.jsonl"),
  path.join(rootDir, "data", "error_report_db", "preference_errors.jsonl"),
  path.join(rootDir, "data", "feedback_db", "pending_error_reports.jsonl"),
  path.join(rootDir, "data", "feedback_db", "accepted_drafts.jsonl"),
  path.join(rootDir, "data", "feedback_db", "rejected_drafts.jsonl"),
  path.join(rootDir, "data", "feedback_db", "revision_pairs.jsonl"),
  path.join(rootDir, "data", "feedback_db", "preference_pairs.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "draft_index.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "proof_report_index.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "settlement_proposal_index.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "policy_imports.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "error_report_commits.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "compressed_rule_candidate_index.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "compressed_rule_updates.jsonl"),
  path.join(rootDir, "data", "outputs", "logs", "engine_activations.jsonl"),
];

const resourceDefinitions = [
  {
    uri: "armed-academy://project/readme",
    name: "README.md",
    description: "Project operating manual and local tool workflow.",
    mimeType: "text/markdown",
    filePath: path.join(rootDir, "README.md"),
  },
  {
    uri: "armed-academy://project/skill",
    name: "SKILL.md",
    description: "Fiction-agent system specification.",
    mimeType: "text/markdown",
    filePath: path.join(rootDir, "SKILL.md"),
  },
  {
    uri: "armed-academy://canon/active_engine",
    name: "Canon DB active engine",
    description: "Highest-authority active canon engine.",
    mimeType: "text/markdown",
    filePath: dataPaths.activeEngine,
  },
  {
    uri: "armed-academy://writing-policy/active_writing_card",
    name: "Writing Policy active card",
    description: "Active prose-writing policy card.",
    mimeType: "text/markdown",
    filePath: dataPaths.activeWritingCard,
  },
  {
    uri: "armed-academy://proofing-policy/active_proofing_card",
    name: "Proofing Policy active card",
    description: "Active proofing policy or missing-source guard.",
    mimeType: "text/markdown",
    filePath: dataPaths.activeProofingCard,
  },
  {
    uri: "armed-academy://longline/active_longline",
    name: "Longline active index",
    description: "Active longline boundary index.",
    mimeType: "text/markdown",
    filePath: dataPaths.activeLongline,
  },
  {
    uri: "armed-academy://error-report/compressed_rules",
    name: "Compressed error rules",
    description: "Compressed Error Report DB rules used by prompt builder.",
    mimeType: "text/markdown",
    filePath: dataPaths.compressedRules,
  },
  {
    uri: "armed-academy://outputs/current_prompt",
    name: "Current prompt",
    description: "Full current prompt bundle output.",
    mimeType: "text/markdown",
    filePath: path.join(rootDir, "data", "outputs", "current_prompt.md"),
  },
  {
    uri: "armed-academy://outputs/generation_context",
    name: "Generation context",
    description: "Compact generation context output.",
    mimeType: "text/markdown",
    filePath: path.join(rootDir, "data", "outputs", "generation_context.md"),
  },
  {
    uri: "armed-academy://outputs/retrieval_context",
    name: "Retrieval context",
    description: "Latest retrieval context output.",
    mimeType: "text/markdown",
    filePath: path.join(rootDir, "data", "outputs", "retrieval_context.md"),
  },
  {
    uri: "armed-academy://outputs/task_prompt",
    name: "Task prompt",
    description: "Latest task prompt output.",
    mimeType: "text/markdown",
    filePath: path.join(rootDir, "data", "outputs", "task_prompt.md"),
  },
  {
    uri: "armed-academy://memory/canon",
    name: "Canon memory",
    description: "Canon memory cache.",
    mimeType: "application/json",
    filePath: path.join(rootDir, "data", "memory_store", "canon_memory.json"),
  },
  {
    uri: "armed-academy://memory/preference",
    name: "Preference memory",
    description: "Preference memory cache.",
    mimeType: "application/json",
    filePath: path.join(rootDir, "data", "memory_store", "preference_memory.json"),
  },
  {
    uri: "armed-academy://memory/working",
    name: "Working memory",
    description: "Working memory cache.",
    mimeType: "application/json",
    filePath: path.join(rootDir, "data", "memory_store", "working_memory.json"),
  },
  ...jsonlStatePaths.map((filePath) => ({
    uri: `armed-academy://jsonl/${normalizePath(filePath).replaceAll("/", ":")}`,
    name: normalizePath(filePath),
    description: "Tracked JSONL database or output log.",
    mimeType: "application/jsonl",
    filePath,
  })),
];

const resourceRegistry = new Map(resourceDefinitions.map((resource) => [resource.uri, resource]));

const promptDefinitions = [
  {
    name: "generate_chapter",
    description: "Generate the next chapter candidate without updating canon.",
    filePath: path.join(rootDir, "prompts", "generate_chapter.md"),
    arguments: [
      {
        name: "task",
        description: "Specific chapter-generation task or user request.",
        required: false,
      },
      {
        name: "query",
        description: "Suggested retrieval keywords for context search.",
        required: false,
      },
    ],
  },
  {
    name: "proofread_draft",
    description: "Proofread a candidate draft before formal adoption.",
    filePath: path.join(rootDir, "prompts", "proofread_draft.md"),
    arguments: [
      {
        name: "draft_id",
        description: "Optional saved draft ID or draft label.",
        required: false,
      },
    ],
  },
  {
    name: "settle_chapter",
    description: "Prepare settlement suggestions from explicitly adopted chapter text.",
    filePath: path.join(rootDir, "prompts", "settle_chapter.md"),
    arguments: [
      {
        name: "chapter",
        description: "Chapter label being settled.",
        required: false,
      },
    ],
  },
  {
    name: "compress_errors",
    description: "Compress formal error reports into stable high-frequency rules.",
    filePath: path.join(rootDir, "prompts", "compress_errors.md"),
    arguments: [
      {
        name: "source_scope",
        description: "Optional formal error-report source range to compress.",
        required: false,
      },
    ],
  },
  {
    name: "rewrite_by_errors",
    description: "Rewrite a candidate draft using Canon Guard and relevant error reports.",
    filePath: path.join(rootDir, "prompts", "rewrite_by_errors.md"),
    arguments: [
      {
        name: "draft_id",
        description: "Optional saved draft ID or draft label.",
        required: false,
      },
      {
        name: "error_focus",
        description: "Optional error category or rule focus.",
        required: false,
      },
    ],
  },
];

const promptRegistry = new Map(promptDefinitions.map((prompt) => [prompt.name, prompt]));

function usage() {
  return [
    "Usage:",
    "  node server/src/mcp-server.mjs",
    "",
    "Transport:",
    "  JSON-RPC 2.0 over stdio. Supports newline-delimited JSON and Content-Length framing.",
    "  Maximum message body: 16 MiB. Maximum Content-Length header: 8 KiB.",
    "  Maximum messages awaiting dispatch: 256.",
    "  Maximum responses awaiting stdout: 256; input resumes at 128.",
    "",
    "Supported MCP methods:",
    "  initialize",
    "  tools/list",
    "  tools/call",
    "  ping",
    "  resources/list",
    "  resources/read",
    "  prompts/list",
    "  prompts/get",
    "",
    "Example smoke test:",
    "  Send initialize, notifications/initialized, tools/list, then tools/call over stdin.",
  ].join("\n");
}

function hashText(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizePath(filePath) {
  return path.relative(rootDir, filePath).replaceAll(path.sep, "/");
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textContent(text) {
  return {
    content: [
      {
        type: "text",
        text,
      },
    ],
  };
}

function jsonContent(value) {
  return textContent(JSON.stringify(value, null, 2));
}

function assertObject(value, name = "arguments") {
  if (!isObject(value)) {
    throw new Error(`${name} must be an object.`);
  }
}

function optionalString(value, field) {
  if (value === undefined || value === null || value === "") {
    return "";
  }
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string.`);
  }
  return value;
}

function requiredString(args, field) {
  const value = optionalString(args[field], field).trim();
  if (!value) {
    throw new Error(`${field} is required.`);
  }
  return value;
}

function optionalBoolean(value, field) {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value !== "boolean") {
    throw new Error(`${field} must be a boolean.`);
  }
  return value;
}

function optionalInteger(value, field, fallback = 0) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer.`);
  }
  return value;
}

function pushValue(argv, flag, value) {
  if (value === undefined || value === null || value === "") {
    return;
  }
  argv.push(flag, String(value));
}

function pushFlag(argv, flag, value) {
  if (value) {
    argv.push(flag);
  }
}

function pushRepeated(argv, flag, values, field) {
  if (values === undefined || values === null) {
    return;
  }

  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
    throw new Error(`${field} must be an array of strings.`);
  }

  const list = values;
  for (const value of list) {
    if (value.trim()) {
      argv.push(flag, value);
    }
  }
}

async function runNodeTool(scriptName, argv, timeoutMs = defaultTimeoutMs) {
  const scriptPath = path.join(toolsDir, scriptName);
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...argv], {
      cwd: rootDir,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: maxChildOutputBytes,
    });

    return [
      stdout.trimEnd(),
      stderr.trimEnd() ? `\n[stderr]\n${stderr.trimEnd()}` : "",
    ].filter(Boolean).join("\n");
  } catch (error) {
    const stdout = String(error.stdout ?? "").trimEnd();
    const stderr = String(error.stderr ?? "").trimEnd();
    const details = [
      `Tool failed: ${scriptName}`,
      `Exit code: ${error.code ?? "unknown"}`,
      stdout ? `\n[stdout]\n${stdout}` : "",
      stderr ? `\n[stderr]\n${stderr}` : "",
      error.message ? `\n[message]\n${error.message}` : "",
    ].filter(Boolean).join("\n");
    throw new Error(details);
  }
}

async function fileSnapshot(filePath, includeText = false) {
  try {
    const [text, stats] = await Promise.all([
      readFile(filePath, "utf8"),
      stat(filePath),
    ]);
    const snapshot = {
      path: normalizePath(filePath),
      exists: true,
      bytes: stats.size,
      modified_at: stats.mtime.toISOString(),
      sha256: hashText(text),
    };
    if (includeText) {
      snapshot.text = text;
    }
    return snapshot;
  } catch (error) {
    if (error.code === "ENOENT") {
      return {
        path: normalizePath(filePath),
        exists: false,
        bytes: 0,
        modified_at: null,
        sha256: null,
      };
    }
    throw error;
  }
}

async function jsonlSnapshot(filePath) {
  try {
    const [text, stats] = await Promise.all([
      readFile(filePath, "utf8"),
      stat(filePath),
    ]);
    const lines = text.split(/\r?\n/).filter((line) => line.trim()).length;
    return {
      path: normalizePath(filePath),
      exists: true,
      records: lines,
      bytes: stats.size,
      modified_at: stats.mtime.toISOString(),
      sha256: hashText(text),
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return {
        path: normalizePath(filePath),
        exists: false,
        records: 0,
        bytes: 0,
        modified_at: null,
        sha256: null,
      };
    }
    throw error;
  }
}

async function auditSnapshot(filePath) {
  try {
    const [text, stats] = await Promise.all([
      readFile(filePath, "utf8"),
      stat(filePath),
    ]);
    return {
      path: normalizePath(filePath),
      exists: true,
      bytes: stats.size,
      modified_at: stats.mtime.toISOString(),
      sha256: hashText(text),
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return {
        path: normalizePath(filePath),
        exists: false,
        bytes: 0,
        modified_at: null,
        sha256: null,
      };
    }
    throw error;
  }
}

async function auditSnapshotMap() {
  const snapshots = await Promise.all(auditWatchedPaths.map((filePath) => auditSnapshot(filePath)));
  return new Map(snapshots.map((snapshot) => [snapshot.path, snapshot]));
}

function diffAuditSnapshots(before, after) {
  const changed = [];
  const allPaths = new Set([...before.keys(), ...after.keys()]);

  for (const filePath of allPaths) {
    const previous = before.get(filePath) ?? { exists: false, bytes: 0, sha256: null };
    const current = after.get(filePath) ?? { exists: false, bytes: 0, sha256: null };
    if (previous.exists !== current.exists || previous.sha256 !== current.sha256 || previous.bytes !== current.bytes) {
      changed.push({
        path: filePath,
        previous: {
          exists: previous.exists,
          bytes: previous.bytes,
          sha256: previous.sha256,
        },
        current: {
          exists: current.exists,
          bytes: current.bytes,
          sha256: current.sha256,
        },
      });
    }
  }

  return changed;
}

function truncateText(value, limit = 160) {
  const text = String(value ?? "");
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}... [truncated ${text.length - limit} chars]`;
}

function summarizeInputValue(value, key = "") {
  if (typeof value === "string") {
    const omitPreview = ["newText", "oldText", "raw_story_text"].includes(key);
    return {
      type: "string",
      length: value.length,
      sha256: hashText(value),
      ...(omitPreview
        ? { sensitive_payload_preview_omitted: true }
        : { preview: truncateText(key === "message" ? redactProcessOutput(value) : value) }),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => summarizeInputValue(item, key));
  }

  if (isObject(value)) {
    const summary = {};
    for (const [key, nestedValue] of Object.entries(value)) {
      summary[key] = summarizeInputValue(nestedValue, key);
    }
    return summary;
  }

  return value ?? null;
}

function summarizeToolArguments(args, toolName = "") {
  if (isWorldSimulationMcpToolName(toolName)) {
    return summarizeWorldSimulationMcpAuditArguments(args);
  }
  if (toolName === "blender_edit_scene") {
    return {
      scene: summarizeInputValue(args.scene),
      scene_id: summarizeInputValue(args.scene_id),
      operations: summarizeInputValue(JSON.stringify(args.operations ?? null), "newText"),
      operation_count: Array.isArray(args.operations) ? args.operations.length : null,
    };
  }
  const summary = {};
  for (const [key, value] of Object.entries(args)) {
    if (["powershell_run", "powershell_admin_run"].includes(toolName) && key === "command" && typeof value === "string") {
      summary[key] = {
        type: "string",
        length: value.length,
        sha256: hashText(value),
        sensitive_payload_preview_omitted: true,
      };
      continue;
    }
    if (toolName === "dev_create_file" && key === "content" && typeof value === "string") {
      summary[key] = {
        type: "string",
        length: value.length,
        sha256: hashText(value),
        sensitive_payload_preview_omitted: true,
      };
      continue;
    }
    summary[key] = summarizeInputValue(value, key);
  }
  return summary;
}

function confirmationId(args) {
  if (typeof args.confirm === "string" && args.confirm.trim()) {
    return args.confirm.trim();
  }
  if (args.confirmAdopted === true) {
    return "confirmAdopted=true";
  }
  return null;
}

function confirmationGuardError(tool, args) {
  const metadata = tool.inputSchema?.["x-confirmation"];
  if (!metadata) {
    return "";
  }

  const whenMatches = Object.entries(metadata.when ?? {})
    .every(([field, value]) => args[field] === value);
  const unlessMatches = Object.entries(metadata.unless ?? {})
    .every(([field, value]) => args[field] === value);

  if (!whenMatches || (Object.keys(metadata.unless ?? {}).length > 0 && unlessMatches)) {
    return "";
  }

  return args[metadata.field] === metadata.requiredValue ? "" : metadata.message;
}

function auditOutputSummary(result, toolName = "") {
  if (isWorldSimulationMcpToolName(toolName)) {
    return summarizeWorldSimulationMcpAuditOutput(result);
  }
  const text = Array.isArray(result?.content)
    ? result.content.map((item) => item?.text ?? "").join("\n")
    : "";
  if (["powershell_run", "powershell_admin_run"].includes(toolName)) {
    try {
      const payload = JSON.parse(text);
      return {
        is_error: result?.isError === true,
        elevated: payload.elevated === true,
        execution_ok: payload.execution_ok === true,
        ok: payload.ok === true,
        command_sha256: typeof payload.command_sha256 === "string" ? payload.command_sha256 : null,
        cwd: typeof payload.cwd === "string" ? redactProcessOutput(payload.cwd) : null,
        timeout_ms: Number.isInteger(payload.timeout_ms) ? payload.timeout_ms : null,
        exit_code: Number.isInteger(payload.exit_code) ? payload.exit_code : null,
        timed_out: payload.timed_out === true,
        duration_ms: Number.isFinite(payload.duration_ms) ? payload.duration_ms : null,
        stdout_truncated: payload.stdout_truncated === true,
        stderr_truncated: payload.stderr_truncated === true,
        reason: typeof payload.reason === "string"
          ? truncateText(redactProcessOutput(payload.reason), 160)
          : null,
        operation_id: typeof payload.operation_id === "string" ? payload.operation_id : null,
      };
    } catch {
      return {
        is_error: result?.isError === true,
        execution_ok: false,
        summary_error: "Could not parse bounded PowerShell maintenance result metadata.",
      };
    }
  }
  if (toolName === "dev_git_push") {
    try {
      const payload = JSON.parse(text);
      return {
        is_error: result?.isError === true,
        execution_ok: payload.execution_ok === true,
        pushed: payload.pushed === true,
        remote: typeof payload.remote === "string" ? redactProcessOutput(payload.remote) : null,
        branch: typeof payload.branch === "string" ? redactProcessOutput(payload.branch) : null,
        expected_head: typeof payload.expected_head === "string" ? redactProcessOutput(payload.expected_head) : null,
        actual_head: typeof payload.head === "string" ? redactProcessOutput(payload.head) : null,
        upstream: typeof payload.upstream === "string" ? redactProcessOutput(payload.upstream) : null,
        ahead_before: Number.isInteger(payload.ahead_before) ? payload.ahead_before : null,
        behind_before: Number.isInteger(payload.behind_before) ? payload.behind_before : null,
        reason: typeof payload.reason === "string"
          ? truncateText(redactProcessOutput(payload.reason), 160)
          : "",
        exit_code: Number.isInteger(payload.exit_code) ? payload.exit_code : null,
        timed_out: payload.timed_out === true,
        duration_ms: Number.isInteger(payload.duration_ms) ? payload.duration_ms : null,
        stdout_truncated: payload.stdout_truncated === true,
        stderr_truncated: payload.stderr_truncated === true,
      };
    } catch {
      return {
        is_error: result?.isError === true,
        execution_ok: false,
        pushed: false,
        summary_error: "Could not parse bounded dev_git_push result metadata.",
      };
    }
  }
  if (toolName === "dev_git_commit") {
    try {
      const payload = JSON.parse(text);
      return {
        is_error: result?.isError === true,
        execution_ok: payload.execution_ok === true,
        committed: payload.committed === true,
        commit: typeof payload.commit === "string" ? redactProcessOutput(payload.commit) : null,
        stage_completed: payload.stage_completed === true,
        requested_paths: Array.isArray(payload.paths)
          ? payload.paths.slice(0, DEV_GIT_COMMIT_MAX_PATHS).map((item) => redactProcessOutput(item))
          : [],
        staged_paths: Array.isArray(payload.staged_paths)
          ? payload.staged_paths.slice(0, DEV_GIT_COMMIT_MAX_PATHS).map((item) => redactProcessOutput(item))
          : [],
        files_changed: Number.isInteger(payload.files_changed) ? payload.files_changed : null,
        insertions: Number.isInteger(payload.insertions) ? payload.insertions : null,
        deletions: Number.isInteger(payload.deletions) ? payload.deletions : null,
        branch: typeof payload.branch === "string" ? redactProcessOutput(payload.branch) : null,
        working_tree_clean: payload.working_tree_clean === true,
        reason: typeof payload.reason === "string"
          ? truncateText(redactProcessOutput(payload.reason), 400)
          : "",
        exit_code: Number.isInteger(payload.exit_code) ? payload.exit_code : null,
        timed_out: payload.timed_out === true,
        duration_ms: Number.isInteger(payload.duration_ms) ? payload.duration_ms : null,
        stderr_truncated: payload.stderr_truncated === true,
      };
    } catch {
      return {
        is_error: result?.isError === true,
        execution_ok: false,
        committed: false,
        summary_error: "Could not parse bounded dev_git_commit result metadata.",
      };
    }
  }
  if (toolName === "dev_run_tests") {
    try {
      const payload = JSON.parse(text);
      return {
        is_error: result?.isError === true,
        suite: payload.suite ?? null,
        execution_ok: payload.execution_ok === true,
        passed: payload.passed === true,
        exit_code: Number.isInteger(payload.exit_code) ? payload.exit_code : null,
        signal: typeof payload.signal === "string" ? payload.signal : null,
        timed_out: payload.timed_out === true,
        duration_ms: Number.isInteger(payload.duration_ms) ? payload.duration_ms : null,
        stdout_truncated: payload.stdout_truncated === true,
        stderr_truncated: payload.stderr_truncated === true,
      };
    } catch {
      return {
        is_error: result?.isError === true,
        execution_ok: false,
        summary_error: "Could not parse bounded dev_run_tests result metadata.",
      };
    }
  }
  return {
    is_error: result?.isError === true,
    text_sha256: text ? hashText(text) : null,
    text_preview: text ? truncateText(text, 400) : "",
  };
}

function devApplyPatchAuditChange(tool, result) {
  if (!["dev_apply_patch", "dev_delete_file"].includes(tool.name) || result?.isError === true) return null;
  try {
    const payload = JSON.parse(result?.content?.[0]?.text ?? "{}");
    if (tool.name === "dev_delete_file") {
      if (
        payload.deleted !== true
        || typeof payload.path !== "string"
        || typeof payload.before_sha256 !== "string"
      ) return null;
      return {
        path: payload.path,
        previous: {
          exists: true,
          bytes: payload.before_bytes,
          sha256: payload.before_sha256,
        },
        current: {
          exists: false,
          bytes: 0,
          sha256: null,
        },
      };
    }
    if (
      payload.changed !== true
      || typeof payload.path !== "string"
      || typeof payload.before_sha256 !== "string"
      || typeof payload.after_sha256 !== "string"
    ) return null;
    return {
      path: payload.path,
      previous: {
        exists: true,
        bytes: payload.before_bytes,
        sha256: payload.before_sha256,
      },
      current: {
        exists: true,
        bytes: payload.after_bytes,
        sha256: payload.after_sha256,
      },
    };
  } catch {
    return null;
  }
}

function devAdditionalFilesystemAuditChanges(tool, result) {
  if (result?.isError === true) return [];
  if (![
    "dev_create_file",
    "dev_create_directory",
    "dev_move_path",
  ].includes(tool.name)) return [];
  try {
    const payload = JSON.parse(result?.content?.[0]?.text ?? "{}");
    if (tool.name === "dev_create_file") {
      if (
        payload.created !== true
        || typeof payload.path !== "string"
        || typeof payload.sha256 !== "string"
      ) return [];
      return [{
        path: payload.path,
        previous: { exists: false, bytes: 0, sha256: null },
        current: { exists: true, bytes: payload.bytes, sha256: payload.sha256 },
      }];
    }
    if (tool.name === "dev_create_directory") {
      if (payload.created !== true || typeof payload.path !== "string") return [];
      return [{
        path: payload.path,
        previous: { exists: false, bytes: 0, sha256: null },
        current: { exists: true, bytes: 0, sha256: null, type: "directory" },
      }];
    }
    if (
      payload.moved !== true
      || typeof payload.source_path !== "string"
      || typeof payload.destination_path !== "string"
      || typeof payload.sha256 !== "string"
    ) return [];
    return [
      {
        path: payload.source_path,
        previous: { exists: true, bytes: payload.bytes, sha256: payload.sha256 },
        current: { exists: false, bytes: 0, sha256: null },
      },
      {
        path: payload.destination_path,
        previous: { exists: false, bytes: 0, sha256: null },
        current: { exists: true, bytes: payload.bytes, sha256: payload.sha256 },
      },
    ];
  } catch {
    return [];
  }
}

async function auditedToolCall(tool, args, actor, authentication) {
  const {markIsolationBeforeDispatch}=await import('./mcp-workstream-prewrite-failure.mjs');
  const markBeforeHandler = error => markIsolationBeforeDispatch(markPowerShellPreDispatchFailure(error, tool.name));
  let before;try{before=await traceSpan('audit.snapshot_before',()=>auditSnapshotMap());}catch(error){throw markBeforeHandler(error);}
  const calledAt = new Date();
  const auditId = `MCP-AUDIT-${calledAt.toISOString().replace(/[-:.]/g, "").replace("T", "-").replace("Z", "")}-${hashText(`${tool.name}:${JSON.stringify(args)}:${calledAt.toISOString()}`).slice(0, 8).toUpperCase()}`;
  const auditIntentPath = path.join(mcpAuditIntentDir, `${auditId}.json`);
  let result;
  let effectiveArgs = args;

  try{await traceSpan('audit.intent_write',()=>atomicWriteFile(auditIntentPath, `${JSON.stringify({
    audit_id: auditId,
    created_at: calledAt.toISOString(),
    status: "started",
    tool_name: tool.name,
    risk: tool.risk,
    actor,
    input_summary: summarizeToolArguments(args, tool.name),
  }, null, 2)}\n`, {
    tool: "mcp-audit-intent",
    audit_id: auditId,
  }));}catch(error){throw markBeforeHandler(error);}

  let handlerInvoked = false;
  try {
    effectiveArgs = prepareToolArguments(tool, args);
    const guardError = confirmationGuardError(tool, effectiveArgs);
    if (guardError) {
      throw new Error(guardError);
    }
    if (tool.name.startsWith("dev_") || ["powershell_run", "powershell_admin_run"].includes(tool.name)) {
      await traceSpan("audit.journal_guard",()=>assertDevJournalMutationAllowed());
    }
    await assertPiManagedMcpCall();
    result = await traceSpan("capability.execution",()=>{
      handlerInvoked = true;
      return tool.handler(effectiveArgs, tool.name === "dev_pi_execute_intent" ? authentication : undefined);
    });
  } catch (error) {
    if (!handlerInvoked) markPowerShellPreDispatchFailure(error, tool.name);
    result = isJournalIsolationFailure(error) ? journalIsolationResult(error) : {
      isError: true,
      content: [
        {
          type: "text",
          text: error.message,
        },
      ],
    };
    preserveWorkstreamPrewriteFailure(error, result);
    preserveJournalIsolationFailure(error, result);
    preservePowerShellPreDispatchFailure(error, result);
  }

  const after = await traceSpan('audit.snapshot_after',()=>auditSnapshotMap());
  const changed = diffAuditSnapshots(before, after);
  const patchChange = devApplyPatchAuditChange(tool, result);
  if (patchChange && !changed.some((item) => item.path === patchChange.path)) {
    changed.push(patchChange);
  }
  for (const filesystemChange of devAdditionalFilesystemAuditChanges(tool, result)) {
    if (!changed.some((item) => item.path === filesystemChange.path)) {
      changed.push(filesystemChange);
    }
  }
  const auditRecord = {
    audit_id: auditId,
    created_at: calledAt.toISOString(),
    status: result?.isError === true ? "tool_error" : "completed",
    tool_name: tool.name,
    risk: tool.risk,
    actor,
    input_summary: summarizeToolArguments(effectiveArgs, tool.name),
    affected_paths: changed.map((item) => item.path),
    previous_version: Object.fromEntries(changed.map((item) => [item.path, item.previous])),
    new_version: Object.fromEntries(changed.map((item) => [item.path, item.current])),
    confirmation_id: confirmationId(effectiveArgs),
    result: auditOutputSummary(result, tool.name),
  };
  await traceSpan("audit.commit",()=>commitFileTransaction("mcp-audit-complete", [
    {
      type: "append",
      filePath: mcpAuditLogPath,
      content: `${JSON.stringify(auditRecord)}\n`,
    },
    { type: "delete", filePath: auditIntentPath },
  ], { audit_id: auditId, tool_name: tool.name }));

  return result;
}

function journalIsolationResult(error) {
  return { ...jsonContent({ ok: false, code: error.code, message: error.message, isolation: error.isolation }), isError: true };
}

async function directoryCount(dirPath) {
  try {
    const entries = await readdir(dirPath);
    return entries.length;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

async function getCurrentProjectState(args) {
  assertObject(args);
  const includeHashes = args.includeHashes !== false;
  const files = {};
  for (const [key, filePath] of Object.entries(dataPaths)) {
    const snapshot = await fileSnapshot(filePath, false);
    if (!includeHashes) {
      delete snapshot.sha256;
    }
    files[key] = snapshot;
  }

  const jsonl = await Promise.all(jsonlStatePaths.map((filePath) => jsonlSnapshot(filePath)));
  if (!includeHashes) {
    for (const snapshot of jsonl) {
      delete snapshot.sha256;
    }
  }

  return {
    project: "武裝學院的二三事",
    root: normalizePath(rootDir) || ".",
    server: serverInfo,
    files,
    jsonl,
    output_counts: {
      drafts: await directoryCount(path.join(rootDir, "data", "outputs", "drafts")),
      proof_reports: await directoryCount(path.join(rootDir, "data", "outputs", "proof_reports")),
      settlement_proposals: await directoryCount(path.join(rootDir, "data", "outputs", "settlement_proposals")),
      compressed_rule_candidates: await directoryCount(path.join(rootDir, "data", "outputs", "compressed_rule_candidates")),
    },
  };
}

const defaultNullNormalization = Object.freeze({
  required: "reject",
  optionalWithDefault: "applyDefault",
  optionalWithoutDefault: "preserveNull",
});

const defaultEmptyStringNormalization = Object.freeze({
  required: "rejectBlank",
  optionalWithDefault: "applyDefault",
  optionalWithoutDefault: "omit",
  crossFieldPresence: "trimmedNonEmpty",
});

const defaultStringArrayNormalization = Object.freeze({
  blankItems: "rejectBlank",
  nonBlankItems: "preserve",
});

const defaultInputLimits = Object.freeze({
  stringMaxLength: 4096,
  queryMaxLength: 8192,
  contentMaxLength: 65536,
  chatOutputMaxLength: 300000,
  proofReportMaxLength: 200000,
  textMaxLength: 1000000,
  arrayMaxItems: 100,
  fileArrayMaxItems: 256,
  arrayItemMaxLength: 16384,
  fileItemMaxLength: 4096,
});

const contentStringFields = new Set([
  "task",
  "feedback",
  "badPattern",
  "whyBad",
  "fixRule",
]);

function stringMaxLengthFor(field) {
  if (field === "workspace_id") {
    return 64;
  }
  if (field === "expectedSha256") {
    return 64;
  }
  if (field === "oldText" || field === "newText") {
    return DEV_APPLY_PATCH_MAX_TEXT_CHARACTERS;
  }
  if (field === "chatOutputText") {
    return defaultInputLimits.chatOutputMaxLength;
  }
  if (field === "proofReportText") {
    return defaultInputLimits.proofReportMaxLength;
  }
  if (field === "text") {
    return defaultInputLimits.textMaxLength;
  }
  if (field === "query") {
    return defaultInputLimits.queryMaxLength;
  }
  if (contentStringFields.has(field)) {
    return defaultInputLimits.contentMaxLength;
  }
  return defaultInputLimits.stringMaxLength;
}

function applySchemaInputLimits(properties) {
  return Object.fromEntries(
    Object.entries(properties).map(([field, schema]) => {
      if (schema.type === "string") {
        return [field, {
          ...schema,
          maxLength: schema.maxLength ?? stringMaxLengthFor(field),
        }];
      }
      if (schema.type === "array" && schema.items?.type === "string") {
        return [field, {
          ...schema,
          maxItems: schema.maxItems
            ?? (field === "files"
              ? defaultInputLimits.fileArrayMaxItems
              : defaultInputLimits.arrayMaxItems),
          items: {
            ...schema.items,
            maxLength: schema.items.maxLength
              ?? (field === "files"
                ? defaultInputLimits.fileItemMaxLength
                : defaultInputLimits.arrayItemMaxLength),
          },
        }];
      }
      return [field, schema];
    }),
  );
}

function baseSchema(
  properties = {},
  required = [],
  crossFieldConstraints = [],
  confirmation = null,
) {
  const limitedProperties = applySchemaInputLimits(properties);
  return {
    type: "object",
    properties: limitedProperties,
    required,
    additionalProperties: false,
    "x-null-normalization": defaultNullNormalization,
    "x-empty-string-normalization": defaultEmptyStringNormalization,
    "x-string-array-normalization": defaultStringArrayNormalization,
    ...(crossFieldConstraints.length > 0
      ? { "x-cross-field-constraints": crossFieldConstraints }
      : {}),
    ...(confirmation ? { "x-confirmation": confirmation } : {}),
  };
}

function isPresentArgument(value, emptyStringNormalization) {
  if (typeof value === "string") {
    if (emptyStringNormalization.crossFieldPresence !== "trimmedNonEmpty") {
      throw new Error("Unsupported cross-field empty-string presence policy.");
    }
    return value.trim().length > 0;
  }
  return value === true;
}

function getNullNormalization(tool) {
  const metadata = tool.inputSchema?.["x-null-normalization"];
  if (
    metadata?.required !== defaultNullNormalization.required
    || metadata?.optionalWithDefault !== defaultNullNormalization.optionalWithDefault
    || metadata?.optionalWithoutDefault !== defaultNullNormalization.optionalWithoutDefault
  ) {
    throw new Error(`${tool.name} exposes unsupported x-null-normalization metadata.`);
  }
  return metadata;
}

function getEmptyStringNormalization(tool) {
  const metadata = tool.inputSchema?.["x-empty-string-normalization"];
  if (
    metadata?.required !== defaultEmptyStringNormalization.required
    || metadata?.optionalWithDefault !== defaultEmptyStringNormalization.optionalWithDefault
    || metadata?.optionalWithoutDefault !== defaultEmptyStringNormalization.optionalWithoutDefault
    || metadata?.crossFieldPresence !== defaultEmptyStringNormalization.crossFieldPresence
  ) {
    throw new Error(`${tool.name} exposes unsupported x-empty-string-normalization metadata.`);
  }
  return metadata;
}

function getStringArrayNormalization(tool) {
  const metadata = tool.inputSchema?.["x-string-array-normalization"];
  if (
    metadata?.blankItems !== defaultStringArrayNormalization.blankItems
    || metadata?.nonBlankItems !== defaultStringArrayNormalization.nonBlankItems
  ) {
    throw new Error(`${tool.name} exposes unsupported x-string-array-normalization metadata.`);
  }
  return metadata;
}

function validateCrossFieldArguments(tool, args) {
  const constraints = tool.inputSchema?.["x-cross-field-constraints"] ?? [];
  const emptyStringNormalization = getEmptyStringNormalization(tool);

  for (const constraint of constraints) {
    if (constraint.type === "exactlyOne") {
      const count = constraint.fields
        .filter((field) => isPresentArgument(args[field], emptyStringNormalization))
        .length;
      if (count !== 1) {
        throw new Error(constraint.message);
      }
      continue;
    }

    if (constraint.type === "selectorOrList") {
      const listEnabled = args[constraint.listField] === true;
      const selectorCount = constraint.selectorFields
        .filter((field) => isPresentArgument(args[field], emptyStringNormalization))
        .length;
      if ((listEnabled && selectorCount !== 0) || (!listEnabled && selectorCount !== 1)) {
        throw new Error(constraint.message);
      }
    }
  }
}

function validateToolArguments(tool, args) {
  const properties = tool.inputSchema?.properties ?? {};
  const requiredFields = new Set(tool.inputSchema?.required ?? []);
  const nullNormalization = getNullNormalization(tool);
  const emptyStringNormalization = getEmptyStringNormalization(tool);
  const stringArrayNormalization = getStringArrayNormalization(tool);
  const allowed = new Set(Object.keys(properties));
  const unknown = Object.keys(args)
    .filter((key) => !allowed.has(key))
    .sort();

  if (unknown.length > 0) {
    const noun = unknown.length === 1 ? "argument" : "arguments";
    throw new Error(`Unknown ${noun} for ${tool.name}: ${unknown.join(", ")}.`);
  }

  for (const field of tool.inputSchema?.required ?? []) {
    const value = args[field];
    const allowEmpty = properties[field]?.["x-allow-empty"] === true;
    if (
      value === undefined
      || (
        typeof value === "string"
        && value.trim() === ""
        && emptyStringNormalization.required === "rejectBlank"
        && !allowEmpty
      )
      || (value === null && nullNormalization.required === "reject")
    ) {
      throw new Error(`${field} is required.`);
    }
  }

  for (const [field, schema] of Object.entries(properties)) {
    const value = args[field];
    if (value === undefined || value === null) {
      continue;
    }

    if (schema.type === "string" && typeof value !== "string") {
      throw new Error(`${field} must be a string.`);
    }

    if (
      schema.type === "string"
      && typeof value === "string"
      && Array.from(value).length > schema.maxLength
    ) {
      throw new Error(`${field} must be at most ${schema.maxLength} characters.`);
    }

    if (
      schema.type === "string"
      && typeof value === "string"
      && schema.minLength !== undefined
      && Array.from(value).length < schema.minLength
      && !(value.trim() === "" && !requiredFields.has(field))
    ) {
      throw new Error(`${field} must be at least ${schema.minLength} characters.`);
    }

    if (
      schema.type === "string"
      && typeof value === "string"
      && schema.pattern !== undefined
      && !new RegExp(schema.pattern, "u").test(value)
      && !(value.trim() === "" && !requiredFields.has(field))
    ) {
      throw new Error(`${field} must match ${schema.pattern}.`);
    }

    if (schema.type === "boolean" && typeof value !== "boolean") {
      throw new Error(`${field} must be a boolean.`);
    }

    if (
      schema.type === "object"
      && (typeof value !== "object" || value === null || Array.isArray(value))
    ) {
      throw new Error(`${field} must be an object.`);
    }

    if (
      schema.type === "integer"
      && (!Number.isInteger(value) || (schema.minimum !== undefined && value < schema.minimum))
    ) {
      if (schema.minimum === 1) {
        throw new Error(`${field} must be a positive integer.`);
      }
      throw new Error(`${field} must be an integer greater than or equal to ${schema.minimum}.`);
    }

    if (
      schema.type === "integer"
      && schema.maximum !== undefined
      && value > schema.maximum
    ) {
      throw new Error(`${field} must be an integer less than or equal to ${schema.maximum}.`);
    }

    if (schema.type === "array") {
      if (!Array.isArray(value)) {
        throw new Error(`${field} must be an array.`);
      }
      if (value.length > schema.maxItems) {
        throw new Error(`${field} must contain at most ${schema.maxItems} items.`);
      }
      if (
        schema.items?.type === "string"
        && value.some((item) => typeof item !== "string")
      ) {
        throw new Error(`${field} must be an array of strings.`);
      }
      if (
        schema.items?.type === "string"
        && value.some((item) => Array.from(item).length > schema.items.maxLength)
      ) {
        throw new Error(`${field} items must be at most ${schema.items.maxLength} characters.`);
      }
      if (
        schema.items?.type === "string"
        && stringArrayNormalization.blankItems === "rejectBlank"
        && value.some((item) => item.trim() === "")
      ) {
        throw new Error(`${field} must not contain blank strings.`);
      }
    }

    if (
      Array.isArray(schema.enum)
      && !(typeof value === "string" && value.trim() === "")
      && !schema.enum.includes(value)
    ) {
      throw new Error(`${field} must be one of: ${schema.enum.join(", ")}.`);
    }
  }

}

function applyEmptyStringNormalization(tool, args) {
  const normalized = { ...args };
  const properties = tool.inputSchema?.properties ?? {};
  const required = new Set(tool.inputSchema?.required ?? []);
  const emptyStringNormalization = getEmptyStringNormalization(tool);

  for (const [field, schema] of Object.entries(properties)) {
    if (
      schema.type !== "string"
      || required.has(field)
      || typeof normalized[field] !== "string"
      || normalized[field].trim() !== ""
    ) {
      continue;
    }

    if (
      Object.hasOwn(schema, "default")
      && emptyStringNormalization.optionalWithDefault === "applyDefault"
    ) {
      normalized[field] = schema.default;
      continue;
    }

    if (
      !Object.hasOwn(schema, "default")
      && emptyStringNormalization.optionalWithoutDefault === "omit"
    ) {
      delete normalized[field];
    }
  }

  return normalized;
}

function applyToolDefaults(tool, args) {
  const normalized = { ...args };
  const properties = tool.inputSchema?.properties ?? {};
  const nullNormalization = getNullNormalization(tool);

  for (const [field, schema] of Object.entries(properties)) {
    if (
      normalized[field] === null
      && !Object.hasOwn(schema, "default")
      && nullNormalization.optionalWithoutDefault === "preserveNull"
    ) {
      continue;
    }
    if (
      (
        normalized[field] === undefined
        || (
          normalized[field] === null
          && nullNormalization.optionalWithDefault === "applyDefault"
        )
      )
      && Object.hasOwn(schema, "default")
    ) {
      normalized[field] = schema.default;
    }
  }

  return normalized;
}

function prepareToolArguments(tool, args) {
  validateToolArguments(tool, args);
  const emptyStringNormalized = applyEmptyStringNormalization(tool, args);
  const normalized = applyToolDefaults(tool, emptyStringNormalized);
  validateCrossFieldArguments(tool, normalized);
  validateToolPathArguments(tool.name, normalized);
  return normalized;
}

function validateOptionalProjectPath(value, field) {
  if (typeof value === "string" && value.trim()) {
    resolveProjectPath(value, field);
  }
}

function validateOptionalOutputPath(value, field) {
  if (typeof value === "string" && value.trim()) {
    resolveGeneratedMarkdownPath(value, field);
  }
}

function validateToolPathArguments(toolName, args) {
  if (toolName === "validate_jsonl") {
    for (const file of args.files ?? []) resolveProjectPath(file, "files");
    return;
  }
  if (toolName === "search_context") {
    validateOptionalOutputPath(args.output, "output");
    return;
  }
  if (toolName === "build_task_prompt") {
    if (args.retrieval) assertPathInside(args.retrieval, projectPaths.outputs, "retrieval");
    validateOptionalOutputPath(args.output, "output");
    return;
  }
  if (toolName === "run_pipeline") {
    validateOptionalOutputPath(args.retrievalOutput, "retrievalOutput");
    validateOptionalOutputPath(args.taskOutput, "taskOutput");
    return;
  }
  if (toolName === "add_feedback_raw") {
    if (args.draftFile) assertPathInside(args.draftFile, projectPaths.outputs, "draftFile");
    return;
  }
  if (toolName === "save_draft" || toolName === "save_proof_report") {
    if (args.taskPrompt) assertPathInside(args.taskPrompt, projectPaths.outputs, "taskPrompt");
    if (args.sourceFile) assertPathInside(args.sourceFile, projectPaths.outputs, "sourceFile");
    return;
  }
  if (toolName === "commit_error_report") {
    if (args.pending) {
      const pendingPath = resolveProjectPath(args.pending, "pending");
      if (path.extname(pendingPath).toLowerCase() !== ".jsonl") {
        throw new Error("pending must be a JSONL file inside the project.");
      }
      if (!args.dryRun && !args.list) {
        assertExactPath(pendingPath, projectPaths.pendingErrorReports, "pending");
      }
    }
    return;
  }
  if (toolName === "compress_error_rules") {
    if (args.candidateOutput) {
      resolveCandidateMarkdownPath(args.candidateOutput, "candidateOutput");
    }
    return;
  }
  if (toolName === "create_settlement_proposal") {
    if (args.sourceFile) assertPathInside(args.sourceFile, projectPaths.outputs, "sourceFile");
    if (args.taskPrompt) assertPathInside(args.taskPrompt, projectPaths.outputs, "taskPrompt");
    return;
  }
  if (toolName === "activate_engine_version") {
    if (args.active) assertExactPath(args.active, projectPaths.activeEngine, "active");
    if (args.candidate) {
      const candidate = resolveProjectPath(args.candidate, "candidate");
      const inVersions = (() => {
        try {
          assertPathInside(candidate, projectPaths.engineVersions, "candidate");
          return true;
        } catch {
          return false;
        }
      })();
      const inOutputs = (() => {
        try {
          assertPathInside(candidate, projectPaths.outputs, "candidate");
          return true;
        } catch {
          return false;
        }
      })();
      if (!inVersions && !inOutputs) {
        throw new Error("candidate must be under data/canon_db/versions or data/outputs.");
      }
    }
    return;
  }
  if (toolName !== "import_policy_file" && toolName !== "query_mcp_audit") {
    validateOptionalProjectPath(args.source, "source");
  }
}

const devWorkspaceExecutionProperties = Object.freeze({
  workspace_id: Object.freeze({
    type: "string",
    pattern: DEV_WORKSPACE_EXECUTION_ID_PATTERN_SOURCE,
    maxLength: 64,
  }),
});

import {CAPABILITY_DEFINITIONS, verifyPiWorkspaceShellScope, WINDOWS_APPROVED_SCRIPT_ID} from "./pi-execution-contract.mjs";
import {beginPiWorkstreamBootstrap} from "./mcp-development-workstream-tools.mjs";
import {isPiManagedMcpCall,assertPiManagedMcpCall,getPiManagedBootstrapBinding} from "./pi-production-execution-controller.mjs";
import {getMcpOperationReconciliationContext as getPiBootstrapReconciliation} from "./mcp-operation-reconciliation-context.mjs";
import {createPiRuntimeCapabilityMetadata,piRuntimeCapabilityAvailability} from "./pi-runtime-capability-metadata.mjs";
const toolDefinitions = [
  {name:"dev_capability_get_schema",description:"Read bounded server-owned capability schema/version/hash metadata; no source-file access or dispatch.",risk:"read",annotations:{readOnlyHint:true},inputSchema:baseSchema({capability_name:{type:"string",maxLength:128},expected_schema_version:{type:"string",maxLength:16}},["capability_name"]),handler:async args=>jsonContent(piCapabilityMetadata.getSchema(args))},
  {name:"dev_capability_list",description:"Read bounded registered capability metadata. Does not select replacement tools or execute effects.",risk:"read",annotations:{readOnlyHint:true},inputSchema:baseSchema({capability_names:{type:"array",maxItems:64,uniqueItems:true,items:{type:"string",maxLength:128}},offset:{type:"integer",minimum:0,maximum:128},limit:{type:"integer",minimum:1,maximum:64}}),handler:async args=>jsonContent(piCapabilityMetadata.list(args))},
  {
    name: "dev_list_directory",
    description: "List one repository directory without following symbolic links or exposing .git internals and common secret files.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      path: { type: "string", default: "." },
      maxEntries: {
        type: "integer",
        minimum: 1,
        maximum: DEV_LIST_MAX_ENTRIES,
        default: 200,
      },
    }),
    handler: async (args) => jsonContent(await dev_list_directory(args)),
  },
  {
    name: "dev_read_file",
    description: "Read one bounded UTF-8 text file inside the repository; .git internals, common secrets, binary files, and symbolic links are blocked.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      path: { type: "string" },
      maxBytes: {
        type: "integer",
        minimum: 1,
        maximum: DEV_READ_MAX_BYTES,
        default: DEV_READ_MAX_BYTES,
      },
    }, ["path"]),
    handler: async (args) => jsonContent(await dev_read_file(args)),
  },
  {
    name: "dev_search_files",
    description: "Search UTF-8 repository text files without following symbolic links, while skipping .git, dependencies, generated output, caches, and common secrets.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      query: { type: "string" },
      path: { type: "string", default: "." },
      caseSensitive: { type: "boolean", default: false },
      maxResults: {
        type: "integer",
        minimum: 1,
        maximum: DEV_SEARCH_MAX_RESULTS,
        default: 50,
      },
    }, ["query"]),
    handler: async (args) => jsonContent(await dev_search_files(args)),
  },
  {
    name: "dev_read_file_range",
    description: "Read one bounded line range from a larger UTF-8 repository text file without following symbolic links or exposing .git internals and common secret files.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      path: { type: "string" },
      startLine: {
        type: "integer",
        minimum: 1,
        maximum: DEV_READ_RANGE_MAX_START_LINE,
        default: 1,
      },
      maxBytes: {
        type: "integer",
        minimum: 1,
        maximum: DEV_READ_MAX_BYTES,
        default: DEV_READ_MAX_BYTES,
      },
    }, ["path"]),
    handler: async (args) => jsonContent(await dev_read_file_range(args)),
  },
  {
    name: "dev_get_file_info",
    description: "Read bounded metadata for one approved repository development path without exposing .git internals, secrets, protected durable state, or symlink/junction escapes.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      path: { type: "string" },
    }, ["path"]),
    handler: async (args) => jsonContent(await dev_get_file_info(args)),
  },
  {
    name: "dev_create_file",
    description: "Exclusively create one new approved repository development UTF-8 text file; existing targets are never overwritten and protected, secret, generated, or symlink-escaped paths are blocked.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      path: { type: "string" },
      content: {
        type: "string",
        maxLength: DEV_CREATE_FILE_MAX_TEXT_CHARACTERS,
        "x-allow-empty": true,
      },
    }, ["path", "content"]),
    handler: async (args) => jsonContent(await dev_create_file(args)),
  },
  {
    name: "dev_create_directory",
    description: "Create one new approved repository development directory with a pre-existing safe parent; recursive creation, caller-controlled modes, protected paths, and symlink/junction escapes are blocked.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      path: { type: "string" },
    }, ["path"]),
    handler: async (args) => jsonContent(await dev_create_directory(args)),
  },
  {
    name: "dev_move_path",
    description: "Move one existing approved repository development UTF-8 text file to a new approved path without overwrite; v1 intentionally rejects directory moves and supports optional SHA-256 concurrency protection.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      sourcePath: { type: "string" },
      destinationPath: { type: "string" },
      expectedSha256: {
        type: "string",
        minLength: 64,
        maxLength: 64,
        pattern: "^[A-Fa-f0-9]{64}$",
      },
    }, ["sourcePath", "destinationPath"]),
    handler: async (args) => jsonContent(await dev_move_path(args)),
  },
  {
    name: "dev_apply_patch",
    description: "Atomically replace one uniquely matching text span in one existing approved repository development file, with optional SHA-256 concurrency protection; protected content/state, secrets, binaries, generated paths, and symlink escapes are blocked.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      path: { type: "string" },
      oldText: {
        type: "string",
        minLength: 1,
        maxLength: DEV_APPLY_PATCH_MAX_TEXT_CHARACTERS,
      },
      newText: {
        type: "string",
        maxLength: DEV_APPLY_PATCH_MAX_TEXT_CHARACTERS,
        "x-allow-empty": true,
      },
      expectedSha256: {
        type: "string",
        minLength: 64,
        maxLength: 64,
        pattern: "^[A-Fa-f0-9]{64}$",
      },
    }, ["path", "oldText", "newText"]),
    handler: async (args) => jsonContent(await dev_apply_patch(args)),
  },
  {
    name: "dev_delete_file",
    description: "Atomically delete one existing approved repository development text file with optional SHA-256 concurrency protection; protected content/state, secrets, generated paths, and symlink escapes are blocked.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      path: { type: "string" },
      expectedSha256: {
        type: "string",
        minLength: 64,
        maxLength: 64,
        pattern: "^[A-Fa-f0-9]{64}$",
      },
    }, ["path"]),
    handler: async (args) => jsonContent(await dev_delete_file(args)),
  },
  {
    name: "dev_git_commit",
    description: "Controlled stage-and-commit for explicitly requested approved development paths only. Uses fixed Git argv, literal pathspecs, staged-set isolation, staged diff --check, disabled hooks, controlled environment, and never resets or unstages on failure.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      paths: {
        type: "array",
        minItems: 1,
        maxItems: DEV_GIT_COMMIT_MAX_PATHS,
        items: { type: "string", maxLength: 4096 },
      },
      message: {
        type: "string",
        minLength: 1,
        maxLength: DEV_GIT_COMMIT_MESSAGE_MAX_CHARACTERS,
      },
    }, ["paths", "message"]),
    handler: async (args) => jsonContent(await dev_git_commit(args)),
  },
  {
    name: "dev_git_push",
    description: "High-risk controlled push of the current clean main HEAD to the canonical origin/main only. Requires an exact expectedHead guard, fixed HTTPS destination/refspec, transport/config/filter safety gates, disabled hooks, and never fetches, pulls, rebases, resets, or force-pushes.",
    risk: "high-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      expectedHead: {
        type: "string",
        minLength: 40,
        maxLength: 40,
        pattern: "^[A-Fa-f0-9]{40}$",
      },
    }, ["expectedHead"]),
    handler: async (args) => jsonContent(await dev_git_push(args)),
  },
  {
    name: "dev_run_tests",
    description: "Run one server-owned repository test suite through a fixed Node executable/argv allowlist with controlled environment, bounded redacted output, exclusive concurrency, timeout, and process-tree cleanup.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      suite: { type: "string", enum: DEV_TEST_SUITES },
    }, ["suite"]),
    handler: async (args) => jsonContent(await dev_run_tests(args)),
  },
  {
    name: "powershell_run",
    description: "Run non-elevated Windows PowerShell. Task-authorized workspace.powershell_isolated runs in AppContainer with selected UTF-8 workspace files and source directories and returns selected scratch artifacts. Legacy Pi host maintenance keeps the explicit local cwd, audit, timeout, and system-command guards.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      command: {
        type: "string",
        minLength: 1,
        maxLength: POWERSHELL_MAINTENANCE_COMMAND_MAX_CHARACTERS,
      },
      cwd: { type: "string", default: "." },
      sandbox: { type: "boolean", const: true },
      sandbox_paths: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 } },
      sandbox_directories: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 512 } },
      output_paths: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 512 } },
      toolchain: { type: "string", enum: ["node"] },
      timeoutMs: {
        type: "integer",
        minimum: 1_000,
        maximum: POWERSHELL_MAINTENANCE_MAX_TIMEOUT_MS,
        default: POWERSHELL_MAINTENANCE_DEFAULT_TIMEOUT_MS,
      },
    }, ["command"]),
    handler: async (args) => {
      if (args.sandbox === true) {
        if (!isPiManagedMcpCall()) throw markPowerShellPreDispatchFailure(new Error("PI_TASK_AUTHORIZATION_REQUIRED"), "powershell_run");
        return jsonContent(await powershell_isolated_run(args));
      }
      if (args.sandbox_paths !== undefined || args.sandbox_directories !== undefined || args.output_paths !== undefined || args.toolchain !== undefined) {
        throw markPowerShellPreDispatchFailure(new Error("ISOLATED_TASK_AUTHORIZATION_REQUIRED"), "powershell_run");
      }
      return jsonContent(await powershell_run(args));
    },
  },
  {
    name: "powershell_admin_run",
    description: "Run protected Windows maintenance through the registered Task Scheduler runner. Task-authorized service maintenance is independently checked by the elevated runner. Legacy diagnostic PowerShell remains available on compatible hosts with task enforcement disabled.",
    risk: "high-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      command: {
        type: "string",
        minLength: 1,
        maxLength: POWERSHELL_MAINTENANCE_COMMAND_MAX_CHARACTERS,
      },
      cwd: { type: "string", default: "." },
      service_authorization: { type: "object", additionalProperties: false,
        properties: { task_authorization_id: { type: "string", pattern: "^pi_task_[a-f0-9]{32}$" },
          workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE },
          goal: { type: "string", maxLength: 4096 }, service_name: { type: "string", maxLength: 80 } },
        required: ["task_authorization_id", "workstream_id", "goal", "service_name"] },
      script_authorization: { type: "object", additionalProperties: false,
        properties: { task_authorization_id: { type: "string", pattern: "^pi_task_[a-f0-9]{32}$" },
          workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE },
          goal: { type: "string", maxLength: 4096 }, script_id: { type: "string", pattern: WINDOWS_APPROVED_SCRIPT_ID.source },
          script_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" } },
        required: ["task_authorization_id", "workstream_id", "goal", "script_id", "script_sha256"] },
      timeoutMs: {
        type: "integer",
        minimum: 1_000,
        maximum: POWERSHELL_MAINTENANCE_MAX_TIMEOUT_MS,
        default: POWERSHELL_MAINTENANCE_DEFAULT_TIMEOUT_MS,
      },
    }, ["command"]),
    handler: async (args) => {
      const scoped = args.service_authorization !== undefined || args.script_authorization !== undefined;
      if (scoped ? !isPiManagedMcpCall() : process.env.NEXA_PI_REQUIRE_TASK_AUTHORIZATION === "1") {
        throw markPowerShellPreDispatchFailure(new Error("SCOPED_ADMIN_AUTHORIZATION_REQUIRED"), "powershell_admin_run");
      }
      return jsonContent(await powershell_admin_run(args));
    },
  },
  {
    name: "dev_git_status",
    description: "Read-only bounded Git working-tree status using a server-fixed git status argv; no caller-controlled command, argv, cwd, environment, shell, or pathspec is accepted.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      includeUntracked: { type: "boolean", default: true },
    }),
    handler: async (args) => jsonContent(await dev_git_status(args)),
  },
  {
    name: "dev_git_remote_status",
    description: "Read-only authoritative canonical remote main status. Uses a server-owned HTTPS ls-remote query without fetch/pull or local ref mutation, compares local HEAD and origin/main tracking state, and can verify a bounded list of exact Git SHA-1 commits against the authoritative remote HEAD ancestry.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      commits: {
        type: "array",
        maxItems: DEV_GIT_REMOTE_STATUS_MAX_COMMITS,
        items: {
          type: "string",
          minLength: 40,
          maxLength: 40,
          pattern: "^[A-Fa-f0-9]{40}$",
        },
      },
    }),
    handler: async (args) => jsonContent(await dev_git_remote_status(args)),
  },
  {
    name: "dev_pi_execute_intent",
    description: "Default engineering ingress. Routine work accepts intent_id, goal, registered isolated workspace_id and explicit requested_actions. When task grants are mandatory, ordinary autonomous_engineering explicit actions without task_authorization_id select the independently approved standing policy for the authenticated principal and exact registered scope; only absence of any matching policy history permits a separate operator-approved host binding. Denial, expiry, revocation or invalid policy never triggers fallback. Legacy host_approved_engineering and standing_engineering remain explicit compatibility routes. Commands require their existing explicit authorization and never use automatic binding. Pi derives mechanical contract fields for autonomous_engineering. Legacy autonomous PowerShell, authorized_engineering, and full ExecutionIntent inputs remain subject to server policy. reconcile_only needs the exact operation identity and context. Duplicate intents return durable state.",
    risk: "high-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({ intent_json: { type: "string", minLength: 1, maxLength: 524288 } }, ["intent_json"]),
    handler: async (args, authentication) => {
      let intent; try { intent = JSON.parse(args.intent_json); } catch { throw new Error("INVALID_EXECUTION_INTENT_JSON"); }
      if (projectPiIngress.handles(intent)) throw new Error("PROJECT_AUDITED_INGRESS_REQUIRED");
      if (intent?.request_kind === "reconcile_only") {
        const {request_kind,...request}=intent;
        return jsonContent(await piProductionController.reconcileOnly(request));
      }
      intent = await traceSpan('pi.ingress_binding',()=>adaptPiEngineeringIngress(intent, {
        authentication, resolveWorkspace: resolveDevWorkspaceExecutionContext,
        approvalSource: piEngineeringApprovalSource,
        standingApprovalSource: piStandingAuthorizationReader.bind,
        automaticStandingApprovalSource: piStandingAuthorizationReader.bindIfApplicable,
        requireTaskAuthorization: process.env.NEXA_PI_REQUIRE_TASK_AUTHORIZATION === "1",
      }));
      return jsonContent(await piProductionController.submit(intent, { authentication }));
    },
  },
  {
    name: "dev_pi_execution_status",
    description: "Read the production route, an exact Pi operation with its evidence, or a registered workspace's recent Pi operations and checkpoints. Use workstream_id and workspace_id without an operation selector for paginated history. This read does not dispatch tools.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      context: baseSchema({
        project_id:{type:"string",pattern:"^nexa_project_[a-f0-9]{32}$",maxLength:45},
        repository_id:{type:"string",pattern:"^nexa_repository_[a-f0-9]{32}$",maxLength:48},
        project_revision:{type:"integer",minimum:1,maximum:Number.MAX_SAFE_INTEGER},
        workspace_revision:{type:"integer",minimum:1,maximum:Number.MAX_SAFE_INTEGER},
        workspace_id:{type:"string",pattern:"^dev_workspace_[a-f0-9]{24}$",maxLength:64},
        workstream_id:{type:"string",pattern:DEV_WORKSTREAM_ID_PATTERN_SOURCE,maxLength:64},
      },["project_id","repository_id","workspace_id","workstream_id","workspace_revision","project_revision"]),
      bootstrap: { type: "boolean", const: true },
      intent_id: { type: "string", minLength: 1, maxLength: 128 },
      operation_id: { type: "string", pattern: "^pi_operation_[a-f0-9]{32}$", maxLength: 64 },
      workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_EXECUTION_ID_PATTERN_SOURCE, maxLength: 64 },
      history_limit: { type: "integer", minimum: 1, maximum: 25 },
      before_sequence: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    }),
    handler: async (args, authentication) => {
      if (Object.hasOwn(args,"context") || projectPiIngress.handles(args))
        return jsonContent(await projectPiIngress.inspect(args, authentication));
      if (Object.keys(args).length === 0) {
        const route = await (parentPiInspection?.inspect('route') ?? piProductionController.status());
        return jsonContent({ route, default_path: route.revision > 0 ? "GPT -> Pi -> MCP" : "GPT -> MCP", legacy_migration: false, decision_owner: "GPT", execution_owner: "Pi", tool_owner: "MCP" });
      }
      if (!args.operation_id && !args.intent_id && !args.bootstrap && args.workstream_id && args.workspace_id) {
        const workstream = await dev_workspace_get_workstream({workstream_id: args.workstream_id});
        if (workstream.workspace_id !== args.workspace_id) throw new Error("WORKSPACE_CONTEXT_MISMATCH");
        const context = { project_id: "writer_workbench", workspace_id: args.workspace_id, workstream_id: args.workstream_id };
        const [history, checkpointLookup] = await Promise.all([
          piProductionController.listOperations({ context, limit: args.history_limit, before_sequence: args.before_sequence }),
          dev_workspace_list_checkpoints({ workspace_id: args.workspace_id, workstream_id: args.workstream_id, state: "active", limit: 10 })
            .then(checkpoints => ({ checkpoints, checkpoint_status: { available: true } }), error => ({
              checkpoints: null,
              checkpoint_status: { available: false,
                code: error?.code === "CHECKPOINT_STORE_BUSY" ? error.code : "CHECKPOINT_HISTORY_UNAVAILABLE" },
            })),
        ]);
        return jsonContent({ workstream, ...history, ...checkpointLookup });
      }
      if (args.history_limit !== undefined || args.before_sequence !== undefined) throw new Error("PI_OPERATION_CONTEXT_REQUIRED");
      if ((!args.operation_id === !args.intent_id) || (args.bootstrap
        ? args.workstream_id!==undefined || args.workspace_id!==undefined
        : !args.workstream_id || !args.workspace_id)) throw new Error("PI_OPERATION_CONTEXT_REQUIRED");
      const selector = { ...(args.operation_id ? {operation_id: args.operation_id} : {intent_id: args.intent_id}),
        context: { project_id: "writer_workbench", workstream_id: args.bootstrap?null:args.workstream_id, workspace_id: args.bootstrap?"dev_workspace_shared_repository_v1":args.workspace_id } };
      return jsonContent(await (parentPiInspection?.inspect('operation',selector) ?? piProductionController.inspectStatus(selector)));
    },
  },
  {
    name: "dev_pi_runtime_status",
    description: "Read-only bounded readiness status for the isolated Pi 1.0 agent sidecar. No executable, path, shell, environment, MCP endpoint, model, or tool selection is caller-controlled.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async () => jsonContent(await dev_pi_runtime_status()),
  },
  {
    name: "dev_pi_execute_readonly",
    description: "Execute bounded JavaScript in an isolated Pi Codemode sandbox with only Workbench file and directory reads. Requires an explicit registered workspace. No caller-controlled executable, options, shell, environment, model, or MCP endpoint; no secondary model requests.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      code: { type: "string", minLength: 1, maxLength: PI_READ_ONLY_LIMITS.codeBytes },
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_EXECUTION_ID_PATTERN_SOURCE, maxLength: 64 },
    }, ["code", "workspace_id"]),
    handler: async (args) => jsonContent(await dev_pi_execute_readonly(args)),
  },
  {
    name: "dev_workspace_begin_workstream",
    description: "Create one persistent server-owned development workstream. The server captures current local HEAD as immutable base_head and starts in shared mode; isolated workspace transition is performed only by dev_workspace_create_isolated.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      label: {
        type: "string",
        minLength: 1,
        maxLength: DEV_WORKSTREAM_MAX_LABEL_CHARACTERS,
      },
      purpose: { type: "string", enum: DEV_WORKSTREAM_PURPOSES, default: "primary" },
      parent_workstream_id: {
        type: "string",
        pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE,
        maxLength: 64,
      },
      depends_on: {
        type: "array",
        maxItems: DEV_WORKSTREAM_MAX_DEPENDENCIES,
        items: {
          type: "string",
          pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE,
          maxLength: 64,
        },
      },
      declared_scope: {
        type: "array",
        maxItems: DEV_WORKSTREAM_MAX_SCOPE_ENTRIES,
        items: { type: "string", maxLength: DEV_WORKSTREAM_MAX_SCOPE_ITEM_CHARACTERS },
      },
      metadata: {
        type: "object",
        maxProperties: DEV_WORKSTREAM_MAX_METADATA_PROPERTIES,
        additionalProperties: {
          oneOf: [
            { type: "string", maxLength: DEV_WORKSTREAM_MAX_METADATA_STRING_CHARACTERS },
            { type: "number" },
            { type: "boolean" },
            { type: "null" },
          ],
        },
      },
      mode: { type: "string", enum: DEV_WORKSTREAM_MODES, default: "shared" },
    }, ["label"]),
    handler: async (args) => {
      const context=getPiBootstrapReconciliation();
      if(isPiManagedMcpCall()) {
        if(!context?.reconciliation_key) throw new Error("BOOTSTRAP_IDEMPOTENCY_REQUIRED");
        const {mode,...bootstrapArgs}=args;
        if(mode!=="shared")throw new Error("PI_BOOTSTRAP_REQUIRES_SHARED_MODE");
        return jsonContent(await beginPiWorkstreamBootstrap({...bootstrapArgs,bootstrap_id:context.reconciliation_key,request_fingerprint_sha256:context.request_fingerprint_sha256},
          {bootstrapBinding:getPiManagedBootstrapBinding()}));
      }
      return jsonContent(await dev_workspace_begin_workstream(args));
    },
  },
  {
    name: "dev_workspace_get_workstream",
    description: "Read one persistent development workstream by its opaque server-issued ID, including bounded metadata, revision, dependencies, declared scope, workspace identity, and overlap observation.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      workstream_id: {
        type: "string",
        pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE,
        maxLength: 64,
      },
    }, ["workstream_id"]),
    handler: async (args) => jsonContent(await dev_workspace_get_workstream(args)),
  },
  {
    name: "dev_workspace_list_workstreams",
    description: "Read a bounded persistent workstream list with safe state, purpose, and active/terminal lifecycle filters. No caller-controlled query language or storage path is accepted.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      state: { type: "string", enum: DEV_WORKSTREAM_STATES },
      purpose: { type: "string", enum: DEV_WORKSTREAM_PURPOSES },
      lifecycle: { type: "string", enum: DEV_WORKSTREAM_LIST_LIFECYCLES, default: "all" },
      limit: { type: "integer", minimum: 1, maximum: DEV_WORKSTREAM_MAX_LIST_RESULTS, default: DEV_WORKSTREAM_MAX_LIST_RESULTS },
    }),
    handler: async (args) => jsonContent(await dev_workspace_list_workstreams(args)),
  },
  {
    name: "dev_workspace_update_workstream",
    description: "Update bounded mutable metadata or perform a legal non-terminal workstream state transition. Supports an optional expected_revision CAS guard and never changes workstream_id, base_head, created_at, workspace path, or storage path.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      blocker_resolution_operation_id: {type:"string",pattern:"^dev_operation_[a-f0-9]{32}$",maxLength:64},
      workstream_id: {
        type: "string",
        pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE,
        maxLength: 64,
      },
      expected_revision: { type: "integer", minimum: 1 },
      label: { type: "string", minLength: 1, maxLength: DEV_WORKSTREAM_MAX_LABEL_CHARACTERS },
      purpose: { type: "string", enum: DEV_WORKSTREAM_PURPOSES },
      state: { type: "string", enum: DEV_WORKSTREAM_MUTABLE_STATES },
      parent_workstream_id: {
        type: "string",
        pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE,
        maxLength: 64,
      },
      depends_on: {
        type: "array",
        maxItems: DEV_WORKSTREAM_MAX_DEPENDENCIES,
        items: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      },
      declared_scope: {
        type: "array",
        maxItems: DEV_WORKSTREAM_MAX_SCOPE_ENTRIES,
        items: { type: "string", maxLength: DEV_WORKSTREAM_MAX_SCOPE_ITEM_CHARACTERS },
      },
      metadata: {
        type: "object",
        maxProperties: DEV_WORKSTREAM_MAX_METADATA_PROPERTIES,
        additionalProperties: {
          oneOf: [
            { type: "string", maxLength: DEV_WORKSTREAM_MAX_METADATA_STRING_CHARACTERS },
            { type: "number" },
            { type: "boolean" },
            { type: "null" },
          ],
        },
      },
    }, ["workstream_id"]),
    handler: async (args) => jsonContent(await dev_workspace_update_workstream(args)),
  },
  {
    name: "dev_workspace_end_workstream",
    description: "Formally end a non-terminal persistent workstream as completed or abandoned, with an optional expected_revision CAS guard. History is retained and terminal records cannot be restarted by normal update.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      workstream_id: {
        type: "string",
        pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE,
        maxLength: 64,
      },
      outcome: { type: "string", enum: DEV_WORKSTREAM_TERMINAL_STATES },
      expected_revision: { type: "integer", minimum: 1 },
    }, ["workstream_id", "outcome"]),
    handler: async (args) => jsonContent(await dev_workspace_end_workstream(args)),
  },
  {
    name: "dev_workspace_status",
    description: "Read aggregate persistent workstream registry health, counts, current local repository HEAD, active summaries, and base-head divergence observations. Local origin/main tracking is never treated as authoritative remote truth.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async (args) => jsonContent(await dev_workspace_status(args)),
  },
  {
    name: "dev_workspace_journal_status",
    description: "Read server-owned development operation journal health, verified hash-chain head, dangling-operation count, and reconciliation requirement. No journal mutation controls are exposed.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async () => jsonContent(await (parentPiInspection?.inspect('journal') ?? dev_workspace_journal_status())),
  },
  {
    name: "dev_workspace_get_operation",
    description: "Read one logical development operation by opaque server-issued operation_id, including bounded immutable journal events and typed provenance links.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      operation_id: { type: "string", pattern: DEV_OPERATION_ID_PATTERN_SOURCE, maxLength: 64 },
      reconciliation_key: { type: "string", pattern: MCP_RECONCILIATION_KEY_PATTERN_SOURCE, maxLength: stringMaxLengthFor("reconciliation_key") },
      request_fingerprint_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
    }),
    handler: async (args) => jsonContent(await dev_workspace_get_operation(args)),
  },
  {
    name: "dev_workspace_list_operations",
    description: "Read a bounded page of development operations using opaque workstream/workspace identity and finite operation/outcome filters.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_EXECUTION_ID_PATTERN_SOURCE, maxLength: 64 },
      operation_type: { type: "string", minLength: 1, maxLength: 160 },
      outcome: { type: "string", enum: ["completed", "failed", "recovered", "dangling"] },
      limit: { type: "integer", minimum: 1, maximum: DEV_JOURNAL_MAX_QUERY_RESULTS, default: 50 },
      after_sequence: { type: "integer", minimum: 0 },
    }),
    handler: async (args) => jsonContent(await dev_workspace_list_operations(args)),
  },
  {
    name: "dev_workspace_get_provenance",
    description: "Read bounded provenance for one server-resolved workspace-relative path, exact commit SHA, integration candidate ID, checkpoint ID, or workstream ID. Arbitrary roots, cwd, event paths, and audit payloads are not accepted.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_EXECUTION_ID_PATTERN_SOURCE, maxLength: 64 },
      path: { type: "string", minLength: 1, maxLength: 4096 },
      commit: { type: "string", pattern: "^[A-Fa-f0-9]{40}$", maxLength: 40 },
      integration_candidate_id: { type: "string", pattern: DEV_INTEGRATION_CANDIDATE_ID_PATTERN_SOURCE, maxLength: 64 },
      checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
      workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      limit: { type: "integer", minimum: 1, maximum: DEV_JOURNAL_MAX_QUERY_RESULTS, default: 50 },
    }),
    handler: async (args) => jsonContent(await dev_workspace_get_provenance(args)),
  },
  {
    name: "dev_workspace_create_checkpoint",
    description: "Capture one immutable server-owned checkpoint of a healthy isolated development workspace as exact Git HEAD plus the complete authorized working-tree overlay. Caller cannot select paths, ignored files, secrets, storage locations, refs, or Git arguments.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
      label: { type: "string", minLength: 1, maxLength: 160 },
    }, ["workspace_id"]),
    handler: async (args) => jsonContent(await dev_workspace_create_checkpoint(args)),
  },
  {
    name: "dev_workspace_get_checkpoint",
    description: "Read one immutable development checkpoint identity, source snapshot, bounded artifact summary, coverage, lifecycle state, provenance identity, and health.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
    }, ["checkpoint_id"]),
    handler: async (args) => jsonContent(await dev_workspace_get_checkpoint(args)),
  },
  {
    name: "dev_workspace_list_checkpoints",
    description: "Read a bounded page of server-owned development checkpoints using opaque workstream/workspace identities and finite lifecycle filters.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
      state: { type: "string", enum: DEV_CHECKPOINT_STATES },
      limit: { type: "integer", minimum: 1, maximum: DEV_CHECKPOINT_MAX_LIST_RESULTS, default: DEV_CHECKPOINT_MAX_LIST_RESULTS },
      after: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
    }),
    handler: async (args) => jsonContent(await dev_workspace_list_checkpoints(args)),
  },
  {
    name: "dev_workspace_compare_checkpoint",
    description: "Compare one active checkpoint with either one current isolated workspace or another active checkpoint. Returns bounded identity/hash/path summaries only; no full textual diff and no mutation.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
      other_checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
    }, ["checkpoint_id"], [{
      type: "exactlyOne",
      fields: ["workspace_id", "other_checkpoint_id"],
      message: "Exactly one comparison target is required: workspace_id or other_checkpoint_id.",
    }]),
    handler: async (args) => jsonContent(await dev_workspace_compare_checkpoint(args)),
  },
  {
    name: "dev_workspace_read_checkpoint_file",
    description: "Read one bounded UTF-8 development file from an active immutable checkpoint CAS blob after path, digest, size, and checkpoint health verification. Does not write to any workspace.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
      path: { type: "string", minLength: 1, maxLength: 4096 },
    }, ["checkpoint_id", "path"]),
    handler: async (args) => jsonContent(await dev_workspace_read_checkpoint_file(args)),
  },
  {
    name: "dev_workspace_recover_checkpoint",
    description: "Fork an active immutable checkpoint into a new server-generated recovery workstream and isolated worktree based on the checkpoint's exact Git HEAD, materialize its authorized overlay, verify the exact snapshot, and only then mark the new workspace active. The source workspace and main are never overwritten.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
      label: { type: "string", minLength: 1, maxLength: 160 },
    }, ["checkpoint_id"]),
    handler: async (args) => jsonContent(await dev_workspace_recover_checkpoint(args)),
  },
  {
    name: "dev_workspace_delete_checkpoint",
    description: "Logically delete one active checkpoint from the retention root set. Immutable manifests and shared CAS blobs are not recursively deleted by this operation.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
    }, ["checkpoint_id"]),
    handler: async (args) => jsonContent(await dev_workspace_delete_checkpoint(args)),
  },
  {
    name: "dev_workspace_checkpoint_gc",
    description: "Run server-owned checkpoint-store reachability GC. It can only reclaim validated CAS blobs unreferenced by non-deleted checkpoint manifests; no paths, force flags, or caller deletion lists are accepted.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      dryRun: { type: "boolean", default: false },
    }),
    handler: async (args) => jsonContent(await dev_workspace_checkpoint_gc(args)),
  },
  {
    name: "dev_workspace_checkpoint_status",
    description: "Read checkpoint-store registry/content/blob health, active/deleted counts, logical and physical bytes, deduplication savings, and reclaimable orphan blob statistics.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async () => jsonContent(await dev_workspace_checkpoint_status()),
  },
  {
    name: "dev_cleanup_scan_storage",
    description: "Run the server-owned retention/reference/ownership scan limited to superseded engine archives and external-brain session storage. Returns bounded previews; callers cannot choose paths or broaden cleanup categories.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      max_items: { type: "integer", minimum: 1, maximum: DEV_CLEANUP_MAX_ITEM_PREVIEW, default: 50 },
    }),
    handler: async (args) => jsonContent(await dev_cleanup_scan_storage(args)),
  },
  {
    name: "dev_cleanup_create_storage_proposal",
    description: "Create one reviewable cleanup proposal limited to retention-eligible engine archives and ownership-proven unreferenced external-brain sessions. No deletion occurs.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      title: { type: "string", minLength: 1, maxLength: 160 },
      max_items: { type: "integer", minimum: 1, maximum: DEV_CLEANUP_MAX_ITEM_PREVIEW, default: 50 },
    }),
    handler: async (args) => jsonContent(await dev_cleanup_create_storage_proposal(args)),
  },
  {
    name: "dev_cleanup_get_proposal",
    description: "Read one cleanup proposal by opaque server-issued ID with optional bounded item previews.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      cleanup_proposal_id: { type: "string", pattern: DEV_CLEANUP_PROPOSAL_ID_PATTERN_SOURCE, maxLength: 64 },
      include_items: { type: "boolean", default: false },
      max_items: { type: "integer", minimum: 1, maximum: DEV_CLEANUP_MAX_ITEM_PREVIEW, default: 50 },
    }, ["cleanup_proposal_id"]),
    handler: async (args) => jsonContent(await dev_cleanup_get_proposal(args)),
  },
  {
    name: "dev_cleanup_list_proposals",
    description: "Read a bounded list of cleanup proposal summaries without exposing arbitrary filesystem paths or mutation controls.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      limit: { type: "integer", minimum: 1, maximum: DEV_CLEANUP_MAX_LIST_RESULTS, default: 20 },
    }),
    handler: async (args) => jsonContent(await dev_cleanup_list_proposals(args)),
  },
  {
    name: "dev_cleanup_approve_proposal",
    description: "High-risk approval gate for one exact cleanup proposal. Re-scans eligibility, references, ownership, and hashes before authorizing execution; requires explicit confirmation.",
    risk: "high-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      cleanup_proposal_id: { type: "string", pattern: DEV_CLEANUP_PROPOSAL_ID_PATTERN_SOURCE, maxLength: 64 },
      confirm: { type: "boolean" },
    }, ["cleanup_proposal_id", "confirm"]),
    handler: async (args) => jsonContent(await dev_cleanup_approve_proposal(args)),
  },
  {
    name: "dev_cleanup_execute_proposal",
    description: "High-risk execution of one previously approved cleanup proposal. Re-verifies eligibility and hashes, moves content to server-owned trash with tombstones and restore metadata, and requires explicit confirmation.",
    risk: "high-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      cleanup_proposal_id: { type: "string", pattern: DEV_CLEANUP_PROPOSAL_ID_PATTERN_SOURCE, maxLength: 64 },
      confirm: { type: "boolean" },
      max_items: { type: "integer", minimum: 1, maximum: DEV_CLEANUP_MAX_ITEM_PREVIEW, default: 50 },
    }, ["cleanup_proposal_id", "confirm"]),
    handler: async (args) => jsonContent(await dev_cleanup_execute_proposal(args)),
  },
  {
    name: "dev_external_brain_scan_retirement_approvals",
    description: "Run the server-owned external-brain liveness scan and create only deduplicated retirement approval items for stale sessions with complete lineage and no live governance or acceptance-evidence pin. This never retires or deletes a session.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      max_items: { type: "integer", minimum: 1, maximum: DEV_RETIREMENT_MAX_LIST_RESULTS, default: 50 },
    }),
    handler: async (args) => jsonContent(await dev_external_brain_scan_retirement_approvals(args)),
  },
  {
    name: "dev_external_brain_list_retirement_approvals",
    description: "Read a bounded page of external-brain retirement approval items only. Generic approval actions are not exposed through this tool.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      status: { type: "string", enum: DEV_RETIREMENT_APPROVAL_STATUSES },
      offset: { type: "integer", minimum: 0, maximum: 100000, default: 0 },
      limit: { type: "integer", minimum: 1, maximum: DEV_RETIREMENT_MAX_LIST_RESULTS, default: 50 },
    }),
    handler: async (args) => jsonContent(await dev_external_brain_list_retirement_approvals(args)),
  },
  {
    name: "dev_external_brain_confirm_retirement_approvals",
    description: "High-risk confirmation for an exact bounded set of server-issued external-brain retirement approval IDs. Every ID is preflighted as an actionable retirement request; each session is rechecked for live references before being marked ABANDONED. No cleanup or permanent deletion occurs.",
    risk: "high-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      approval_item_ids: {
        type: "array",
        items: { type: "string", pattern: DEV_RETIREMENT_APPROVAL_ID_PATTERN_SOURCE, maxLength: 64 },
        minItems: 1,
        maxItems: DEV_RETIREMENT_MAX_CONFIRM_BATCH,
        uniqueItems: true,
      },
      confirm: { type: "boolean" },
    }, ["approval_item_ids", "confirm"]),
    handler: async (args) => jsonContent(await dev_external_brain_confirm_retirement_approvals(args)),
  },
  {
    name: "dev_workspace_restore_checkpoint_in_place",
    description: "High-risk same-HEAD in-place checkpoint restore through the server-owned persistent multi-file transaction runtime. Caller supplies only opaque workspace/checkpoint identity and optional source snapshot CAS; paths, operations, order, staging, rollback, Git refs, shell, and force controls are never accepted.",
    risk: "high-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
      checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
      expected_current_snapshot_id: { type: "string", pattern: "^[a-f0-9]{64}$", minLength: 64, maxLength: 64 },
    }, ["workspace_id", "checkpoint_id"]),
    handler: async (args) => jsonContent(await dev_workspace_restore_checkpoint_in_place(args)),
  },
  {
    name: "dev_workspace_get_transaction",
    description: "Read one server-owned checkpoint restore transaction, including immutable source/target identity, plan hash, durable marker presence, recovery checkpoint, lifecycle state, health, bounded failure metadata, and provenance operation IDs.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      transaction_id: { type: "string", pattern: DEV_TRANSACTION_ID_PATTERN_SOURCE, maxLength: 64 },
    }, ["transaction_id"]),
    handler: async (args) => jsonContent(await dev_workspace_get_transaction(args)),
  },
  {
    name: "dev_workspace_list_transactions",
    description: "Read a bounded list of server-owned checkpoint restore transactions using opaque workspace/checkpoint identity and finite transaction-state filters.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
      checkpoint_id: { type: "string", pattern: DEV_CHECKPOINT_ID_PATTERN_SOURCE, maxLength: 64 },
      state: { type: "string", enum: DEV_TRANSACTION_STATES },
      limit: { type: "integer", minimum: 1, maximum: DEV_TRANSACTION_MAX_LIST_RESULTS, default: 50 },
    }),
    handler: async (args) => jsonContent(await dev_workspace_list_transactions(args)),
  },
  {
    name: "dev_workspace_transaction_status",
    description: "Read persistent checkpoint-restore transaction subsystem health, active transactions, blocked workspaces, and recovery-required identities. Does not expose filesystem contents or mutation controls.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async () => jsonContent(await dev_workspace_transaction_status()),
  },
  {
    name: "dev_workspace_create_isolated",
    description: "Create one server-owned isolated Git worktree for an existing non-terminal shared workstream. Path, branch, Git argv, cwd, environment, base ref, and lock reason are all server-controlled.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      expected_workstream_revision: { type: "integer", minimum: 1 },
    }, ["workstream_id"]),
    handler: async (args) => jsonContent(await dev_workspace_create_isolated(args)),
  },
  {
    name: "dev_workspace_get_workspace",
    description: "Read one server-issued isolated workspace, including persistent mapping and bounded live Git worktree health.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
    }, ["workspace_id"]),
    handler: async (args) => jsonContent(await dev_workspace_get_workspace(args)),
  },
  {
    name: "dev_workspace_list_workspaces",
    description: "Read a bounded list of registered isolated workspaces using only opaque IDs and finite state/type filters.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      state: { type: "string", enum: DEV_WORKSPACE_STATES },
      type: { type: "string", enum: DEV_WORKSPACE_TYPES },
      limit: { type: "integer", minimum: 1, maximum: DEV_WORKSPACE_MAX_LIST_RESULTS, default: DEV_WORKSPACE_MAX_LIST_RESULTS },
    }),
    handler: async (args) => jsonContent(await dev_workspace_list_workspaces(args)),
  },
  {
    name: "dev_workspace_lock_owner_status",
    description: "Read-only Windows workspace lock-owner diagnostics for one server-issued isolated workspace. The server derives the exact workspace path; callers cannot supply arbitrary paths or terminate processes.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
    }, ["workspace_id"]),
    handler: async (args) => jsonContent(await dev_workspace_lock_owner_status(args)),
  },
  {
    name: "dev_workspace_lock",
    description: "Apply the server-generated Git worktree lock to one registered active isolated workspace. Caller cannot supply a path, branch, reason, or Git options.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
      expected_workstream_revision: { type: "integer", minimum: 1 },
    }, ["workspace_id"]),
    handler: async (args) => jsonContent(await dev_workspace_lock(args)),
  },
  {
    name: "dev_workspace_unlock",
    description: "Unlock one registered isolated workspace only when its workstream is not active. Caller cannot supply a path, reason, or Git options.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
      expected_workstream_revision: { type: "integer", minimum: 1 },
    }, ["workspace_id"]),
    handler: async (args) => jsonContent(await dev_workspace_unlock(args)),
  },
  {
    name: "dev_workspace_remove_isolated",
    description: "Remove one terminal workstream's isolated worktree only when it is clean, mapped consistently, and free of staged, conflicted, or untracked changes. No force removal is available.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      workspace_id: { type: "string", pattern: DEV_WORKSPACE_ID_PATTERN_SOURCE, maxLength: 64 },
      expected_workstream_revision: { type: "integer", minimum: 1 },
    }, ["workspace_id"]),
    handler: async (args) => jsonContent(await dev_workspace_remove_isolated(args)),
  },
  {
    name: "dev_workspace_integration_preflight",
    description: "Create a persistent controlled integration candidate for one completed registered isolated workstream. The server resolves exact source/main heads, dependency gates, ancestry, merge-tree semantics, result tree, and any server-created merge commit; callers cannot select branches, refs, commits, Git arguments, strategy, paths, or environment.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      expected_workstream_revision: { type: "integer", minimum: 1 },
    }, ["workstream_id"]),
    handler: async (args) => jsonContent(await dev_workspace_integration_preflight(args)),
  },
  {
    name: "dev_workspace_get_integration_candidate",
    description: "Read one persistent integration candidate by opaque server-issued ID, including exact source/target/integration commit identity, lifecycle state, dependency snapshot, validation report, and cleanup health.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      integration_candidate_id: { type: "string", pattern: DEV_INTEGRATION_CANDIDATE_ID_PATTERN_SOURCE, maxLength: 64 },
    }, ["integration_candidate_id"]),
    handler: async (args) => jsonContent(await dev_workspace_get_integration_candidate(args)),
  },
  {
    name: "dev_workspace_list_integration_candidates",
    description: "Read a bounded persistent integration candidate list using only finite state/workstream filters and opaque server-issued identities.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      state: { type: "string", enum: DEV_INTEGRATION_STATES },
      workstream_id: { type: "string", pattern: DEV_WORKSTREAM_ID_PATTERN_SOURCE, maxLength: 64 },
      limit: { type: "integer", minimum: 1, maximum: DEV_INTEGRATION_MAX_LIST_RESULTS, default: DEV_INTEGRATION_MAX_LIST_RESULTS },
    }),
    handler: async (args) => jsonContent(await dev_workspace_list_integration_candidates(args)),
  },
  {
    name: "dev_workspace_validate_integration",
    description: "Materialize the exact candidate integration commit in a server-owned detached temporary worktree, run fixed diff checks plus the bounded Phase 2D validation plan, persist the exact validation report, and perform no-force cleanup.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      integration_candidate_id: { type: "string", pattern: DEV_INTEGRATION_CANDIDATE_ID_PATTERN_SOURCE, maxLength: 64 },
      expected_revision: { type: "integer", minimum: 1 },
    }, ["integration_candidate_id"]),
    handler: async (args) => jsonContent(await dev_workspace_validate_integration(args)),
  },
  {
    name: "dev_workspace_integrate",
    description: "High-risk controlled local-main advancement for one exact ready integration candidate. Revalidates target/source/dependency freshness under the repository integration lock, refuses staged/conflicted/active-operation state, dry-runs dirty-main carry-forward, and advances only by the fixed validated fast-forward result while preserving unrelated dirty state.",
    risk: "high-risk-write",
    annotations: { readOnlyHint: false },
    inputSchema: baseSchema({
      integration_candidate_id: { type: "string", pattern: DEV_INTEGRATION_CANDIDATE_ID_PATTERN_SOURCE, maxLength: 64 },
      expected_revision: { type: "integer", minimum: 1 },
    }, ["integration_candidate_id", "expected_revision"]),
    handler: async (args) => jsonContent(await dev_workspace_integrate(args)),
  },
  {
    name: "dev_git_diff",
    description: "Read-only bounded Git diff using server-fixed working or staged argv with external diff/textconv disabled; no caller-controlled command, argv, cwd, environment, shell, or pathspec is accepted.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      mode: { type: "string", enum: DEV_GIT_DIFF_MODES, default: "working" },
    }),
    handler: async (args) => jsonContent(await dev_git_diff(args)),
  },
  {
    name: "dev_git_diff_check",
    description: "Read-only bounded git diff --check using server-fixed working or staged argv; nonzero Git exit is reported as a failed check, while spawn/timeout failure is reported separately.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      mode: { type: "string", enum: DEV_GIT_DIFF_MODES, default: "working" },
    }),
    handler: async (args) => jsonContent(await dev_git_diff_check(args)),
  },
  {
    name: "get_current_project_state",
    description: "Read-only project state summary: active source files, JSONL counts, output counts, and hashes.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      includeHashes: { type: "boolean", default: true },
    }),
    handler: async (args) => jsonContent(await getCurrentProjectState(args)),
  },
  {
    name: "get_active_engine",
    description: "Read Canon DB active_engine.md metadata, optionally including full text.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      includeText: { type: "boolean", default: false },
    }),
    handler: async (args) => {
      assertObject(args);
      return jsonContent(await fileSnapshot(dataPaths.activeEngine, optionalBoolean(args.includeText, "includeText")));
    },
  },
  {
    name: "get_engine_components_status",
    description: "Read the integrated creative engine registry and validate required component availability.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async () => jsonContent(await getEngineComponentsStatus()),
  },
  {
    name: "get_active_engine_dependency_status",
    description: "[read-only] Aggregate Active Engine downstream dependency health check. Validates the current persisted Active Engine against engine-components, Canon zones, structured Entity Registry provenance, entity intake, and all current-engine-bound operational configs. This tool never repairs, synchronizes, rebuilds, activates, or mutates Canon or configuration files.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async () => jsonContent(await get_active_engine_dependency_status()),
  },
  {
    name: "get_active_writing_card",
    description: "Read Writing Policy active_writing_card.md metadata, optionally including full text.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      includeText: { type: "boolean", default: false },
    }),
    handler: async (args) => {
      assertObject(args);
      return jsonContent(await fileSnapshot(dataPaths.activeWritingCard, optionalBoolean(args.includeText, "includeText")));
    },
  },
  {
    name: "validate_jsonl",
    description: "Validate known feedback and error-report JSONL files, or specific files.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      all: { type: "boolean" },
      files: { type: "array", items: { type: "string" } },
      schema: { type: "string", enum: ["error_report", "feedback", "generic_pair"] },
      strict: { type: "boolean", default: false },
    }),
    handler: async (args) => {
      assertObject(args);
      const argv = [];
      const files = Array.isArray(args.files) ? args.files : [];
      if (files.length === 0 || args.all === true) {
        argv.push("--all");
      }
      for (const file of files) {
        argv.push("--file", String(file));
      }
      pushValue(argv, "--schema", optionalString(args.schema, "schema"));
      pushFlag(argv, "--strict", optionalBoolean(args.strict, "strict"));
      return textContent(await runNodeTool("validate-jsonl.mjs", argv));
    },
  },
  {
    name: "query_mcp_audit",
    description: "Read-only query over data/outputs/logs/mcp_tool_audit.jsonl.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      tool: { type: "string" },
      risk: { type: "string" },
      status: { type: "string" },
      actor: { type: "string" },
      confirmationId: { type: "string" },
      affectedPath: { type: "string" },
      query: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 1000, default: 20 },
      oldest: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      showJson: { type: "boolean", default: false },
    }),
    handler: async (args) => {
      assertObject(args);
      const argv = [
        "--limit",
        String(optionalInteger(args.limit, "limit", 20)),
      ];
      pushValue(argv, "--tool", optionalString(args.tool, "tool"));
      pushValue(argv, "--risk", optionalString(args.risk, "risk"));
      pushValue(argv, "--status", optionalString(args.status, "status"));
      pushValue(argv, "--actor", optionalString(args.actor, "actor"));
      pushValue(argv, "--confirmation-id", optionalString(args.confirmationId, "confirmationId"));
      pushValue(argv, "--affected-path", optionalString(args.affectedPath, "affectedPath"));
      pushValue(argv, "--query", optionalString(args.query, "query"));
      pushFlag(argv, "--oldest", optionalBoolean(args.oldest, "oldest"));
      pushFlag(argv, "--json", optionalBoolean(args.json, "json"));
      pushFlag(argv, "--show-json", optionalBoolean(args.showJson, "showJson"));
      return textContent(await runNodeTool("query-mcp-audit.mjs", argv));
    },
  },
  {
    name: "build_generation_context",
    description: "Build current_prompt.md and compact generation_context.md from active project sources.",
    risk: "generated-output",
    inputSchema: baseSchema({}),
    handler: async () => textContent(await runNodeTool("build-current-prompt.mjs", [])),
  },
  {
    name: "search_context",
    description: "Search canon, writing policy, proofing policy, longline, error reports, feedback, and memory.",
    risk: "generated-output",
    inputSchema: baseSchema({
      query: { type: "string" },
      top: { type: "integer", minimum: 1, maximum: 100, default: 8 },
      output: { type: "string" },
    }, ["query"]),
    handler: async (args) => {
      assertObject(args);
      const argv = [requiredString(args, "query")];
      const top = optionalInteger(args.top, "top", 8);
      argv.push("--top", String(top));
      pushValue(argv, "--output", optionalString(args.output, "output"));
      return textContent(await runNodeTool("search-context.mjs", argv));
    },
  },
  {
    name: "build_task_prompt",
    description: "Combine generation_context.md and retrieval_context.md into task_prompt.md.",
    risk: "generated-output",
    inputSchema: baseSchema({
      mode: { type: "string", enum: ["next-chapter", "proofread", "settle", "debug"], default: "next-chapter" },
      task: { type: "string" },
      retrieval: { type: "string" },
      output: { type: "string" },
    }, ["task"]),
    handler: async (args) => {
      assertObject(args);
      const argv = ["--task", requiredString(args, "task")];
      pushValue(argv, "--mode", optionalString(args.mode, "mode") || "next-chapter");
      pushValue(argv, "--retrieval", optionalString(args.retrieval, "retrieval"));
      pushValue(argv, "--output", optionalString(args.output, "output"));
      return textContent(await runNodeTool("build-task-prompt.mjs", argv));
    },
  },
  {
    name: "run_pipeline",
    description: "Run build_generation_context, search_context, and build_task_prompt in sequence.",
    risk: "generated-output",
    inputSchema: baseSchema({
      query: { type: "string" },
      task: { type: "string" },
      mode: { type: "string", enum: ["next-chapter", "proofread", "settle", "debug"], default: "next-chapter" },
      top: { type: "integer", minimum: 1, maximum: 100, default: 12 },
      retrievalOutput: { type: "string" },
      taskOutput: { type: "string" },
    }, ["query", "task"]),
    handler: async (args) => {
      assertObject(args);
      const argv = [
        "--query",
        requiredString(args, "query"),
        "--task",
        requiredString(args, "task"),
        "--top",
        String(optionalInteger(args.top, "top", 12)),
      ];
      pushValue(argv, "--mode", optionalString(args.mode, "mode") || "next-chapter");
      pushValue(argv, "--retrieval-output", optionalString(args.retrievalOutput, "retrievalOutput"));
      pushValue(argv, "--task-output", optionalString(args.taskOutput, "taskOutput"));
      return textContent(await runNodeTool("run-pipeline.mjs", argv, 180_000));
    },
  },
  {
    name: "add_feedback_raw",
    description: "Write raw accepted/rejected/revision/preference feedback and optionally pending error candidates.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      type: { type: "string", enum: ["accepted", "rejected", "revision", "preference"], default: "rejected" },
      feedback: { type: "string" },
      taskType: { type: "string" },
      chapter: { type: "string" },
      draftFile: { type: "string" },
      characters: { type: "string" },
      sceneType: { type: "string" },
      severity: { type: "string", enum: ["P0", "P1", "P2", "P3", "P4"] },
      category: { type: "string" },
      badPattern: { type: "string" },
      whyBad: { type: "string" },
      fixRule: { type: "string" },
      action: { type: "string" },
      noCandidate: { type: "boolean", default: false },
      dryRun: { type: "boolean", default: false },
    }, ["feedback"]),
    handler: async (args) => {
      assertObject(args);
      const argv = [
        "--type",
        optionalString(args.type, "type") || "rejected",
        "--feedback",
        requiredString(args, "feedback"),
      ];
      pushValue(argv, "--task-type", optionalString(args.taskType, "taskType"));
      pushValue(argv, "--chapter", optionalString(args.chapter, "chapter"));
      pushValue(argv, "--draft-file", optionalString(args.draftFile, "draftFile"));
      pushValue(argv, "--characters", optionalString(args.characters, "characters"));
      pushValue(argv, "--scene-type", optionalString(args.sceneType, "sceneType"));
      pushValue(argv, "--severity", optionalString(args.severity, "severity"));
      pushValue(argv, "--category", optionalString(args.category, "category"));
      pushValue(argv, "--bad-pattern", optionalString(args.badPattern, "badPattern"));
      pushValue(argv, "--why-bad", optionalString(args.whyBad, "whyBad"));
      pushValue(argv, "--fix-rule", optionalString(args.fixRule, "fixRule"));
      pushValue(argv, "--action", optionalString(args.action, "action"));
      pushFlag(argv, "--no-candidate", optionalBoolean(args.noCandidate, "noCandidate"));
      pushFlag(argv, "--dry-run", optionalBoolean(args.dryRun, "dryRun"));
      return textContent(await runNodeTool("add-feedback.mjs", argv));
    },
  },
  {
    name: "save_draft",
    description: "Save a candidate draft under data/outputs/drafts and append draft_index.jsonl.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      title: { type: "string" },
      chapter: { type: "string" },
      taskType: { type: "string" },
      taskPrompt: { type: "string" },
      status: { type: "string" },
      text: { type: "string" },
      sourceFile: { type: "string" },
      dryRun: { type: "boolean", default: false },
    }, ["title"]),
    handler: async (args) => {
      assertObject(args);
      const argv = ["--title", requiredString(args, "title")];
      pushValue(argv, "--chapter", optionalString(args.chapter, "chapter"));
      pushValue(argv, "--task-type", optionalString(args.taskType, "taskType"));
      pushValue(argv, "--task-prompt", optionalString(args.taskPrompt, "taskPrompt"));
      pushValue(argv, "--status", optionalString(args.status, "status"));
      pushValue(argv, "--text", optionalString(args.text, "text"));
      pushValue(argv, "--source-file", optionalString(args.sourceFile, "sourceFile"));
      pushFlag(argv, "--dry-run", optionalBoolean(args.dryRun, "dryRun"));
      return textContent(await runNodeTool("save-draft.mjs", argv));
    },
  },
  {
    name: "save_proof_report",
    description: "Save a proof report under data/outputs/proof_reports and append proof_report_index.jsonl.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      title: { type: "string" },
      chapter: { type: "string" },
      draftId: { type: "string" },
      verdict: { type: "string", enum: ["pass", "needs_rewrite", "reject", "stop"], default: "needs_rewrite" },
      severity: { type: "string", enum: ["P0", "P1", "P2", "P3", "P4"], default: "P2" },
      taskPrompt: { type: "string" },
      text: { type: "string" },
      sourceFile: { type: "string" },
      dryRun: { type: "boolean", default: false },
    }, ["title"]),
    handler: async (args) => {
      assertObject(args);
      const argv = ["--title", requiredString(args, "title")];
      pushValue(argv, "--chapter", optionalString(args.chapter, "chapter"));
      pushValue(argv, "--draft-id", optionalString(args.draftId, "draftId"));
      pushValue(argv, "--verdict", optionalString(args.verdict, "verdict"));
      pushValue(argv, "--severity", optionalString(args.severity, "severity"));
      pushValue(argv, "--task-prompt", optionalString(args.taskPrompt, "taskPrompt"));
      pushValue(argv, "--text", optionalString(args.text, "text"));
      pushValue(argv, "--source-file", optionalString(args.sourceFile, "sourceFile"));
      pushFlag(argv, "--dry-run", optionalBoolean(args.dryRun, "dryRun"));
      return textContent(await runNodeTool("save-proof-report.mjs", argv));
    },
  },
  {
    name: "import_policy_file",
    description: "High-risk write: import a policy source into an active file and version copy. Requires confirm=IMPORT_POLICY for real write.",
    risk: "high-risk-write",
    inputSchema: baseSchema({
      kind: { type: "string", enum: ["engine", "writing", "proofing", "longline"] },
      source: { type: "string" },
      version: { type: "string" },
      force: { type: "boolean", default: false },
      dryRun: { type: "boolean", default: true },
      confirm: { type: "string" },
    }, ["kind", "source"], [], {
      field: "confirm",
      requiredValue: "IMPORT_POLICY",
      when: { dryRun: false },
      message: "Confirmation required: import_policy_file real writes require confirm=IMPORT_POLICY.",
    }),
    handler: async (args) => {
      assertObject(args);
      const argv = [
        "--kind",
        requiredString(args, "kind"),
        "--source",
        requiredString(args, "source"),
      ];
      pushValue(argv, "--version", optionalString(args.version, "version"));
      pushFlag(argv, "--force", optionalBoolean(args.force, "force"));
      pushFlag(argv, "--dry-run", args.dryRun !== false);
      pushValue(argv, "--confirm", optionalString(args.confirm, "confirm"));
      return textContent(await runNodeTool("import-policy-file.mjs", argv));
    },
  },
  {
    name: "commit_error_report",
    description: "High-risk write: commit a pending error candidate into formal Error Report DB. Requires confirm=COMMIT for real write.",
    risk: "high-risk-write",
    inputSchema: baseSchema({
      pending: { type: "string" },
      errorId: { type: "string" },
      feedbackId: { type: "string" },
      latest: { type: "boolean", default: false },
      target: { type: "string", enum: ["canon", "character", "dialogue", "pacing", "battle", "preference"] },
      list: { type: "boolean", default: false },
      dryRun: { type: "boolean", default: false },
      confirm: { type: "string" },
    }, [], [{
      type: "selectorOrList",
      listField: "list",
      selectorFields: ["errorId", "feedbackId", "latest"],
      message: "Use --list without selectors, or choose exactly one selector: --error-id, --feedback-id or --latest.",
    }], {
      field: "confirm",
      requiredValue: "COMMIT",
      when: { dryRun: false },
      unless: { list: true },
      message: "Confirmation required: commit_error_report real writes require confirm=COMMIT.",
    }),
    handler: async (args) => {
      assertObject(args);
      const argv = [];
      pushValue(argv, "--pending", optionalString(args.pending, "pending"));
      pushValue(argv, "--error-id", optionalString(args.errorId, "errorId"));
      pushValue(argv, "--feedback-id", optionalString(args.feedbackId, "feedbackId"));
      pushFlag(argv, "--latest", optionalBoolean(args.latest, "latest"));
      pushValue(argv, "--target", optionalString(args.target, "target"));
      pushFlag(argv, "--list", optionalBoolean(args.list, "list"));
      pushFlag(argv, "--dry-run", optionalBoolean(args.dryRun, "dryRun"));
      pushValue(argv, "--confirm", optionalString(args.confirm, "confirm"));
      return textContent(await runNodeTool("commit-error-report.mjs", argv));
    },
  },
  {
    name: "compress_error_rules",
    description: "Compress formal active Error Report DB entries into candidate or active compressed_rules.md. Active update requires confirm=UPDATE_RULES.",
    risk: "high-risk-write",
    inputSchema: baseSchema({
      top: { type: "integer", minimum: 1, maximum: 1000, default: 24 },
      minCount: { type: "integer", minimum: 1, maximum: 1000, default: 1 },
      includeArchived: { type: "boolean", default: false },
      candidateOutput: { type: "string" },
      writeCandidate: { type: "boolean", default: false },
      updateActive: { type: "boolean", default: false },
      confirm: { type: "string" },
      allowEmpty: { type: "boolean", default: false },
      dryRun: { type: "boolean", default: true },
    }, [], [], {
      field: "confirm",
      requiredValue: "UPDATE_RULES",
      when: { dryRun: false, updateActive: true },
      message: "Confirmation required: compress_error_rules active updates require confirm=UPDATE_RULES.",
    }),
    handler: async (args) => {
      assertObject(args);
      const argv = [
        "--top",
        String(optionalInteger(args.top, "top", 24)),
        "--min-count",
        String(optionalInteger(args.minCount, "minCount", 1)),
      ];
      pushFlag(argv, "--include-archived", optionalBoolean(args.includeArchived, "includeArchived"));
      pushValue(argv, "--candidate-output", optionalString(args.candidateOutput, "candidateOutput"));
      pushFlag(argv, "--write-candidate", optionalBoolean(args.writeCandidate, "writeCandidate"));
      pushFlag(argv, "--update-active", optionalBoolean(args.updateActive, "updateActive"));
      pushValue(argv, "--confirm", optionalString(args.confirm, "confirm"));
      pushFlag(argv, "--allow-empty", optionalBoolean(args.allowEmpty, "allowEmpty"));
      pushFlag(argv, "--dry-run", args.dryRun !== false);
      return textContent(await runNodeTool("compress-error-rules.mjs", argv));
    },
  },
  {
    name: "create_settlement_proposal",
    description: "High-risk workflow artifact: create a formal settlement proposal from adopted text. Requires confirmAdopted=true for real write.",
    risk: "high-risk-write",
    inputSchema: baseSchema({
      chapter: { type: "string" },
      title: { type: "string" },
      draftId: { type: "string" },
      sourceFile: { type: "string" },
      text: { type: "string" },
      taskPrompt: { type: "string" },
      established: { type: "array", items: { type: "string" } },
      unsettled: { type: "array", items: { type: "string" } },
      reminders: { type: "array", items: { type: "string" } },
      notes: { type: "array", items: { type: "string" } },
      confirmAdopted: { type: "boolean", default: false },
      dryRun: { type: "boolean", default: false },
    }, ["chapter", "title"], [{
      type: "exactlyOne",
      fields: ["draftId", "sourceFile", "text"],
      message: "Provide exactly one input source: --draft-id, --source-file or --text.",
    }], {
      field: "confirmAdopted",
      requiredValue: true,
      when: { dryRun: false },
      message: "Confirmation required: create_settlement_proposal real writes require confirmAdopted=true.",
    }),
    handler: async (args) => {
      assertObject(args);
      const argv = [
        "--chapter",
        requiredString(args, "chapter"),
        "--title",
        requiredString(args, "title"),
      ];
      pushValue(argv, "--draft-id", optionalString(args.draftId, "draftId"));
      pushValue(argv, "--source-file", optionalString(args.sourceFile, "sourceFile"));
      pushValue(argv, "--text", optionalString(args.text, "text"));
      pushValue(argv, "--task-prompt", optionalString(args.taskPrompt, "taskPrompt"));
      pushRepeated(argv, "--established", args.established, "established");
      pushRepeated(argv, "--unsettled", args.unsettled, "unsettled");
      pushRepeated(argv, "--reminder", args.reminders, "reminders");
      pushRepeated(argv, "--note", args.notes, "notes");
      pushFlag(argv, "--confirm-adopted", optionalBoolean(args.confirmAdopted, "confirmAdopted"));
      pushFlag(argv, "--dry-run", optionalBoolean(args.dryRun, "dryRun"));
      return textContent(await runNodeTool("create-settlement-proposal.mjs", argv));
    },
  },
  {
    name: "activate_engine_version",
    description: "High-risk write: activate a versioned engine file as active_engine.md. Requires confirm=ACTIVATE for real write.",
    risk: "high-risk-write",
    inputSchema: baseSchema({
      version: { type: "string" },
      candidate: { type: "string" },
      active: { type: "string" },
      requiredCurrentSha: { type: "string" },
      reason: { type: "string" },
      dryRun: { type: "boolean", default: true },
      confirm: { type: "string" },
    }, [], [{
      type: "exactlyOne",
      fields: ["version", "candidate"],
      message: "Provide exactly one candidate source: --version or --candidate.",
    }], {
      field: "confirm",
      requiredValue: "ACTIVATE",
      when: { dryRun: false },
      message: "Confirmation required: activate_engine_version real writes require confirm=ACTIVATE.",
    }),
    handler: async (args) => {
      assertObject(args);
      const argv = [];
      pushValue(argv, "--version", optionalString(args.version, "version"));
      pushValue(argv, "--candidate", optionalString(args.candidate, "candidate"));
      pushValue(argv, "--active", optionalString(args.active, "active"));
      pushValue(argv, "--required-current-sha", optionalString(args.requiredCurrentSha, "requiredCurrentSha"));
      pushValue(argv, "--reason", optionalString(args.reason, "reason"));
      pushFlag(argv, "--dry-run", args.dryRun !== false);
      pushValue(argv, "--confirm", optionalString(args.confirm, "confirm"));
      return textContent(await runNodeTool("activate-engine-version.mjs", argv));
    },
  },
  {
    name: "run_creative_task",
    description: "Run a Phase 8A creative workflow task without approving or activating protected state.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      taskType: { type: "string", enum: [
        "generate_writing_candidate",
        "proofread_writing_candidate",
        "request_adopt_writing_candidate",
        "build_settlement_candidate",
        "request_engine_activation",
        "query_approval_queue",
        "save_chat_output_candidate",
        "build_candidate_proofing_context",
        "save_candidate_proof_report",
        "build_adopted_writing_settlement_context",
        "save_adopted_writing_settlement_report",
        "build_pending_engine_candidate_from_settlement_report",
        "build_pending_engine_candidate_review",
        "request_pending_engine_candidate_activation",
      ] },
      taskPrompt: { type: "string" },
      generationContext: { type: "object" },
      retrievalContext: { type: "object" },
      candidateId: { type: "string" },
      adoptedChapterId: { type: "string" },
      settlementContextId: { type: "string" },
      settlementReportId: { type: "string" },
      settlementReportText: { type: "string" },
      settlementMode: {
        type: "string",
        enum: ["full", "facts_only", "minimal"],
      },
      pendingEngineCandidateId: { type: "string" },
      reviewId: { type: "string" },
      reviewMode: {
        type: "string",
        enum: ["full", "diff_only", "summary_only"],
      },
      approvalId: { type: "string" },
      dryRun: { type: "boolean", default: false },
      reason: { type: "string" },
      status: { type: "string" },
      riskLevel: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      sourceBundleId: { type: "string" },
      chatOutputText: { type: "string" },
      rawDraftText: { type: "string" },
      raw_draft_text: { type: "string" },
      title: { type: "string" },
      chapterLabel: { type: "string" },
      notes: { type: "string" },
      source: { type: "string", enum: ["chatgpt", "gpt", "manual_paste"] },
      proofingContextId: { type: "string" },
      proofingMode: {
        type: "string",
        enum: ["full", "canon_only", "style_only", "continuity_only"],
      },
      includeCandidateContent: { type: "boolean" },
      includeAdoptedContent: { type: "boolean" },
      includeCandidateEngine: { type: "boolean" },
      includeDiff: { type: "boolean" },
      includeSettlementReport: { type: "boolean" },
      includeSourceAdoptedWriting: { type: "boolean" },
      includeActiveEngine: { type: "boolean" },
      includeWritingCard: { type: "boolean" },
      includeProofingCard: { type: "boolean" },
      includeLongline: { type: "boolean" },
      maxContextChars: { type: "integer", minimum: 1, maximum: 250000 },
      proofReportText: { type: "string" },
      proofReportId: { type: "string" },
      verdict: { type: "string", enum: ["pass", "needs_revision", "blocked"] },
      severity: { type: "string", enum: ["P0", "P1", "P2", "P3", "none"] },
      requestedBy: { type: "string" },
      allowWithoutProof: { type: "boolean", default: false },
      allowBaseHashMismatch: { type: "boolean", default: false },
      baseActiveEngineHash: { type: "string" },
    }, ["taskType"]),
    handler: async (args) => jsonContent(await run_creative_task(args)),
  },
  {
    name: "get_creative_task_status",
    description: "Read a persisted Phase 8A creative task result.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      taskId: { type: "string" },
    }, ["taskId"]),
    handler: async (args) => jsonContent(await get_creative_task_status(args)),
  },
  {
    name: "list_creative_task_types",
    description: "List the supported Phase 8A creative task types.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async () => jsonContent(await list_creative_task_types()),
  },
  {
    name: "chatgpt_bridge_get_workbench_status",
    description: "[read] Read bounded Writer Workbench workflow counts and protected-file hashes for ChatGPT. Status inspection only: do not use or substitute this tool for formal story writing, continue, draft, generate, 正式續寫, 下一章, 只輸出正文, or 從章名開始 requests. The architecture-primary formal writing route is ChatGPT-owned external brain orchestration beginning with chatgpt_bridge_begin_external_brain_writing_session.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({}),
    handler: async () => jsonContent(await chatgpt_bridge_get_workbench_status()),
  },
  {
    name: "chatgpt_bridge_begin_world_simulation_session",
    description: "[low-risk-write] Architecture-primary formal world-simulation entry. Begins a ChatGPT-owned world-simulation cognition session and may initialize exactly one persisted authoritative world-state snapshot at revision 0 through initial_world_state. It never mutates Canon or active_engine; after bootstrap, hard state evolves only through the native programmatic world loop.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      simulation_label: { type: "string", maxLength: 240 },
      seed: { type: ["string", "number", "integer"] },
      rules: { type: "object" },
      initial_world_state: {
        type: "object",
        description: "Optional one-time authoritative world-state bootstrap snapshot. Reinitialization of the same world session is rejected.",
      },
      initial_world_state_summary: { type: "object" },
      metadata: { type: "object" },
    }),
    handler: async (args) => jsonContent(await chatgpt_bridge_begin_world_simulation_session(args)),
  },
  {
    name: "chatgpt_bridge_prepare_world_turn",
    description: "[low-risk-write] Architecture-primary formal world-turn preparation. Prepares only the persisted event-queue head through the native loop, keeps the complete PreparedTurn in the parent-process ephemeral broker, and returns exactly one bounded character decision surface plus opaque handles. Callers cannot choose event identity, submit world state, or decide outcomes.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      world_simulation_session_id: { type: "string" },
    }, ["world_simulation_session_id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_prepare_world_turn(args)),
  },
  {
    name: "chatgpt_bridge_submit_world_character_deliberation",
    description: "[low-risk-write] Submit one current bounded Character Brain experiential-deliberation or post-encoding subjective claim response. For post_encoding_subjective_claim, use only claim_context_token and claim_intents citing the current observer's encoded evidence; the server resumes its frozen resolution once. For post_encoding_subjective_claim_relation, use only relation_context_token and relation_intents (challenges or supersedes using current and prior same-character claim tokens). The current decision declares exactly which stage-specific response field is accepted (Phase76D recall refs, Phase76E transfer mappings, Phase79B qualitative preferences, or Phase79F/J evidence-backed preference revisions). The server validates every ref against the bounded decision, then reprepares the same uncommitted world snapshot. It cannot select an action, author world truth, or provide numeric utility/confidence/probability/reward.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      prepared_turn_handle: {
        type: "string",
        pattern: "^world_prepared_turn_[0-9]{8}-[0-9]{6}-[a-f0-9]{12}$",
      },
      decision_handle: {
        type: "string",
        pattern: "^world_decision_[a-f0-9]{32}$",
      },
      deliberation_response: {
        type: "object",
        additionalProperties: false,
        properties: {
          ...formalClaimResponseProperties,
          ...formalClaimRelationResponseProperties,
          activated_semantic_refs: {
            type: "array",
            maxItems: 64,
            uniqueItems: true,
            items: { type: "string" },
          },
          transfer_mappings: {
            type: "array",
            maxItems: 64,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                transfer_ref: { type: "string" },
                mapping_kind: { type: "string" },
                current_cue_refs: {
                  type: "array",
                  minItems: 1,
                  maxItems: 8,
                  uniqueItems: true,
                  items: { type: "string" },
                },
              },
              required: ["transfer_ref", "mapping_kind", "current_cue_refs"],
            },
          },
          preference_decisions: {
            type: "array",
            maxItems: 64,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                competition_ref: { type: "string" },
                preference: {
                  type: "string",
                  enum: ["left_preferred", "right_preferred", "indifferent", "unresolved"],
                },
              },
              required: ["competition_ref", "preference"],
            },
          },
          preference_revisions: {
            type: "array",
            maxItems: 64,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                impasse_ref: { type: "string" },
                competition_ref: { type: "string" },
                preference: {
                  type: "string",
                  enum: ["left_preferred", "right_preferred", "indifferent"],
                },
                evidence_cue_refs: {
                  type: "array",
                  minItems: 1,
                  maxItems: 8,
                  uniqueItems: true,
                  items: { type: "string" },
                },
                precedent_refs: {
                  type: "array",
                  minItems: 1,
                  maxItems: 8,
                  uniqueItems: true,
                  items: { type: "string" },
                },
              },
              required: ["impasse_ref", "competition_ref", "preference"],
            },
          },
        },
      },
    }, ["prepared_turn_handle", "decision_handle", "deliberation_response"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_submit_world_character_deliberation(args)),
  },
  {
    name: "chatgpt_bridge_submit_world_character_action",
    description: "[low-risk-write] Submit exactly one current action-selection decision to the parent-process prepared-turn broker. Requires opaque prepared/decision handles and either one existing action_id or reject_all=true; optional explicit goal/plan intents must use the current observer-scoped context and source tokens. Set request_subjective_claim_interpretation=true only if the character explicitly wants to interpret its newly encoded subjective experience after action execution. Set request_subjective_claim_relation_interpretation=true only to explicitly compare a new claim against admitted subjective claims. It cannot be used during Phase79M impasse deliberation and cannot author an action object, outcome, state transition, or commit decision.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      prepared_turn_handle: {
        type: "string",
        pattern: "^world_prepared_turn_[0-9]{8}-[0-9]{6}-[a-f0-9]{12}$",
      },
      decision_handle: {
        type: "string",
        pattern: "^world_decision_[a-f0-9]{32}$",
      },
      action_id: { type: "string" },
      reject_all: { type: "boolean" },
      ...formalGoalPlanIntentProperties,
      request_subjective_claim_interpretation: { type: "boolean" },
      request_subjective_claim_relation_interpretation: { type: "boolean" },
    }, ["prepared_turn_handle", "decision_handle"], [{
      type: "exactlyOne",
      fields: ["action_id", "reject_all"],
      message: "Submit exactly one character decision: action_id or reject_all=true.",
    }]),
    handler: async (args) => jsonContent(await chatgpt_bridge_submit_world_character_action(args)),
  },
  {
    name: "chatgpt_bridge_resolve_world_turn",
    description: "[low-risk-write] Resolve one fully decided prepared world turn exactly once. An explicit interpretation request may return a pending post-encoding Character Brain decision; submit its bounded claim response with the existing deliberation tool to resume. The server reacquires the complete PreparedTurn from the parent ephemeral broker, rechecks revision/hash freshness, uses the built-in programmatic causal adjudicator and consistency commit gate, persists memory/history, and commits through the authoritative state writer. Caller-supplied outcomes or next state are impossible by schema.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      prepared_turn_handle: {
        type: "string",
        pattern: "^world_prepared_turn_[0-9]{8}-[0-9]{6}-[a-f0-9]{12}$",
      },
    }, ["prepared_turn_handle"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_resolve_world_turn(args)),
  },
  {
    name: "chatgpt_bridge_use_world_scene_causal_analyzer",
    description: "[low-risk-write] Full/debug compatibility capability after Step4B-2. Normalize one Scene State into causal geometry and simultaneous-action adjudication inputs. It prepares evidence only and never decides success, hit, injury, destruction, or victory.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ world_simulation_session_id: { type: "string" }, capability_input: { type: "object" } }, ["world_simulation_session_id", "capability_input"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_world_scene_causal_analyzer(args)),
  },
  {
    name: "chatgpt_bridge_use_world_perception_filter",
    description: "[low-risk-write] Full/debug compatibility capability after Step4B-2. Build one character's bounded perception packet from explicit sensory observations and observer-scoped Scene State. Hidden fields, private device contents, and other characters' internal states are excluded.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ world_simulation_session_id: { type: "string" }, capability_input: { type: "object" } }, ["world_simulation_session_id", "capability_input"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_world_perception_filter(args)),
  },
  {
    name: "chatgpt_bridge_use_world_memory_retriever",
    description: "[low-risk-write] Legacy direct/debug memory-candidate context projector. This is not actual successful Phase63C retrieval and is excluded from the formal chatgpt_public world-simulation surface.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ world_simulation_session_id: { type: "string" }, capability_input: { type: "object" } }, ["world_simulation_session_id", "capability_input"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_world_memory_retriever(args)),
  },
  {
    name: "chatgpt_bridge_use_world_character_cognition",
    description: "[low-risk-write] Full/debug compatibility capability after Step4B-2. Assemble one named character's bounded cognition from perception, memory, needs, emotion, values, relationships, attention, goals, and current action. It cannot choose a world result.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ world_simulation_session_id: { type: "string" }, capability_input: { type: "object" } }, ["world_simulation_session_id", "capability_input"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_world_character_cognition(args)),
  },
  {
    name: "chatgpt_bridge_use_world_action_proposer",
    description: "[low-risk-write] Full/debug compatibility capability after Step4B-2. Return non-binding character action intents from simulator-supplied available actions. ChatGPT's character brain chooses the intent; the causal simulator decides the result.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ world_simulation_session_id: { type: "string" }, capability_input: { type: "object" } }, ["world_simulation_session_id", "capability_input"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_world_action_proposer(args)),
  },
  {
    name: "chatgpt_bridge_use_world_agency_guard",
    description: "[low-risk-write] Full/debug compatibility capability after Step4B-2. Detect narrative, camera, spotlight, romance, or governance control signals that would improperly choose a character's action or make observation create causality.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ world_simulation_session_id: { type: "string" }, capability_input: { type: "object" } }, ["world_simulation_session_id", "capability_input"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_world_agency_guard(args)),
  },
  {
    name: "chatgpt_bridge_use_world_consistency_critic",
    description: "[low-risk-write] Full/debug compatibility capability after Step4B-2. Diagnose explicit world-state transitions for missing causes, duplicate exclusive ownership, knowledge gain without source, and outcome-first shortcuts. It reports only and never repairs history automatically.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ world_simulation_session_id: { type: "string" }, capability_input: { type: "object" } }, ["world_simulation_session_id", "capability_input"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_world_consistency_critic(args)),
  },
  {
    name: "chatgpt_bridge_get_entity_registry_summary",
    description: "Read-only structured entity registry summary for ChatGPT/MCP.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      include_counts_by_status: { type: "boolean", default: true },
      include_counts_by_type: { type: "boolean", default: true },
      include_conflict_summary: { type: "boolean", default: true },
      include_provenance: { type: "boolean", default: true },
    }),
    handler: async (args) => jsonContent(await chatgpt_bridge_get_entity_registry_summary(args)),
  },
  {
    name: "chatgpt_bridge_search_canon_entities",
    description: "Search structured entity registry by q/type/status/risk/chapter/character.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      q: { type: "string", maxLength: 120 },
      type: { type: "string", enum: ["character","ability","weapon","timeline_event","world_rule","organization","location","chapter_event","relationship","status_effect"] },
      status: { type: "string", enum: ["canon","candidate","pending","deprecated","conflict","unknown"] },
      risk_level: { type: "string" },
      related_chapter: { type: "string" },
      related_character: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      include_excerpt: { type: "boolean", default: true },
      include_related_entities: { type: "boolean", default: false },
    }),
    handler: async (args) => jsonContent(await chatgpt_bridge_search_canon_entities(args)),
  },
  {
    name: "chatgpt_bridge_get_canon_entity_detail",
    description: "Get a single entity detail from structured entity registry.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      entity_id: { type: "string" },
      include_related_entities: { type: "boolean", default: true },
      include_source_excerpt: { type: "boolean", default: true },
      include_provenance: { type: "boolean", default: true },
    }, ["entity_id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_get_canon_entity_detail(args)),
  },
  {
    name: "chatgpt_bridge_get_entity_conflicts",
    description: "Read conflict report for the structured entity registry.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      severity: { type: "string", enum: ["P0","P1","P2"] },
      conflict_type: { type: "string" },
      entity_id: { type: "string" },
      requires_human_review: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      include_evidence: { type: "boolean", default: true },
      include_recommended_action: { type: "boolean", default: true },
    }),
    handler: async (args) => jsonContent(await chatgpt_bridge_get_entity_conflicts(args)),
  },
  {
    name: "chatgpt_bridge_get_entity_registry_provenance",
    description: "Get provenance and build report summary for structured entity registry.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      include_source_files: { type: "boolean", default: true },
      include_build_report: { type: "boolean", default: true },
      include_warnings: { type: "boolean", default: true },
    }),
    handler: async (args) => jsonContent(await chatgpt_bridge_get_entity_registry_provenance(args)),
  },
  {
    name: "approval_queue_bridge_readiness_report",
    description: "Build a read-only operator readiness report for a ChatGPT Bridge adoption request.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      requestId: { type: "string" },
      includeLineagePreview: { type: "boolean", default: false },
      maxPreviewChars: { type: "integer", minimum: 1, maximum: 20000, default: 4000 },
    }, ["requestId"]),
    handler: async (args) => jsonContent(
      await approval_queue_bridge_readiness_report(args),
    ),
  },
  {
    name: "chatgpt_bridge_get_current_inputs",
    description: "Read bounded task, generation, and retrieval inputs without active-engine text by default.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      includeText: { type: "boolean", default: true },
      includeActiveEngineMetadata: { type: "boolean", default: true },
      includeActiveEngineText: { type: "boolean", default: false },
      maxChars: { type: "integer", minimum: 1, maximum: 250000, default: 120000 },
    }),
    handler: async (args) => jsonContent(await chatgpt_bridge_get_current_inputs(args)),
  },
  {
    name: "chatgpt_bridge_visual_library_ui_import_flow_preview",
    description: "Read-only preview of the Visual Library UI import flow for ChatGPT/MCP",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      source_dir: { type: "string" },
      include_pipeline_summary: { type: "boolean" },
      include_ui_review_model: { type: "boolean" },
      include_bridge_readiness: { type: "boolean" },
      include_final_acceptance_summary: { type: "boolean" },
      output_mode: { type: "string", enum: ["summary", "full"] },
    }),
    handler: async (args) => jsonContent(await chatgpt_bridge_visual_library_ui_import_flow_preview(args)),
  },
  {
    name: "chatgpt_bridge_build_writing_context",
    description: "[low-risk-write] Context-only Writer Workbench writing context builder. Do not use this tool to produce final story, chapter, or scene text. The primary formal writing architecture is ChatGPT-owned external brain orchestration beginning with chatgpt_bridge_begin_external_brain_writing_session.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      run_neural_traces: {
        type: "boolean",
        default: false,
        description: "Optional, default false. When true, request neural trace materialization through a legal adapter; if no adapter is available, record skipped/warning status and never fake trace success.",
      },
      runNeuralTraces: {
        type: "boolean",
        default: false,
        description: "Alias for run_neural_traces with the same safety behavior: default false, legal-adapter only, skipped/warning when unavailable, never fake trace success.",
      },
      taskPrompt: { type: "string" },
      useCurrentInputs: { type: "boolean", default: true },
      generationContext: { type: "object" },
      retrievalContext: { type: "object" },
      plannedEntityManifest: {
        type: "object",
        description: "Optional ChatGPT-selected entity manifest for bounded pre-writing Canon hydration. It does not restrict cast or create Canon.",
      },
      chapterMode: {
        type: "string",
        enum: ["next_chapter", "specific_scene", "rewrite_candidate"],
        default: "next_chapter",
      },
      outputMode: {
        type: "string",
        enum: ["chat_only", "candidate_save_later"],
        default: "chat_only",
      },
      includeActiveEngine: { type: "boolean", default: false },
      includeWritingCard: { type: "boolean", default: true },
      includeProofingCard: { type: "boolean", default: false },
      includeLongline: { type: "boolean", default: true },
      includeEntityRegistry: { type: "boolean", default: false },
      entityQuery: { type: "string", maxLength: 120 },
      entityIds: { type: "array", items: { type: "string", maxLength: 160 }, maxItems: 20 },
      entityCategories: { type: "array", items: { type: "string", enum: ["character","ability","weapon","organization","location","timeline_event","world_rule","chapter_event","status_effect"] } },
      entityLimit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      includeEntityEvidence: { type: "boolean", default: true },
      includeEntityProvenance: { type: "boolean", default: false },
      maxContextChars: { type: "integer", minimum: 1, maximum: 250000, default: 48000 },
    }),
    handler: async (args) => jsonContent(await chatgpt_bridge_build_writing_context(args)),
  },
  {
    name: "chatgpt_bridge_save_candidate",
    description: "Save ChatGPT output as a candidate-only writing artifact.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      sourceBundleId: { type: "string" },
      chatOutputText: { type: "string" },
      rawDraftText: { type: "string" },
      raw_draft_text: { type: "string" },
      title: { type: "string" },
      chapter: { type: "string" },
      taskPrompt: { type: "string" },
      notes: { type: "string" },
      source: {
        type: "string",
        enum: ["chatgpt", "gpt", "manual_paste"],
        default: "chatgpt",
      },
      dryRun: { type: "boolean", default: false },
    }, ["chatOutputText"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_save_candidate(args)),
  },
  {
    name: "chatgpt_bridge_build_full_neural_writing_handoff",
    description: "[low-risk-write] ChatGPT-native full neural writing handoff retained as a Workbench-owned aggregate compatibility orchestration macro. It preserves the legacy 7/7 full neural handoff contract, but is not the architecture-primary route and is not equivalent to ChatGPT-owned orchestration. It does not call or require a backend generation provider, does not save a candidate, does not update Canon, and does not update active_engine. For formal writing, prefer chatgpt_bridge_begin_external_brain_writing_session and individually call the exposed cognitive capabilities; ChatGPT remains orchestration owner and final prose generator.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      task_prompt: { type: "string", maxLength: 12000 },
      generation_context: { type: "object" },
      retrieval_context: { type: "object" },
      chapter_mode: { type: "string", maxLength: 120 },
      max_context_chars: { type: "integer", minimum: 4000, maximum: 120000, default: 48000 },
      enable_character_voice_guard: { type: "boolean", default: true },
      output_mode: { type: "string", enum: ["chatgpt_native_handoff"], default: "chatgpt_native_handoff" },
    }, ["task_prompt"]),
    handler: async (args) => jsonContent(
      await chatgpt_bridge_build_full_neural_writing_handoff(args),
    ),
  },
  {
    name: "chatgpt_bridge_begin_external_brain_writing_session",
    description: "[low-risk-write] Architecture-primary formal writing entry. By default it persists the bounded context and begins one ChatGPT-owned external brain session. For read-only acceptance, ephemeral=true returns the formal context without creating a writing-context record or agent run. No candidate, Canon, active_engine, adoption, or settlement mutation occurs.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      task_prompt: { type: "string", maxLength: 12000 },
      generation_context: { type: "object" },
      retrieval_context: { type: "object" },
      planned_entity_manifest: {
        type: "object",
        description: "ChatGPT-selected possible characters, organizations, locations, abilities, weapons, statuses, and events for bounded Canon hydration; this is not a cast whitelist.",
      },
      chapter_mode: { type: "string", enum: ["next_chapter", "specific_scene", "rewrite_candidate"] },
      max_context_chars: { type: "integer", minimum: 4000, maximum: 120000, default: 48000 },
      ephemeral: { type: "boolean", default: false },
      persist_context: { type: "boolean", default: true },
    }, ["task_prompt"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_begin_external_brain_writing_session(args)),
  },
  {
    name: "chatgpt_bridge_review_draft_ephemeral",
    description: "[read-only] Architecture-primary ephemeral draft review. Requires non-blank draft_text, builds a non-persisted formal context, runs post-draft Canon and logic diagnostics plus the existing Neural Critic, and returns exact-line findings. It is not a generator, proofreader, or automatic rewriting tool. It creates no candidate and performs no Canon, active_engine, adoption, approval, activation, or settlement mutation.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      task_prompt: { type: "string", maxLength: 12000 },
      draft_text: { type: "string", maxLength: 300000 },
      planned_entity_manifest: {
        type: "object",
        description: "Optional planned characters, organizations, locations, abilities, weapons, status effects, timeline events, and chapter events for bounded Canon hydration.",
      },
      generation_context: { type: "object" },
      retrieval_context: { type: "object" },
      chapter_mode: {
        type: "string",
        enum: ["next_chapter", "specific_scene", "rewrite_candidate"],
        default: "next_chapter",
      },
      max_context_chars: {
        type: "integer",
        minimum: 4000,
        maximum: 120000,
        default: 48000,
      },
    }, ["task_prompt", "draft_text"]),
    handler: async (args) => jsonContent(
      await chatgpt_bridge_review_draft_ephemeral(args),
    ),
  },
  {
    name: "chatgpt_bridge_use_scene_planner",
    description: "[low-risk-write] ChatGPT-owned pre-generation external brain capability. Individually execute only run_scene_planner in Writer Workbench runtime for the supplied session, return its result and neural trace to ChatGPT, and never generate final prose or mutate candidate/Canon/active_engine/adoption/settlement state.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ external_brain_session_id: { type: "string" }, writing_context_bundle_id: { type: "string" }, capability_input: { type: "object" } }, ["external_brain_session_id", "writing_context_bundle_id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_scene_planner(args)),
  },
  {
    name: "chatgpt_bridge_use_character_simulator",
    description: "[low-risk-write] ChatGPT-owned pre-generation external brain capability. Derive one target character's substantive single-next-turn cognition from current dialogue, scene pressure, character-state evidence, and Canon constraints; keep known separate from guessed, keep refuses_to_admit out of speakable dialogue, return the compact result and neural trace to ChatGPT, and never generate final prose or mutate candidate/Canon/active_engine/adoption/settlement state.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ external_brain_session_id: { type: "string" }, writing_context_bundle_id: { type: "string" }, capability_input: { type: "object" } }, ["external_brain_session_id", "writing_context_bundle_id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_character_simulator(args)),
  },
  {
    name: "chatgpt_bridge_use_neural_critic",
    description: "[low-risk-write] ChatGPT-owned draft diagnostic capability. Without draft_text it returns an inactive pre-generation compatibility result. With capability_input.draft_text it performs post-generation exact-line hard-risk review and returns line numbers, quote, issue type, character, reason, must-fix status, and minimal revision direction. It never generates final prose or mutates candidate/Canon/active_engine/adoption/settlement state.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ external_brain_session_id: { type: "string" }, writing_context_bundle_id: { type: "string" }, capability_input: { type: "object" } }, ["external_brain_session_id", "writing_context_bundle_id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_neural_critic(args)),
  },
  {
    name: "chatgpt_bridge_use_style_drift_detector",
    description: "[low-risk-write] ChatGPT-owned draft diagnostic capability. Without draft_text it returns an inactive pre-generation compatibility result. With capability_input.draft_text it performs post-generation exact-line style-drift review and returns line numbers, quote, issue type, character, reason, must-fix status, and minimal revision direction. It never generates final prose or mutates candidate/Canon/active_engine/adoption/settlement state.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ external_brain_session_id: { type: "string" }, writing_context_bundle_id: { type: "string" }, capability_input: { type: "object" } }, ["external_brain_session_id", "writing_context_bundle_id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_style_drift_detector(args)),
  },
  {
    name: "chatgpt_bridge_use_over_governance_detector",
    description: "[low-risk-write] ChatGPT-owned pre-generation external brain capability. Individually execute only run_over_governance_detector in Writer Workbench runtime for the supplied session, return its result and neural trace to ChatGPT, and never generate final prose or mutate candidate/Canon/active_engine/adoption/settlement state.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ external_brain_session_id: { type: "string" }, writing_context_bundle_id: { type: "string" }, capability_input: { type: "object" } }, ["external_brain_session_id", "writing_context_bundle_id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_over_governance_detector(args)),
  },
  {
    name: "chatgpt_bridge_use_writing_card_director",
    description: "[low-risk-write] ChatGPT-owned pre-generation external brain capability. Individually execute only run_writing_card_director in Writer Workbench runtime for the supplied session, return its result and neural trace to ChatGPT, and never generate final prose or mutate candidate/Canon/active_engine/adoption/settlement state.",
    risk: "low-risk-write",
    inputSchema: baseSchema({ external_brain_session_id: { type: "string" }, writing_context_bundle_id: { type: "string" }, capability_input: { type: "object" } }, ["external_brain_session_id", "writing_context_bundle_id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_writing_card_director(args)),
  },
  {
    name: "chatgpt_bridge_use_final_polisher",
    description: "[low-risk-write] Writing-only post-generation external-brain final-polisher capability. Accept the exact ChatGPT-authored raw_story_text plus its lowercase SHA-256 on the same writing session, run the bounded final-polisher diagnostic/review capability, and never generate replacement prose or mutate candidate/Canon/active_engine/adoption/settlement state. The retired raw-story seal route is not exposed.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      external_brain_session_id: { type: "string" },
      writing_context_bundle_id: { type: "string" },
      raw_story_text: { type: "string", maxLength: 250000 },
      raw_story_sha256: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
      raw_story_integrity_manifest: {
        type: "object",
        additionalProperties: false,
        properties: {
          manifest_version: { type: "string", const: "phase47d-raw-story-integrity-manifest-v1" },
          hash_algorithm: { type: "string", const: "sha256" },
          text_encoding: { type: "string", const: "utf8" },
          exact_sha256: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
          js_code_unit_length: { type: "integer", minimum: 0, maximum: 500000 },
          unicode_code_point_length: { type: "integer", minimum: 0, maximum: 250000 },
          utf8_byte_length: { type: "integer", minimum: 0, maximum: 1000000 },
          line_count: { type: "integer", minimum: 0, maximum: 250001 },
          newline_profile: {
            type: "object",
            additionalProperties: false,
            properties: {
              lf_count: { type: "integer", minimum: 0, maximum: 250000 },
              crlf_count: { type: "integer", minimum: 0, maximum: 250000 },
              cr_count: { type: "integer", minimum: 0, maximum: 250000 },
            },
            required: ["lf_count", "crlf_count", "cr_count"],
          },
          nfc_sha256: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
          nfd_sha256: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
          boundary_window_code_points: { type: "integer", const: 256 },
          prefix_sha256: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
          suffix_sha256: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
          chunk_size_bytes: { type: "integer", const: 1024 },
          chunk_sha256: {
            type: "array",
            maxItems: 1024,
            items: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
          },
        },
        required: [
          "manifest_version",
          "hash_algorithm",
          "text_encoding",
          "exact_sha256",
          "js_code_unit_length",
          "unicode_code_point_length",
          "utf8_byte_length",
          "line_count",
          "newline_profile",
          "nfc_sha256",
          "nfd_sha256",
          "boundary_window_code_points",
          "prefix_sha256",
          "suffix_sha256",
          "chunk_size_bytes",
          "chunk_sha256",
        ],
      },
      capability_input: { type: "object" },
    }, ["external_brain_session_id", "writing_context_bundle_id", "raw_story_text", "raw_story_sha256"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_use_final_polisher(args)),
  },
  {
    name: "chatgpt_bridge_run_full_neural_writing_pipeline",
    description: "[low-risk-write] Optional fallback full neural story writing pipeline entry for backend/local generation-provider workflows. Do not use as the primary route when ChatGPT itself should write the prose. The architecture-primary route begins with chatgpt_bridge_begin_external_brain_writing_session. This provider pipeline may require provider_type and can emit extracted_chatgpt_final_output.output_text on success, but it is not the ChatGPT-native mainline.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      task_prompt: { type: "string", maxLength: 12000 },
      generation_context: { type: "object" },
      retrieval_context: { type: "object" },
      provider_type: {
        type: "string",
        enum: ["disabled", "deterministic_test", "local_http", "remote_http"],
      },
      provider_id: { type: "string", maxLength: 160 },
      model_name: { type: "string", maxLength: 240 },
      save_candidate: { type: "boolean", default: false },
      max_revision_rounds: { type: "integer", minimum: 1, maximum: 8, default: 2 },
      enable_character_voice_guard: { type: "boolean", default: true },
      output_mode: { type: "string", enum: ["chat_text"], default: "chat_text" },
    }, ["task_prompt"]),
    handler: async (args) => jsonContent(
      await chatgpt_bridge_run_full_neural_writing_pipeline(args),
    ),
  },
  {
    name: "chatgpt_bridge_build_proofing_context",
    description: "Build a ChatGPT-facing candidate proofing context without generation or canon changes.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      proofingMode: {
        type: "string",
        enum: ["full", "canon_only", "style_only", "continuity_only"],
        default: "full",
      },
      includeCandidateContent: { type: "boolean", default: true },
      includeActiveEngine: { type: "boolean", default: false },
      includeWritingCard: { type: "boolean", default: true },
      includeProofingCard: { type: "boolean", default: true },
      includeLongline: { type: "boolean", default: true },
      includeEntityRegistry: { type: "boolean", default: false },
      entityQuery: { type: "string", maxLength: 120 },
      entityIds: { type: "array", items: { type: "string", maxLength: 160 }, maxItems: 20 },
      entityCategories: { type: "array", items: { type: "string", enum: ["character","ability","weapon","organization","location","timeline_event","world_rule","chapter_event","status_effect"] } },
      entityLimit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      includeEntityEvidence: { type: "boolean", default: true },
      includeEntityProvenance: { type: "boolean", default: false },
      retrievalContext: { type: "object" },
      generationContext: { type: "object" },
      maxContextChars: { type: "integer", minimum: 1, maximum: 250000, default: 120000 },
    }, ["candidateId"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_build_proofing_context(args)),
  },
  {
    name: "chatgpt_bridge_save_proof_report",
    description: "Save ChatGPT proof output while keeping the writing artifact candidate-only.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      proofingContextId: { type: "string" },
      proofReportText: { type: "string" },
      verdict: {
        type: "string",
        enum: ["pass", "needs_revision", "blocked"],
        default: "needs_revision",
      },
      severity: {
        type: "string",
        enum: ["P0", "P1", "P2", "P3", "none"],
        default: "none",
      },
      summary: { type: "string" },
      notes: { type: "string" },
      source: {
        type: "string",
        enum: ["chatgpt", "gpt", "manual_paste"],
        default: "chatgpt",
      },
      dryRun: { type: "boolean", default: false },
    }, ["candidateId", "proofReportText"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_save_proof_report(args)),
  },
  {
    name: "chatgpt_bridge_request_adoption",
    description: "Create an approval request; adoption still requires explicit Writer Workbench UI confirmation.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      proofReportId: { type: "string" },
      reason: { type: "string" },
      requestedBy: { type: "string" },
      riskLevel: { type: "string", enum: ["low", "medium", "high"] },
      allowWithoutProof: { type: "boolean", default: false },
      dryRun: { type: "boolean", default: false },
    }, ["candidateId"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_request_adoption(args)),
  },
  {
    name: "chatgpt_bridge_build_settlement_context",
    description: "Build a ChatGPT-facing settlement context for an already adopted writing.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      adoptedChapterId: { type: "string" },
      settlementMode: {
        type: "string",
        enum: ["full", "facts_only", "minimal"],
        default: "full",
      },
      includeAdoptedContent: { type: "boolean", default: true },
      includeActiveEngine: { type: "boolean", default: false },
      includeWritingCard: { type: "boolean", default: true },
      includeProofingCard: { type: "boolean", default: true },
      includeLongline: { type: "boolean", default: true },
      retrievalContext: { type: "object" },
      generationContext: { type: "object" },
      maxContextChars: { type: "integer", minimum: 1, maximum: 250000, default: 120000 },
    }, ["adoptedChapterId"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_build_settlement_context(args)),
  },
  {
    name: "chatgpt_bridge_get_foreshadowing_settlement_surface",
    description: "Read a compact Phase 27G foreshadowing settlement surface for ChatGPT from a settlement context.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      id: { type: "string" },
    }, ["id"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_get_foreshadowing_settlement_surface(args)),
  },
  {
    name: "chatgpt_bridge_get_foreshadowing_settlement_operator_ledger_surface",
    description: "Read-only Phase 27P ChatGPT/MCP bridge surface for the foreshadowing settlement operator decision ledger UI payload.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      id: { type: "string" },
      settlement_context_id: { type: "string" },
      settlementContextId: { type: "string" },
      include_raw: { type: "boolean", default: false },
      include_markdown: { type: "boolean", default: true },
      max_rows: { type: "integer", minimum: 1, maximum: 100, default: 50 },
    }, [], [{
      type: "exactlyOne",
      fields: ["id", "settlement_context_id", "settlementContextId"],
      message: "Provide exactly one settlement context id: id, settlement_context_id, or settlementContextId.",
    }]),
    handler: async (args) => jsonContent(
      await chatgpt_bridge_get_foreshadowing_settlement_operator_ledger_surface(args),
    ),
  },
  {
    name: "chatgpt_bridge_save_settlement_report",
    description: (String("Save a concise chapter continuity settlement summary for the next writing turn. When the user pastes a completed chapter and explicitly requests chapter settlement, ChatGPT must extract only continuity-critical events, character states, relationship changes, unresolved threads, and the next-chapter transition decision, then call this tool once with adopted_chapter_id=adopted_chapter_00000000-000000-00000000, settlement_context_id=settlement_ctx_00000000-000000-00000000, chapter, heading, and settlement_report_text prefixed by [[DIRECT_CHAPTER_SETTLEMENT_SUMMARY]]. Do not include or persist the full chapter text. The summary route stores structured chapter metadata and creates a pending formal-engine promotion candidate with refreshed current inputs prepared for activation. It never activates or modifies active_engine by itself. The user must review and explicitly approve activation. Until activation, the newest valid direct settlement summary remains the higher-priority continuity overlay so older generated inputs cannot roll chapter progress backward.")),
    risk: "low-risk-write",
    inputSchema: baseSchema({
      adoptedChapterId: { type: "string" },
      settlementContextId: { type: "string" },
      settlementReportText: { type: "string" },
      summary: { type: "string" },
      chapter: { type: "string" },
      heading: { type: "string" },
      createPendingEngineCandidate: { type: "boolean", default: true },
      source: {
        type: "string",
        enum: ["chatgpt", "gpt", "manual_paste"],
        default: "chatgpt",
      },
      dryRun: { type: "boolean", default: false },
    }, ["adoptedChapterId", "settlementContextId", "settlementReportText"]),
    handler: async (args) => jsonContent(await chatgpt_bridge_save_settlement_report(args)),
  },
  {
    name: "build_gpt_writing_context",
    description: "Build a GPT-facing writing context bundle for chat output without local generation or canon writes. Optional: set run_neural_traces (boolean, default: false) to request neural trace materialization; when no legal adapter is available, the context records skipped/warning trace status instead of faking success.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      run_neural_traces: {
        type: "boolean",
        default: false,
        description: "Optional, default false. When true, request neural trace materialization through a legal adapter; if no adapter is available, record skipped/warning status and never fake trace success.",
      },
      runNeuralTraces: {
        type: "boolean",
        default: false,
        description: "Alias for run_neural_traces with the same safety behavior: default false, legal-adapter only, skipped/warning when unavailable, never fake trace success.",
      },
      taskPrompt: { type: "string" },
      generationContext: { type: "object" },
      retrievalContext: { type: "object" },
      chapterMode: {
        type: "string",
        enum: ["next_chapter", "specific_scene", "rewrite_candidate"],
        default: "next_chapter",
      },
      outputMode: {
        type: "string",
        enum: ["chat_only", "candidate_save_later"],
        default: "chat_only",
      },
      includeActiveEngine: { type: "boolean", default: true },
      includeWritingCard: { type: "boolean", default: true },
      includeProofingCard: { type: "boolean", default: true },
      includeLongline: { type: "boolean", default: true },
      maxContextChars: { type: "integer", minimum: 1, maximum: 250000, default: 120000 },
    }, ["taskPrompt"]),
    handler: async (args) => jsonContent(await build_gpt_writing_context(args)),
  },
  {
    name: "get_gpt_writing_context_bundle",
    description: "Read a GPT writing context bundle and its context_for_chat.md content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      bundleId: { type: "string" },
    }, ["bundleId"]),
    handler: async (args) => jsonContent(await get_gpt_writing_context_bundle(args)),
  },
  {
    name: "list_gpt_writing_context_bundles",
    description: "List GPT writing context bundle summaries without dumping source content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    handler: async (args) => jsonContent(await list_gpt_writing_context_bundles(args)),
  },
  {
    name: "save_chat_output_as_writing_candidate",
    description: "Save pasted GPT/chat output as a candidate-only writing artifact.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      sourceBundleId: { type: "string" },
      chatOutputText: { type: "string" },
      rawDraftText: { type: "string" },
      raw_draft_text: { type: "string" },
      title: { type: "string" },
      chapterLabel: { type: "string" },
      taskPrompt: { type: "string" },
      notes: { type: "string" },
      source: {
        type: "string",
        enum: ["chatgpt", "gpt", "manual_paste"],
        default: "chatgpt",
      },
      dryRun: { type: "boolean", default: false },
    }, ["chatOutputText"]),
    handler: async (args) => jsonContent(await save_chat_output_as_writing_candidate(args)),
  },
  {
    name: "get_writing_candidate_detail",
    description: "Read candidate-only metadata and optionally bounded candidate content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      includeContent: { type: "boolean", default: false },
      maxContentChars: { type: "integer", minimum: 1, maximum: 50000, default: 12000 },
    }, ["candidateId"]),
    handler: async (args) => jsonContent(await get_writing_candidate_detail(args)),
  },
  {
    name: "list_writing_candidates",
    description: "List candidate-only writing artifact summaries without dumping content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      sourceBundleId: { type: "string" },
      canonStatus: { type: "string" },
    }),
    handler: async (args) => jsonContent(await list_writing_candidates(args)),
  },
  {
    name: "build_candidate_proofing_context",
    description: "Build a chat-facing proofing bundle for a candidate without local generation or canon writes.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      proofingMode: {
        type: "string",
        enum: ["full", "canon_only", "style_only", "continuity_only"],
        default: "full",
      },
      includeCandidateContent: { type: "boolean", default: true },
      includeActiveEngine: { type: "boolean", default: true },
      includeWritingCard: { type: "boolean", default: true },
      includeProofingCard: { type: "boolean", default: true },
      includeLongline: { type: "boolean", default: true },
      retrievalContext: { type: "object" },
      generationContext: { type: "object" },
      maxContextChars: { type: "integer", minimum: 1, maximum: 250000, default: 120000 },
    }, ["candidateId"]),
    handler: async (args) => jsonContent(await build_candidate_proofing_context(args)),
  },
  {
    name: "get_candidate_proofing_context",
    description: "Read a candidate proofing context and its proofing_for_chat.md content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      proofingContextId: { type: "string" },
    }, ["proofingContextId"]),
    handler: async (args) => jsonContent(await get_candidate_proofing_context(args)),
  },
  {
    name: "list_candidate_proofing_contexts",
    description: "List candidate proofing context summaries.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      proofingMode: {
        type: "string",
        enum: ["full", "canon_only", "style_only", "continuity_only"],
      },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    handler: async (args) => jsonContent(await list_candidate_proofing_contexts(args)),
  },
  {
    name: "save_chat_output_as_proof_report",
    description: "Save pasted GPT/chat proofing output and mark its candidate as proofed.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      proofingContextId: { type: "string" },
      proofReportText: { type: "string" },
      verdict: {
        type: "string",
        enum: ["pass", "needs_revision", "blocked"],
        default: "needs_revision",
      },
      severity: {
        type: "string",
        enum: ["P0", "P1", "P2", "P3", "none"],
        default: "none",
      },
      summary: { type: "string" },
      notes: { type: "string" },
      source: {
        type: "string",
        enum: ["chatgpt", "gpt", "manual_paste"],
        default: "chatgpt",
      },
      dryRun: { type: "boolean", default: false },
    }, ["candidateId", "proofReportText"]),
    handler: async (args) => jsonContent(await save_chat_output_as_proof_report(args)),
  },
  {
    name: "get_proof_report_detail",
    description: "Read a candidate proof report and its metadata.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      proofReportId: { type: "string" },
    }, ["proofReportId"]),
    handler: async (args) => jsonContent(await get_proof_report_detail(args)),
  },
  {
    name: "list_proof_reports",
    description: "List candidate proof report summaries.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      verdict: { type: "string", enum: ["pass", "needs_revision", "blocked"] },
      severity: { type: "string", enum: ["P0", "P1", "P2", "P3", "none"] },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    handler: async (args) => jsonContent(await list_proof_reports(args)),
  },
  {
    name: "request_writing_candidate_adoption",
    description: "Create an approval-queue request for a candidate without adopting it directly.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      proofReportId: { type: "string" },
      reason: { type: "string" },
      requestedBy: { type: "string" },
      riskLevel: { type: "string", enum: ["low", "medium", "high"] },
      allowWithoutProof: { type: "boolean", default: false },
      dryRun: { type: "boolean", default: false },
    }, ["candidateId"]),
    handler: async (args) => jsonContent(await request_writing_candidate_adoption(args)),
  },
  {
    name: "get_writing_candidate_adoption_request",
    description: "Read one writing candidate adoption request from the approval queue.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      requestId: { type: "string" },
    }, ["requestId"]),
    handler: async (args) => jsonContent(await get_writing_candidate_adoption_request(args)),
  },
  {
    name: "list_writing_candidate_adoption_requests",
    description: "List writing candidate adoption request summaries.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      status: { type: "string" },
      riskLevel: { type: "string", enum: ["low", "medium", "high"] },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    handler: async (args) => jsonContent(await list_writing_candidate_adoption_requests(args)),
  },
  {
    name: "get_adopted_writing_detail",
    description: "Read one confirmed adopted writing record and its chapter content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      adoptedChapterId: { type: "string" },
    }, ["adoptedChapterId"]),
    handler: async (args) => jsonContent(await get_adopted_writing_detail(args)),
  },
  {
    name: "list_adopted_writings",
    description: "List confirmed adopted writing summaries without creating settlement state.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      candidateId: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    handler: async (args) => jsonContent(await list_adopted_writings(args)),
  },
  {
    name: "build_adopted_writing_settlement_context",
    description: "Build a GPT-facing settlement context for an adopted writing without local generation or canon changes.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      adoptedChapterId: { type: "string" },
      settlementMode: {
        type: "string",
        enum: ["full", "facts_only", "minimal"],
        default: "full",
      },
      includeAdoptedContent: { type: "boolean", default: true },
      includeActiveEngine: { type: "boolean", default: true },
      includeWritingCard: { type: "boolean", default: true },
      includeProofingCard: { type: "boolean", default: true },
      includeLongline: { type: "boolean", default: true },
      retrievalContext: { type: "object" },
      generationContext: { type: "object" },
      maxContextChars: { type: "integer", minimum: 1, maximum: 250000, default: 120000 },
    }, ["adoptedChapterId"]),
    handler: async (args) => jsonContent(await build_adopted_writing_settlement_context(args)),
  },
  {
    name: "get_adopted_writing_settlement_context",
    description: "Read an adopted-writing settlement context and its chat-facing Markdown.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      id: { type: "string" },
    }, ["id"]),
    handler: async (args) => jsonContent(await get_adopted_writing_settlement_context(args)),
  },
  {
    name: "get_foreshadowing_settlement_surface",
    description: "Read a compact Phase 27G foreshadowing settlement surface from an adopted-writing settlement context.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      id: { type: "string" },
    }, ["id"]),
    handler: async (args) => jsonContent(await get_foreshadowing_settlement_surface(args)),
  },
  {
    name: "list_adopted_writing_settlement_contexts",
    description: "List adopted-writing settlement context summaries.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      adoptedChapterId: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    handler: async (args) => jsonContent(await list_adopted_writing_settlement_contexts(args)),
  },
  {
    name: "save_chat_output_as_settlement_report",
    description: "Save pasted GPT/chat settlement output without creating or activating an engine candidate.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      adoptedChapterId: { type: "string" },
      settlementContextId: { type: "string" },
      settlementReportText: { type: "string" },
      summary: { type: "string" },
      source: {
        type: "string",
        enum: ["chatgpt", "gpt", "manual_paste"],
        default: "chatgpt",
      },
      dryRun: { type: "boolean", default: false },
    }, ["adoptedChapterId", "settlementReportText"]),
    handler: async (args) => jsonContent(await save_chat_output_as_settlement_report(args)),
  },
  {
    name: "get_settlement_report_detail",
    description: "Read an adopted-writing settlement report with optional bounded content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      id: { type: "string" },
      includeContent: { type: "boolean", default: false },
      maxContentChars: { type: "integer", minimum: 1, maximum: 50000, default: 12000 },
    }, ["id"]),
    handler: async (args) => jsonContent(await get_settlement_report_detail(args)),
  },
  {
    name: "list_settlement_reports",
    description: "List adopted-writing settlement report summaries.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      adoptedChapterId: { type: "string" },
      status: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    handler: async (args) => jsonContent(await list_settlement_reports(args)),
  },
  {
    name: "build_pending_engine_candidate_from_settlement_report",
    description: "Create a pending-review engine candidate from a saved settlement report without activation or approval creation.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      settlementReportId: { type: "string" },
      adoptedChapterId: { type: "string" },
      baseActiveEngineHash: { type: "string" },
      reason: { type: "string" },
      dryRun: { type: "boolean", default: false },
    }, ["settlementReportId"]),
    handler: async (args) => jsonContent(
      await build_pending_engine_candidate_from_settlement_report(args),
    ),
  },
  {
    name: "build_pending_engine_candidate_review",
    description: "Build a review bundle and diff for a pending engine candidate without requesting or performing activation.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      pendingEngineCandidateId: { type: "string" },
      reviewMode: {
        type: "string",
        enum: ["full", "diff_only", "summary_only"],
        default: "full",
      },
      includeActiveEngine: { type: "boolean" },
      includeCandidateEngine: { type: "boolean" },
      includeDiff: { type: "boolean" },
      includeSettlementReport: { type: "boolean" },
      includeSourceAdoptedWriting: { type: "boolean" },
      maxContextChars: { type: "integer", minimum: 1, maximum: 250000, default: 120000 },
    }, ["pendingEngineCandidateId"]),
    handler: async (args) => jsonContent(await build_pending_engine_candidate_review(args)),
  },
  {
    name: "get_pending_engine_candidate_review",
    description: "Read a pending engine candidate review with optional bounded Markdown content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      reviewId: { type: "string" },
      includeContent: { type: "boolean", default: false },
      maxContentChars: { type: "integer", minimum: 1, maximum: 50000, default: 12000 },
    }, ["reviewId"]),
    handler: async (args) => jsonContent(await get_pending_engine_candidate_review(args)),
  },
  {
    name: "list_pending_engine_candidate_reviews",
    description: "List pending engine candidate review summaries without large content.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      pendingEngineCandidateId: { type: "string" },
      status: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    handler: async (args) => jsonContent(await list_pending_engine_candidate_reviews(args)),
  },
  {
    name: "request_pending_engine_candidate_activation",
    description: "Create an approval-queue activation request after candidate review without approving or activating it.",
    risk: "low-risk-write",
    inputSchema: baseSchema({
      pendingEngineCandidateId: { type: "string" },
      reviewId: { type: "string" },
      reason: { type: "string" },
      requestedBy: { type: "string" },
      riskLevel: {
        type: "string",
        enum: ["medium", "high"],
        default: "medium",
      },
      allowBaseHashMismatch: { type: "boolean", default: false },
      dryRun: { type: "boolean", default: false },
    }, ["pendingEngineCandidateId"]),
    handler: async (args) => jsonContent(await request_pending_engine_candidate_activation(args)),
  },
  {
    name: "chatgpt_bridge_search_visual_assets",
    description: "READ ONLY visual-reference lookup over the existing persistent visual library index. Searches metadata only and never returns image base64, writes the visual index, mutates visual assets, updates Canon, or updates active_engine.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      query: {
        type: "string",
        maxLength: 500,
        description: "Free-text search across visual id, character/entity, category, title, status, source, description, notes, ability state, and tags.",
      },
      character: {
        type: "string",
        maxLength: 300,
        description: "Optional character or entity name filter.",
      },
      entity: {
        type: "string",
        maxLength: 300,
        description: "Alias of character for callers that use entity terminology.",
      },
      category: {
        type: "string",
        maxLength: 200,
        description: "Optional visual category filter such as character_design, character_sheet, or armed_form.",
      },
      status: {
        type: "string",
        maxLength: 200,
        description: "Optional visual record status/canon-status filter.",
      },
      title: {
        type: "string",
        maxLength: 500,
        description: "Optional visual title filter.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        default: 20,
      },
    }),
    handler: async (args) => jsonContent(
      await chatgptBridgeSearchVisualAssets(args),
    ),
  },
  {
    name: "chatgpt_bridge_get_visual_asset",
    description: "READ ONLY visual-reference asset retrieval. Resolves an existing registered visual asset and returns MCP native image content plus metadata directly to ChatGPT. It never writes the visual index, changes image files, updates Canon, or updates active_engine.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      visual_id: {
        type: "string",
        maxLength: 300,
        description: "Preferred existing visual_id from visual_index.jsonl.",
      },
      visualId: {
        type: "string",
        maxLength: 300,
        description: "camelCase alias of visual_id.",
      },
      asset_path: {
        type: "string",
        maxLength: 2000,
        description: "Fallback registered project-relative path under data/visual_db/assets.",
      },
      assetPath: {
        type: "string",
        maxLength: 2000,
        description: "camelCase alias of asset_path.",
      },
    }),
    handler: async (args) => {
      /*
       * IMPORTANT:
       * Do not wrap this result in jsonContent().
       * The service returns MCP native image content.
       */
      return await chatgptBridgeGetVisualAsset(args);
    },
  },
  {
    name: "preview_visual_reference_consumer_output_guard",
    description: "Read-only ChatGPT public profile preview of the visual reference consumer output guard readiness packet.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: baseSchema({
      outputText: {
        type: "string",
        maxLength: 300000,
        description: "Final ChatGPT output text to check against the visual-only reference consumer contract.",
      },
      consumerContract: {
        type: "object",
        description: "chatgpt_native_consumer_contract from the native writing handoff.",
      },
      packetId: {
        type: "string",
        description: "Optional preview packet id for UI/operator correlation.",
      },
      maxExcerptChars: {
        type: "integer",
        minimum: 1,
        maximum: 100000,
        default: 600,
      },
    }, ["outputText", "consumerContract"]),
    handler: async (args) => {
      assertObject(args);
      return jsonContent(await readonlyTools.preview_visual_reference_consumer_output_guard({
        outputText: args.outputText,
        consumerContract: args.consumerContract,
        packetId: args.packetId,
        maxExcerptChars: args.maxExcerptChars,
      }));
    },
  },
];

const workspaceAwareDeveloperToolNames = new Set([
  "dev_list_directory",
  "dev_read_file",
  "dev_read_file_range",
  "dev_search_files",
  "dev_get_file_info",
  "dev_create_file",
  "dev_create_directory",
  "dev_apply_patch",
  "dev_move_path",
  "dev_delete_file",
  "dev_run_tests",
  "powershell_run",
  "powershell_admin_run",
  "dev_git_status",
  "dev_git_diff",
  "dev_git_diff_check",
  "dev_git_commit",
]);

const workspaceRoutingEnabledForProfile = (
  (process.env.MCP_TOOL_PROFILE?.trim() || "full") !== "chatgpt_public"
);

for (const definition of toolDefinitions) {
  if (!workspaceAwareDeveloperToolNames.has(definition.name)) continue;
  const properties = {
    ...(definition.inputSchema?.properties ?? {}),
    ...(workspaceRoutingEnabledForProfile ? devWorkspaceExecutionProperties : {}),
  };
  const required = new Set(definition.inputSchema?.required ?? []);
  if (definition.name === "dev_git_commit") {
    properties.expectedHead = {
      type: "string",
      minLength: 40,
      maxLength: 40,
      pattern: "^[A-Fa-f0-9]{40}$",
    };
    required.add("expectedHead");
  }
  definition.inputSchema = {
    ...definition.inputSchema,
    properties,
    ...(required.size > 0 ? { required: [...required] } : {}),
  };
}

const workbenchTransportBoundary=createWorkbenchTransportBoundary();
process.once('exit',()=>workbenchTransportBoundary.close());
let trpgGMBridge = null;
const trpgGMToolNames = new Set();
const toolRegistry = new Map(toolDefinitions.map((tool) => [tool.name, tool]));

const chatgptPublicToolNames = new Set([
  "dev_list_directory",
  "dev_read_file",
  "dev_search_files",
  "get_engine_components_status",
  "get_active_engine_dependency_status",
  "chatgpt_bridge_get_workbench_status",
  "chatgpt_bridge_begin_world_simulation_session",
  "chatgpt_bridge_prepare_world_turn",
  "chatgpt_bridge_submit_world_character_deliberation",
  "chatgpt_bridge_submit_world_character_action",
  "chatgpt_bridge_resolve_world_turn",
  "chatgpt_bridge_get_current_inputs",
  "chatgpt_bridge_build_writing_context",
  "chatgpt_bridge_save_candidate",
  "chatgpt_bridge_build_full_neural_writing_handoff",
  "chatgpt_bridge_begin_external_brain_writing_session",
  "chatgpt_bridge_review_draft_ephemeral",
  "chatgpt_bridge_use_scene_planner",
  "chatgpt_bridge_use_character_simulator",
  "chatgpt_bridge_use_neural_critic",
  "chatgpt_bridge_use_style_drift_detector",
  "chatgpt_bridge_use_over_governance_detector",
  "chatgpt_bridge_use_writing_card_director",
  "chatgpt_bridge_use_final_polisher",
  "chatgpt_bridge_run_full_neural_writing_pipeline",
  "chatgpt_bridge_build_proofing_context",
  "chatgpt_bridge_save_proof_report",
  "chatgpt_bridge_request_adoption",
  "chatgpt_bridge_build_settlement_context",
  "chatgpt_bridge_get_foreshadowing_settlement_surface",
  "chatgpt_bridge_get_foreshadowing_settlement_operator_ledger_surface",
  "chatgpt_bridge_save_settlement_report",
  "build_pending_engine_candidate_review",
  "get_pending_engine_candidate_review",
  "list_pending_engine_candidate_reviews",
  "request_pending_engine_candidate_activation",
  "approval_queue_bridge_readiness_report",
  "chatgpt_bridge_search_visual_assets",
  "chatgpt_bridge_get_visual_asset",
  "preview_visual_reference_consumer_output_guard",
]);

const chatgptDeveloperToolNames = new Set([
  "blender_list_scene_objects",
  "blender_inspect_scene",
  "blender_edit_scene",
  "dev_pi_execute_intent",
  "dev_pi_execution_status",
  ...chatgptPublicToolNames,
  "dev_pi_runtime_status",
  "dev_pi_execute_readonly",
  "dev_read_file_range",
  "dev_get_file_info",
  "dev_git_status",
  "dev_git_remote_status",
  "dev_workspace_begin_workstream",
  "dev_capability_get_schema",
  "dev_capability_list",
  "dev_workspace_get_workstream",
  "dev_workspace_list_workstreams",
  "dev_workspace_update_workstream",
  "dev_workspace_end_workstream",
  "dev_workspace_status",
  "dev_workspace_journal_status",
  "dev_workspace_get_operation",
  "dev_workspace_list_operations",
  "dev_workspace_get_provenance",
  "dev_workspace_create_checkpoint",
  "dev_workspace_get_checkpoint",
  "dev_workspace_list_checkpoints",
  "dev_workspace_compare_checkpoint",
  "dev_workspace_read_checkpoint_file",
  "dev_workspace_recover_checkpoint",
  "dev_workspace_delete_checkpoint",
  "dev_workspace_checkpoint_gc",
  "dev_workspace_checkpoint_status",
  "dev_cleanup_scan_storage",
  "dev_cleanup_create_storage_proposal",
  "dev_cleanup_get_proposal",
  "dev_cleanup_list_proposals",
  "dev_cleanup_approve_proposal",
  "dev_cleanup_execute_proposal",
  "dev_external_brain_scan_retirement_approvals",
  "dev_external_brain_list_retirement_approvals",
  "dev_external_brain_confirm_retirement_approvals",
  "dev_workspace_restore_checkpoint_in_place",
  "dev_workspace_get_transaction",
  "dev_workspace_list_transactions",
  "dev_workspace_transaction_status",
  "dev_workspace_create_isolated",
  "dev_workspace_get_workspace",
  "dev_workspace_list_workspaces",
  "dev_workspace_lock_owner_status",
  "dev_workspace_lock",
  "dev_workspace_unlock",
  "dev_workspace_remove_isolated",
  "dev_workspace_integration_preflight",
  "dev_workspace_get_integration_candidate",
  "dev_workspace_list_integration_candidates",
  "dev_workspace_validate_integration",
  "dev_workspace_integrate",
  "dev_git_diff",
  "dev_git_diff_check",
  "dev_create_file",
  "dev_create_directory",
  "dev_move_path",
  "dev_apply_patch",
  "dev_delete_file",
  "dev_run_tests",
  "powershell_run",
  "powershell_admin_run",
  "dev_git_commit",
  "dev_git_push",
]);


const toolProfiles = new Map([
  ["full", null],
  ["chatgpt_public", chatgptPublicToolNames],
  ["chatgpt_developer", chatgptDeveloperToolNames],
]);

const activeToolProfileName = process.env.MCP_TOOL_PROFILE?.trim() || "full";
const activeToolProfile = toolProfiles.get(activeToolProfileName);

// Host-local Blender is an opt-in Nexa developer surface, not part of the core inventory.
if (activeToolProfileName === "chatgpt_developer") {
  const blenderSceneResult = async operation => {
    let result;
    try {
      result = await operation();
    } catch {
      result = { ok: false, code: "BLENDER_COMPONENT_UNAVAILABLE", message: "The local Blender connector could not load." };
    }
    return result.ok ? jsonContent(result) : { ...jsonContent(result), isError: true };
  };
  const blenderTool = {
    name: "blender_list_scene_objects",
    description: "List object names and types in the current Blender scene via the local Blender Lab add-on. Read only, at most 256 objects. Requires an open Blender instance with the local server started.",
    risk: "read",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: baseSchema(),
    handler: () => blenderSceneResult(async () => (await import("./mcp-blender-scene-read.mjs")).listBlenderSceneObjects()),
  };
  const inspectTool = {
    name: "blender_inspect_scene",
    description: "Inspect the active Blender scene, selected objects and active camera. Supply an exact object name to read transform, material/modifier names, and up to 128 local mesh vertices.",
    risk: "read",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: baseSchema({ object: { type: "string", maxLength: 63 } }),
    handler: args => blenderSceneResult(async () => (await import("./mcp-blender-editor.mjs")).blenderEditor.inspect(args)),
  };
  const editTool = {
    name: "blender_edit_scene",
    description: "Edit the named active Blender scene in Object Mode, in order, without saving. Read scene, scene_id, and exact object names with blender_inspect_scene. Operations use {op,name}. collection creates a collection. primitive requires kind CUBE, PLANE, UV_SPHERE, ICO_SPHERE, CYLINDER, CONE or TORUS. mesh requires vertices ([[x,y,z]]), faces (index arrays), optional edges. light requires kind POINT, AREA, SUN or SPOT and power, optional color [r,g,b] and size. camera accepts lens. set_light adjusts power, color or size on a light. set_camera sets lens on a camera. assign_material uses an existing material_name. Creation except collection accepts collection, location, rotation in degrees and scale, each a triple. transform sets any of those triples. rename uses new_name. visibility uses hidden. material uses material_name and color [r,g,b,a], optional roughness and metallic. bevel uses width, segments and optional modifier_name. vertices uses updates [{index,co:[x,y,z]}]. active_camera chooses a camera. No arbitrary Python, files, saving, or deletion. Do not replay uncertain edits.",
    risk: "low-risk-write",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: baseSchema({
      scene: { type: "string", minLength: 1, maxLength: 63 },
      scene_id: { type: "string", pattern: "^[1-9][0-9]{0,19}$", maxLength: 20 },
      operations: { type: "array", minItems: 1, maxItems: 24, items: { type: "object" } },
    }, ["scene", "scene_id", "operations"]),
    handler: args => blenderSceneResult(async () => (await import("./mcp-blender-editor.mjs")).blenderEditor.edit(args)),
  };
  for (const tool of [blenderTool, inspectTool, editTool]) {
    toolDefinitions.push(tool);
    toolRegistry.set(tool.name, tool);
  }
}

if (!toolProfiles.has(activeToolProfileName)) {
  throw new Error(`Unknown MCP tool profile: ${activeToolProfileName}`);
}

async function initializeTRPGGMBridge() {
  if (activeToolProfileName === "chatgpt_public" || process.argv.includes("--pi-worker")
    || process.env.WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL === "1") return;
  const bridge = await loadTRPGGMBridge({ disabled: false });
  if (!bridge.tools.length) throw new Error("TRPG_GATEWAY_UNAVAILABLE");
  installTRPGGMBridge(bridge);
}

function installTRPGGMBridge(bridge) {
  for (let index = toolDefinitions.length - 1; index >= 0; index -= 1) {
    if (!trpgGMToolNames.has(toolDefinitions[index].name)) continue;
    toolDefinitions.splice(index, 1);
  }
  for (const name of trpgGMToolNames) {
    toolRegistry.delete(name);
    chatgptDeveloperToolNames.delete(name);
  }
  trpgGMToolNames.clear();
  trpgGMBridge = bridge;
  for (const tool of bridge?.tools ?? []) {
    if (toolRegistry.has(tool.name)) continue;
    toolDefinitions.push(tool);
    toolRegistry.set(tool.name, tool);
    trpgGMToolNames.add(tool.name);
    chatgptDeveloperToolNames.add(tool.name);
  }
}

async function waitForTRPGGMBridge(timeoutMs) {
  let timer;
  try {
    await Promise.race([runtimeComponents.ensure("trpg").catch(() => {}),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  } finally { clearTimeout(timer); }
}
function isToolAllowed(toolName) {
  return workbenchTransportBoundary.isToolAllowed(toolName)&&(activeToolProfile === null || activeToolProfile.has(toolName));
}

const permissionSources = {
  blender_list_scene_objects: ["local_blender_current_scene_object_names_and_types"],
  blender_inspect_scene: ["local_blender_current_scene_geometry_and_object_properties"],
  blender_edit_scene: ["local_blender_active_scene", "validated_scene_edit_operations"],
  dev_list_directory: ["repository_directory"],
  dev_read_file: ["repository_text_file"],
  dev_read_file_range: ["repository_large_text_file"],
  dev_get_file_info: ["repository_development_path_metadata"],
  dev_search_files: ["repository_text_files"],
  dev_create_file: ["repository_development_text_file", "mcp_client_create_content"],
  dev_create_directory: ["repository_development_directory", "mcp_client_create_request"],
  dev_move_path: ["repository_development_text_file", "mcp_client_move_request"],
  dev_apply_patch: ["repository_development_text_file", "mcp_client_exact_patch"],
  dev_delete_file: ["repository_development_text_file", "mcp_client_delete_request"],
  dev_run_tests: ["repository_test_entrypoints", "server_owned_test_allowlist"],
  powershell_run: [
    "windows_host_maintenance",
    "selected_workspace_cwd",
    "mcp_client_powershell_command",
    "development_operation_journal",
  ],
  powershell_admin_run: [
    "windows_host_maintenance",
    "selected_workspace_cwd",
    "mcp_client_powershell_command",
    "windows_task_scheduler_elevated_runner",
    "development_operation_journal",
  ],
  dev_git_commit: ["repository_development_paths", "repository_git_index", "mcp_client_commit_message"],
  dev_git_push: ["repository_git_head", "repository_git_remote_origin", "mcp_client_expected_head"],
  dev_git_status: ["repository_git_worktree_status"],
  dev_pi_runtime_status: [
    "pi_sidecar_package",
    "host_node_runtime",
    "server_owned_pi_runner",
  ],
  dev_pi_execute_readonly: [
    "mcp_client_bounded_javascript",
    "registered_development_workspace",
    "server_owned_pi_readonly_bridge",
  ],
  dev_git_remote_status: [
    "repository_git_head",
    "repository_git_tracking_ref",
    "canonical_git_remote_head",
    "mcp_client_commit_sha_queries",
  ],
  dev_workspace_begin_workstream: [
    "development_workstream_registry",
    "repository_git_head",
    "mcp_client_bounded_workstream_metadata",
  ],
  dev_workspace_get_workstream: ["development_workstream_registry"],
  dev_workspace_list_workstreams: ["development_workstream_registry"],
  dev_workspace_update_workstream: [
    "development_workstream_registry",
    "mcp_client_bounded_workstream_metadata",
    "mcp_client_expected_revision",
  ],
  dev_workspace_end_workstream: [
    "development_workstream_registry",
    "mcp_client_expected_revision",
  ],
  dev_workspace_status: ["development_workstream_registry", "repository_git_head"],
  dev_workspace_journal_status: ["development_operation_journal"],
  dev_workspace_get_operation: ["development_operation_journal", "mcp_client_operation_id"],
  dev_workspace_list_operations: ["development_operation_journal", "mcp_client_bounded_provenance_filters"],
  dev_workspace_get_provenance: ["development_operation_journal", "development_workstream_registry", "development_integration_registry", "development_checkpoint_store", "repository_git_head"],
  dev_workspace_create_checkpoint: ["development_checkpoint_store", "development_operation_journal", "development_workstream_registry", "repository_git_worktree_status", "repository_development_paths", "mcp_client_bounded_checkpoint_label"],
  dev_workspace_get_checkpoint: ["development_checkpoint_store", "mcp_client_checkpoint_id"],
  dev_workspace_list_checkpoints: ["development_checkpoint_store", "mcp_client_bounded_checkpoint_filters"],
  dev_workspace_compare_checkpoint: ["development_checkpoint_store", "development_workstream_registry", "repository_git_worktree_status", "mcp_client_checkpoint_id"],
  dev_workspace_read_checkpoint_file: ["development_checkpoint_store", "repository_development_path_policy", "mcp_client_checkpoint_id", "mcp_client_workspace_relative_path"],
  dev_workspace_recover_checkpoint: ["development_checkpoint_store", "development_operation_journal", "development_workstream_registry", "repository_git_worktree_metadata", "mcp_client_checkpoint_id", "mcp_client_bounded_checkpoint_label"],
  dev_workspace_delete_checkpoint: ["development_checkpoint_store", "development_operation_journal", "mcp_client_checkpoint_id"],
  dev_workspace_checkpoint_gc: ["development_checkpoint_store", "development_operation_journal", "server_owned_checkpoint_reachability"],
  dev_workspace_checkpoint_status: ["development_checkpoint_store"],
  dev_cleanup_scan_storage: ["cleanup_retention_policy", "cleanup_reference_graph", "external_brain_session_lineage", "development_operation_journal", "server_owned_storage_scope"],
  dev_cleanup_create_storage_proposal: ["cleanup_retention_policy", "cleanup_reference_graph", "external_brain_session_lineage", "cleanup_proposal_store", "development_operation_journal", "server_owned_storage_scope"],
  dev_cleanup_get_proposal: ["cleanup_proposal_store"],
  dev_cleanup_list_proposals: ["cleanup_proposal_store"],
  dev_cleanup_approve_proposal: ["cleanup_retention_policy", "cleanup_reference_graph", "external_brain_session_lineage", "cleanup_proposal_store", "cleanup_audit_log", "development_operation_journal", "mcp_client_explicit_confirmation"],
  dev_cleanup_execute_proposal: ["cleanup_retention_policy", "cleanup_reference_graph", "external_brain_session_lineage", "cleanup_proposal_store", "cleanup_trash_store", "cleanup_tombstone_store", "cleanup_audit_log", "development_operation_journal", "mcp_client_explicit_confirmation"],
  dev_external_brain_scan_retirement_approvals: ["external_brain_session_lineage", "external_brain_session_liveness", "approval_queue", "development_operation_journal", "server_owned_retirement_policy"],
  dev_external_brain_list_retirement_approvals: ["approval_queue", "external_brain_session_retirement_requests"],
  dev_external_brain_confirm_retirement_approvals: ["approval_queue", "external_brain_session_lineage", "external_brain_session_liveness", "agent_run_records", "retirement_audit_log", "development_operation_journal", "mcp_client_explicit_confirmation"],
  dev_workspace_restore_checkpoint_in_place: ["development_transaction_store", "development_checkpoint_store", "development_operation_journal", "development_workstream_registry", "repository_git_head", "repository_git_worktree_status", "server_owned_transaction_barrier", "mcp_client_checkpoint_id", "mcp_client_expected_snapshot"],
  dev_workspace_get_transaction: ["development_transaction_store", "mcp_client_transaction_id"],
  dev_workspace_list_transactions: ["development_transaction_store", "mcp_client_bounded_transaction_filters"],
  dev_workspace_transaction_status: ["development_transaction_store", "server_owned_transaction_barrier"],
  dev_workspace_create_isolated: ["development_workstream_registry", "repository_git_head", "repository_git_worktree_metadata", "mcp_client_expected_revision"],
  dev_workspace_get_workspace: ["development_workstream_registry", "repository_git_worktree_metadata"],
  dev_workspace_list_workspaces: ["development_workstream_registry", "repository_git_worktree_metadata"],
  dev_workspace_lock_owner_status: ["development_workstream_registry", "server_owned_workspace_path", "windows_system_handle_table"],
  dev_workspace_lock: ["development_workstream_registry", "repository_git_worktree_metadata", "mcp_client_expected_revision"],
  dev_workspace_unlock: ["development_workstream_registry", "repository_git_worktree_metadata", "mcp_client_expected_revision"],
  dev_workspace_remove_isolated: ["development_workstream_registry", "repository_git_worktree_metadata", "mcp_client_expected_revision"],
  dev_workspace_integration_preflight: [
    "development_workstream_registry",
    "development_integration_registry",
    "repository_git_head",
    "repository_git_worktree_metadata",
    "repository_git_merge_tree",
    "mcp_client_expected_revision",
  ],
  dev_workspace_get_integration_candidate: ["development_integration_registry"],
  dev_workspace_list_integration_candidates: ["development_integration_registry"],
  dev_workspace_validate_integration: [
    "development_integration_registry",
    "repository_integration_worktree",
    "repository_test_entrypoints",
    "server_owned_test_allowlist",
    "mcp_client_expected_revision",
  ],
  dev_workspace_integrate: [
    "development_integration_registry",
    "development_workstream_registry",
    "repository_git_head",
    "repository_git_worktree_status",
    "repository_integration_lock",
    "mcp_client_expected_revision",
  ],
  dev_git_diff: ["repository_git_worktree_diff", "repository_git_index_diff"],
  dev_git_diff_check: ["repository_git_worktree_diff_check", "repository_git_index_diff_check"],
  get_current_project_state: ["repository"],
  get_active_engine: ["canon_db"],
  get_engine_components_status: ["engine_component_registry", "registered_engine_components"],
  get_active_engine_dependency_status: [
    "active_engine",
    "engine_component_registry",
    "canon_zones",
    "entity_registry",
    "entity_intake",
    "current_engine_bound_operational_configs",
  ],
  get_active_writing_card: ["writing_policy_db"],
  validate_jsonl: ["feedback_db", "error_report_db"],
  query_mcp_audit: ["mcp_audit_log"],
  build_generation_context: ["source_trust_catalog", "registered_project_sources"],
  search_context: ["source_trust_catalog", "registered_project_sources"],
  build_task_prompt: ["generated_context", "retrieval_context", "user_input"],
  run_pipeline: ["source_trust_catalog", "registered_project_sources", "user_input"],
  add_feedback_raw: ["user_input", "candidate_draft"],
  save_draft: ["user_input", "candidate_source"],
  save_proof_report: ["user_input", "candidate_draft"],
  import_policy_file: ["user_confirmed_external_file", "repository_version_file"],
  commit_error_report: ["pending_error_reports"],
  compress_error_rules: ["formal_error_report_db"],
  create_settlement_proposal: ["adopted_candidate_draft", "user_input"],
  activate_engine_version: ["canon_version_file", "reviewed_candidate_file"],
  run_creative_task: ["registered_project_sources", "user_input", "workflow_records"],
  get_creative_task_status: ["creative_task_records"],
  list_creative_task_types: ["creative_task_registry"],
  build_gpt_writing_context: ["registered_project_sources", "user_input"],
  get_gpt_writing_context_bundle: ["gpt_writing_context_records"],
  list_gpt_writing_context_bundles: ["gpt_writing_context_records"],
  save_chat_output_as_writing_candidate: ["user_input", "gpt_writing_context_records"],
  get_writing_candidate_detail: ["writing_candidate_records"],
  list_writing_candidates: ["writing_candidate_records"],
  build_candidate_proofing_context: ["writing_candidate_records", "registered_project_sources", "user_input"],
  get_candidate_proofing_context: ["candidate_proofing_context_records"],
  list_candidate_proofing_contexts: ["candidate_proofing_context_records"],
  save_chat_output_as_proof_report: ["user_input", "writing_candidate_records", "candidate_proofing_context_records"],
  get_proof_report_detail: ["candidate_proof_report_records"],
  list_proof_reports: ["candidate_proof_report_records"],
  request_writing_candidate_adoption: ["writing_candidate_records", "candidate_proof_report_records", "user_input"],
  get_writing_candidate_adoption_request: ["approval_queue"],
  list_writing_candidate_adoption_requests: ["approval_queue"],
  get_adopted_writing_detail: ["adopted_writing_records"],
  list_adopted_writings: ["adopted_writing_records"],
  build_adopted_writing_settlement_context: ["adopted_writing_records", "registered_project_sources", "user_input"],
  get_adopted_writing_settlement_context: ["adopted_writing_settlement_context_records"],
  get_foreshadowing_settlement_surface: ["adopted_writing_settlement_context_records", "foreshadowing_settlement_proposal_bridge"],
  list_adopted_writing_settlement_contexts: ["adopted_writing_settlement_context_records"],
  save_chat_output_as_settlement_report: ["user_input", "adopted_writing_records", "adopted_writing_settlement_context_records"],
  get_settlement_report_detail: ["adopted_writing_settlement_report_records"],
  list_settlement_reports: ["adopted_writing_settlement_report_records"],
  build_pending_engine_candidate_from_settlement_report: ["adopted_writing_settlement_report_records", "active_engine"],
  build_pending_engine_candidate_review: ["pending_engine_candidate_records", "active_engine", "adopted_writing_settlement_report_records"],
  get_pending_engine_candidate_review: ["pending_engine_candidate_review_records"],
  list_pending_engine_candidate_reviews: ["pending_engine_candidate_review_records"],
  request_pending_engine_candidate_activation: ["pending_engine_candidate_records", "pending_engine_candidate_review_records", "user_input"],
  chatgpt_bridge_get_workbench_status: ["workflow_records", "active_engine", "compressed_rules"],
  chatgpt_bridge_begin_world_simulation_session: ["user_input", "agent_run_records", "world_simulation_state"],
  chatgpt_bridge_prepare_world_turn: ["user_input", "agent_run_records", "world_simulation_state", "neural_trace_records", "prepared_turn_ephemeral_broker"],
  chatgpt_bridge_submit_world_character_deliberation: ["user_input", "world_simulation_state", "prepared_turn_ephemeral_broker"],
  chatgpt_bridge_submit_world_character_action: ["user_input", "world_simulation_state", "prepared_turn_ephemeral_broker"],
  chatgpt_bridge_resolve_world_turn: ["user_input", "world_simulation_state", "world_simulation_history", "neural_trace_records", "prepared_turn_ephemeral_broker"],
  chatgpt_bridge_use_world_scene_causal_analyzer: ["user_input", "agent_run_records", "neural_trace_records"],
  chatgpt_bridge_use_world_perception_filter: ["user_input", "agent_run_records", "neural_trace_records"],
  chatgpt_bridge_use_world_memory_retriever: ["user_input", "agent_run_records", "neural_trace_records"],
  chatgpt_bridge_use_world_character_cognition: ["user_input", "agent_run_records", "neural_trace_records"],
  chatgpt_bridge_use_world_action_proposer: ["user_input", "agent_run_records", "neural_trace_records"],
  chatgpt_bridge_use_world_agency_guard: ["user_input", "agent_run_records", "neural_trace_records"],
  chatgpt_bridge_use_world_consistency_critic: ["user_input", "agent_run_records", "neural_trace_records"],
  chatgpt_bridge_get_current_inputs: ["generated_context", "retrieval_context", "task_prompt"],
  chatgpt_bridge_get_entity_registry_summary: ["entity_registry", "registered_project_sources"],
  chatgpt_bridge_search_canon_entities: ["entity_registry", "registered_project_sources"],
  chatgpt_bridge_get_canon_entity_detail: ["entity_registry", "registered_project_sources"],
  chatgpt_bridge_get_entity_conflicts: ["entity_registry", "registered_project_sources"],
  chatgpt_bridge_get_entity_registry_provenance: ["entity_registry", "registered_project_sources"],
  chatgpt_bridge_build_writing_context: ["generated_context", "retrieval_context", "task_prompt", "registered_project_sources", "user_input"],
  chatgpt_bridge_save_candidate: ["user_input", "gpt_writing_context_records"],
  chatgpt_bridge_build_full_neural_writing_handoff: [
    "user_input",
    "registered_project_sources",
    "gpt_writing_context_records",
  ],
  chatgpt_bridge_begin_external_brain_writing_session: [
    "user_input", "registered_project_sources", "gpt_writing_context_records",
  ],
  chatgpt_bridge_review_draft_ephemeral: [
    "user_input", "registered_project_sources", "entity_registry", "active_engine",
  ],
  ...Object.fromEntries([
    "scene_planner", "character_simulator", "neural_critic", "style_drift_detector",
    "over_governance_detector", "writing_card_director", "final_polisher",
  ].map((name) => [`chatgpt_bridge_use_${name}`, [
    "user_input", "gpt_writing_context_records", "agent_run_records", "neural_trace_records",
  ]])),

  chatgpt_bridge_run_full_neural_writing_pipeline: [
    "user_input",
    "registered_project_sources",
    "generation_provider",
    "gpt_writing_context_records",
  ],
  chatgpt_bridge_build_proofing_context: ["writing_candidate_records", "registered_project_sources", "user_input"],
  chatgpt_bridge_save_proof_report: ["user_input", "writing_candidate_records", "candidate_proofing_context_records"],
  chatgpt_bridge_request_adoption: ["writing_candidate_records", "candidate_proof_report_records", "user_input"],
  chatgpt_bridge_build_settlement_context: ["adopted_writing_records", "registered_project_sources", "user_input"],
  chatgpt_bridge_get_foreshadowing_settlement_surface: ["adopted_writing_settlement_context_records", "foreshadowing_settlement_proposal_bridge"],
  chatgpt_bridge_get_foreshadowing_settlement_operator_ledger_surface: [
    "adopted_writing_settlement_context_records",
    "foreshadowing_settlement_operator_decision_ledger",
    "foreshadowing_settlement_operator_ledger_ui",
  ],
  chatgpt_bridge_save_settlement_report: ["user_input", "adopted_writing_records", "adopted_writing_settlement_context_records"],
  approval_queue_bridge_readiness_report: [
    "approval_queue",
    "writing_candidate_records",
    "candidate_proof_report_records",
    "candidate_proofing_context_records",
    "gpt_writing_context_records",
    "active_engine",
    "compressed_rules",
  ],
  chatgpt_bridge_search_visual_assets: [
    "visual_index_records",
    "visual_assets",
    "mcp_readonly_visual_reference",
  ],
  chatgpt_bridge_get_visual_asset: [
    "visual_index_records",
    "visual_assets",
    "mcp_native_image_content",
    "mcp_readonly_visual_reference",
  ],
  preview_visual_reference_consumer_output_guard: [
    "visual_reference_consumer_guard",
    "mcp_readonly_preview",
    "user_input",
  ],
};

const backupRequiredTools = new Set([
  "import_policy_file",
  "compress_error_rules",
  "activate_engine_version",
]);

function permissionMetadata(tool) {
  const isRead = tool.risk === "read";
  const isHighRisk = tool.risk === "high-risk-write";
  const canModifyActiveEngine = [
    "import_policy_file",
    "activate_engine_version",
  ].includes(tool.name);

  return {
    tool_name: tool.name,
    permission_level: isRead
      ? "read_only"
      : isHighRisk
        ? "write_high_risk"
        : "write_low_risk",
    read_or_write: isRead ? "read" : "write",
    risk_level: tool.risk,
    requires_user_confirmation: isHighRisk,
    requires_backup_before_write: backupRequiredTools.has(tool.name),
    allowed_sources: permissionSources[tool.name] ?? [],
    forbidden_sources: ["unregistered_external_source", "rejected_or_deprecated_source"],
    can_modify_canon: canModifyActiveEngine,
    can_modify_active_engine: canModifyActiveEngine,
    can_modify_story_graph: false,
    can_modify_memory: false,
    can_commit_error_report: tool.name === "commit_error_report",
    log_required: !isRead,
  };
}

function chatgptActionSurfaceMetadata(tool, permission) {
  if (tool.name !== "preview_visual_reference_consumer_output_guard") {
    return null;
  }

  const readOnly = permission.permission_level === "read_only"
    && permission.read_or_write === "read"
    && permission.requires_user_confirmation === false
    && permission.requires_backup_before_write === false
    && permission.can_modify_canon === false
    && permission.can_modify_active_engine === false
    && permission.can_modify_story_graph === false
    && permission.can_modify_memory === false
    && permission.log_required === false;

  return {
    used: true,
    phase: "39Q",
    surface_kind: "visual_reference_consumer_guard_chatgpt_action_surface_final_smoke",
    action_surface_kind: "chatgpt_action_surface_readonly_guard_preview",
    tool_name: tool.name,
    source_tool_profile: "chatgpt_public",
    action_surface_ready: readOnly,
    listed_in_chatgpt_public: true,
    callable_via_tools_call: true,
    exposes_guard_preview: true,
    read_only: true,
    permission_level: permission.permission_level,
    read_or_write: permission.read_or_write,
    requires_user_confirmation: false,
    requires_backup_before_write: false,
    can_modify_canon: false,
    can_modify_active_engine: false,
    can_modify_story_graph: false,
    can_modify_memory: false,
    log_required: false,
    no_mutation_guarantee: readOnly,
    must_not_generate_story_text: true,
    must_not_save_candidate: true,
    must_not_update_canon: true,
    must_not_update_active_engine: true,
    must_not_enter_adoption_or_settlement: true,
    must_not_create_approval_request: true,
    must_not_create_pending_engine_candidate: true,
    must_not_write_files: true,
    output_is_reference_only: true,
    action_surface_must_not_replace_final_output: true,
    action_surface_must_not_be_emitted_as_story_text: true,
    allowed_sources: permission.allowed_sources,
    forbidden_sources: permission.forbidden_sources,
    safety_flags: {
      visual_reference_guard_chatgpt_action_surface_final_smoke_ready: readOnly,
      candidate_created: false,
      canon_updated: false,
      active_engine_updated: false,
      adopted: false,
      settled: false,
    },
  };
}
function visualReferenceGuardPublicActionE2eFinalClosureMetadata(tool, permission, actionSurface) {
  if (tool.name !== "preview_visual_reference_consumer_output_guard") {
    return null;
  }

  const permissionReady = permission.permission_level === "read_only"
    && permission.read_or_write === "read"
    && permission.risk_level === "read"
    && permission.requires_user_confirmation === false
    && permission.requires_backup_before_write === false
    && permission.can_modify_canon === false
    && permission.can_modify_active_engine === false
    && permission.can_modify_story_graph === false
    && permission.can_modify_memory === false
    && permission.log_required === false;

  const actionSurfaceReady = actionSurface?.used === true
    && actionSurface.phase === "39Q"
    && actionSurface.action_surface_ready === true
    && actionSurface.listed_in_chatgpt_public === true
    && actionSurface.callable_via_tools_call === true
    && actionSurface.read_only === true
    && actionSurface.no_mutation_guarantee === true
    && actionSurface.must_not_generate_story_text === true
    && actionSurface.must_not_save_candidate === true
    && actionSurface.must_not_update_canon === true
    && actionSurface.must_not_update_active_engine === true
    && actionSurface.must_not_enter_adoption_or_settlement === true
    && actionSurface.must_not_create_approval_request === true
    && actionSurface.must_not_create_pending_engine_candidate === true
    && actionSurface.must_not_write_files === true;

  const ready = permissionReady && actionSurfaceReady;

  return {
    used: true,
    phase: "39R",
    surface_kind: "visual_reference_consumer_guard_full_public_action_e2e_final_closure",
    closure_kind: "chatgpt_public_action_e2e_final_closure",
    tool_name: tool.name,
    source_tool_profile: "chatgpt_public",
    depends_on_phase: "39Q",
    metadata_sources: [
      "armed-academy/permission",
      "armed-academy/chatgpt_action_surface",
    ],
    full_public_action_e2e_final_closure_ready: ready,
    tools_list_permission_metadata_ready: permissionReady,
    tools_list_action_surface_metadata_ready: actionSurfaceReady,
    tools_call_valid_payload_required: true,
    tools_call_blocked_payload_required: true,
    tools_call_disabled_contract_payload_required: true,
    no_mutation_snapshot_required: true,
    run_all_registration_required: true,
    read_only: true,
    permission_level: permission.permission_level,
    read_or_write: permission.read_or_write,
    risk_level: permission.risk_level,
    listed_in_chatgpt_public: true,
    callable_via_tools_call: true,
    exposes_guard_preview: true,
    output_is_reference_only: true,
    closure_must_not_replace_final_output: true,
    closure_must_not_be_emitted_as_story_text: true,
    no_mutation_guarantee: ready,
    must_not_generate_story_text: true,
    must_not_save_candidate: true,
    must_not_update_canon: true,
    must_not_update_active_engine: true,
    must_not_enter_adoption_or_settlement: true,
    must_not_create_approval_request: true,
    must_not_create_pending_engine_candidate: true,
    must_not_write_files: true,
    closure_contract: {
      valid_payload_must_accept: true,
      invalid_payload_must_return_readonly_blocked_result: true,
      disabled_contract_payload_must_accept_without_mutation: true,
      must_preserve_permission_metadata: true,
      must_preserve_action_surface_metadata: true,
      must_preserve_no_mutation_snapshot: true,
    },
    safety_flags: {
      visual_reference_guard_full_public_action_e2e_final_closure_ready: ready,
      candidate_created: false,
      canon_updated: false,
      active_engine_updated: false,
      approval_request_created: false,
      pending_engine_candidate_created: false,
      adopted: false,
      settled: false,
    },
  };
}

const visualReferenceConsumerGuardFinalClosurePhaseIndex = Object.freeze([
  ["39H", "phase39h-visual-reference-native-handoff-live-smoke.test.mjs", "visual_reference_native_handoff_live_smoke", "visual reference enters ChatGPT native handoff as reference-only context"],
  ["39I", "phase39i-visual-reference-final-writing-instruction-hardening.test.mjs", "visual_reference_final_writing_instruction_guard", "hardens final ChatGPT writing instruction against visual-only misuse"],
  ["39J", "phase39j-visual-reference-consumer-contract-hardening.test.mjs", "visual_reference_consumer_contract_guard", "structural ChatGPT-native consumer contract for visual-only reference limits"],
  ["39K", "phase39k-visual-reference-consumer-output-misuse-fixture.test.mjs", "visual_reference_consumer_output_misuse_classifier_fixture", "detects final-output misuse of visual-only references"],
  ["39L", "phase39l-visual-reference-consumer-output-guard-report-surface.test.mjs", "visual_reference_consumer_output_guard_report_surface", "surfaces classifier result as readonly guard report"],
  ["39M", "phase39m-visual-reference-consumer-guard-report-bridge-preview.test.mjs", "visual_reference_consumer_guard_report_bridge_preview", "wraps guard report as bridge-facing readonly preview packet"],
  ["39N", "phase39n-visual-reference-consumer-guard-tool-exposure-readiness.test.mjs", "visual_reference_consumer_guard_tool_exposure_readiness", "marks readonly tool/MCP exposure readiness without mutation authority"],
  ["39O", "phase39o-visual-reference-consumer-guard-readonly-mcp-tool-registration-smoke.test.mjs", "visual_reference_consumer_guard_readonly_mcp_tool_registration_smoke", "registers preview_visual_reference_consumer_output_guard as readonly MCP tool"],
  ["39P", "phase39p-visual-reference-consumer-guard-mcp-public-profile-exposure-smoke.test.mjs", "visual_reference_consumer_guard_mcp_public_profile_exposure_smoke", "exposes readonly guard preview through chatgpt_public profile"],
  ["39Q", "phase39q-visual-reference-consumer-guard-chatgpt-action-surface-final-smoke.test.mjs", "visual_reference_consumer_guard_chatgpt_action_surface_final_smoke", "seals ChatGPT action surface metadata as readonly guard preview"],
  ["39R", "phase39r-visual-reference-consumer-guard-full-public-action-e2e-final-closure.test.mjs", "visual_reference_consumer_guard_full_public_action_e2e_final_closure", "closes full public action E2E guard chain with permission/action/closure/tools-call/no-mutation coverage"],
].map(([phase, fileName, surfaceKind, safetyRole]) => Object.freeze({
  phase,
  phase_id: "Phase" + phase,
  test_path: "tests/phase39/" + fileName,
  surface_kind: surfaceKind,
  safety_role: safetyRole,
  no_mutation_guarantee: true,
  must_not_generate_story_text: true,
  must_not_save_candidate: true,
  must_not_update_canon: true,
  must_not_update_active_engine: true,
  must_not_enter_adoption_or_settlement: true,
  safety_flags: {
    candidate_created: false,
    canon_updated: false,
    active_engine_updated: false,
    approval_request_created: false,
    pending_engine_candidate_created: false,
    adopted: false,
    settled: false,
  },
})));

function visualReferenceConsumerGuardFinalClosureIndexAndOperatorHandoffSealMetadata(
  tool,
  permission,
  actionSurface,
  publicActionFinalClosure,
) {
  if (tool.name !== "preview_visual_reference_consumer_output_guard") {
    return null;
  }

  const requiredPhases = ["39H", "39I", "39J", "39K", "39L", "39M", "39N", "39O", "39P", "39Q", "39R"];
  const indexedPhases = visualReferenceConsumerGuardFinalClosurePhaseIndex.map((entry) => entry.phase);
  const phaseOrderReady = requiredPhases.length === indexedPhases.length
    && requiredPhases.every((phase, index) => indexedPhases[index] === phase);

  const indexSafetyReady = visualReferenceConsumerGuardFinalClosurePhaseIndex.every((entry) => (
    entry.no_mutation_guarantee === true
    && entry.must_not_generate_story_text === true
    && entry.must_not_save_candidate === true
    && entry.must_not_update_canon === true
    && entry.must_not_update_active_engine === true
    && entry.must_not_enter_adoption_or_settlement === true
    && entry.safety_flags.candidate_created === false
    && entry.safety_flags.canon_updated === false
    && entry.safety_flags.active_engine_updated === false
    && entry.safety_flags.approval_request_created === false
    && entry.safety_flags.pending_engine_candidate_created === false
    && entry.safety_flags.adopted === false
    && entry.safety_flags.settled === false
  ));

  const permissionReady = permission.permission_level === "read_only"
    && permission.read_or_write === "read"
    && permission.risk_level === "read"
    && permission.requires_user_confirmation === false
    && permission.requires_backup_before_write === false
    && permission.can_modify_canon === false
    && permission.can_modify_active_engine === false
    && permission.can_modify_story_graph === false
    && permission.can_modify_memory === false
    && permission.log_required === false;

  const actionSurfaceReady = actionSurface?.used === true
    && actionSurface.phase === "39Q"
    && actionSurface.action_surface_ready === true
    && actionSurface.read_only === true
    && actionSurface.no_mutation_guarantee === true
    && actionSurface.must_not_generate_story_text === true
    && actionSurface.must_not_save_candidate === true
    && actionSurface.must_not_update_canon === true
    && actionSurface.must_not_update_active_engine === true
    && actionSurface.must_not_enter_adoption_or_settlement === true
    && actionSurface.must_not_create_approval_request === true
    && actionSurface.must_not_create_pending_engine_candidate === true
    && actionSurface.must_not_write_files === true;

  const publicActionFinalClosureReady = publicActionFinalClosure?.used === true
    && publicActionFinalClosure.phase === "39R"
    && publicActionFinalClosure.full_public_action_e2e_final_closure_ready === true
    && publicActionFinalClosure.read_only === true
    && publicActionFinalClosure.no_mutation_guarantee === true
    && publicActionFinalClosure.must_not_generate_story_text === true
    && publicActionFinalClosure.must_not_save_candidate === true
    && publicActionFinalClosure.must_not_update_canon === true
    && publicActionFinalClosure.must_not_update_active_engine === true
    && publicActionFinalClosure.must_not_enter_adoption_or_settlement === true
    && publicActionFinalClosure.must_not_create_approval_request === true
    && publicActionFinalClosure.must_not_create_pending_engine_candidate === true
    && publicActionFinalClosure.must_not_write_files === true
    && publicActionFinalClosure.safety_flags.candidate_created === false
    && publicActionFinalClosure.safety_flags.canon_updated === false
    && publicActionFinalClosure.safety_flags.active_engine_updated === false
    && publicActionFinalClosure.safety_flags.approval_request_created === false
    && publicActionFinalClosure.safety_flags.pending_engine_candidate_created === false
    && publicActionFinalClosure.safety_flags.adopted === false
    && publicActionFinalClosure.safety_flags.settled === false;

  const ready = phaseOrderReady
    && indexSafetyReady
    && permissionReady
    && actionSurfaceReady
    && publicActionFinalClosureReady;

  const forbiddenMutationFlags = {
    candidate_created: false,
    canon_updated: false,
    active_engine_updated: false,
    approval_request_created: false,
    pending_engine_candidate_created: false,
    adopted: false,
    settled: false,
    writes_files: false,
  };

  return {
    used: true,
    phase: "39S",
    surface_kind: "visual_reference_consumer_guard_final_closure_index_and_operator_handoff_seal",
    closure_index_kind: "visual_reference_public_action_guard_chain_index",
    operator_handoff_seal_kind: "visual_reference_consumer_guard_operator_handoff_seal",
    tool_name: tool.name,
    source_tool_profile: "chatgpt_public",
    depends_on_phase: "39R",
    required_phase_range: "Phase39H-Phase39R",
    metadata_sources: [
      "armed-academy/permission",
      "armed-academy/chatgpt_action_surface",
      "armed-academy/visual_reference_guard_public_action_e2e_final_closure",
    ],
    final_closure_index_ready: ready,
    operator_handoff_seal_ready: ready,
    phase_order_ready: phaseOrderReady,
    index_safety_ready: indexSafetyReady,
    tools_list_permission_metadata_ready: permissionReady,
    tools_list_action_surface_metadata_ready: actionSurfaceReady,
    full_public_action_e2e_final_closure_ready: publicActionFinalClosureReady,
    test_paths_registered_required: true,
    test_paths_exist_required: true,
    no_mutation_snapshot_required: true,
    run_all_registration_required: true,
    read_only: true,
    permission_level: permission.permission_level,
    read_or_write: permission.read_or_write,
    risk_level: permission.risk_level,
    listed_in_chatgpt_public: true,
    callable_via_tools_call: true,
    exposes_guard_preview: true,
    output_is_reference_only: true,
    no_mutation_guarantee: ready,
    must_not_generate_story_text: true,
    must_not_save_candidate: true,
    must_not_update_canon: true,
    must_not_update_active_engine: true,
    must_not_enter_adoption_or_settlement: true,
    must_not_create_approval_request: true,
    must_not_create_pending_engine_candidate: true,
    must_not_write_files: true,
    seal_flags: {
      visual_reference_chain_sealed: ready,
      public_action_guard_sealed: ready,
      readonly_guard_preview_sealed: ready,
      no_canon_active_engine_mutation_sealed: ready,
      no_story_generation_sealed: true,
      no_candidate_save_sealed: true,
      no_adoption_settlement_sealed: true,
    },
    forbidden_mutation_flags: forbiddenMutationFlags,
    phases_indexed: indexedPhases,
    phase_count: visualReferenceConsumerGuardFinalClosurePhaseIndex.length,
    index: visualReferenceConsumerGuardFinalClosurePhaseIndex,
    operator_handoff: {
      status: ready ? "sealed" : "not_ready",
      safe_to_treat_visual_reference_guard_chain_as_closed: ready,
      next_engineer_instruction: "Use this metadata as the final readonly closure index for Phase39H-Phase39R visual reference consumer guard chain.",
      must_not_use_visual_reference_as_canon_source: true,
      must_not_use_visual_reference_as_ability_source: true,
      must_not_use_visual_reference_as_relationship_source: true,
      must_not_use_visual_reference_as_timeline_source: true,
    },
    safety_flags: {
      visual_reference_consumer_guard_final_closure_index_and_operator_handoff_seal_ready: ready,
      ...forbiddenMutationFlags,
    },
  };
}

function publicToolDefinition(tool) {
  if (trpgGMToolNames.has(tool.name)) return trpgPublicToolDefinition(tool);
  const permission = permissionMetadata(tool);
  const actionSurface = chatgptActionSurfaceMetadata(tool, permission);
  const visualReferenceGuardFinalClosure = visualReferenceGuardPublicActionE2eFinalClosureMetadata(
    tool,
    permission,
    actionSurface,
  );
  const visualReferenceGuardClosureIndexSeal =
    visualReferenceConsumerGuardFinalClosureIndexAndOperatorHandoffSealMetadata(
      tool,
      permission,
      actionSurface,
      visualReferenceGuardFinalClosure,
    );

  return {
    name: tool.name,
    description: `[${tool.risk}] ${tool.description}`,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
    _meta: {
      "armed-academy/permission": permission,
      ...(tool.risk !== "read" ? {
        "armed-academy/reconciliation": {
          key_location: "params._meta.reconciliation_key",
          key_pattern: MCP_RECONCILIATION_KEY_PATTERN_SOURCE,
          lookup_tool: "dev_workspace_get_operation",
          automatic_replay_allowed: false,
        },
      } : {}),
      ...(actionSurface ? { "armed-academy/chatgpt_action_surface": actionSurface } : {}),
      ...(visualReferenceGuardFinalClosure ? {
        "armed-academy/visual_reference_guard_public_action_e2e_final_closure": visualReferenceGuardFinalClosure,
      } : {}),
      ...(visualReferenceGuardClosureIndexSeal ? {
        "armed-academy/visual_reference_consumer_guard_final_closure_index_operator_handoff_seal": visualReferenceGuardClosureIndexSeal,
      } : {}),
    },
  };
}

async function publicResourceDefinition(resource) {
  const snapshot = await auditSnapshot(resource.filePath);
  return {
    uri: resource.uri,
    name: resource.name,
    description: resource.description,
    mimeType: resource.mimeType,
    metadata: {
      path: normalizePath(resource.filePath),
      exists: snapshot.exists,
      bytes: snapshot.bytes,
      modified_at: snapshot.modified_at,
      sha256: snapshot.sha256,
    },
  };
}

async function listResources() {
  const allowedResources = resourceDefinitions.filter((resource) => (
    isMcpResourceAllowedForProfile(resource, {
      profile_name: activeToolProfileName,
      output_logs_root: outputLogsRoot,
    })
  ));
  return {
    resources: await Promise.all(allowedResources.map((resource) => publicResourceDefinition(resource))),
  };
}

async function readResource(params) {
  if (!isObject(params)) {
    throw new Error("resources/read params must be an object.");
  }

  const uri = requiredString(params, "uri");
  const resource = resourceRegistry.get(uri);
  if (!resource) {
    throw new Error(`Unknown resource URI: ${uri}`);
  }
  if (!isMcpResourceAllowedForProfile(resource, {
    profile_name: activeToolProfileName,
    output_logs_root: outputLogsRoot,
  })) {
    throw new Error("Resource is unavailable in the active MCP profile.");
  }

  let text;
  try {
    text = await readFile(resource.filePath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    text = resource.mimeType === "application/json"
      ? `${JSON.stringify({ status: "empty", placeholder: true, generated: false }, null, 2)}\n`
      : "# Placeholder\n\nStatus: not yet generated. This is not canon data.\n";
  }
  return {
    contents: [
      {
        uri: resource.uri,
        mimeType: resource.mimeType,
        text,
      },
    ],
  };
}

async function publicPromptDefinition(prompt) {
  const snapshot = await auditSnapshot(prompt.filePath);
  return {
    name: prompt.name,
    description: prompt.description,
    arguments: prompt.arguments,
    metadata: {
      path: normalizePath(prompt.filePath),
      exists: snapshot.exists,
      bytes: snapshot.bytes,
      modified_at: snapshot.modified_at,
      sha256: snapshot.sha256,
    },
  };
}

async function listPrompts() {
  return {
    prompts: await Promise.all(promptDefinitions.map((prompt) => publicPromptDefinition(prompt))),
  };
}

function renderPromptArguments(args) {
  if (!isObject(args) || Object.keys(args).length === 0) {
    return "";
  }

  return [
    "",
    "## Runtime Arguments",
    "",
    "```json",
    JSON.stringify(args, null, 2),
    "```",
    "",
  ].join("\n");
}

async function getPrompt(params) {
  if (!isObject(params)) {
    throw new Error("prompts/get params must be an object.");
  }

  const name = requiredString(params, "name");
  const prompt = promptRegistry.get(name);
  if (!prompt) {
    throw new Error(`Unknown prompt: ${name}`);
  }

  const args = isObject(params.arguments) ? params.arguments : {};
  const template = await readFile(prompt.filePath, "utf8");
  return {
    description: prompt.description,
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `${template.trimEnd()}${renderPromptArguments(args)}`,
        },
      },
    ],
  };
}

function makeError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return {
    jsonrpc: "2.0",
    id,
    error,
  };
}

function makeResult(id, result) {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

const maxPendingResponseMessages = 256;
const responseResumeLowWaterMark = 128;
let pendingResponseMessages = 0;
let responseWriteChain = Promise.resolve();
let inputPausedForResponseBackpressure = false;
let inputEnded = false;
let inputEndFinalized = false;

function encodeMessage(message, framing) {
  const json = JSON.stringify(message);
  if (framing === "header") {
    return (
      `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`
    );
  }
  return `${json}\n`;
}

function writeStdoutFrame(frame) {
  return new Promise((resolve, reject) => {
    let callbackComplete = false;
    let drainComplete = true;

    const finish = () => {
      if (callbackComplete && drainComplete) {
        resolve();
      }
    };
    const accepted = process.stdout.write(frame, (error) => {
      if (error) {
        reject(error);
        return;
      }
      callbackComplete = true;
      finish();
    });
    if (!accepted) {
      drainComplete = false;
      process.stdout.once("drain", () => {
        drainComplete = true;
        finish();
      });
    }
  });
}

function pauseInputForResponseBackpressure() {
  if (inputPausedForResponseBackpressure) {
    return;
  }
  inputPausedForResponseBackpressure = true;
  process.stdin.pause();
}

function resumeInputAfterResponseBackpressure() {
  if (
    !inputPausedForResponseBackpressure
    || pendingResponseMessages > responseResumeLowWaterMark
  ) {
    return;
  }
  inputPausedForResponseBackpressure = false;
  queueMicrotask(() => {
    processInputBuffer();
    if (inputEnded) {
      maybeFinalizeEndOfInput();
    } else if (!inputPausedForResponseBackpressure) {
      process.stdin.resume();
    }
  });
}

function writeMessage(message, framing = "line") {
  const frame = encodeMessage(message, framing);
  pendingResponseMessages += 1;
  if (pendingResponseMessages >= maxPendingResponseMessages) {
    pauseInputForResponseBackpressure();
  }

  responseWriteChain = responseWriteChain
    .then(() => writeStdoutFrame(frame))
    .catch((error) => {
      process.exitCode = 1;
      console.error(`MCP stdout write failed: ${error.message}`);
    })
    .finally(() => {
      pendingResponseMessages -= 1;
      resumeInputAfterResponseBackpressure();
    });
  return responseWriteChain;
}

const piCapabilityMetadata=createPiRuntimeCapabilityMetadata({tools:toolDefinitions,availability:name=>{
  const definition=CAPABILITY_DEFINITIONS.find(c=>c.capability===name);
  return piRuntimeCapabilityAvailability({capability:name,toolAllowed:!!definition&&isToolAllowed(definition.tool),scopedDispatcher:usesScopedAdminDispatcherRoot()});
}});
// Fail closed until protected project hosts are provisioned and activated independently.
const projectPiIngress = (await import("./nexa-project-host.mjs")).takeNexaProjectHostForStartup() ?? createPiProjectMcpIngress();
const piProductionRoute = createPiProductionRouteStore();
async function auditPiFallback(record) {
  const { beginDevJournalOperation, completeDevJournalOperation } = await import("./mcp-development-journal-tools.mjs");
  const started = await beginDevJournalOperation({ operation_type: "pi_diagnostic_fallback", tool_name: "pi.fallback.admit", result: record });
  await completeDevJournalOperation(started.operation_id, { result: record });
}
const piLifecycleScopeVerifier = createPiLifecycleScopeVerifier({
  getWorkstream: args => dev_workspace_get_workstream(args),
  getCheckpoint: args => dev_workspace_get_checkpoint(args),
  getOperation: args => dev_workspace_get_operation(args),
  getIntegrationCandidate: args => dev_workspace_get_integration_candidate(args),
  validationAllowed: async () => {
    // Host-dependent integration suites have no protected-dispatcher route yet.
    return !usesScopedAdminDispatcherRoot();
  },
});
// The controller's default route is backed by the same authoritative Journal.
// Retain piProductionRoute for guardPiDirectExecution below; do not substitute
// the unified snapshot for explicitly injected custom routes.
// The protected grant root is owned by the operator. This ingress can only
// select pre-existing grants; it has no grant publication path.
const piEngineeringApprovalSource = createPiEngineeringApprovalSource({
  loadBindings: () => loadPiEngineeringApprovalBindings(process.env.NEXA_PI_TASK_AUTHORIZATION_ROOT),
  resolveWorkspace: resolveDevWorkspaceExecutionContext,
  authorizeTask: createPiTaskAuthorizationStore({ root: process.env.NEXA_PI_TASK_AUTHORIZATION_ROOT }).authorize,
});
const piStandingAuthorizationReader = createPiStandingAuthorizationReader({
  root: process.env.NEXA_PI_TASK_AUTHORIZATION_ROOT,
  resolveWorkspace: resolveDevWorkspaceExecutionContext,
});
const piProductionController = createPiProductionExecutionController({ transport: {
  requestTimeoutMs:300000,longRequestTimeoutMs:8*60*60*1000,queryTimeoutMs:120000,
  callTool: params => callToolDirect(params),
  queryOperation: args => dev_workspace_get_operation(args),
  resolveWorkspace: async args => {
    const result = await dev_workspace_get_workspace(args);
    return result.workspace ?? result;
  },
  validateCapabilityExpectation: args=>piCapabilityMetadata.validateExpectation(args),
  verifyBootstrapOrigin: async ({step,fact,binding}) => {
    if (!fact?.workstream_id || !fact?.workspace_id) return false;
    const record = await dev_workspace_get_workstream({workstream_id:fact.workstream_id});
    const metadata = record.metadata;
    if (record.workstream_id!==fact.workstream_id || record.base_head!==fact.base_head
      || metadata?.pi_bootstrap_operation_id!==binding.operation_id
      || metadata?.pi_bootstrap_policy_sha256!==binding.policy_sha256) return false;
    if (step.capability==="workspace.begin_workstream") {
      return fact.workspace_id==="dev_workspace_shared_repository_v1"
        && metadata.pi_bootstrap_id===step.idempotency_key;
    }
    return fact.workstream_id===step.arguments.workstream_id && fact.workspace_id===record.workspace_id
      && metadata.pi_workspace_creation_key===step.idempotency_key
      && metadata.pi_workspace_creation_bootstrap_operation_id===binding.operation_id;
  },
  verifyScope: async ({context, step}) => {
    if(step.scope==="capability") return step.effect===false;
    if(step.scope==="bootstrap") return context.workstream_id===null && context.workspace_id==="dev_workspace_shared_repository_v1" && step.tool==="dev_workspace_begin_workstream";
    const workstream = await dev_workspace_get_workstream({workstream_id: context.workstream_id});
    if (workstream.workspace_id !== context.workspace_id) return false;
    if (step.scope === "workstream" && step.tool === "dev_workspace_create_isolated") {
      return step.arguments.workstream_id === workstream.workstream_id
        && step.arguments.expected_workstream_revision === workstream.revision
        && workstream.state === "active" && workstream.mode === "shared";
    }
    if (step.scope === "candidate") {
      const candidate = await dev_workspace_get_integration_candidate({integration_candidate_id: step.arguments.integration_candidate_id});
      const integrationStateAllowed = candidate.state === "ready"
        || (step.capability === "git.integrate"
          && candidate.state === "blocked"
          && candidate.failure_reason?.code === "MAIN_WORKTREE_OVERLAY_CONFLICT");
      return candidate.workstream_id === workstream.workstream_id
        && candidate.revision === step.arguments.expected_revision
        && integrationStateAllowed;
    }
    if (step.scope === "workspace_shell") {
      return verifyPiWorkspaceShellScope({context, step, workstream});
    }
    if (step.scope === "host_maintenance") {
      if (step.tool !== "powershell_run" || step.arguments.workspace_id !== "dev_workspace_shared_repository_v1") return false;
      const status = await dev_git_status({});
      return workstream.state === "active"
        && workstream.mode === "isolated"
        && workstream.workspace?.state === "active"
        && status.execution_ok === true
        && status.workspace_context?.current_head === workstream.base_head;
    }
    if (step.scope === "main") {
      const status = await dev_git_status({});
      return status.execution_ok === true && status.workspace_context?.current_head === step.arguments.expectedHead;
    }
    return piLifecycleScopeVerifier({context, step});
  },
  requestTimeoutMs: 1800000, queryTimeoutMs: 300000,
}, authorizeTask: createPiTaskPolicy({ authorizeStanding: piStandingAuthorizationReader.authorize }),
  selectBootstrapStandingPolicy: process.env.NEXA_PI_REQUIRE_TASK_AUTHORIZATION === "1"
    ? piStandingAuthorizationReader.selectForBootstrap : undefined,
});
async function callTool(params, authentication) {
  const name = params?.name;
  if(!workbenchTransportBoundary.isToolAllowed(name))throw new Error("GM_CONNECTION_TOOL_DENIED");
  if (workspaceRoutingEnabledForProfile && (workspaceAwareDeveloperToolNames.has(name) || ["dev_workspace_begin_workstream","dev_workspace_update_workstream","dev_workspace_end_workstream","dev_workspace_create_isolated","dev_workspace_create_checkpoint","dev_workspace_integration_preflight","dev_workspace_validate_integration","dev_workspace_integrate","dev_git_push","dev_pi_execute_readonly"].includes(name))) {
    await guardPiDirectExecution({ route: piProductionRoute, tool: name, mutation: toolRegistry.get(name)?.risk !== "read", params, auditFallback: auditPiFallback, resolveWorkspace: resolveDevWorkspaceExecutionContext });
  }
  if (name === "dev_pi_execute_intent" && params?._meta?.reconciliation_key !== undefined) throw new Error("PI_INTENT_OWNS_IDEMPOTENCY");
  return callToolDirect(params, authentication);
}

async function callToolDirect(params, authentication) {
  if (!isObject(params)) {
    throw new Error("tools/call params must be an object.");
  }

  const name = requiredString(params, "name");
  if (!isToolAllowed(name)) {
    throw new Error(
      `Tool not allowed by MCP tool profile ${activeToolProfileName}: ${name}`,
    );
  }

  const tool = toolRegistry.get(name);
  if (!tool) {
    throw new Error(`Unknown tool: ${name}`);
  }

  const args = isObject(params.arguments) ? params.arguments : {};
  // TRPG owns its authorization and atomic audit. Keep confidential game payloads out of Writer journals.
  if (trpgGMToolNames.has(name)) {
    const bridge = trpgGMBridge;
    const result = await bridge.callTool(name, args);
    const fault = trpgGatewayFailureCode(result);
    if (fault && trpgGMBridge === bridge) {
      installTRPGGMBridge(null);
      runtimeComponents.invalidate("trpg", new Error(fault));
    }
    return result;
  }
  const actor = isObject(params._meta) && typeof params._meta.actor === "string"
    ? params._meta.actor
    : "mcp-client";

  // Select scoped Pi before any legacy runtime initialization or audit IO.
  // The project controller publishes its own authenticated operation in the
  // physical project Journal before dispatch. No configured host means denial.
  if(name==="dev_pi_execute_intent"){
    const effective=prepareToolArguments(tool,args);
    let intent;
    try{intent=JSON.parse(effective.intent_json);}catch{throw new Error("INVALID_EXECUTION_INTENT_JSON");}
    if(projectPiIngress.handles(intent)){
      if(params._meta?.reconciliation_key!==undefined)throw new Error("PI_INTENT_OWNS_IDEMPOTENCY");
      const guard=confirmationGuardError(tool,effective);
      if(guard)throw new Error(guard);
      await assertPiManagedMcpCall();
      const record=await projectPiIngress.execute(intent,authentication);
      if(!record?.journal_receipt?.event_id||!record.journal_receipt.event_hash
        ||record.intent?.standing_authorization?.principal!==authentication?.principal)
        throw new Error("PROJECT_AUDIT_RECEIPT_REQUIRED");
      return jsonContent(record);
    }
  }

  if (tool.risk !== "read") {
    await Promise.all(requiredRuntimeComponents(name).map(runtimeComponents.ensure));
    const mutationArgs = args;
    // MCP metadata carries transport identity without weakening strict tool argument schemas.
    const key = normalizeMcpReconciliationKey(params._meta?.reconciliation_key);
    if (!key) return auditedToolCall(tool, mutationArgs, actor, authentication);
    const {createPiReliableExecutionStore}=await import("./pi-reliable-execution-store.mjs");
    await createPiReliableExecutionStore().assertMutationAuthorized(key);
    const effectiveArgs = prepareToolArguments(tool, mutationArgs);
    const guardError = confirmationGuardError(tool, effectiveArgs);
    if (guardError) throw new Error(guardError);
    const outcome = await executeReconciledMcpMutation({
      reconciliation_key: key,
      request_fingerprint_sha256: fingerprintMcpMutationRequest(tool.name, mutationArgs),
      tool_name: tool.name,
      admission_details: journalMutationDetails(tool.name, effectiveArgs, isPiManagedMcpCall()),
    resolve_workspace_scope: async () => {
        if (!mutationArgs.workspace_id) {
          if (tool.name === "dev_workspace_validate_integration") {
            const record = await dev_workspace_get_integration_candidate({integration_candidate_id: mutationArgs.integration_candidate_id});
            return {workspace_id:record.workspace_id,workstream_id:record.workstream_id};
          }
          if(["dev_workspace_create_isolated","dev_workspace_update_workstream","dev_workspace_end_workstream","dev_workspace_integration_preflight"].includes(tool.name)) {
            const record=await dev_workspace_get_workstream({workstream_id:mutationArgs.workstream_id});
            return {workspace_id:record.workspace_id,workstream_id:record.workstream_id};
          }
          return {};
        }
        const { resolveDevWorkspaceExecutionContext } = await import("./mcp-development-workstream-tools.mjs");
        const context = await resolveDevWorkspaceExecutionContext({ workspace_id: mutationArgs.workspace_id }, { mutation: true });
        return { workspace_id: context.workspace_id, workstream_id: context.workstream_id };
      },
    }, () => auditedToolCall(tool, mutationArgs, actor, authentication));
    if (!outcome.reconciled) {
      return { ...outcome.value, _meta: { ...outcome.value?._meta,
        reconciliation_key: key, operation_id: outcome.operation.operation_id } };
    }
    const operation = outcome.operation;
    return {
      ...jsonContent({ reconciled: true, ...operation }),
      isError: operation.reconciliation_state !== "completed",
    };
  }

  try {
    const effectiveArgs = prepareToolArguments(tool, args);
    await assertPiManagedMcpCall();
    return await traceSpan("capability.execution",()=>tool.handler(effectiveArgs,
      name === "dev_pi_execution_status" ? authentication : undefined));
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: error.message,
        },
      ],
    };
  }
}

async function dispatch(message) {
  if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return makeError(message?.id ?? null, -32600, "Invalid Request");
  }

  const authentication=await workbenchTransportBoundary.authorize(message);
  if(!authentication.ok)return Object.hasOwn(message,'id')?makeError(message.id??null,-32001,authentication.code):null;
  if(isObject(message.params)){
    const meta=isObject(message.params._meta)?message.params._meta:{};
    const {workbench_http_access_token:discardedProof,workbench_purpose:discardedPurpose,...safeMeta}=meta;
    message={...message,params:{...message.params,_meta:{...safeMeta,...authentication.local?{}:{actor:authentication.principal}}}};
  }
  if (message.method === "tools/list") await waitForTRPGGMBridge(350);
  if (message.method === "tools/call" && typeof message.params?.name === "string" && message.params.name.startsWith("trpg.gm.")) {
    await waitForTRPGGMBridge(5_000);
  }

  if (!("id" in message)) {
    if (message.method === "notifications/initialized" || message.method.startsWith("notifications/")) {
      return null;
    }
    return null;
  }

  if (message.method === "initialize") {
    // The durable worker owns eager recovery for managed HTTP sessions.
    // Keep TRPG discovery warm; local mutation guards still verify on demand.
    void runtimeComponents.start(parentPiInspection ? ["trpg"] : undefined);
    const requestedVersion = isObject(message.params) ? optionalString(message.params.protocolVersion, "protocolVersion") : "";
    return makeResult(message.id, {
      protocolVersion: requestedVersion || defaultProtocolVersion,
      capabilities: {
        tools: {
          listChanged: false,
        },
        resources: {},
        prompts: {
          listChanged: false,
        },
      },
      serverInfo,
      instructions: "Use tools/list and tools/call. Bounded development file and Git reads can run directly against their authorized workspace. Engineering routing is governed by dev_pi_execution_status. When pi_default is active, submit GPT-authored work through dev_pi_execute_intent using autonomous_engineering and explicit requested_actions for ordinary isolated work. The host selects and revalidates an existing standing policy, or an independent host binding only if no matching policy history exists. Use an operator-issued task_authorization_id for explicitly authorized operations when required; legacy explicit ingress names remain compatible. A missing or invalid authorization does not permit execution. GPT decides, Pi schedules and records, MCP executes. Other direct engineering tools use diagnostic/emergency fallback metadata and mutations require a reconciliation_key. Consult persisted operation evidence after a Pi failure. High-risk writes retain their explicit confirmation guards." + (trpgGMBridge?.instruction ? " TRPG GM: " + trpgGMBridge.instruction : ""),
    });
  }

  if (message.method === "ping") {
    return makeResult(message.id, {});
  }

  if (message.method === "tools/list") {
    return makeResult(message.id, {
      tools: toolDefinitions
        .filter((tool) => isToolAllowed(tool.name))
        .map(publicToolDefinition),
    });
  }

  if (message.method === "tools/call") {
    try {
      return makeResult(message.id, await callTool(message.params, authentication));
    } catch (error) {
      if (isJournalIsolationFailure(error)) {
        return makeResult(message.id, journalIsolationResult(error));
      }
      return makeError(message.id, -32602, error.message);
    }
  }

  if (message.method === "resources/list") {
    return makeResult(message.id, await listResources());
  }

  if (message.method === "resources/read") {
    try {
      return makeResult(message.id, await readResource(message.params));
    } catch (error) {
      return makeError(message.id, -32602, error.message);
    }
  }

  if (message.method === "prompts/list") {
    return makeResult(message.id, await listPrompts());
  }

  if (message.method === "prompts/get") {
    try {
      return makeResult(message.id, await getPrompt(message.params));
    } catch (error) {
      return makeError(message.id, -32602, error.message);
    }
  }

  return makeError(message.id, -32601, `Method not found: ${message.method}`);
}

const maxPendingDispatchMessages = 256;
const maxPendingPerDispatchLane = 48;
const dispatchQueueOverloadMessage = (
  `Server overloaded: dispatch queue limit of ${maxPendingDispatchMessages} messages reached.`
);

const dispatchLanes = new Map();
let pendingDispatchMessages = 0;

function requiredRuntimeComponents(tool) {
  const sources = permissionSources[tool] ?? [];
  return [
    ...(sources.includes("development_checkpoint_store") ? ["checkpoint"] : []),
    ...(sources.includes("development_transaction_store") ? ["transaction"] : []),
  ];
}

function dispatchLaneFor(message) {
  if (message?.method !== "tools/call") return "protocol";
  const name = message.params?.name;
  if (typeof name !== "string") return "invalid_tool";
  if (name.startsWith("trpg.gm.")) return "external:trpg";
  if (/^(?:blender[._]|dev_blender_)/u.test(name)) return "external:blender";
  if (name === "dev_git_remote_status" || name === "dev_git_push") return "external:git";
  if (name === "powershell_run" || name === "powershell_admin_run") return name;
  const tool = toolRegistry.get(name);
  if (!tool) return "invalid_tool";
  if(name==="dev_pi_execute_intent"){
    const scoped=projectPiIngress.laneFor(message.params?.arguments?.intent_json);
    if(scoped)return scoped;
  }
  if (tool.risk === "read" && tool.annotations?.readOnlyHint === true) return `read:${name}`;
  const component = requiredRuntimeComponents(name).at(-1);
  if (component) return `component:${component}`;
  if (name === "dev_run_tests" || name === "dev_workspace_validate_integration") return "component:verification";
  // Shared mutation workflows retain their existing order and effect locks.
  return "mutation";
}

function enqueueMessage(message, framing) {
  const laneId = dispatchLaneFor(message);
  const lane = dispatchLanes.get(laneId) ?? { pending: Promise.resolve(), count: 0 };
  const globalOverload = pendingDispatchMessages >= maxPendingDispatchMessages;
  const toolOverload = laneId !== "protocol" && lane.count >= maxPendingPerDispatchLane;
  const projectOverload = laneId.startsWith("scoped-pi:") && !dispatchLanes.has(laneId)
    && [...dispatchLanes.keys()].filter(id=>id.startsWith("scoped-pi:")).length>=8;
  if (globalOverload || toolOverload || projectOverload) {
    if (isObject(message) && Object.hasOwn(message, "id")) {
      writeMessage(
        makeError(message.id ?? null, -32000, globalOverload ? dispatchQueueOverloadMessage
          : "Server overloaded: the requested tool execution queue is full."),
        framing,
      );
    }
    return false;
  }

  pendingDispatchMessages += 1;
  lane.count += 1;
  dispatchLanes.set(laneId, lane);
  const correlation=traceId(message?.params?._meta?.[REQUEST_TRACE_META_KEY]);
  const queuedAt=performance.now();
  lane.pending = lane.pending
    .then(async () => {
      publishTrace(correlation,"mcp.queue_wait",performance.now()-queuedAt);
      await runRequestTrace(correlation,async()=>{
        const response = await traceSpan("mcp.dispatch",()=>dispatch(message));
        if (response) await traceSpan("mcp.serialize_write",()=>writeMessage(response,framing));
      });
    })
    .catch(async (error) => {
      await runRequestTrace(correlation,()=>traceSpan("mcp.serialize_write",()=>writeMessage(
        makeError(message?.id ?? null, -32603, error.message),
        framing,
      )));
    })
    .finally(() => {
      pendingDispatchMessages -= 1;
      lane.count -= 1;
      if (lane.count === 0) dispatchLanes.delete(laneId);
    });
  return true;
}

const maxJsonRpcMessageBytes = 16 * 1024 * 1024;
const maxContentLengthHeaderBytes = 8 * 1024;
const headerSeparator = Buffer.from("\r\n\r\n");
const messageTooLargeError = (
  `Parse error: JSON-RPC message exceeds ${maxJsonRpcMessageBytes} bytes.`
);
const headerTooLargeError = (
  `Parse error: Content-Length header exceeds ${maxContentLengthHeaderBytes} bytes.`
);

let inputBuffer = Buffer.alloc(0);
let oversizedBodyBytesRemaining = 0;
let discardingOversizedLine = false;
let discardingOversizedHeader = false;
let oversizedHeaderDiscardTail = Buffer.alloc(0);
let oversizedHeaderDeclaredBodyBytes = null;

function parseDeclaredContentLengthPrefix(buffer) {
  const prefix = buffer.subarray(0, Math.min(buffer.length, 256)).toString("ascii");
  const firstLineEnd = prefix.indexOf("\r\n");
  const firstLine = firstLineEnd === -1 ? prefix : prefix.slice(0, firstLineEnd);
  const match = firstLine.match(/^Content-Length:\s*(\d+)\s*$/i);
  if (!match) {
    return null;
  }
  const length = Number(match[1]);
  return Number.isSafeInteger(length) ? length : null;
}

function parseContentLengthHeader(header) {
  const contentLengthValues = header
    .split("\r\n")
    .filter((line) => /^Content-Length:/i.test(line))
    .map((line) => line.slice(line.indexOf(":") + 1).trim());

  if (contentLengthValues.length === 0) {
    return { error: "Parse error: missing Content-Length" };
  }

  if (contentLengthValues.length > 1) {
    const uniqueValues = new Set(contentLengthValues);
    return {
      error: uniqueValues.size === 1
        ? "Parse error: duplicate Content-Length headers are not allowed."
        : "Parse error: conflicting Content-Length headers are not allowed.",
    };
  }

  const [rawValue] = contentLengthValues;
  if (/^\d+$/.test(rawValue)) {
    const length = Number(rawValue);
    if (!Number.isSafeInteger(length)) {
      return {
        error: "Parse error: Content-Length exceeds JavaScript safe integer range.",
      };
    }
    return { length };
  }
  if (/^-\d+$/.test(rawValue)) {
    return { error: "Parse error: Content-Length must not be negative." };
  }
  if (/^\d/.test(rawValue)) {
    return { error: "Parse error: Content-Length must contain decimal digits only." };
  }
  return { error: "Parse error: missing Content-Length" };
}

function processInputBuffer() {
  while (
    inputBuffer.length > 0
    && pendingResponseMessages < maxPendingResponseMessages
  ) {
    const prefix = inputBuffer.subarray(0, 32).toString("ascii");
    if (/^Content-Length:/i.test(prefix)) {
      const headerEnd = inputBuffer.indexOf(headerSeparator);
      if (headerEnd === -1) {
        if (inputBuffer.length > maxContentLengthHeaderBytes) {
          writeMessage(makeError(null, -32700, headerTooLargeError), "header");
          oversizedHeaderDeclaredBodyBytes = parseDeclaredContentLengthPrefix(inputBuffer);
          oversizedHeaderDiscardTail = Buffer.from(
            inputBuffer.subarray(Math.max(0, inputBuffer.length - headerSeparator.length + 1)),
          );
          inputBuffer = Buffer.alloc(0);
          discardingOversizedHeader = true;
        }
        return;
      }

      if (headerEnd > maxContentLengthHeaderBytes) {
        writeMessage(makeError(null, -32700, headerTooLargeError), "header");
        const declaredBodyBytes = parseDeclaredContentLengthPrefix(inputBuffer);
        inputBuffer = inputBuffer.subarray(headerEnd + headerSeparator.length);
        if (declaredBodyBytes !== null) {
          const discardedBodyBytes = Math.min(declaredBodyBytes, inputBuffer.length);
          inputBuffer = inputBuffer.subarray(discardedBodyBytes);
          oversizedBodyBytesRemaining = declaredBodyBytes - discardedBodyBytes;
          if (oversizedBodyBytesRemaining > 0) {
            return;
          }
        }
        continue;
      }

      const header = inputBuffer.subarray(0, headerEnd).toString("ascii");
      const parsedHeader = parseContentLengthHeader(header);
      if (parsedHeader.error) {
        writeMessage(makeError(null, -32700, parsedHeader.error), "header");
        inputBuffer = inputBuffer.subarray(headerEnd + headerSeparator.length);
        continue;
      }

      const { length } = parsedHeader;
      const bodyStart = headerEnd + headerSeparator.length;
      if (length > maxJsonRpcMessageBytes) {
        writeMessage(makeError(null, -32700, messageTooLargeError), "header");
        const availableBodyBytes = inputBuffer.length - bodyStart;
        const discardedBodyBytes = Math.min(length, availableBodyBytes);
        inputBuffer = inputBuffer.subarray(bodyStart + discardedBodyBytes);
        oversizedBodyBytesRemaining = length - discardedBodyBytes;
        if (oversizedBodyBytesRemaining > 0) {
          return;
        }
        continue;
      }

      if (inputBuffer.length < bodyStart + length) {
        return;
      }

      const body = inputBuffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      inputBuffer = inputBuffer.subarray(bodyStart + length);
      try {
        enqueueMessage(JSON.parse(body), "header");
      } catch (error) {
        writeMessage(makeError(null, -32700, `Parse error: ${error.message}`), "header");
      }
      continue;
    }

    const newlineIndex = inputBuffer.indexOf(0x0a);
    if (newlineIndex === -1) {
      if (inputBuffer.length > maxJsonRpcMessageBytes) {
        writeMessage(makeError(null, -32700, messageTooLargeError), "line");
        inputBuffer = Buffer.alloc(0);
        discardingOversizedLine = true;
      }
      return;
    }

    const lineEnd = newlineIndex > 0 && inputBuffer[newlineIndex - 1] === 0x0d
      ? newlineIndex - 1
      : newlineIndex;
    if (lineEnd > maxJsonRpcMessageBytes) {
      writeMessage(makeError(null, -32700, messageTooLargeError), "line");
      inputBuffer = inputBuffer.subarray(newlineIndex + 1);
      continue;
    }

    const line = inputBuffer.subarray(0, lineEnd).toString("utf8").trim();
    inputBuffer = inputBuffer.subarray(newlineIndex + 1);
    if (!line) {
      continue;
    }

    try {
      enqueueMessage(JSON.parse(line), "line");
    } catch (error) {
      writeMessage(makeError(null, -32700, `Parse error: ${error.message}`), "line");
    }
  }
}

function acceptInputChunk(chunk) {
  let incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");

  while (incoming.length > 0) {
    if (oversizedBodyBytesRemaining > 0) {
      const discardedBytes = Math.min(oversizedBodyBytesRemaining, incoming.length);
      oversizedBodyBytesRemaining -= discardedBytes;
      incoming = incoming.subarray(discardedBytes);
      continue;
    }

    if (discardingOversizedLine) {
      const newlineIndex = incoming.indexOf(0x0a);
      if (newlineIndex === -1) {
        return;
      }
      discardingOversizedLine = false;
      incoming = incoming.subarray(newlineIndex + 1);
      continue;
    }

    if (discardingOversizedHeader) {
      const combined = oversizedHeaderDiscardTail.length > 0
        ? Buffer.concat([oversizedHeaderDiscardTail, incoming])
        : incoming;
      const headerEnd = combined.indexOf(headerSeparator);
      if (headerEnd === -1) {
        oversizedHeaderDiscardTail = Buffer.from(
          combined.subarray(Math.max(0, combined.length - headerSeparator.length + 1)),
        );
        return;
      }
      discardingOversizedHeader = false;
      oversizedHeaderDiscardTail = Buffer.alloc(0);
      incoming = combined.subarray(headerEnd + headerSeparator.length);
      if (oversizedHeaderDeclaredBodyBytes !== null) {
        const discardedBodyBytes = Math.min(
          oversizedHeaderDeclaredBodyBytes,
          incoming.length,
        );
        oversizedBodyBytesRemaining = (
          oversizedHeaderDeclaredBodyBytes - discardedBodyBytes
        );
        oversizedHeaderDeclaredBodyBytes = null;
        incoming = incoming.subarray(discardedBodyBytes);
      }
      continue;
    }

    inputBuffer = Buffer.concat([inputBuffer, incoming]);
    processInputBuffer();
    return;
  }
}

function getEndOfInputParseError() {
  if (
    oversizedBodyBytesRemaining > 0
    || discardingOversizedLine
    || discardingOversizedHeader
  ) {
    return null;
  }

  if (inputBuffer.length === 0 || inputBuffer.toString("utf8").trim() === "") {
    return null;
  }

  const prefix = inputBuffer.subarray(0, 32).toString("ascii");
  if (/^Content-Length:/i.test(prefix)) {
    const headerEnd = inputBuffer.indexOf(headerSeparator);
    if (headerEnd === -1) {
      return {
        framing: "header",
        message: "Parse error: incomplete Content-Length header at end of input.",
      };
    }

    const header = inputBuffer.subarray(0, headerEnd).toString("ascii");
    const parsedHeader = parseContentLengthHeader(header);
    if (parsedHeader.length !== undefined) {
      const expectedBytes = parsedHeader.length;
      const receivedBytes = inputBuffer.length - headerEnd - headerSeparator.length;
      if (receivedBytes < expectedBytes) {
        return {
          framing: "header",
          message: (
            "Parse error: incomplete Content-Length body at end of input: "
            + `expected ${expectedBytes} bytes, received ${receivedBytes}.`
          ),
        };
      }
    }
  }

  return {
    framing: "line",
    message: "Parse error: incomplete newline-delimited JSON at end of input.",
  };
}

function maybeFinalizeEndOfInput() {
  if (
    !inputEnded
    || inputEndFinalized
    || inputPausedForResponseBackpressure
    || pendingResponseMessages >= maxPendingResponseMessages
  ) {
    return;
  }

  processInputBuffer();
  if (
    inputPausedForResponseBackpressure
    || pendingResponseMessages >= maxPendingResponseMessages
  ) {
    return;
  }

  inputEndFinalized = true;
  const parseError = getEndOfInputParseError();
  if (parseError) {
    void Promise.allSettled([...dispatchLanes.values()].map(lane => lane.pending)).then(async () => {
      await writeMessage(
        makeError(null, -32700, parseError.message),
        parseError.framing,
      );
    }).catch(() => {});
  }
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.error(usage());
  process.exit(0);
}

// Protocol discovery reports component readiness without awaiting recovery.
function publishRuntimeReadiness(status) {
  if (typeof process.send !== "function" || process.connected === false) return;
  try {
    process.send({
      protocol: "writer-workbench/runtime-readiness/v1",
      kind: "status",
      status,
    }, () => {});
  } catch {}
}

const runtimeComponents = createRuntimeReadiness([
  ["journal", ()=>traceSpan("journal.readiness",initializeDevJournalRuntime)],
  ["checkpoint", ()=>traceSpan("checkpoint.readiness",initializeDevCheckpointRuntime)],
  ["transaction", ()=>traceSpan("transaction.readiness",initializeDevTransactionRuntime)],
  ["trpg", initializeTRPGGMBridge],
], publishRuntimeReadiness, { dependencies: { transaction: ["checkpoint"] } });

if(process.argv.includes('--pi-worker')){
 const {runPiDurableWorker}=await import('./pi-durable-worker.mjs');
 let detachInspection = () => {};
 try {
  await runPiDurableWorker({controller:piProductionController,ready:async()=>{
   void runtimeComponents.start();
   await runtimeComponents.ensure("journal");
   detachInspection = attachPiInspector(process, (view,selector) => view === 'route'
     ? piProductionController.status() : view === 'operation'
       ? piProductionController.inspectStatus(selector) : dev_workspace_journal_status());
  }});
 } finally {
  detachInspection();
 }
 process.disconnect?.();
 process.exit(0);
}else{
process.stdin.on("data", (chunk) => {
  acceptInputChunk(chunk);
});
process.stdin.on("end", () => {
  inputEnded = true;
  maybeFinalizeEndOfInput();
});
}
