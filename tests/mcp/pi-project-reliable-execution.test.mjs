import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {mkdtemp, mkdir, realpath, rm, readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {createDevOperationJournalService} from "../../server/src/mcp-development-journal-tools.mjs";
import {createNexaProjectServiceFactory} from "../../server/src/nexa-project-service-factory.mjs";
import {createPiProjectExecutionJournal} from "../../server/src/pi-project-execution-journal.mjs";
import {createPiExecutionHistoryValidator, validatePiExecutionHistory} from "../../server/src/pi-execution-state-store.mjs";
import {createPiReliableExecutionStore} from "../../server/src/pi-reliable-execution-store.mjs";
import {REQUIRED_DECISION_BOUNDARIES, hashExecutionInput} from "../../server/src/pi-execution-contract.mjs";
import {createPiReliableExecutionEngine} from "../../server/src/pi-reliable-execution-engine.mjs";
import {createPiReliableMcpAdapter} from "../../server/src/pi-mcp-reliable-adapter.mjs";
import {reduceReliableProjection,receiptOf} from "../../server/src/pi-reliable-execution-state.mjs";

const error=code=>({code});
const owner={worker_id:"pi_worker_"+"a".repeat(32),pid:process.pid,hostname:"test-worker"};
function source(context) {
  return {schema_version:1,intent_id:"shared-intent-id",goal:"Persist project preparation",
    context, constraints:["No dispatch"], requested_actions:[{step_id:"read",capability:"filesystem.read",
      input:{path:"package.json"},depends_on:[]}],mutation_plan:[],
    verification:{focused:[],affected:[],full:[]},completion_conditions:["Review durable preparation"],
    permissions:{read:true,workspace_create:false,write:false,tests:false,commit:false,integrate:false,push:false},
    decision_boundaries:[...REQUIRED_DECISION_BOUNDARIES]};
}
function binding(graph, suffix) {
  return {project_id:graph.project_id,repository_id:graph.repository_id,project_revision:graph.project_revision,
    workspace_revision:1,workspace_id:"dev_workspace_"+suffix.repeat(24),
    workstream_id:"dev_workstream_20261208-120000_"+suffix.repeat(12),
    healthy:true,workspace_type:"isolated_worktree",lifecycle_state:"active",
    state_namespace:graph.project_id,effect_authorized:false};
}
function contextOf(b) {
  return Object.fromEntries(["project_id","repository_id","project_revision","workspace_revision",
    "workspace_id","workstream_id"].map(k=>[k,b[k]]));
}
function reopen(graph, b) {
  const raw=createDevOperationJournalService({storageRoot:graph.layout.journal_root,
    resolutionEvidenceRoot:graph.repository_root,backgroundRecovery:false});
  const scoped=createPiProjectExecutionJournal({graph:{...graph,services:{...graph.services,journal:raw}},
    validateHistory:createPiExecutionHistoryValidator({projectScope:graph,minimumCacheEvents:1})});
  return {journal:scoped,store:createPiReliableExecutionStore({journal:scoped,projectBinding:b}),raw};
}
async function fixture(t,observeAppend=()=>{}) {
  const root=await realpath(await mkdtemp(path.join(tmpdir(),"pi-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const stateRoot=path.join(root,"state"),worktreeRoot=path.join(root,"worktrees");
  await mkdir(stateRoot);await mkdir(worktreeRoot);
  async function project(c) {
    const repo=path.join(root,"repo-"+c);await mkdir(repo);
    const id="nexa_project_"+c.repeat(32);
    return {project_id:id,repository_id:"nexa_repository_"+c.repeat(32),revision:1,registry_revision:1,
      root:repo,state:"active",state_namespace:id,remote:"https://github.com/example/repo-"+c+".git",
      branch:"main",profile:"node"};
  }
  const factory=createNexaProjectServiceFactory({stateRoot,worktreeRoot,async buildGraph(spec){
    await mkdir(spec.layout.state_root,{recursive:true});
    const journal=createDevOperationJournalService({storageRoot:spec.layout.journal_root,
      resolutionEvidenceRoot:spec.binding.repository_root,backgroundRecovery:false,
      projectAppendGuard:event=>{observeAppend(event);return contextOf(binding(spec.binding,event.workspace_id.at(-1)));}});
    return {binding:spec.binding,layout:spec.layout,policy:spec.policy,
      services:{journal,workstream:{async resolveExecutionContext(){}},checkpoint:{},transaction:{},git:{}}};
  }});
  const [pa,pb]=await Promise.all([project("a"),project("b")]);
  const [ga,gb]=await Promise.all([factory.getProjectServices(pa),factory.getProjectServices(pb)]);
  const ba=binding(ga,"a"),bb=binding(gb,"b"),ca=contextOf(ba),cb=contextOf(bb);
  const create=(graph,b)=> {
    const journal=createPiProjectExecutionJournal({graph,validateHistory:createPiExecutionHistoryValidator({projectScope:graph,minimumCacheEvents:1})});
    return {journal,store:createPiReliableExecutionStore({journal,projectBinding:b})};
  };
  return {ga,gb,ba,bb,ca,cb,a:create(ga,ba),b:create(gb,bb)};
}
const args=r=>({operation_id:r.state.operation_id,context:r.intent.context,expected_revision:r.revision});
const phase=(store,r,status)=>store.command({...args(r),command:{type:"phase_changed",worker_id:owner.worker_id,status}});
const acquire=(store,r)=>store.command({...args(r),command:{type:"owner_acquired",owner,replaced_worker_id:null}});

test("real project journals persist separate same-ID intents and survive reopening",async t=>{
  const f=await fixture(t);
  const [a,b]=await Promise.all([f.a.store.admit(source(f.ca)),f.b.store.admit(source(f.cb))]);
  assert.notEqual(a.state.operation_id,b.state.operation_id);
  assert.equal(a.state.project_id,f.ca.project_id);
  assert.equal(b.state.repository_id,f.cb.repository_id);
  assert.equal(a.result.execution_enabled,false);
  assert.equal(a.result.resume_dispatch_enabled,false);
  const fresh=reopen(f.ga,f.ba);
  const restored=await fresh.store.inspect(args(a));
  assert.deepEqual(restored.state,a.state);
  assert.equal((await fresh.store.admit(source(f.ca))).state.operation_id,a.state.operation_id);
  await assert.rejects(fresh.store.inspect(args(b)),error("UNKNOWN_PI_OPERATION"));
  assert.equal((await f.b.store.readHistory()).length,1);
});
test("durable preparation preserves context and CAS across fresh instances",async t=>{
  const f=await fixture(t);
  let r=await f.a.store.admit(source(f.ca));
  r=await acquire(f.a.store,r);
  const fresh=reopen(f.ga,f.ba);
  const old=r;r=await phase(fresh.store,r,"ADMITTED");
  await assert.rejects(phase(f.a.store,old,"ADMITTED"),error("STATE_REVISION_CONFLICT"));
  r=await phase(fresh.store,r,"PREPARING");
  r=await phase(fresh.store,r,"EXECUTING");
  for(const [k,v] of Object.entries(f.ca))assert.equal(r.state[k],v);
  assert.deepEqual((await reopen(f.ga,f.ba).store.inspect(args(r))).state,r.state);
  await assert.rejects(fresh.store.command({...args(r),command:{type:"tool_call_started",worker_id:owner.worker_id,
    call_id:"pi_call_"+"a".repeat(32),step_id:"read"}}),error("PROJECT_DISPATCH_NOT_READY"));
  await assert.rejects(fresh.store.assertDispatchAuthorized(args(r)),error("PROJECT_DISPATCH_NOT_READY"));
  await assert.rejects(fresh.store.assertMutationAuthorized("any-key"),error("PROJECT_DISPATCH_NOT_READY"));
});
test("wrong project, workspace, revisions and legacy defaults fail closed",async t=>{
  const f=await fixture(t);
  const r=await f.a.store.admit(source(f.ca));
  for(const patch of [{workspace_revision:2},{repository_id:f.cb.repository_id},{project_id:f.cb.project_id}]){
    await assert.rejects(f.a.store.admit(source({...f.ca,...patch})));
    await assert.rejects(f.a.store.inspect({...args(r),context:{...f.ca,...patch}}),error("WORKSPACE_CONTEXT_MISMATCH"));
  }
  assert.throws(()=>createPiReliableExecutionStore({projectBinding:f.ba}),error("PROJECT_STATE_STORE_BINDING_REQUIRED"));
  assert.throws(()=>createPiReliableExecutionStore({journal:f.a.journal}),error("PROJECT_STATE_STORE_BINDING_REQUIRED"));
  assert.throws(()=>createPiReliableExecutionStore({journal:f.b.journal,projectBinding:f.ba}),error("PROJECT_STATE_STORE_BINDING_REQUIRED"));
  assert.throws(()=>createPiReliableExecutionStore({journal:f.a.journal,projectBinding:f.ba,recoverOnReadFailure:true}),error("PROJECT_STATE_STORE_BINDING_REQUIRED"));
  const legacy=createPiReliableExecutionStore({journal:f.ga.services.journal});
  await assert.rejects(legacy.admit(source(f.ca)));
  assert.equal((await f.a.store.readHistory()).length,1);
});
test("project semantic validator rejects foreign, future and altered historical projections",async t=>{
  const f=await fixture(t);
  await f.a.store.admit(source(f.ca));await f.b.store.admit(source(f.cb));
  const a=await f.a.store.readHistory(),b=await f.b.store.readHistory();
  const validate=createPiExecutionHistoryValidator({projectScope:f.ga,minimumCacheEvents:1});
  assert.equal(validate(a).size,1);
  assert.throws(()=>validate([...a,...b]),error("CORRUPT_STATE"));
  assert.throws(()=>validatePiExecutionHistory(a),error("CORRUPT_STATE"));
  const oldGraph={...f.ga,project_revision:2};
  assert.equal(createPiExecutionHistoryValidator({projectScope:oldGraph})(a).size,1);
  const future=structuredClone(a);
  future[0].execution_projection.intent.context.project_revision=2;
  assert.throws(()=>validate(future),error("CORRUPT_STATE"));
  const corrupt=structuredClone(a);
  corrupt[0].execution_projection.state.workspace_revision++;
  assert.throws(()=>validate(corrupt),error("CORRUPT_STATE"));
});

function liveExecution(f,{latest=()=>f.ba,callTool,isOwnerAlive=async()=>false}={}) {
  const authentication={ok:true,local:false,principal:"project-recovery-test"};
  const projectRouter={async resolve(){return latest();}};
  const projectTransport={project_id:f.ba.project_id,repository_id:f.ba.repository_id,
    project_revision:f.ba.project_revision,callTool};
  const {journal}=reopen(f.ga,f.ba);
  const store=createPiReliableExecutionStore({journal,projectBinding:f.ba,projectRouter,authentication,isOwnerAlive});
  const adapter=createPiReliableMcpAdapter({projectBinding:f.ba,projectRouter,authentication,projectTransport});
  return {store,engine:options=>createPiReliableExecutionEngine({store,adapter,
    retryPolicy:{max_attempts:3,base_delay_ms:5,max_delay_ms:10},...options})};
}
test("project read runs through the existing durable engine and resumes from stored receipts",async t=>{
  const f=await fixture(t);let calls=0;
  const callTool=async(request,options)=>{
    calls++;assert.equal(request.arguments.workspace_id,f.ba.workspace_id);
    assert.deepEqual(options.projectContext,f.ca);return {ok:true,value:"scoped"};
  };
  const first=liveExecution(f,{callTool});
  const result=await first.engine().execute(source(f.ca));
  assert.equal(result.state.status,"COMPLETED");assert.equal(result.result.execution_enabled,true);
  assert.equal(result.receipts.length,1);assert.equal(calls,1);
  const fresh=liveExecution(f,{callTool});
  const restored=await fresh.engine().execute(source(f.ca));
  assert.equal(restored.projection_hash,result.projection_hash);assert.equal(calls,1);
});
test("interrupted project read retains claim and retries through a fresh journal instance",async t=>{
  const f=await fixture(t);let calls=0,claim;
  const callTool=async()=>{calls++;return {ok:true};};
  const first=liveExecution(f,{callTool});
  await assert.rejects(first.engine({executionHook:async(stage,record)=>{
    if(stage==="after_claim"){claim=record;throw new Error("fixture interrupted after claim");}
  }}).execute(source(f.ca)),/fixture interrupted/);
  assert.equal(calls,0);
  assert.ok((await first.store.inspect(args(claim))).runtime.active_call);
  const fresh=liveExecution(f,{callTool});
  const result=await fresh.engine().execute(source(f.ca));
  assert.equal(result.state.status,"COMPLETED");assert.equal(calls,1);
  assert.equal(result.state.tool_calls.length,2);assert.equal(result.state.retry_count,1);
});
test("stale live scope cannot resume or dispatch a durable project claim",async t=>{
  const f=await fixture(t);let calls=0,claim;
  const callTool=async()=>{calls++;return {ok:true};};
  const first=liveExecution(f,{callTool});
  await assert.rejects(first.engine({executionHook:async(stage,record)=>{
    if(stage==="after_claim"){claim=record;throw new Error("fixture interruption");}
  }}).execute(source(f.ca)),/fixture interruption/);
  const stale=liveExecution(f,{callTool,latest:()=>({...f.ba,workspace_revision:2})});
  await assert.rejects(stale.engine().execute(source(f.ca)));
  await assert.rejects(stale.store.assertDispatchAuthorized({...args(claim),
    expected_projection_hash:claim.projection_hash,worker_id:claim.runtime.owner.worker_id,
    call_id:claim.runtime.active_call.call_id}));
  assert.equal(calls,0);
  assert.equal((await stale.store.inspect(args(claim))).projection_hash,claim.projection_hash);
});
test("read execution mode does not admit mutation or activate legacy/global transport",async t=>{
  const f=await fixture(t);let calls=0;
  const live=liveExecution(f,{callTool:async()=>{calls++;return {ok:true};}});
  const i=source(f.ca),a={step_id:"write",capability:"filesystem.write",input:{path:"fixture.txt",content:"fixture"},depends_on:[],idempotency_key:"project-fixture-write"};
  i.requested_actions=[a];i.permissions.write=true;i.mutation_plan=[{step_id:a.step_id,target:a.input.path,
    expected_change:"Fixture write",input_sha256:hashExecutionInput(a.input)}];
  await assert.rejects(live.engine().execute(i),error("PROJECT_DISPATCH_NOT_READY"));
  assert.equal((await live.store.readHistory()).length,0);assert.equal(calls,0);
  assert.throws(()=>createPiReliableExecutionStore({journal:f.a.journal,projectBinding:f.ba,projectRouter:{resolve:async()=>f.ba}}),error("PROJECT_STATE_STORE_BINDING_REQUIRED"));
});

test("project reconciliation reads only its physical journal and matches the original tool and workspace",async t=>{
  const f=await fixture(t);
  const authentication={ok:true,local:false,principal:"project-reconciliation-test"};
  let latest=f.ba,calls=0;
  const projectRouter={async resolve(){return latest;}};
  const transport={project_id:f.ba.project_id,repository_id:f.ba.repository_id,
    project_revision:f.ba.project_revision,async callTool(){calls++;throw new Error("unexpected dispatch");}};
  const config={projectBinding:f.ba,authentication,projectRouter,projectTransport:transport};
  const adapter=createPiReliableMcpAdapter({...config,projectJournal:f.a.journal});
  const i=source(f.ca),action={step_id:"write",capability:"filesystem.write",
    input:{path:"fixture.txt",content:"fixture"},depends_on:[],idempotency_key:"project-reconcile-key"};
  i.requested_actions=[action];i.permissions.write=true;i.mutation_plan=[{step_id:action.step_id,target:action.input.path,
    expected_change:"Fixture write",input_sha256:hashExecutionInput(action.input)}];
  // Preparation/lookup remains read-only even for an effect intent.
  const step=adapter.describe(i,"write");
  const query={context:f.ca,reconciliation_key:action.idempotency_key,
    request_fingerprint_sha256:step.request_fingerprint_sha256,tool_name:step.tool};
  const absent=await adapter.reconcile(i,"write");
  assert.equal(absent.verdict,"not_started");
  assert.equal(absent.receipt.evidence.safe_same_key_retry,true);
  assert.equal(absent.receipt.evidence.automatic_replay_allowed,false);
  assert.equal((await f.a.store.readHistory()).length,0);
  const input={operation_type:"mcp_mutation",tool_name:step.tool,workspace_id:f.ca.workspace_id,
    workstream_id:f.ca.workstream_id,reconciliation_key:action.idempotency_key,
    request_fingerprint_sha256:step.request_fingerprint_sha256};
  // Same key in another physical project must not affect the selected project.
  const other=await f.gb.services.journal.begin({...input,workspace_id:f.cb.workspace_id,workstream_id:f.cb.workstream_id});
  await f.gb.services.journal.complete(other.operation_id,{result:{ok:true}});
  assert.equal((await adapter.reconcile(i,"write")).verdict,"not_started");
  const actual=await f.ga.services.journal.begin(input);
  await f.ga.services.journal.complete(actual.operation_id,{result:{ok:true}});
  const fresh=reopen(f.ga,f.ba);
  const resumed=createPiReliableMcpAdapter({...config,projectJournal:fresh.journal});
  await assert.rejects(fresh.journal.queryOperation({...query,context:{...f.ca,workspace_revision:2}}),
    error("PROJECT_OPERATION_LOOKUP_MISMATCH"));
  const completed=await resumed.reconcile(i,"write");
  assert.equal(completed.verdict,"completed");
  assert.equal(completed.receipt.evidence.operation_id,actual.operation_id);
  await assert.rejects(fresh.journal.queryOperation({...query,tool_name:"dev_apply_patch"}),error("PROJECT_OPERATION_LOOKUP_MISMATCH"));
  await assert.rejects(fresh.journal.queryOperation({...query,context:{...f.ca,workspace_id:f.cb.workspace_id}}),error("PROJECT_OPERATION_LOOKUP_MISMATCH"));
  await assert.rejects(fresh.journal.queryOperation({...query,context:f.cb}),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  assert.throws(()=>createPiReliableMcpAdapter({...config,projectJournal:f.b.journal}),error("INVALID_PROJECT_TRANSPORT_BINDING"));
  await assert.rejects(resumed.execute(i,"write",{authorizeDispatch:async()=>{}}),error("PROJECT_DISPATCH_NOT_READY"));
  latest={...f.ba,workspace_revision:2};
  await assert.rejects(resumed.reconcile(i,"write"),error("PERMISSION_DENIED"));
  assert.equal(calls,0);
});

test("project mutation reconciliation replays scoped physical evidence without enabling dispatch",async t=>{
  const f=await fixture(t);
  const i=source(f.ca),action={step_id:"write",capability:"filesystem.write",input:{path:"fixture.txt",content:"fixture"},
    depends_on:[],idempotency_key:"project-structural-replay"};
  i.requested_actions=[action];i.permissions.write=true;
  i.mutation_plan=[{step_id:action.step_id,target:action.input.path,expected_change:"Fixture write",input_sha256:hashExecutionInput(action.input)}];
  const adapter=createPiReliableMcpAdapter({projectBinding:f.ba,authentication:{ok:true,local:false,principal:"fixture"},
    projectRouter:{async resolve(){return f.ba;}},
    projectTransport:{project_id:f.ba.project_id,repository_id:f.ba.repository_id,project_revision:f.ba.project_revision,
      async callTool(){throw new Error("unexpected dispatch");}},projectJournal:f.a.journal});
  let r=await f.a.store.admit(i);
  r=await acquire(f.a.store,r);r=await phase(f.a.store,r,"ADMITTED");r=await phase(f.a.store,r,"PREPARING");r=await phase(f.a.store,r,"EXECUTING");
  const {receipts,journal_receipt,result,...projection}=r;
  const call_id="pi_call_"+"c".repeat(32);
  const claim={type:"tool_call_started",worker_id:owner.worker_id,call_id,step_id:"write"};
  await assert.rejects(f.a.store.command({...args(r),command:claim}),error("PROJECT_DISPATCH_NOT_READY"));
  // Historical fixture publication, not the disabled live store dispatch path.
  // Exercise exactly the semantic validator used to reopen a physical journal.
  const now=r.state.updated_at;
  async function append(prior,command,time=now){
    const next=reduceReliableProjection(prior,command,time,f.ba);
    await f.a.journal.appendExecutionProjection(next,{expected_revision:prior.revision});
    return next;
  }
  let claimed=await append(projection,claim);
  let reconciling=await append(claimed,{type:"reconciliation_started",worker_id:owner.worker_id,call_id});
  const missing=await adapter.reconcile(i,"write");
  assert.equal(missing.verdict,"not_started");
  const retry={type:"retry_scheduled",worker_id:owner.worker_id,call_id,code:"WORKER_INTERRUPTED",not_started_receipt:missing.receipt};
  const forged=receiptOf(action,{...missing.receipt.evidence,request_fingerprint_sha256:"0".repeat(64)},"reconciled_facts");
  assert.throws(()=>reduceReliableProjection(reconciling,{...retry,not_started_receipt:forged},now,f.ba),error("UNSAFE_RETRY"));
  const retryState=await append(reconciling,retry);
  assert.equal(retryState.state.status,"WAITING_RETRY");
  const due=retryState.runtime.retry_at;
  let resumed=await append(retryState,{type:"retry_resumed",worker_id:owner.worker_id},due);
  const second="pi_call_"+"d".repeat(32);
  resumed=await append(resumed,{...claim,call_id:second},due);
  reconciling=await append(resumed,{type:"reconciliation_started",worker_id:owner.worker_id,call_id:second},due);
  const step=adapter.describe(i,"write");
  const physical=await f.ga.services.journal.begin({operation_type:"mcp_mutation",tool_name:step.tool,
    workspace_id:f.ca.workspace_id,workstream_id:f.ca.workstream_id,reconciliation_key:action.idempotency_key,
    request_fingerprint_sha256:step.request_fingerprint_sha256});
  await f.ga.services.journal.complete(physical.operation_id,{result:{ok:true}});
  const completed=await adapter.reconcile(i,"write");
  assert.equal(completed.verdict,"completed");
  const completion={type:"reconciliation_completed",worker_id:owner.worker_id,call_id:second,receipt:completed.receipt};
  for(const patch of [{workspace_id:f.cb.workspace_id},{workstream_id:f.cb.workstream_id},{tool_name:"dev_apply_patch"},
    {automatic_replay_allowed:true},{terminal:false}]){
    const wrong=receiptOf(action,{...completed.receipt.evidence,...patch},"reconciled_facts");
    assert.throws(()=>reduceReliableProjection(reconciling,{...completion,receipt:wrong},due,f.ba),error("INVALID_RECONCILIATION"));
  }
  const finished=await append(reconciling,completion,due);
  const restored=await reopen(f.ga,f.ba).store.inspect({operation_id:r.state.operation_id,context:f.ca});
  assert.equal(restored.projection_hash,finished.projection_hash);
  assert.deepEqual(restored.state.completed_steps,["write"]);
  assert.equal(restored.result.execution_enabled,false);
  assert.equal(restored.state.retry_count,1);
});

test("host fenced file transport uses physical project journal and never the observation transport",async t=>{
  const f=await fixture(t);
  const root=path.join(f.ga.layout.worktree_root,f.ba.workspace_id);
  await mkdir(root,{recursive:true});
  const b={...f.ba,root,mutation_allowed:true,workstream_state:"active"};
  const i=source(f.ca),action={step_id:"write",capability:"filesystem.write",
    input:{path:"package.json",content:"fixture"},depends_on:[],idempotency_key:"project-fenced-file-write"};
  i.requested_actions=[action];i.permissions.write=true;
  i.mutation_plan=[{step_id:action.step_id,target:action.input.path,expected_change:"Fixture",input_sha256:hashExecutionInput(action.input)}];
  let held=false,allowed=true,checks=0;
  const config={projectBinding:b,authentication:{ok:true,local:false,principal:"fixture"},
    projectRouter:{async resolve(){return b;}},
    projectTransport:{project_id:b.project_id,repository_id:b.repository_id,project_revision:b.project_revision,
      async callTool(){assert.fail("effect must never use observation transport");}},
    projectJournal:f.a.journal};
  const host={graph:f.ga,async withMutationFence(request,run){
    assert.equal(request.context.project_id,b.project_id);
    assert.equal(held,false);held=true;
    try{return await run(async()=>held&&allowed);}finally{held=false;}
  }};
  const adapter=createPiReliableMcpAdapter({...config,projectMutationHost:host});
  const authorizeDispatch=async()=>{checks++;return true;};
  assert.throws(()=>createPiReliableMcpAdapter({...config,projectMutationHost:{...host,graph:f.gb}}),error("INVALID_PROJECT_MUTATION_HOST"));
  await assert.rejects(adapter.execute(i,"write"),error("PERMISSION_DENIED"));
  allowed=false;
  await assert.rejects(adapter.execute(i,"write",{authorizeDispatch}),error("PERMISSION_DENIED"));
  assert.equal((await f.ga.services.journal.verify()).events.length,0);
  allowed=true;
  let late;
  const malformed=withMutationFence=>createPiReliableMcpAdapter({...config,
    projectMutationHost:{graph:f.ga,withMutationFence}}).execute(i,"write",{authorizeDispatch});
  await assert.rejects(malformed(async(_,run)=>{late=run;return {ok:true};}),error("PERMISSION_DENIED"));
  await assert.rejects(late(async()=>true),error("PERMISSION_DENIED"));
  await assert.rejects(malformed(async(_,run)=>{
    void run(async()=>true).catch(()=>{});
    return {ok:true};
  }),error("PERMISSION_DENIED"));
  await assert.rejects(malformed(async(_,run)=>{
    try {await run(async()=>false);} catch {}
    return {ok:true};
  }),error("PERMISSION_DENIED"));
  await assert.rejects(malformed(async(_,run)=>{
    await Promise.allSettled([run(async()=>true),run(async()=>true)]);
    return {ok:true};
  }),error("PERMISSION_DENIED"));
  assert.equal((await f.ga.services.journal.verify()).events.length,0);
  await assert.rejects(readFile(path.join(root,"package.json")),{code:"ENOENT"});
  const first=await adapter.execute(i,"write",{authorizeDispatch});
  assert.equal(first.failed,false);
  assert.equal(await readFile(path.join(root,"package.json"),"utf8"),"fixture");
  assert.equal(held,false);
  const second=await adapter.execute(i,"write",{authorizeDispatch});
  assert.equal(second.failed,false);
  assert.equal(second.receipt.kind,"reconciled_facts");
  assert.equal((await adapter.reconcile(i,"write")).verdict,"completed");
  const events=(await f.ga.services.journal.verify()).events;
  assert.equal(events.filter(e=>e.stage==="operation_started"&&e.operation_type==="mcp_mutation").length,1);
  assert.equal(events.filter(e=>e.stage==="operation_started"&&e.operation_type==="filesystem_create").length,1);
  assert.equal((await f.gb.services.journal.verify()).events.length,0);
  assert.ok(checks>=5);
});

test("durable project engine recovers a physical file write after owner interruption without repeating it",async t=>{
  const f=await fixture(t),root=path.join(f.ga.layout.worktree_root,f.ba.workspace_id);
  await mkdir(root,{recursive:true});
  const b={...f.ba,root,mutation_allowed:true,workstream_state:"active"};
  const authentication={ok:true,local:false,principal:"fixture"};
  const projectRouter={async resolve(){return b;}};
  let held=false,calls=0;
  const host={graph:f.ga,async withMutationFence(request,run){
    assert.equal(held,false);held=true;calls++;
    try{return await run(async()=>held);}finally{held=false;}
  }};
  const i=source(f.ca),action={step_id:"write",capability:"filesystem.write",input:{path:"package.json",content:"durable"},
    depends_on:[],idempotency_key:"project-engine-durable-write"};
  i.requested_actions=[action];i.permissions.write=true;
  i.mutation_plan=[{step_id:action.step_id,target:action.input.path,expected_change:"Fixture",input_sha256:hashExecutionInput(action.input)}];
  function compose(journal){
    const options={projectBinding:b,projectRouter,authentication,projectMutationHost:host};
    const store=createPiReliableExecutionStore({...options,journal,isOwnerAlive:async()=>false});
    const adapter=createPiReliableMcpAdapter({...options,projectJournal:journal,
      projectTransport:{project_id:b.project_id,repository_id:b.repository_id,project_revision:b.project_revision,
        async callTool(){assert.fail("unexpected observation transport");}}});
    return {store,adapter,engine:createPiReliableExecutionEngine({store,adapter})};
  }
  const first=compose(f.a.journal);
  let r=await first.store.admit(i);assert.equal(r.result.execution_enabled,true);
  r=await acquire(first.store,r);r=await phase(first.store,r,"ADMITTED");
  r=await phase(first.store,r,"PREPARING");r=await phase(first.store,r,"EXECUTING");
  const call_id="pi_call_"+"e".repeat(32);
  r=await first.store.command({...args(r),command:{type:"tool_call_started",worker_id:owner.worker_id,call_id,step_id:"write"}});
  const fence={...args(r),expected_projection_hash:r.projection_hash,worker_id:owner.worker_id,call_id};
  const response=await first.adapter.execute(i,"write",{authorizeDispatch:()=>first.store.assertDispatchAuthorized(fence)});
  assert.equal(response.failed,false);assert.equal(calls,1);
  // Simulate process loss after the physical receipt, before its durable Pi
  // publication. The fresh worker reconciles the physical journal, not a retry.
  const fresh=compose(reopen(f.ga,b).journal);
  const done=await fresh.engine.execute(i);
  assert.equal(done.state.status,"COMPLETED");
  assert.deepEqual(done.state.completed_steps,["write"]);
  assert.equal(done.state.tool_calls.length,1);
  assert.equal(done.receipts.at(-1).kind,"reconciled_facts");
  assert.equal(calls,1);
  assert.equal(await readFile(path.join(root,"package.json"),"utf8"),"durable");
  await assert.rejects(first.store.assertDispatchAuthorized(fence),error("STATE_REVISION_CONFLICT"));
  assert.equal((await f.gb.services.journal.verify()).events.length,0);
});


for(const outcome of ["exit","truncated","drift","undispatched"]){
test("project verification recovers known failure from the physical Journal without replay "+outcome,async t=>{
  const suite="mcp_multi_project_core";
  const f=await fixture(t,event=>{
    if(outcome==="undispatched"&&event.tool_name==="dev_run_tests"&&event.stage==="operation_failed"){
      event.result={outcome:"failed_no_effect",verification_aborted:"GRANT_LOST",passed:false,suite,
        input_manifest_sha256:"d".repeat(64),launch_prevented:true,cleanup_pending:false,
        workspace_writes:false,reconciliation_required:false};
    }
  }),graph=f.ga;
  const b={...f.ba,profile:suite,root:path.join(graph.layout.worktree_root,f.ba.workspace_id),
    mutation_allowed:true,workstream_state:"active"};
  const options={projectBinding:b,projectRouter:{async resolve(){return b;}},
    authentication:{ok:true,local:false,principal:"fixture"},
    projectMutationHost:{graph,withMutationFence:()=>assert.fail("must not replay")}};
  const i=source(f.ca);
  const action={step_id:"verify",capability:"verification.focused",input:{suite},depends_on:[],
    idempotency_key:"project-verification-interrupted"};
  i.requested_actions=[action];i.permissions.tests=true;i.verification.focused=["verify"];
  i.mutation_plan=[{step_id:"verify",target:suite,expected_change:"Record test evidence",input_sha256:hashExecutionInput(action.input)}];
  const first=createPiReliableExecutionStore({...options,journal:f.a.journal});
  let r=await first.admit(i);
  r=await acquire(first,r);
  for(const status of ["ADMITTED","PREPARING","EXECUTING","VERIFYING"])r=await phase(first,r,status);
  const call_id="pi_call_"+"a".repeat(32);
  await first.command({...args(r),command:{type:"tool_call_started",worker_id:owner.worker_id,call_id,step_id:"verify"}});
  const raw=graph.services.journal,tool_name="dev_run_tests";
  const {workspace_id,workstream_id}=f.ca;
  const effect=raw.executeReconciled({tool_name,reconciliation_key:action.idempotency_key,
    request_fingerprint_sha256:hashExecutionInput({tool_name,arguments:{suite,workspace_id}}),
    resolve_workspace_scope:async()=>({workspace_id,workstream_id})},async()=>{
    if(outcome==="undispatched")throw new Error("DISPATCH_DENIED");
    const result={suite,head:"a".repeat(40),workspace_snapshot_id:"b".repeat(64)};
    const op=await raw.begin({workspace_id,workstream_id,tool_name,operation_type:"test_evidence",result});
    await raw.complete(op.operation_id,{result:{...result,passed:false,execution_ok:true,exit_code:outcome==="exit"?1:0,duration_ms:12,
      timed_out:false,verification_manifest_gate_result:"failed",verification_manifest_sha256:"c".repeat(64),
      verification_route:"fixed_appcontainer",isolation_mode:"appcontainer",workspace_writes:false,
      cleanup_pending:false,job_terminated:true,post_snapshot_verified:outcome!=="drift",
      stdout_truncated:outcome==="truncated",stderr_truncated:false,
      input_manifest_sha256:"d".repeat(64),input_file_count:64,runner_mode:"fixed-multi-project-core",
      execution_mode:"fixed_node",toolchain:"node"}});
    return {isError:false,content:[{type:"text",text:"{}"}]};
  });
  if(outcome==="undispatched")await assert.rejects(effect,/DISPATCH_DENIED/);
  else await effect;
  const journal=reopen(graph,b).journal;
  const store=createPiReliableExecutionStore({...options,journal,isOwnerAlive:async()=>false});
  const adapter=createPiReliableMcpAdapter({...options,projectJournal:journal,
    projectTransport:{project_id:b.project_id,repository_id:b.repository_id,project_revision:b.project_revision,
      callTool:()=>assert.fail("must not send")}});
  const engine=createPiReliableExecutionEngine({store,adapter});
  const done=await engine.execute(i);
  assert.equal(done.state.status,"DECISION_REQUIRED");
  assert.equal(done.receipts.length,1);
  const proof=done.receipts[0].evidence.original_result;
  assert.equal(proof.passed,false);
  if(outcome==="undispatched"){
    assert.equal(proof.verification_aborted,"GRANT_LOST");
    assert.equal(proof.test_operation_id,undefined);
    assert.equal(proof.launch_prevented,true);
    assert.equal(proof.input_manifest_sha256,"d".repeat(64));
  }else{
    assert.equal(proof.exit_code,outcome==="exit"?1:0);
    assert.equal(proof.post_snapshot_verified,outcome!=="drift");
    assert.equal(proof.stdout_truncated,outcome==="truncated");
  }
  assert.equal(done.state.last_error.code,"TOOL_REPORTED_FAILURE");
  assert.equal(done.state.verification_state.focused,"failed");
  assert.deepEqual((await engine.execute(i)).receipts,done.receipts);
});

}
