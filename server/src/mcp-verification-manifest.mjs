import { classifyVerificationFailure } from "./mcp-verification-failure-classifier.mjs";

// VA-6: exact-candidate verification evidence. This is a trace of actual
// execution, not a new authority or an alternative to Journal provenance.
export const VERIFICATION_MANIFEST_VERSION = "verification-manifest-v1";
const shaPattern = /^[a-f0-9]{40}$/u;

function exactSha(value, field) {
  if (typeof value !== "string" || !shaPattern.test(value)) {
    throw new Error(`Invalid exact commit for ${field}.`);
  }
  return value;
}

export function buildIntegrationVerificationManifest({
  candidate, plan, suiteResults, diagnosticRetries = [], diffCheck, postTestWorktreeClean, completedAt,
} = {}) {
  const commit = exactSha(candidate?.integration_commit, "integration_commit");
  const sourceHead = exactSha(candidate?.source_head, "source_head");
  const targetHead = exactSha(candidate?.target_head, "target_head");
  if (
    !plan || !Array.isArray(plan.required_suites) || plan.required_suites.length === 0
    || !Array.isArray(plan.changed_paths) || !Array.isArray(suiteResults)
  ) throw new Error("Exact change plan and actual suite results are required.");
  const expected = [...new Set(plan.required_suites)];
  if (expected.length !== plan.required_suites.length) throw new Error("Duplicate required suites.");
  const results = suiteResults.map((result) => ({
    suite: String(result.suite ?? ""),
    operation_id: typeof result.operation_id === "string" ? result.operation_id : null,
    workspace_snapshot_id: typeof result.workspace_snapshot_id === "string"
      ? result.workspace_snapshot_id : null,
    head: typeof result.head === "string" ? result.head : null,
    execution_ok: result.execution_ok === true,
    passed: result.passed === true,
    timed_out: result.timed_out === true,
    exit_code: Number.isInteger(result.exit_code) ? result.exit_code : null,
    duration_ms: Number.isFinite(result.duration_ms) && result.duration_ms >= 0 ? result.duration_ms : null,
  }));
  if (!Array.isArray(diagnosticRetries) || diagnosticRetries.length > 1) {
    throw new Error("Controlled diagnostic evidence must be a bounded array.");
  }
  if (diagnosticRetries.length > 0 && !suiteResults.some((result) =>
    result?.passed !== true || result?.execution_ok !== true || result?.timed_out === true)) {
    throw new Error("Controlled diagnostic retry requires an original failed suite.");
  }
  const retainedDiagnostics = diagnosticRetries.map((item) => {
    const original = results.find((result) => result.suite === item?.suite
      && result.operation_id === item?.original_operation_id
      && (result.passed !== true || result.execution_ok !== true || result.timed_out));
    if (!item || item.changes_gate_result !== false
        || item.original_gate_result !== "failed" || item.exact_commit !== commit
        || !original
        || !["executed", "skipped"].includes(item.status)
        || item.attempts_executed !== (item.status === "executed" ? 1 : 0)
        || (item.status === "skipped" && item.outcome !== "inconclusive")
        || (item.status === "executed" && item.verified_same_suite_snapshot_commit === true
          && (item.diagnostic_operation_id === item.original_operation_id
            || item.original_workspace_snapshot_id !== original.workspace_snapshot_id
            || item.diagnostic_workspace_snapshot_id !== original.workspace_snapshot_id
            || original.head !== commit))) {
      throw new Error("Controlled diagnostic receipt does not bind the original failed exact candidate.");
    }
    return { ...item };
  });
  const observed = results.map((result) => result.suite);
  const missingRequiredSuites = expected.filter((suite) => !observed.includes(suite));
  const duplicateResults = observed.length !== new Set(observed).size;
  // Injected legacy runners may lack Journal identity; production evidence must bind HEAD.
  const suiteHeadMismatches = results
    .filter((result) => result.operation_id !== null && result.head !== commit)
    .map((result) => ({ suite: result.suite, expected_head: commit, actual_head: result.head }));
  const passed = missingRequiredSuites.length === 0
    && suiteHeadMismatches.length === 0
    && !duplicateResults && results.length > 0
    && results.every((result) => result.execution_ok && result.passed && !result.timed_out)
    && diffCheck?.passed === true && postTestWorktreeClean === true;
  const legacySuites = ["mcp", "mcp_tunnel"];
  const skipped = legacySuites
    .filter((suite) => !observed.includes(suite) && !expected.includes(suite))
    .map((suite) => ({
      suite,
      reason: plan.focused === true ? "RISK_ROUTED_NOT_REQUIRED" : "NOT_IN_REQUIRED_PLAN",
    }));
  const totalDuration = results.every((result) => result.duration_ms !== null)
    ? results.reduce((sum, result) => sum + result.duration_ms, 0) : null;
  const timestamp = typeof completedAt === "string" && Number.isFinite(Date.parse(completedAt))
    ? completedAt : null;
  return Object.freeze({
    schema_version: VERIFICATION_MANIFEST_VERSION,
    gate: "integration",
    commit,
    source_head: sourceHead,
    target_head: targetHead,
    integration_candidate_id: candidate.integration_candidate_id,
    workspace: candidate.workspace_id,
    workstream: candidate.workstream_id,
    changed_files: [...plan.changed_paths],
    risk_class: plan.risk_class ?? "unknown_escalated",
    affected_components: plan.risk_class === "unknown_escalated" ? [] : [plan.risk_class],
    focused: plan.focused === true,
    fallback_reason: plan.fallback_reason ?? null,
    // The runner reports suite-level evidence, not individual test-file results.
    tests_selected: expected,
    test_selection_granularity: "suite",
    tests_skipped: skipped,
    skip_reason: skipped.length ? skipped[0].reason : null,
    suite_results: results,
    diagnostic_retries: retainedDiagnostics,
    diagnostic_attempt_count: retainedDiagnostics.filter((item) => item.status === "executed").length,
    missing_required_suites: missingRequiredSuites,
    suite_head_mismatches: suiteHeadMismatches,
    passed,
    failed: !passed && (suiteHeadMismatches.length > 0
      || results.some((result) => !result.passed || !result.execution_ok)),
    timed_out: results.some((result) => result.timed_out),
    duration_ms: totalDuration,
    required_gate: "exact_candidate_integration",
    gate_result: passed ? "passed" : "failed",
    failure_classification: classifyVerificationFailure({
      gatePassed: passed,
      suiteResults,
      diffCheckPassed: diffCheck?.passed === true,
      postTestWorktreeClean,
    }),
    certification_required: expected.includes("all"),
    reliability_required: expected.includes("mcp_reliability"),
    diff_check_passed: diffCheck?.passed === true,
    post_test_worktree_clean: postTestWorktreeClean === true,
    completed_at: timestamp,
  });
}

const workspaceSnapshotPattern = /^[a-f0-9]{64}$/u;

// A development receipt is bound to an immutable working-tree snapshot, not
// an exact candidate commit. Never substitute HEAD for a validated tree.
export function buildDevelopmentVerificationManifest({
  workspaceSnapshot, workspaceContext, suiteResult, operationId, completedAt, verificationRoute,
} = {}) {
  const snapshotId = workspaceSnapshot?.workspace_snapshot_id;
  if (typeof snapshotId !== "string" || !workspaceSnapshotPattern.test(snapshotId)) {
    throw new Error("Exact workspace snapshot identity is required.");
  }
  const head = exactSha(workspaceSnapshot.head, "workspace_head");
  if (!Array.isArray(workspaceSnapshot.manifest)
      || workspaceSnapshot.changed_artifact_count !== workspaceSnapshot.manifest.length) {
    throw new Error("Complete workspace snapshot manifest is required.");
  }
  if (!workspaceContext?.workspace_id || typeof suiteResult?.suite !== "string"
      || !suiteResult.suite || typeof operationId !== "string" || !operationId) {
    throw new Error("Workspace, test suite and Journal operation identity are required.");
  }
  const changedFiles = workspaceSnapshot.manifest.map((item) => {
    if (typeof item?.path !== "string" || !item.path) {
      throw new Error("Workspace snapshot contains an invalid changed path.");
    }
    return item.path;
  });
  const result = {
    suite: suiteResult.suite,
    operation_id: operationId,
    execution_ok: suiteResult.execution_ok === true,
    passed: suiteResult.passed === true,
    timed_out: suiteResult.timed_out === true,
    exit_code: Number.isInteger(suiteResult.exit_code) ? suiteResult.exit_code : null,
    duration_ms: Number.isFinite(suiteResult.duration_ms) && suiteResult.duration_ms >= 0
      ? suiteResult.duration_ms : null,
  };
  // Only the server-selected isolated route requires this additional evidence.
  // Never infer sandbox success from the process exit code alone.
  if (verificationRoute !== undefined && verificationRoute !== "fixed_appcontainer") {
    throw new Error("Unknown development verification route.");
  }
  const isolated = verificationRoute === "fixed_appcontainer";
  const jfixCore = result.suite === "mcp_jfix_core";
  const jfixGit = result.suite === "mcp_jfix_git";
  const multiCore = result.suite === "mcp_multi_project_core" || jfixCore;
  const multiGit = result.suite === "mcp_multi_project_git" || jfixGit;
  const multi = multiCore || multiGit;
  const runnerMode = jfixCore ? "fixed-jfix-core" : jfixGit ? "fixed-jfix-git" : multiGit ? "fixed-multi-project-git" : "fixed-multi-project-core";
  const isolationEvidence = isolated ? {
    route: verificationRoute,
    isolation_mode: suiteResult.isolation_mode === "appcontainer" ? "appcontainer" : null,
    execution_mode: suiteResult.execution_mode === "fixed_node" ? "fixed_node" :
      multiGit && suiteResult.execution_mode === "fixed_node_git" ? "fixed_node_git" : null,
    ...(multi ? {
      runner_mode: suiteResult.runner_mode === runnerMode ? suiteResult.runner_mode : null,
      toolchain: suiteResult.toolchain === (multiGit ? "node+reviewed_git" : "node") ? suiteResult.toolchain : null,
      ...(multiGit ? {
        git_toolchain_manifest_sha256: workspaceSnapshotPattern.test(suiteResult.git_toolchain_manifest_sha256 ?? "") ? suiteResult.git_toolchain_manifest_sha256 : null,
        approved_git_toolchain_manifest_sha256: workspaceSnapshotPattern.test(suiteResult.approved_git_toolchain_manifest_sha256 ?? "") ? suiteResult.approved_git_toolchain_manifest_sha256 : null,
      } : {}),
    } : {}),
    input_manifest_sha256: workspaceSnapshotPattern.test(suiteResult.input_manifest_sha256 ?? "")
      ? suiteResult.input_manifest_sha256 : null,
    input_file_count: Number.isSafeInteger(suiteResult.input_file_count) ? suiteResult.input_file_count : null,
    job_terminated: suiteResult.job_terminated === true,
    cleanup_pending: suiteResult.cleanup_pending === false ? false : null,
    workspace_writes: suiteResult.workspace_writes === false ? false : null,
    post_snapshot_verified: suiteResult.post_snapshot_verified === true,
  } : null;
  // Keep legacy manifest's dependency closure unchanged. The release runner
  // independently verifies exact input paths and toolchain against the profile.
  const fixedFileCount = result.suite === "mcp_hermetic_core" ? 5 : result.suite === "mcp_hermetic_manifest" ? 3 : jfixCore ? 7 : jfixGit ? 54 : multiCore ? 64 : multiGit ? 57 : null;
  const isolationPassed = (!isolated && !multi) || (isolated && fixedFileCount !== null
    && isolationEvidence.isolation_mode === "appcontainer" && isolationEvidence.execution_mode === (multiGit ? "fixed_node_git" : "fixed_node")
    && (!multi || (isolationEvidence.runner_mode === runnerMode
      && isolationEvidence.toolchain === (multiGit ? "node+reviewed_git" : "node")))
    && (!multiGit || (isolationEvidence.git_toolchain_manifest_sha256 !== null &&
      isolationEvidence.git_toolchain_manifest_sha256 === isolationEvidence.approved_git_toolchain_manifest_sha256))
    && (!multiCore || (suiteResult.git_toolchain_manifest_sha256 === undefined && suiteResult.approved_git_toolchain_manifest_sha256 === undefined))
    && isolationEvidence.input_manifest_sha256 !== null && isolationEvidence.input_file_count === fixedFileCount
    && isolationEvidence.job_terminated && isolationEvidence.cleanup_pending === false
    && isolationEvidence.workspace_writes === false && isolationEvidence.post_snapshot_verified);
  const passed = result.execution_ok && result.passed && !result.timed_out
    && result.exit_code === 0 && isolationPassed;
  const timestamp = typeof completedAt === "string" && Number.isFinite(Date.parse(completedAt))
    ? completedAt : null;
  return Object.freeze({
    schema_version: VERIFICATION_MANIFEST_VERSION,
    gate: "development",
    evidence_identity: "workspace_snapshot",
    commit: null,
    head,
    workspace_snapshot_id: snapshotId,
    workspace: workspaceContext.workspace_id,
    workstream: workspaceContext.workstream_id ?? null,
    changed_files: [...new Set(changedFiles)].sort(),
    changed_artifact_count: workspaceSnapshot.changed_artifact_count,
    risk_class: "not_evaluated_standalone",
    affected_components: [],
    focused: suiteResult.suite === "affected",
    fallback_reason: null,
    tests_selected: [result.suite],
    test_selection_granularity: "suite",
    tests_skipped: [],
    skip_reason: null,
    suite_results: [result],
    ...(isolated ? { isolation_evidence: Object.freeze(isolationEvidence) } : {}),
    passed,
    failed: !passed,
    timed_out: result.timed_out,
    duration_ms: result.duration_ms,
    required_gate: "standalone_development",
    gate_result: passed ? "passed" : "failed",
    failure_classification: classifyVerificationFailure({
      gatePassed: passed,
      suiteResults: [suiteResult],
    }),
    certification_required: false,
    reliability_required: result.suite === "mcp_reliability",
    completed_at: timestamp,
  });
}
