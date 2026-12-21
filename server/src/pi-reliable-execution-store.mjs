import { hostname } from "node:os";
import { capabilityDefinition, createExecutionIntent } from "./pi-execution-contract.mjs";
import { createPiProjectExecutionBinding } from "./pi-project-execution-binding.mjs";
import { appendDevExecutionProjection, readDevExecutionProjections, recoverDevExecutionPublication, transitionDevExecutionProjection } from "./mcp-development-journal-tools.mjs";
import { validatePiExecutionHistory } from "./pi-execution-state-store.mjs";
import { reliableFailure, reliableJson, stableJson, initialReliableState, validateRetryPolicy,
  makeReliableProjection, reduceReliableProjection } from "./pi-reliable-execution-state.mjs";

export function localOwnerAlive(owner) {
  if(owner.hostname!==hostname())return null;
  try {process.kill(owner.pid,0);return true;} catch(e) {return e.code==="ESRCH"?false:e.code==="EPERM"?true:null;}
}
function contextCheck(record,context) {
  if(stableJson(context)!==stableJson(record.intent.context))reliableFailure("WORKSPACE_CONTEXT_MISMATCH");
}
function freeze(value) {
  if(value&&typeof value==="object"){Object.values(value).forEach(freeze);Object.freeze(value);}
  return value;
}
// The same capability registry determines both planning and durable read eligibility.
function readOnlyIntent(intent) {
  return intent.requested_actions.every(action=>{
    const d=capabilityDefinition(action.capability);
    return !d.effect&&["workspace","provenance"].includes(d.scope);
  });
}
function projectScopedIntent(intent) {
  return intent.requested_actions.every(action=>{
    const d=capabilityDefinition(action.capability);
    return d.effect ? ["filesystem.write","filesystem.patch","workspace.create_checkpoint","verification.focused"].includes(action.capability)
      : ["workspace","provenance"].includes(d.scope);
  });
}
function output(event,events,projectRead=false,projectMutation=false) {
  const record=event.execution_projection;
  if(record.schema_version!==2)reliableFailure("LEGACY_OPERATION_NOT_MIGRATED");
  const executionEnabled=(record.intent.context.project_id==="writer_workbench"||(projectRead&&(readOnlyIntent(record.intent)||(projectMutation&&projectScopedIntent(record.intent)))))&&!record.runtime.isolation;
  const receipts=events.filter(e=>e.execution_projection.state.operation_id===record.state.operation_id)
    .map(e=>e.execution_projection.command?.receipt).filter(Boolean);
  return freeze(JSON.parse(JSON.stringify({...record,receipts,journal_receipt:{
    operation_id:event.operation_id,event_id:event.journal_event_id,sequence:event.sequence,event_hash:event.event_hash},
    result:{schema_version:2,phase:"C",mode:"explicit_reliable",operation_id:record.state.operation_id,
      intent_id:record.intent.intent_id,revision:record.revision,status:record.state.status,
      completed:record.state.completed_steps,remaining:record.state.pending_steps,verification:record.state.verification_state,
      checkpoint:record.state.checkpoint,resume_point:record.state.resume_point,decision_required:record.state.status==="DECISION_REQUIRED",
      retry_at:record.runtime.retry_at,persistence_enabled:true,execution_enabled:executionEnabled,resume_dispatch_enabled:executionEnabled,
      ...(record.runtime.isolation?{dispatch_paused:true,pause_reason:"OPERATION_ISOLATED"}:!executionEnabled?{dispatch_paused:true,pause_reason:"PROJECT_DISPATCH_NOT_READY"}:{}),
      ...(record.intent.bootstrap?{execution_context:record.runtime.lifecycle_binding}:{}),
      engineering_review_required:true,production_default_changed:false,model_requests:0,
      decision_owner:"GPT",execution_owner:"Pi",tool_owner:"MCP"}})));
}
// Host-only, opt-in. Reuses the existing journal and append-lock CAS.
export function createPiReliableExecutionStore({journal={
  readExecutionProjections:readDevExecutionProjections,appendExecutionProjection:appendDevExecutionProjection,
  recoverExecutionPublication:recoverDevExecutionPublication,transitionExecutionProjection:transitionDevExecutionProjection},
  clock=()=>new Date().toISOString(),isOwnerAlive=localOwnerAlive,admissionBinding,productionBinding,admissionGuard,
  initialAdmissionHistory,bootstrapPolicyBinding,isolationAuthority,projectBinding,projectRouter,authentication,projectMutationHost,projectStanding,recoverOnReadFailure=projectBinding===undefined}={}) {
  if(typeof journal.readExecutionProjections!=="function"||typeof journal.appendExecutionProjection!=="function"
    ||typeof clock!=="function"||typeof isOwnerAlive!=="function"||typeof recoverOnReadFailure!=="boolean")reliableFailure("INVALID_STATE_STORE_BINDING");
  // The live binding is supplied by the host preparation adapter. Historical
  // projections use the scoped Journal's independent semantic validator.
  // No global default or legacy admission snapshot is accepted here.
  const binding=projectBinding===undefined?undefined:Object.freeze({...projectBinding});
  if(binding&&(!/^nexa_project_[a-f0-9]{32}$/u.test(binding.project_id??"")
    ||binding.project_id!==journal.project_id||binding.repository_id!==journal.repository_id
    ||binding.project_revision!==journal.project_revision||binding.effect_authorized!==false
    ||binding.healthy!==true||binding.workspace_type!=="isolated_worktree"
    ||binding.lifecycle_state!=="active"||binding.state_namespace!==binding.project_id
    ||typeof journal.validateHistory!=="function"||recoverOnReadFailure
    ||initialAdmissionHistory!==undefined||bootstrapPolicyBinding!==undefined
    ||admissionBinding!==undefined||productionBinding!==undefined||isolationAuthority!==undefined))
    reliableFailure("PROJECT_STATE_STORE_BINDING_REQUIRED");
  if(projectBinding!==undefined&&!binding?.project_id)reliableFailure("PROJECT_STATE_STORE_BINDING_REQUIRED");
  if(!binding&&journal.project_id!==undefined)reliableFailure("PROJECT_STATE_STORE_BINDING_REQUIRED");
  // Opt-in host composition, using the same authenticated preparation router
  // as the MCP adapter. No caller permission or new grant is introduced.
  const projectRead=projectRouter!==undefined||authentication!==undefined;
  if(projectRead&&(!binding||typeof projectRouter?.resolve!=="function"
    ||authentication?.ok!==true||authentication.local!==false
    ||typeof authentication.principal!=="string"||!authentication.principal.trim()))
    reliableFailure("PROJECT_STATE_STORE_BINDING_REQUIRED");
  if(projectStanding!==undefined&&(!projectRead||typeof projectStanding?.authorize!=="function"
    ||typeof admissionGuard!=="function"))reliableFailure("PROJECT_STATE_STORE_BINDING_REQUIRED");
  const projectMutation=projectMutationHost!==undefined;
  const graph=projectMutationHost?.graph;
  const samePath=(a,b)=>typeof a==="string"&&typeof b==="string"&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
  if(projectMutation&&(!projectRead||!binding
    ||graph?.project_id!==binding.project_id||graph.repository_id!==binding.repository_id
    ||graph.project_revision!==binding.project_revision
    ||!samePath(graph.layout?.journal_root,journal.storageRoot)
    ||!samePath(graph.services?.journal?.storageRoot,journal.storageRoot)
    ||typeof graph.services?.journal?.executeReconciled!=="function"
    ||typeof projectMutationHost.withMutationFence!=="function"))
    reliableFailure("PROJECT_STATE_STORE_BINDING_REQUIRED");
  const auth=projectRead?Object.freeze({ok:true,local:false,principal:authentication.principal}):undefined;
  const prepare=projectRead?createPiProjectExecutionBinding({router:projectRouter}).prepare:undefined;
  const validateHistory=binding?journal.validateHistory:validatePiExecutionHistory;
  const projectKeys=["project_id","repository_id","project_revision","workspace_revision","workspace_id","workstream_id"];
  function requireLiveContext(context) {
    if(binding&&(!context||projectKeys.some(k=>context[k]!==binding[k])))
      reliableFailure("WORKSPACE_CONTEXT_MISMATCH");
  }
  async function requireLiveRead(intent) {
    if(!projectRead||!(readOnlyIntent(intent)||(projectMutation&&projectScopedIntent(intent))))
      reliableFailure("PROJECT_DISPATCH_NOT_READY");
    // The public preparation adapter never accepts caller-supplied proof.
    // Recheck the stored proof independently, including on owner takeover.
    const {standing_authorization:proof,...unbound}=intent;
    if(proof||projectStanding){
      if(!projectStanding||proof?.principal!==auth.principal)reliableFailure("PERMISSION_DENIED");
      if(await projectStanding.authorize(intent)!==true)reliableFailure("PERMISSION_DENIED");
    }
    const live=await prepare(unbound,{authentication:auth});
    requireLiveContext(live.intent.context);
  }
  const render=(event,events)=>output(event,events,projectRead,projectMutation);
  let preparedAdmission = initialAdmissionHistory;
  async function history() {
    let events;
    try {events=await journal.readExecutionProjections();} catch(e) {
      // Observational readers must not turn a read failure into publication.
      if(!recoverOnReadFailure)throw e;
      if(["JOURNAL_APPEND_BUSY","JOURNAL_LOCK_CONTENDED","JOURNAL_LOCK_RELEASE_FAILED","JOURNAL_SNAPSHOT_UNSTABLE"].includes(e.code))throw e;
      if(typeof journal.recoverExecutionPublication!=="function")reliableFailure("CORRUPT_STATE");
      try {
        await journal.recoverExecutionPublication({validateHistory});
        events=await journal.readExecutionProjections();
      } catch {reliableFailure("CORRUPT_STATE");}
    }
    return {events,latest:validateHistory(events)};
  }
  async function publish(record,revision,verifiedEvents) {
    const event=await journal.appendExecutionProjection(record,{expected_revision:revision,validateHistory,
      ...(revision===0?{admissionGuard,...(binding?{}:{bootstrapPolicyBinding})}:{})});
    if(event.execution_projection?.projection_hash===record.projection_hash)
      return render(event,[...verifiedEvents,event]);
    const fresh=await history();
    return render(fresh.latest.get(event.execution_projection.state.operation_id),fresh.events);
  }
  async function admit(source,{retry_policy={max_attempts:3,base_delay_ms:250,max_delay_ms:5000},...options}={}) {
    const intent=createExecutionIntent(source,binding),policy=validateRetryPolicy(retry_policy);
    requireLiveContext(intent.context);
    if(binding&&(intent.bootstrap||(!projectStanding&&intent.standing_authorization!==undefined)))reliableFailure("PROJECT_ADMISSION_NOT_READY");
    if(projectRead)await requireLiveRead(intent);
    // The host may reuse its verified preparation snapshot for this preflight only.
    // Append still checks the authoritative head and runs the admission guard
    // under the publication lock. Dispatch checks fresh history.
    const prepared = preparedAdmission;
    preparedAdmission = undefined;
    const {latest,events} = prepared ?? await history();
    const created=events.find(e=>e.execution_projection.intent.intent_id===intent.intent_id&&e.execution_projection.revision===1);
    if(created?.execution_projection.command?.production_binding&&typeof admissionGuard!=="function")reliableFailure("PRODUCTION_AUTHORITY_REQUIRED");
    if(created?.execution_projection.command?.canary_binding&&typeof admissionGuard!=="function")
      reliableFailure("CANARY_AUTHORITY_REQUIRED");
    const existing=[...latest.values()].find(e=>e.execution_projection.intent.intent_id===intent.intent_id);
    if(existing?.execution_projection.schema_version===1)reliableFailure("LEGACY_OPERATION_NOT_MIGRATED");
    const state=initialReliableState(intent,{...options,timestamp:clock(),projectBinding:binding});
    return publish(makeReliableProjection({schema_version:2,revision:1,previous_projection_hash:null,
      action_type:"operation_created",intent,state,runtime:{retry_policy:policy,owner:null,active_call:null,retry_at:null,...(intent.bootstrap?{lifecycle_binding:null}:{})},
      command:{type:"operation_created",...(admissionBinding?{canary_binding:admissionBinding}:{}),...(productionBinding?{production_binding:productionBinding}:{})}}),0,events);
  }
  function currentFromHistory(args,h) {
    const event=h.latest.get(args.operation_id);
    if(!event)reliableFailure("UNKNOWN_PI_OPERATION");
    requireLiveContext(args.context);
    contextCheck(event.execution_projection,args.context);
    if(event.execution_projection.schema_version!==2)reliableFailure("LEGACY_OPERATION_NOT_MIGRATED");
    if(args.expected_revision!==undefined&&event.execution_projection.revision!==args.expected_revision)
      reliableFailure("STATE_REVISION_CONFLICT");
    return {event,...h};
  }
  async function current(args) {
    return currentFromHistory(args,await history());
  }
  async function deriveCommand(args,{event,events}) {
    const prior=event.execution_projection;
    if(binding) {
      if(prior.intent.standing_authorization&&!projectStanding)reliableFailure("PROJECT_ADMISSION_NOT_READY");
      const preparation=["owner_acquired","owner_released","phase_changed","decision_requested"];
      const reads=["tool_call_started","tool_call_completed","retry_scheduled","retry_resumed"];
      if(projectRead) {
        const mutations=["reconciliation_started","reconciliation_poll_scheduled",
          "reconciliation_read_retry_scheduled","reconciliation_poll_resumed","reconciliation_completed"];
        const mutationMode=projectMutation&&projectScopedIntent(prior.intent);
        if(![...preparation,...reads,...(mutationMode?mutations:[])].includes(args.command?.type)
          ||(!mutationMode&&prior.runtime.active_call?.mutation===true)
          ||(args.command?.type==="tool_call_completed"&&args.command.receipt?.kind!=="tool_response"
            &&!(mutationMode&&prior.runtime.active_call?.mutation===true&&args.command.receipt?.kind==="reconciled_facts"
              &&args.command.receipt.evidence?.reconciliation_state==="completed")))
          reliableFailure("PROJECT_DISPATCH_NOT_READY");
        // Re-evaluate live scope on every durable transition, including
        // owner takeover and retry. Historical projection validation alone
        // cannot authorize execution under a stale project/workspace revision.
        await requireLiveRead(prior.intent);
      } else if(!preparation.includes(args.command?.type))reliableFailure("PROJECT_DISPATCH_NOT_READY");
    }
    if(args.command.type==="execution_isolated")reliableFailure("ISOLATION_AUTHORITY_REQUIRED");
    if(prior.runtime.isolation)reliableFailure("OPERATION_ISOLATED");
    const created=events.find(e=>e.execution_projection.state.operation_id===prior.state.operation_id&&e.execution_projection.revision===1);
    if(created?.execution_projection.command?.production_binding&&typeof admissionGuard!=="function")reliableFailure("PRODUCTION_AUTHORITY_REQUIRED");
    if(created?.execution_projection.command?.canary_binding&&typeof admissionGuard!=="function")
      reliableFailure("CANARY_AUTHORITY_REQUIRED");
    if(!Number.isSafeInteger(args.expected_revision)||args.expected_revision<1)reliableFailure("STATE_REVISION_REQUIRED");
    if(args.command.type==="owner_acquired"&&prior.runtime.owner) {
      const alive=await isOwnerAlive(prior.runtime.owner);
      if(alive!==false)reliableFailure(alive===true?"OWNER_ACTIVE":"OWNER_LIVENESS_UNCERTAIN");
    }
    return reduceReliableProjection(prior,args.command,clock(),binding);
  }
  async function command(args) {
    // Preserve legacy context, conflict and isolation error precedence for
    // malformed revision requests. deriveCommand still requires a positive
    // exact revision before any publication; only valid revisions use the
    // consolidated transition path.
    if(typeof journal.transitionExecutionProjection!=="function"
      ||!Number.isSafeInteger(args.expected_revision)||args.expected_revision<1) {
      const snapshot=await current(args);
      return publish(await deriveCommand(args,snapshot),snapshot.event.execution_projection.revision,snapshot.events);
    }
    let observedEvents,derivedHash;
    const published=await journal.transitionExecutionProjection(async snapshot=>{
      const next=await deriveCommand(args,currentFromHistory(args,snapshot));
      observedEvents=snapshot.events;derivedHash=next.projection_hash;
      return next;
    },{expected_revision:args.expected_revision,validateHistory,recoverOnReadFailure});
    if(!observedEvents||published.execution_projection?.projection_hash!==derivedHash)reliableFailure("CORRUPT_STATE");
    return render(published,[...observedEvents,published]);
  }
  // Host-only authority: not an intent action, worker command or MCP metadata.
  // The caller must independently authorize revocation and prove quiescence.
  // No outcome is inferred from owner liveness. Publication uses the same CAS.
  async function isolate(args) {
    if(binding)reliableFailure("PROJECT_DISPATCH_NOT_READY");
    if(typeof isolationAuthority!=="function")reliableFailure("ISOLATION_AUTHORITY_REQUIRED");
    if(!args||Object.keys(args).sort().join(",")!=="context,decision_id,expected_owner,expected_projection_hash,expected_revision,operation_id,reason"
      ||!Number.isSafeInteger(args.expected_revision)||args.expected_revision<1)reliableFailure("INVALID_ISOLATION_REQUEST");
    const {event,events}=await current(args),prior=event.execution_projection;
    if(prior.projection_hash!==args.expected_projection_hash)reliableFailure("STATE_PROJECTION_CONFLICT");
    if(stableJson(prior.runtime.owner)!==stableJson(args.expected_owner))reliableFailure("OWNER_CONFLICT");
    const command={type:"execution_isolated",decision_id:args.decision_id,reason:args.reason,
      expected_projection_hash:args.expected_projection_hash,expected_owner:args.expected_owner};
    const next=reduceReliableProjection(prior,command,clock());
    const alive=await isOwnerAlive(prior.runtime.owner);
    if(alive!==false)reliableFailure(alive===true?"OWNER_ACTIVE":"OWNER_LIVENESS_UNCERTAIN");
    if(await isolationAuthority({record:freeze(reliableJson(prior)),request:freeze(reliableJson(args))})!==true)
      reliableFailure("ISOLATION_AUTHORITY_REQUIRED");
    return publish(next,prior.revision,events);
  }
  async function assertDispatchAuthorized(args) {
    if(binding&&!projectRead)reliableFailure("PROJECT_DISPATCH_NOT_READY");
    if(projectRead) {
      const first=(await current(args)).event.execution_projection;
      if(first.runtime.active_call?.mutation===true
        &&(!projectMutation||!projectScopedIntent(first.intent)))reliableFailure("PROJECT_DISPATCH_NOT_READY");
      await requireLiveRead(first.intent);
    }
    // Re-read after the asynchronous router check to preserve the existing
    // owner, revision and projection fence even if state changed meanwhile.
    const {event}=await current(args),record=event.execution_projection;
    if(record.runtime.isolation)reliableFailure("OPERATION_ISOLATED");
    if(!Number.isSafeInteger(args.expected_revision)||args.expected_revision<1)reliableFailure("STATE_REVISION_REQUIRED");
    if(record.projection_hash!==args.expected_projection_hash)reliableFailure("STATE_PROJECTION_CONFLICT");
    if(record.runtime.owner?.worker_id!==args.worker_id)reliableFailure("OWNER_CONFLICT");
    if(!record.runtime.active_call||record.runtime.active_call.call_id!==args.call_id)reliableFailure("STALE_TOOL_RESPONSE");
    if(binding&&record.runtime.active_call.mutation&&record.state.status!==record.runtime.active_call.phase)
      reliableFailure("STALE_TOOL_RESPONSE");
    return true;
  }
  async function assertMutationAuthorized(reconciliation_key) {
    if(binding)reliableFailure("PROJECT_DISPATCH_NOT_READY");
    const {latest}=await history();
    if([...latest.values()].some(({execution_projection:r})=>r.runtime?.isolation
      &&r.intent.requested_actions.some(a=>a.idempotency_key===reconciliation_key)))reliableFailure("OPERATION_ISOLATED");
    return true;
  }
  return Object.freeze({admit,command,isolate,assertDispatchAuthorized,assertMutationAuthorized,isOwnerAlive,readHistory:async()=>freeze((await history()).events),
    inspect:async args=>{const {event,events}=await current(args);return render(event,events);}});
}
