import { createExecutionIntent, hashExecutionInput, classifyExecutionFailure } from "./pi-execution-contract.mjs";
import { createMcpCapabilityAdapter } from "./pi-mcp-adapter.mjs";
import { observedRecoveryFailure, reliableFailure, reliableJson, receiptOf } from "./pi-reliable-execution-state.mjs";
const known=new Set(["TRANSPORT_ERROR","TEMPORARY_UNAVAILABLE","TIMEOUT","PERMISSION_DENIED","CORRUPT_STATE",
  "VALIDATION_FAILURE","TEST_FAILURE","GIT_SEMANTIC_CONFLICT","ARCHITECTURE_CONFLICT","IMPLEMENTATION_FAILURE",
  "CAPABILITY_STATUS_UNCERTAIN","CAPABILITY_EXPECTATION_REQUIRED","CAPABILITY_VERSION_DRIFT","CAPABILITY_SCHEMA_DRIFT",
  "CAPABILITY_UNAVAILABLE","CAPABILITY_NOT_DISPATCHABLE","CAPABILITY_DEPRECATED","UNKNOWN_CAPABILITY","JOURNAL_SCOPE_ISOLATED"]);
export function reliableErrorCode(error) {return known.has(error?.code)?error.code:"UNCLASSIFIED_FAILURE";}
function observations(evidence) {
  const facts=[evidence];
  if(evidence?.structuredContent&&typeof evidence.structuredContent==="object")facts.push(evidence.structuredContent);
  for(const c of evidence?.content??[])if(c.type==="text") {
    try {const value=JSON.parse(c.text);if(value&&typeof value==="object")facts.push(value);} catch {}
  }
  return facts;
}
// Strictly check new dispatch/reconciliation outcomes here, not in historical
// projection replay. Old Journal records must remain byte-for-byte verifiable.
function verifiedCommit(value, reconciled = false) {
  return value?.committed === true && /^[a-f0-9]{40}$/iu.test(value.commit ?? "")
    && (reconciled ? (value.exit_code == null || value.exit_code === 0)
      : (value.execution_ok === true && value.commit_created === true && value.exit_code === 0))
    && value.execution_ok !== false && value.timed_out !== true && value.commit_created !== false;
}
// Candidate preparation must positively identify the exact registered
// candidate, not merely indicate a successful registry mutation.
function verifiedIntegration(capability, value, context, args) {
  if (!value || value.workstream_id !== context.workstream_id
    || value.workspace_id !== context.workspace_id
    || !/^dev_integration_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(value.integration_candidate_id ?? "")
    || !Number.isSafeInteger(value.revision) || value.revision < 1
    || !/^[a-f0-9]{40}$/u.test(value.integration_commit ?? "")) return false;
  if (capability === "git.integration_preflight") {
    return args.workstream_id === value.workstream_id
      && (value.state === "preflight_passed" || (value.state === "integrated" && value.strategy === "already_integrated"));
  }
  if (capability === "git.integration_validate") {
    const report = value.validation_report ?? {
      passed: value.candidate_validation_passed, execution_ok: value.candidate_validation_execution_ok,
      timed_out: value.candidate_validation_timed_out, integration_commit: value.candidate_validation_commit,
    };
    const workspace = value.integration_workspace ?? {
      cleanup_pending: value.candidate_cleanup_pending, state: value.candidate_workspace_state,
    };
    return value.integration_candidate_id === args.integration_candidate_id
      && value.revision > args.expected_revision && value.state === "ready"
      && workspace.cleanup_pending === false && workspace.state === "removed"
      && report.passed === true && report.execution_ok === true && report.timed_out === false
      && report.integration_commit === value.integration_commit;
  }
  return false;
}
const integrationPreparation = capability => ["git.integration_preflight", "git.integration_validate"].includes(capability);
function timedRequest(callback,timeoutMs) {
  let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{
    const error=new Error("TIMEOUT");error.code="TIMEOUT";reject(error);
  },timeoutMs);});
  return Promise.race([Promise.resolve().then(callback),timeout]).finally(()=>clearTimeout(timer));
}
export function createPiReliableMcpAdapter({callTool,queryOperation,resolveWorkspace,verifyScope,reconnect,verifyBootstrapOrigin,
  requestTimeoutMs=120000,longRequestTimeoutMs=requestTimeoutMs,queryTimeoutMs=30000,validateCapabilityExpectation}={}) {
  if(!Number.isSafeInteger(requestTimeoutMs)||requestTimeoutMs<1||requestTimeoutMs>1800000
    ||!Number.isSafeInteger(longRequestTimeoutMs)||longRequestTimeoutMs<requestTimeoutMs||longRequestTimeoutMs>8*60*60*1000
    ||!Number.isSafeInteger(queryTimeoutMs)||queryTimeoutMs<1||queryTimeoutMs>300000
    ||(reconnect!==undefined&&typeof reconnect!=="function"))reliableFailure("INVALID_TRANSPORT_BINDING");
  if(typeof callTool!=="function"||typeof queryOperation!=="function"||typeof resolveWorkspace!=="function")
    reliableFailure("HOST_ADAPTER_UNBOUND");
  const planner=createMcpCapabilityAdapter();
  function describe(source,stepId,options={}) {
    const intent=createExecutionIntent(source),step=planner.describe(intent,stepId,options);
    return {...step,request_fingerprint_sha256:hashExecutionInput({tool_name:step.tool,arguments:step.arguments})};
  }
  async function guard(intent,step) {
    const context=step.execution_context??intent.context;
    const action=intent.requested_actions.find(a=>a.step_id===step.step_id);
    if(typeof validateCapabilityExpectation==="function") {
      const result=await validateCapabilityExpectation({capability_name:action.capability,
        ...(action.expected_capability_version!==undefined?{expected_capability_version:action.expected_capability_version,expected_schema_hash:action.expected_schema_hash}:{})});
      if(result?.ok!==true && !(result?.code==="CAPABILITY_EXPECTATION_REQUIRED" && action.expected_schema_hash===undefined && action.expected_capability_version===undefined)) reliableFailure(result?.code??"CAPABILITY_STATUS_UNCERTAIN");
    } else if(action.expected_schema_hash!==undefined || action.expected_capability_version!==undefined) reliableFailure("CAPABILITY_STATUS_UNCERTAIN");
    if(intent.permissions[step.permission]!==true)reliableFailure("PERMISSION_DENIED");
    if(step.scope==="workspace") {
      const workspace=await timedRequest(()=>resolveWorkspace({workspace_id:context.workspace_id},{mutation:step.effect}),queryTimeoutMs);
      if(!workspace||workspace.workspace_id!==context.workspace_id||workspace.workstream_id!==context.workstream_id)
        reliableFailure("PERMISSION_DENIED");
      if(intent.task_authorization_id!==undefined&&workspace.workstream_state!=="active")
        reliableFailure("PERMISSION_DENIED");
      if(step.effect&&(workspace.workspace_type!=="isolated_worktree"||workspace.state!=="active"))
        reliableFailure("PERMISSION_DENIED");
    } else {
      // Candidate/main/workstream operations require a server-owned scope authority.
      if(typeof verifyScope!=="function"||await timedRequest(()=>verifyScope({context,step}),queryTimeoutMs)!==true)
        reliableFailure("PERMISSION_DENIED");
    }
  }
  async function bootstrapOriginMatches(intent,step,fact) {
    if (!verifyBootstrapOrigin || !intent.bootstrap
      || !["workspace.begin_workstream","workspace.create_isolated"].includes(step.capability)) return true;
    return await timedRequest(()=>verifyBootstrapOrigin({step,fact}),queryTimeoutMs)===true;
  }
  async function execute(source,stepId,options={}) {
    const intent=createExecutionIntent(source),step=describe(intent,stepId,options);
    await guard(intent,step);
    // The transport deadline starts at dispatch, after durable authorization.
    // A slow Journal read must not leave a timed-out callback that sends later.
    await options.authorizeDispatch?.();
    const action=intent.requested_actions.find(x=>x.step_id===stepId);
    const evidence=reliableJson(await timedRequest(()=>{
      return callTool({name:step.tool,arguments:step.arguments,
        ...(step.effect?{_meta:{reconciliation_key:step.idempotency_key}}:{})},
        {authorizeDispatch:options.authorizeDispatch,action});
    },['dev_run_tests','dev_workspace_validate_integration'].includes(step.tool)?longRequestTimeoutMs:requestTimeoutMs));
    const facts=observations(evidence);
    const deduped=facts.find(x=>x?.reconciled===true);
    if(deduped&&(deduped.reconciliation_key!==step.idempotency_key
      ||deduped.request_fingerprint_sha256!==step.request_fingerprint_sha256))reliableFailure("CORRUPT_STATE");
    const r=receiptOf(action,deduped??evidence,deduped?"reconciled_facts":"tool_response");
    const failed=facts.some(x=>x?.isError===true||x?.ok===false||x?.execution_ok===false||x?.passed===false);
    const verification=step.capability.startsWith("verification.");
    const commitFailed = step.capability === "git.commit" && (deduped
      ? !verifiedCommit(deduped.original_result, true)
      : !facts.some(value => verifiedCommit(value)) || facts.some(value =>
        value?.committed === false || value?.commit_created === false
        || (value?.committed === true && value.exit_code != null && value.exit_code !== 0)));
    const integrationFailed = integrationPreparation(step.capability) &&
      !(deduped ? verifiedIntegration(step.capability, deduped.original_result, step.execution_context ?? intent.context, step.arguments)
        : facts.some(value => verifiedIntegration(step.capability, value, step.execution_context ?? intent.context, step.arguments)));
    const bootstrapFailed = !failed && !await bootstrapOriginMatches(intent,step,
      deduped?.original_result ?? facts.find(value=>value?.workstream_id&&value?.workspace_id));
    return {receipt:r,failed:failed||commitFailed||integrationFailed||bootstrapFailed||(deduped&&deduped.reconciliation_state!=="completed")
      ||(verification&&!(deduped?deduped.original_result?.passed===true:facts.some(x=>x?.passed===true))),
      error_code:failed||commitFailed?"TOOL_REPORTED_FAILURE":"VALIDATION_EVIDENCE_REQUIRED"};
  }
  async function reconcile(source,stepId,options={}) {
    const intent=createExecutionIntent(source),step=describe(intent,stepId,options);
    if(!step.effect)reliableFailure("INVALID_RECONCILIATION");
    // Lookup is read-only; no mutation guards or patch generation are performed here.
    const params={reconciliation_key:step.idempotency_key,request_fingerprint_sha256:step.request_fingerprint_sha256};
    const response=reliableJson(await timedRequest(()=>queryOperation(params),queryTimeoutMs));
    const facts=observations(response),raw=facts.find(x=>typeof x?.reconciliation_state==="string");
    if(!raw||response?.isError===true||raw.reconciliation_key!==params.reconciliation_key)
      return {verdict:"unknown",code:"UNSAFE_AMBIGUOUS_MUTATION"};
    const notStarted=raw.reconciliation_state==="not_admitted"&&
      (raw.safe_same_key_retry===true||(raw.safe_to_reinitiate===true&&raw.reinitiate_requires_same_key===true));
    if(raw.request_fingerprint_sha256!==undefined&&raw.request_fingerprint_sha256!==params.request_fingerprint_sha256)
      return {verdict:"unknown",code:"RECONCILIATION_KEY_CONFLICT"};
    if(notStarted) {
      const evidence={...raw,request_fingerprint_sha256:params.request_fingerprint_sha256,safe_same_key_retry:true};
      return {verdict:"not_started",receipt:receiptOf(intent.requested_actions.find(x=>x.step_id===stepId),evidence,"reconciled_facts")};
    }
    if(raw.reconciliation_state==="active"&&raw.request_fingerprint_sha256===params.request_fingerprint_sha256)
      return {verdict:"active",receipt:receiptOf(intent.requested_actions.find(x=>x.step_id===stepId),raw,"reconciled_facts")};
    if(raw.reconciliation_state==="completed"&&raw.request_fingerprint_sha256===params.request_fingerprint_sha256
      &&/^dev_operation_[a-f0-9]{32}$/u.test(raw.operation_id)) {
      const action = intent.requested_actions.find(x => x.step_id === stepId);
      const receipt = receiptOf(action, raw, "reconciled_facts");
      if (observedRecoveryFailure(action, receipt)) return { verdict: "recoverable_failure", receipt };
      if(step.capability === "git.commit" && !verifiedCommit(raw.original_result, true))
        return {verdict:"unknown",code:"VALIDATION_EVIDENCE_REQUIRED",receipt};
      if(integrationPreparation(step.capability) && !verifiedIntegration(step.capability, raw.original_result, step.execution_context ?? intent.context, step.arguments))
        return {verdict:"unknown",code:"VALIDATION_EVIDENCE_REQUIRED",receipt};
      if(step.capability.startsWith("verification.")&&raw.original_result?.passed!==true)
        return {verdict:"unknown",code:"VALIDATION_EVIDENCE_REQUIRED"};
      if(!await bootstrapOriginMatches(intent,step,raw.original_result))
        return {verdict:"unknown",code:"VALIDATION_EVIDENCE_REQUIRED",receipt};
      return {verdict:"completed",receipt};
    }
    if (step.capability === "workspace.powershell_isolated" && raw.reconciliation_state === "no_effect"
      && raw.request_fingerprint_sha256 === params.request_fingerprint_sha256 && /^dev_operation_[a-f0-9]{32}$/u.test(raw.operation_id)) {
      const action = intent.requested_actions.find(x => x.step_id === stepId);
      const receipt = receiptOf(action, raw, "reconciled_facts");
      if (observedRecoveryFailure(action, receipt)) return { verdict: "recoverable_failure", receipt };
    }
    if(raw.reconciliation_state==='no_effect'&&raw.safe_to_reinitiate===true&&raw.reinitiate_requires_new_key===true
      &&raw.terminal===true&&raw.original_result?.outcome==='no_effect_observed'&&raw.original_result?.reconciliation_required===false
      &&/^dev_operation_[a-f0-9]{32}$/.test(raw.operation_id??'')&&/^dev_journal_event_[a-f0-9]{32}$/.test(raw.resolution_event_id??''))
      return {verdict:'unknown',code:'NEW_IDEMPOTENCY_KEY_REQUIRED',receipt:receiptOf(intent.requested_actions.find(x=>x.step_id===stepId),raw,'reconciled_facts')};
    return {verdict:"unknown",code:raw.reinitiate_requires_new_key===true?"NEW_IDEMPOTENCY_KEY_REQUIRED":"UNSAFE_AMBIGUOUS_MUTATION"};
  }
  return Object.freeze({describe,execute,reconcile,classify:classifyExecutionFailure,
    reconnect:reconnect?()=>timedRequest(reconnect,queryTimeoutMs):null});
}
