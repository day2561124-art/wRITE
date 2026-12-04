const operationId = /^dev_operation_[a-f0-9]{32}$/u;
const checkpointId = /^dev_checkpoint_[a-f0-9]{32}$/u;
const workspaceId = /^dev_workspace_[a-f0-9]{24}$/u;
const workstreamId = /^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u;
const eventId = /^dev_journal_event_[a-f0-9]{32}$/u;
const sha = /^[a-f0-9]{64}$/u;
const head = /^[a-f0-9]{40}$/u;
const terminalStages = new Set(["operation_completed", "operation_failed", "operation_recovered"]);
const tool = "dev_workspace_create_checkpoint";

// Consume verified server Journal events only. Neither exception text nor
// a caller-provided receipt proves absence of a checkpoint publication.
// Future producer must emit this marker only after a typed lock timeout
// before entering the maintenance callback, with no checkpoint publication.
// Legacy ambiguous terminals intentionally remain unrecognized.
export function checkpointPrepublicationNoEffect(events, parentOperationId) {
  if (!Array.isArray(events) || !operationId.test(parentOperationId ?? "")) return null;
  const parents = events.filter(e => e?.operation_id === parentOperationId);
  if (parents.length !== 1) return null;
  const p = parents[0];
  if (p.stage !== "operation_started" || p.operation_type !== "mcp_mutation" || p.tool_name !== tool ||
      !workspaceId.test(p.workspace_id ?? "") || !workstreamId.test(p.workstream_id ?? "") ||
      !eventId.test(p.journal_event_id ?? "") || !Number.isSafeInteger(p.sequence)) return null;
  const children = events.filter(e => e?.parent_operation_id === parentOperationId);
  if (children.length !== 2) return null;
  const [start] = children.filter(e => e.stage === "operation_started");
  const [done] = children.filter(e => terminalStages.has(e.stage));
  if (!start || !done || done.stage !== "operation_failed" ||
      !operationId.test(start.operation_id ?? "") || start.operation_id === parentOperationId ||
      start.operation_id !== done.operation_id ||
      events.filter(e => e?.operation_id === start.operation_id).length !== 2 ||
      events.some(e => e?.parent_operation_id === start.operation_id)) return null;
  for (const e of [start, done]) {
    if (e.operation_type !== "checkpoint_create" || e.tool_name !== tool ||
        e.workspace_id !== p.workspace_id || e.workstream_id !== p.workstream_id ||
        !eventId.test(e.journal_event_id ?? "") || !Number.isSafeInteger(e.sequence)) return null;
  }
  if (!(p.sequence < start.sequence && start.sequence < done.sequence) ||
      new Set([p.journal_event_id,start.journal_event_id,done.journal_event_id]).size !== 3) return null;
  const a = start.result, b = done.result;
  if (!checkpointId.test(a?.checkpoint_id ?? "") || !head.test(a?.git_head ?? "") ||
      !sha.test(a?.workspace_snapshot_id ?? "") || b?.checkpoint_id !== a.checkpoint_id ||
      b.checkpoint_visible !== false || b.outcome !== "failed_no_effect" ||
      b.reconciliation_required !== false || b.error_code !== "CHECKPOINT_STORE_BUSY" ||
      b.failure_phase !== "before_maintenance_callback" || b.maintenance_callback_entered !== false) return null;
  if (!Array.isArray(done.links) || done.links.some(l => l?.relation === "produced")) return null;
  return Object.freeze({ parent_operation_id:parentOperationId, child_operation_id:start.operation_id,
    child_terminal_event_id:done.journal_event_id, checkpoint_id:a.checkpoint_id,
    workspace_id:p.workspace_id, workstream_id:p.workstream_id,
    outcome:"failed_no_effect", reconciliation_required:false, automatic_replay_allowed:false });
}

// Run inside the Journal's beforeAppend transaction, using its fresh verified
// snapshot. Bind the decision to the exact child terminal, not a boolean cached
// before the append lock was obtained. On mismatch the caller must classify
// the parent as ambiguous (or reject); it must never retry the mutation.
export function assertCheckpointPrepublicationWitness(events, parentOperationId, expectedWitness) {
  const current = checkpointPrepublicationNoEffect(events, parentOperationId);
  if (!current || !expectedWitness ||
      Object.keys(expectedWitness).length !== Object.keys(current).length ||
      Object.keys(current).some(key => !Object.hasOwn(expectedWitness,key) || current[key] !== expectedWitness[key])) {
    throw Object.assign(new Error("CHECKPOINT_PREPUBLICATION_EVIDENCE_CHANGED"),
      {code:"CHECKPOINT_PREPUBLICATION_EVIDENCE_CHANGED"});
  }
  return current;
}
