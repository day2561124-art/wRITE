import { createExecutionIntent, hashExecutionInput, classifyExecutionFailure } from "./pi-execution-contract.mjs";
import { createMcpCapabilityAdapter } from "./pi-mcp-adapter.mjs";
import { createProjectDevelopmentWriteTools } from "./mcp-development-write-tools.mjs";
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
  requestTimeoutMs=120000,longRequestTimeoutMs=requestTimeoutMs,queryTimeoutMs=30000,validateCapabilityExpectation,
  projectBinding,projectRouter,authentication,projectTransport,projectJournal,projectMutationHost}={}) {
  if(!Number.isSafeInteger(requestTimeoutMs)||requestTimeoutMs<1||requestTimeoutMs>1800000
    ||!Number.isSafeInteger(longRequestTimeoutMs)||longRequestTimeoutMs<requestTimeoutMs||longRequestTimeoutMs>8*60*60*1000
    ||!Number.isSafeInteger(queryTimeoutMs)||queryTimeoutMs<1||queryTimeoutMs>300000
    ||(reconnect!==undefined&&typeof reconnect!=="function"))reliableFailure("INVALID_TRANSPORT_BINDING");
  const project=projectBinding===undefined?undefined:Object.freeze({...projectBinding});
  // Host composition only. Reuse the authenticated router and an explicitly
  // project-bound transport; never fall back to the legacy MCP endpoint.
  if(project) {
    if(!/^nexa_project_[a-f0-9]{32}$/u.test(project.project_id??"")
      ||project.effect_authorized!==false||typeof projectRouter?.resolve!=="function"
      ||authentication?.ok!==true||authentication.local!==false
      ||typeof authentication.principal!=="string"||!authentication.principal.trim()
      ||projectTransport?.project_id!==project.project_id
      ||projectTransport.repository_id!==project.repository_id
      ||projectTransport.project_revision!==project.project_revision
      ||typeof projectTransport.callTool!=="function"
      ||(projectJournal!==undefined&&(projectJournal?.project_id!==project.project_id
        ||projectJournal.repository_id!==project.repository_id||projectJournal.project_revision!==project.project_revision
        ||typeof projectJournal.queryOperation!=="function"))
      ||callTool!==undefined||queryOperation!==undefined||resolveWorkspace!==undefined
      ||verifyScope!==undefined||verifyBootstrapOrigin!==undefined||reconnect!==undefined)
      reliableFailure("INVALID_PROJECT_TRANSPORT_BINDING");
  } else if(projectRouter!==undefined||authentication!==undefined||projectTransport!==undefined||projectJournal!==undefined
      ||typeof callTool!=="function"||typeof queryOperation!=="function"||typeof resolveWorkspace!=="function")
    reliableFailure("HOST_ADAPTER_UNBOUND");
  const fileEffects=new Set(["filesystem.write","filesystem.patch","workspace.create_checkpoint","verification.focused"]);
  const graph=projectMutationHost?.graph;
  const physicalJournal=graph?.services?.journal;
  const samePath=(a,b)=>typeof a==="string"&&typeof b==="string"&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
  if(projectMutationHost!==undefined&&(!project||!projectJournal
    ||graph?.project_id!==project.project_id||graph.repository_id!==project.repository_id
    ||graph.project_revision!==project.project_revision
    ||!samePath(physicalJournal?.storageRoot,projectJournal.storageRoot)
    ||!samePath(graph.layout?.journal_root,projectJournal.storageRoot)
    ||typeof physicalJournal?.executeReconciled!=="function"
    ||typeof projectMutationHost.withMutationFence!=="function"))
    reliableFailure("INVALID_PROJECT_MUTATION_HOST");
  // A trusted host must hold a lifecycle fence across admission, effect,
  // and receipt publication, mutually exclusive with retirement. No default
  // fence or permission grant is supplied by this adapter.
  const withMutationFence=projectMutationHost?.withMutationFence.bind(projectMutationHost);
  const executeReconciled=physicalJournal?.executeReconciled.bind(physicalJournal);
  const principal=project?authentication.principal:undefined;
  const send=project?projectTransport.callTool.bind(projectTransport):callTool;
  const resolveProject=project?projectRouter.resolve.bind(projectRouter):undefined;
  const queryProject=projectJournal?.queryOperation.bind(projectJournal);
  const identity=["project_id","repository_id","project_revision","workspace_revision","workspace_id","workstream_id"];
  const planner=createMcpCapabilityAdapter({projectBinding:project});
  function describe(source,stepId,options={}) {
    const intent=createExecutionIntent(source,project),step=planner.describe(intent,stepId,options);
    return {...step,request_fingerprint_sha256:hashExecutionInput({tool_name:step.tool,arguments:step.arguments})};
  }
  async function guard(intent,step,{reconciliation=false}={}) {
    const context=step.execution_context??intent.context;
    const action=intent.requested_actions.find(a=>a.step_id===step.step_id);
    if(typeof validateCapabilityExpectation==="function") {
      const result=await validateCapabilityExpectation({capability_name:action.capability,
        ...(action.expected_capability_version!==undefined?{expected_capability_version:action.expected_capability_version,expected_schema_hash:action.expected_schema_hash}:{})});
      if(result?.ok!==true && !(result?.code==="CAPABILITY_EXPECTATION_REQUIRED" && action.expected_schema_hash===undefined && action.expected_capability_version===undefined)) reliableFailure(result?.code??"CAPABILITY_STATUS_UNCERTAIN");
    } else if(action.expected_schema_hash!==undefined || action.expected_capability_version!==undefined) reliableFailure("CAPABILITY_STATUS_UNCERTAIN");
    if(intent.permissions[step.permission]!==true)reliableFailure("PERMISSION_DENIED");
    if(project) {
      // B3 prepares mutation plans but admits only observations. B4/C must
      // wire the durable lifecycle/operation fence before any physical effect.
      if(step.effect&&!reconciliation&&(!withMutationFence||!fileEffects.has(step.capability)))reliableFailure("PROJECT_DISPATCH_NOT_READY");
      const resolved=await timedRequest(()=>resolveProject({
        principal,project_id:context.project_id,repository_id:context.repository_id,
        workspace_id:context.workspace_id,expected_project_revision:context.project_revision,
        expected_workspace_revision:context.workspace_revision
      },{mutation:step.effect&&!reconciliation}),queryTimeoutMs);
      if(!resolved||identity.some(k=>resolved[k]!==context[k])
        ||resolved.healthy!==true||resolved.workspace_type!=="isolated_worktree"
        ||resolved.lifecycle_state!=="active"||resolved.state_namespace!==project.project_id
        ||resolved.effect_authorized!==false
        ||(step.effect&&!reconciliation&&(resolved.mutation_allowed!==true||resolved.workstream_state!=="active"||!samePath(resolved.root,project.root))))reliableFailure("PERMISSION_DENIED");
      return;
    }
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
  // A host lease brackets the callback. Only the callback can supply the
  // effect receipt. A dropped, detached or repeated callback is not a lease.
  async function fencedEffect(request,dispatch) {
    let active=true,entered=false,completed=false,invalid=false,pending,response;
    function check(){
      if(!active||invalid)reliableFailure("PERMISSION_DENIED");
    }
    try {
      const invoke=async assertFence=>{
        if(entered||!active||typeof assertFence!=="function"){
          invalid=true;reliableFailure("PERMISSION_DENIED");
        }
        entered=true;
        pending=dispatch(async()=>{
          check();
          const valid=await assertFence();
          check();
          return valid===true;
        },check);
        response=await pending;
        check();
        completed=true;
        return structuredClone(response);
      };
      await withMutationFence(request,assertFence=>{
        const result=invoke(assertFence);
        // A faulty host may detach the callback. Preserve the rejection for
        // an awaiting host and observe it even when the host has gone away.
        result.catch(()=>{});
        return result;
      });
      if(!completed||invalid)reliableFailure("PERMISSION_DENIED");
      return response;
    }finally{
      active=false;
      if(pending&&!completed)await pending.catch(()=>{});
    }
  }
  function verifiedProjectStatus(evidence,context){
    const valid=value=>value?.execution_ok===true&&value.exit_code===0&&value.signal===null
      &&value.timed_out===false&&value.raw_truncated===false&&value.stderr_truncated===false
      &&!value.truncated&&!value.stdout_truncated
      &&identity.every(k=>value.workspace_context?.[k]===context[k]);
    if(!evidence||typeof evidence!=="object")return false;
    if(!("content" in evidence||"structuredContent" in evidence))return valid(evidence);
    if(["execution_ok","exit_code","signal","timed_out","raw_truncated","workspace_context",
      "stderr_truncated","stdout_truncated","truncated"].some(k=>k in evidence)&&!valid(evidence))return false;
    if("structuredContent" in evidence&&!valid(evidence.structuredContent))return false;
    if("content" in evidence){
      if(!Array.isArray(evidence.content)||!evidence.content.length)return false;
      for(const item of evidence.content){
        try{if(item?.type!=="text"||!valid(JSON.parse(item.text)))return false;}
        catch{return false;}
      }
    }
    return true;
  }
  function verifiedProjectTest(record,step,passed=true){
    const r=record?.original_result,suite=step.arguments.suite;
    if(!passed&&r?.verification_aborted==="GRANT_LOST")
      return record.terminal===true&&record.reconciliation_state==="completed"&&record.automatic_replay_allowed===false
        &&record.tool_name==="dev_run_tests"&&record.workspace_id===project.workspace_id
        &&record.workstream_id===project.workstream_id&&r.suite===suite&&suite===project.profile
        &&r.passed===false&&r.cleanup_pending===false&&r.workspace_writes===false
        &&(r.launch_prevented===true?r.job_terminated===undefined:r.launch_prevented===false&&r.job_terminated===true)
        &&r.parent_operation_id===record.operation_id&&/^dev_operation_[a-f0-9]{32}$/u.test(r.test_operation_id??"")
        &&[r.test_started_event_hash,r.test_terminal_event_hash,r.input_manifest_sha256,r.parent_terminal_hash]
          .every(x=>typeof x==="string"&&/^[a-f0-9]{64}$/u.test(x));
    return record?.terminal===true&&record.reconciliation_state==="completed"
      &&record.tool_name==="dev_run_tests"&&record.workspace_id===project.workspace_id
      &&record.workstream_id===project.workstream_id&&r?.suite===suite&&suite===project.profile
      &&r.verification_route==="fixed_appcontainer"&&r.passed===passed
      &&typeof r.execution_ok==="boolean"&&typeof r.timed_out==="boolean"
      &&(r.execution_ok?(Number.isSafeInteger(r.exit_code)&&!r.timed_out):r.exit_code===null)
      &&typeof r.stdout_truncated==="boolean"&&typeof r.stderr_truncated==="boolean"
      &&typeof r.post_snapshot_verified==="boolean"
      &&(r.execution_ok&&r.exit_code===0&&r.post_snapshot_verified&&!r.stdout_truncated&&!r.stderr_truncated)===passed
      &&r.verification_manifest_gate_result===(passed?"passed":"failed")
      &&/^[a-f0-9]{40}$/u.test(r.head??"")&&/^dev_operation_[a-f0-9]{32}$/u.test(r.test_operation_id??"")
      &&[r.workspace_snapshot_id,r.verification_manifest_sha256,r.input_manifest_sha256,
        r.test_started_event_hash,r.test_terminal_event_hash].every(x=>typeof x==="string"&&/^[a-f0-9]{64}$/u.test(x));
  }
  async function runVerification(lookup,step,authorize){
    const {context}=lookup,suite=step.arguments.suite,service=projectMutationHost.verification;
    if(step.tool!=="dev_run_tests"||step.arguments.workspace_id!==context.workspace_id
      ||suite!==project.profile||!["mcp_multi_project_core","mcp_multi_project_git"].includes(suite)
      ||typeof service?.run!=="function"||service.ready(project,suite)!==true)
      reliableFailure("PROJECT_DISPATCH_NOT_READY");
    const {createProjectFileTransactions,createTransactionId}=await import("./file-transactions.mjs");
    const {buildDevelopmentVerificationManifest}=await import("./mcp-verification-manifest.mjs");
    const {createHash}=await import("node:crypto");
    const tx=createProjectFileTransactions({graph,workspaceRoot:project.root});
    const {git,transaction}=graph.services;
    const check=async()=>{
      await authorize();
      if(await transaction.assertCaptureFence(context)!==true)reliableFailure("PERMISSION_DENIED");
      return true;
    };
    await authorize();
    const handle=await tx.acquireProjectLock(createTransactionId());
    let failure;
    try{
      return await tx.runWithProjectLock(handle,async()=>{
        await check();
        const before=await git.captureSnapshot(context);
        if(before.head!==project.current_head)reliableFailure("VALIDATION_FAILURE");
        const {workspace_id,workstream_id}=context;
        const identity={suite,head:before.head,workspace_snapshot_id:before.workspace_snapshot_id};
        await check();
        return service.run(project,suite,check,launch=>executeReconciled({...lookup,resolve_workspace_scope:async()=>{
          await check();return {workspace_id,workstream_id};
        }},async()=>{
          await check();
          const op=await physicalJournal.begin({operation_type:"test_evidence",tool_name:"dev_run_tests",
            workspace_id,workstream_id,result:identity},context);
          let output;
          try{output=await launch();}
          catch(error){
            // An unverified termination or cleanup must remain isolated.
            try{
              await physicalJournal.fail(op.operation_id,{result:{...identity,outcome:"ambiguous_effect",
                passed:false,reconciliation_required:true}},context);
            }catch(close){throw new AggregateError([error,close],"VERIFICATION_CLEANUP_UNKNOWN",{cause:error});}
            throw error;
          }
          if(output.launch_prevented===true){
            await physicalJournal.complete(op.operation_id,{result:{...identity,verification_aborted:"GRANT_LOST",
              passed:false,launch_prevented:true,cleanup_pending:false,workspace_writes:false,
              input_manifest_sha256:output.input_manifest_sha256}},context);
            return {content:[{type:"text",text:"{}"}],isError:false};
          }
          let postVerified=false;
          try{
            await check();
            if(output.post_input_verified===true&&output.suite===suite){
              const after=await git.captureSnapshot(context).catch(()=>null);
              postVerified=after?.head===before.head&&after.workspace_snapshot_id===before.workspace_snapshot_id;
            }
            await check();
          }catch(error){
            if(error.code!=="PERMISSION_DENIED"||output.job_terminated!==true||output.cleanup_pending!==false
              ||output.workspace_writes!==false||output.suite!==suite)throw error;
            // Separate host authority can only record a failed, cleaned job.
            // No further workspace read or process launch is permitted.
            await physicalJournal.complete(op.operation_id,{result:{...identity,verification_aborted:"GRANT_LOST",
              passed:false,job_terminated:true,cleanup_pending:false,workspace_writes:false,
              input_manifest_sha256:output.input_manifest_sha256}},context);
            return {content:[{type:"text",text:"{}"}],isError:false};
          }
          const manifest=buildDevelopmentVerificationManifest({workspaceSnapshot:before,workspaceContext:context,
            suiteResult:{...output,post_snapshot_verified:postVerified},operationId:op.operation_id,
            completedAt:new Date().toISOString(),verificationRoute:"fixed_appcontainer"});
          const result={...identity,...manifest.isolation_evidence,verification_route:"fixed_appcontainer",
            verification_manifest_sha256:createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
            verification_manifest_gate_result:manifest.gate_result,passed:manifest.passed,execution_ok:output.execution_ok,
            exit_code:output.exit_code,timed_out:output.timed_out,duration_ms:output.duration_ms,
            stdout_truncated:output.stdout_truncated,stderr_truncated:output.stderr_truncated};
          // The project append guards recheck grants for each physical
          // terminal while the transaction lease remains held.
          await physicalJournal.complete(op.operation_id,{result},context);
          // The effect is publication of test evidence. Only the physical
          // child proof below can satisfy the verification gate.
          return {content:[{type:"text",text:JSON.stringify({test_operation_id:op.operation_id})}],isError:false};
        }));
      });
    }catch(error){failure=error;throw error;}
    finally{
      try{await tx.releaseProjectLock(handle);}
      catch(error){
        if(failure)throw new AggregateError([failure,error],"VERIFICATION_AND_RELEASE_FAILED",{cause:failure});
        throw error;
      }
    }
  }
  function checkpointReceipt(value){
    return /^dev_checkpoint_[a-f0-9]{32}$/u.test(value?.checkpoint_id??"")
      &&/^dev_operation_[a-f0-9]{32}$/u.test(value?.provenance_operation_id??"")
      &&[value.manifest_identity,value.checkpoint_content_id,value.workspace_snapshot_id]
        .every(id=>typeof id==="string"&&/^[a-f0-9]{64}$/u.test(id));
  }
  async function createCheckpoint(context,step,action,authorize){
    const {createProjectFileTransactions,createTransactionId}=await import("./file-transactions.mjs");
    const tx=createProjectFileTransactions({graph,workspaceRoot:project.root});
    if(step.tool!=="dev_workspace_create_checkpoint"||step.arguments.workspace_id!==context.workspace_id
      ||typeof graph.services.checkpoint?.create!=="function")reliableFailure("PROJECT_DISPATCH_NOT_READY");
    await authorize();
    const handle=await tx.acquireProjectLock(createTransactionId());
    let failure;
    try{
      return await tx.runWithProjectLock(handle,async()=>{
        return graph.services.checkpoint.create(context,action.input,authorize,{
          reconciliation_key:step.idempotency_key,request_fingerprint_sha256:step.request_fingerprint_sha256});
      });
    }catch(error){failure=error;throw error;}
    finally{
      try{await tx.releaseProjectLock(handle);}
      catch(error){
        if(failure)throw new AggregateError([failure,error],"CHECKPOINT_AND_RELEASE_FAILED",{cause:failure});
        throw error;
      }
    }
  }
  async function sendProjectEffect(intent,step,action,authorizeDispatch) {
    const context=step.execution_context;
    const lookup={context,tool_name:step.tool,reconciliation_key:step.idempotency_key,
      request_fingerprint_sha256:step.request_fingerprint_sha256};
    const fenceRequest=reliableJson({...lookup,principal,action});
    return fencedEffect(fenceRequest,async (assertFence,check)=>{
      if(typeof assertFence!=="function")reliableFailure("PERMISSION_DENIED");
      async function authorize() {
        if(await assertFence()!==true)reliableFailure("PERMISSION_DENIED");
        await guard(intent,step);
        if(await authorizeDispatch()!==true)reliableFailure("PERMISSION_DENIED");
        check();
        return true;
      }
      await authorize();
      // Use only the already bound physical journal and existing file handlers.
      // Admission is deduplicated by the existing same-key journal mechanism.
      const checkpoint=step.capability==="workspace.create_checkpoint";
      const verification=step.capability==="verification.focused";
      const tools=checkpoint||verification?null:createProjectDevelopmentWriteTools({graph,projectBinding:project,projectRouter,
        authentication:{ok:true,local:false,principal},
        authorizeDispatch:async request=>{
          if(request.tool!==step.tool||hashExecutionInput({tool_name:request.tool,arguments:request.input})!==step.request_fingerprint_sha256
            ||identity.some(k=>request.context[k]!==context[k]))reliableFailure("CORRUPT_STATE");
          return authorize();
        }});
      const handler=tools?.[step.tool];
      if(!checkpoint&&!verification&&typeof handler!=="function")reliableFailure("PROJECT_DISPATCH_NOT_READY");
      const before=await queryProject(lookup);
      if(before.reconciliation_state!=="not_admitted")return {...before,reconciled:true};
      if(checkpoint&&(typeof graph.services.checkpoint?.create!=="function"
        ||typeof graph.services.checkpoint.assertCreateReady!=="function"
        ||await graph.services.checkpoint.assertCreateReady(context)!==true))
        reliableFailure("PROJECT_DISPATCH_NOT_READY");
      await authorize();
      const result=verification?await runVerification(lookup,step,authorize)
        :checkpoint?await createCheckpoint(context,step,action,authorize):await executeReconciled({...lookup,resolve_workspace_scope:async()=>{
        await authorize();return {workspace_id:context.workspace_id,workstream_id:context.workstream_id};
      }},async()=>{
        await authorize();
        const value=await handler(step.arguments);
        return {content:[{type:"text",text:JSON.stringify(value)}],isError:false};
      });
      const observed=await queryProject(lookup);
      if(observed.operation_id!==result.operation?.operation_id)reliableFailure("CORRUPT_STATE");
      if(result.reconciled||verification)return {...observed,reconciled:true};
      if(observed.reconciliation_state!=="completed"||observed.terminal!==true)
        reliableFailure("VALIDATION_FAILURE");
      return result.value;
    });
  }
  async function execute(source,stepId,options={}) {
    const intent=createExecutionIntent(source,project),step=describe(intent,stepId,options);
    // The existing durable dispatch callback is mandatory in project mode.
    if(project&&typeof options.authorizeDispatch!=="function")reliableFailure("PERMISSION_DENIED");
    await guard(intent,step);
    // The transport deadline starts at dispatch, after durable authorization.
    // A slow Journal read must not leave a timed-out callback that sends later.
    await options.authorizeDispatch?.();
    if(project) {
      await guard(intent,step);
      await options.authorizeDispatch();
    }
    const action=intent.requested_actions.find(x=>x.step_id===stepId);
    // Local fenced effects must settle before the engine can publish a new
    // state or attempt reconciliation. Promise.race cannot cancel a physical
    // filesystem effect, so retain the fence until the local callback settles.
    const evidence=reliableJson(project&&step.effect
      ?await sendProjectEffect(intent,step,action,options.authorizeDispatch)
      :await timedRequest(()=>{
      return send({name:step.tool,arguments:step.arguments,
        ...(step.effect?{_meta:{reconciliation_key:step.idempotency_key}}:{})},
        {authorizeDispatch:options.authorizeDispatch,action,...(project?{projectContext:step.execution_context}:{})});
    },['dev_run_tests','dev_workspace_validate_integration'].includes(step.tool)?longRequestTimeoutMs:requestTimeoutMs));
    const facts=observations(evidence);
    const deduped=facts.find(x=>x?.reconciled===true);
    if(deduped&&(deduped.reconciliation_key!==step.idempotency_key
      ||deduped.request_fingerprint_sha256!==step.request_fingerprint_sha256))reliableFailure("CORRUPT_STATE");
    const r=receiptOf(action,deduped??evidence,deduped?"reconciled_facts":"tool_response");
    const failed=(project&&step.capability==="verification.focused"&&!verifiedProjectTest(deduped,step))
      ||(project&&step.capability==="workspace.create_checkpoint"
      &&!(deduped?checkpointReceipt(deduped.original_result):facts.some(x=>checkpointReceipt(x)
        &&x.workspace_id===intent.context.workspace_id&&x.workstream_id===intent.context.workstream_id)))
      ||(project&&step.capability==="git.status"&&!verifiedProjectStatus(evidence,step.execution_context))
      ||facts.some(x=>x?.isError===true||x?.ok===false||x?.execution_ok===false||x?.passed===false);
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
    if(project&&!queryProject)reliableFailure("PROJECT_DISPATCH_NOT_READY");
    const intent=createExecutionIntent(source,project),step=describe(intent,stepId,options);
    if(!step.effect)reliableFailure("INVALID_RECONCILIATION");
    // Lookup is read-only; no mutation guards or patch generation are performed here.
    const params={reconciliation_key:step.idempotency_key,request_fingerprint_sha256:step.request_fingerprint_sha256};
    if(project)await guard(intent,step,{reconciliation:true});
    const response=reliableJson(await timedRequest(()=>project
      ?queryProject({...params,context:step.execution_context,tool_name:step.tool})
      :queryOperation(params),queryTimeoutMs));
    if(project)await guard(intent,step,{reconciliation:true});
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
    if(project&&step.capability==="verification.focused"&&raw.reconciliation_state==="no_effect"
      &&raw.request_fingerprint_sha256===params.request_fingerprint_sha256
      &&/^dev_operation_[a-f0-9]{32}$/u.test(raw.operation_id)&&raw.terminal===true
      &&raw.automatic_replay_allowed===false&&raw.outcome==="operation_failed"&&raw.tool_name==="dev_run_tests"
      &&raw.workspace_id===project.workspace_id&&raw.workstream_id===project.workstream_id){
      const r=raw.original_result;
      if(r?.outcome==="failed_no_effect"&&r.parent_operation_id===raw.operation_id
        &&r.verification_aborted==="GRANT_LOST"&&r.suite===step.arguments.suite&&r.suite===project.profile
        &&r.passed===false&&r.launch_prevented===true&&r.cleanup_pending===false&&r.workspace_writes===false
        &&r.reconciliation_required===false&&r.test_operation_id===undefined&&r.job_terminated===undefined
        &&[r.parent_started_hash,r.parent_terminal_hash,r.input_manifest_sha256]
          .every(x=>typeof x==="string"&&/^[a-f0-9]{64}$/u.test(x)))
        return {verdict:"verification_failed",
          receipt:receiptOf(intent.requested_actions.find(x=>x.step_id===stepId),raw,"reconciled_facts")};
    }
    if(raw.reconciliation_state==="completed"&&raw.request_fingerprint_sha256===params.request_fingerprint_sha256
      &&/^dev_operation_[a-f0-9]{32}$/u.test(raw.operation_id)) {
      const action = intent.requested_actions.find(x => x.step_id === stepId);
      const receipt = receiptOf(action, raw, "reconciled_facts");
      if (observedRecoveryFailure(action, receipt)) return { verdict: "recoverable_failure", receipt };
      if(project&&step.capability==="verification.focused"&&verifiedProjectTest(raw,step,false))
        return {verdict:"verification_failed",receipt};
      if(project&&step.capability==="verification.focused"&&!verifiedProjectTest(raw,step))
        return {verdict:"unknown",code:"VALIDATION_EVIDENCE_REQUIRED",receipt};
      if(project&&step.capability==="workspace.create_checkpoint"&&!checkpointReceipt(raw.original_result))
        return {verdict:"unknown",code:"VALIDATION_EVIDENCE_REQUIRED",receipt};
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
