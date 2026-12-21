import test from "node:test";
import assert from "node:assert/strict";
import { createMcpCapabilityAdapter } from "../../server/src/pi-mcp-adapter.mjs";
import { createPiReliableMcpAdapter } from "../../server/src/pi-mcp-reliable-adapter.mjs";
import { REQUIRED_DECISION_BOUNDARIES, hashExecutionInput } from "../../server/src/pi-execution-contract.mjs";

function context(c="a") {
  return {project_id:"nexa_project_"+c.repeat(32),repository_id:"nexa_repository_"+c.repeat(32),
    project_revision:1,workspace_revision:1,workspace_id:"dev_workspace_"+c.repeat(24),
    workstream_id:"dev_workstream_20261209-010000_"+c.repeat(12)};
}
const auth={ok:true,local:false,principal:"test-principal"};
function binding(c="a") {
  const identity=context(c);
  return {...identity,healthy:true,workspace_type:"isolated_worktree",lifecycle_state:"active",
    state_namespace:identity.project_id,mutation_allowed:true,workstream_state:"active",effect_authorized:false};
}
function intent(c=context(),action={step_id:"read",capability:"filesystem.read",input:{path:"package.json"},depends_on:[]}) {
  return {schema_version:1,intent_id:"project-adapter-test",goal:"Read scoped test fixture",context:c,
    constraints:["No production routing"],requested_actions:[action],
    mutation_plan:action.idempotency_key?[{step_id:action.step_id,target:action.input.path??"workspace",
      expected_change:"Exact fixture action",input_sha256:hashExecutionInput(action.input)}]:[],
    verification:{focused:[],affected:[],full:[]},completion_conditions:["Review scoped evidence"],
    permissions:{read:true,workspace_create:false,write:true,tests:false,commit:false,integrate:false,push:false},
    decision_boundaries:[...REQUIRED_DECISION_BOUNDARIES]};
}
function fixture(c="a") {
  const b=binding(c),calls=[],routes=[];
  let latest=b,checks=0;
  const config={projectBinding:b,authentication:auth,
    projectRouter:{async resolve(req,options){routes.push({req,options});return latest;}},
    projectTransport:{project_id:b.project_id,repository_id:b.repository_id,project_revision:b.project_revision,
      async callTool(request,options){calls.push({request,context:options.projectContext});return {ok:true};}}};
  return {b,calls,routes,config,adapter:createPiReliableMcpAdapter(config),
    update:v=>{latest=v;},authorizeDispatch:async()=>{checks++;},checks:()=>checks};
}
test("existing planner uses exact project identity and preserves legacy tool argument schema",async()=>{
  const b=binding(),planner=createMcpCapabilityAdapter({projectBinding:b});
  const p=planner.describe(intent(),"read");
  assert.equal(p.tool,"dev_read_file");assert.deepEqual(p.arguments,{path:"package.json",workspace_id:b.workspace_id});
  assert.deepEqual(p.execution_context,context());
  assert.throws(()=>planner.describe(intent(context("b")),"read"));
  await assert.rejects(planner.execute(intent(),"read",{mode:"read_only"}),{code:"PROJECT_RELIABLE_ADAPTER_REQUIRED"});
});
test("two project transports receive only their own authenticated scoped observation",async()=>{
  const a=fixture(),b=fixture("b");
  const [ra,rb]=await Promise.all([a.adapter.execute(intent(),"read",{authorizeDispatch:a.authorizeDispatch}),
    b.adapter.execute(intent(context("b")),"read",{authorizeDispatch:b.authorizeDispatch})]);
  assert.equal(ra.failed,false);assert.equal(rb.failed,false);
  for(const f of [a,b]){
    assert.equal(f.calls.length,1);assert.equal(f.checks(),2);assert.equal(f.routes.length,2);
    assert.equal(f.calls[0].request.arguments.workspace_id,f.b.workspace_id);
    assert.equal(f.calls[0].context.project_id,f.b.project_id);
    assert.equal(f.routes[0].req.principal,auth.principal);
    assert.equal(f.routes[0].req.expected_project_revision,1);
    assert.equal(f.calls[0].request._meta,undefined);
  }
});
test("absent durable callback or changed scope prevents any transport send",async()=>{
  const f=fixture();
  await assert.rejects(f.adapter.execute(intent(),"read"),{code:"PERMISSION_DENIED"});
  await assert.rejects(f.adapter.execute(intent(),"read",{authorizeDispatch:async()=>{f.update({...f.b,workspace_revision:2});}}),{code:"PERMISSION_DENIED"});
  assert.equal(f.calls.length,0);
});
test("project Git status needs complete matching evidence in each response representation",async()=>{
  const f=fixture(),c=context();
  const source=intent(c,{step_id:"status",capability:"git.status",input:{},depends_on:[]});
  const valid={execution_ok:true,exit_code:0,signal:null,timed_out:false,raw_truncated:false,
    stderr_truncated:false,workspace_context:c};
  const run=value=>createPiReliableMcpAdapter({...f.config,projectTransport:{
    ...f.config.projectTransport,callTool:async()=>value}}).execute(source,"status",{authorizeDispatch:f.authorizeDispatch});
  const wrap=value=>({content:[{type:"text",text:JSON.stringify(value)}],structuredContent:valid});
  for(const value of [valid,wrap(valid),{structuredContent:valid}])assert.equal((await run(value)).failed,false);
  for(const bad of [{},{...valid,exit_code:128},{...valid,timed_out:true},{...valid,signal:"SIGTERM"},
    {...valid,raw_truncated:true},{...valid,stderr_truncated:true},{...valid,workspace_context:context("b")},
    {...valid,workspace_context:{...c,workspace_revision:2}}]){
    assert.equal((await run(bad)).failed,true);
    assert.equal((await run(wrap(bad))).failed,true);
  }
});
test("foreign transport, anonymous host, and legacy fallback are refused",()=>{
  const f=fixture(),b=fixture("b");
  for(const patch of [{projectTransport:b.config.projectTransport},{authentication:{ok:false}},
    {projectTransport:undefined},{callTool:async()=>({ok:true})}]){
    assert.throws(()=>createPiReliableMcpAdapter({...f.config,...patch}),{code:"INVALID_PROJECT_TRANSPORT_BINDING"});
  }
});
test("mutation planning remains available but dispatch and reconciliation remain closed",async()=>{
  const f=fixture();
  const a={step_id:"write",capability:"filesystem.write",input:{path:"fixture.txt",content:"test"},depends_on:[],
    idempotency_key:"project-write-0001"};
  const i=intent(context(),a);
  assert.equal(f.adapter.describe(i,"write").effect,true);
  await assert.rejects(f.adapter.execute(i,"write",{authorizeDispatch:f.authorizeDispatch}),{code:"PROJECT_DISPATCH_NOT_READY"});
  await assert.rejects(f.adapter.reconcile(i,"write"),{code:"PROJECT_DISPATCH_NOT_READY"});
  assert.equal(f.calls.length,0);
});
test("detached or skipped mutation fences fail closed without uncaught promises",async()=>{
  const f=fixture(),c=context(),storageRoot="test-journal";
  const journal={...c,storageRoot,queryOperation:assert.fail,executeReconciled:assert.fail};
  const graph={...c,layout:{journal_root:storageRoot},services:{journal}};
  const a={step_id:"write",capability:"filesystem.write",input:{path:"fixture.txt",content:"test"},
    depends_on:[],idempotency_key:"fixture-write-async"};
  const source=intent(c,a);
  f.b.root="fixture-root";
  let late,entered=0;
  for(const withMutationFence of [
    async()=>{},
    async(_,run)=>{late=run;},
    async(_,run)=>{void run(async()=>true);},
    async(_,run)=>{void run(async()=>false);}
  ]){
    const adapter=createPiReliableMcpAdapter({...f.config,projectJournal:journal,projectMutationHost:{graph,
      withMutationFence(...args){entered++;return withMutationFence(...args);}}});
    await assert.rejects(adapter.execute(source,"write",{authorizeDispatch:f.authorizeDispatch}),{code:"PERMISSION_DENIED"});
    if(late){await assert.rejects(late(async()=>true),{code:"PERMISSION_DENIED"});late=null;}
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(entered,4);
  assert.equal(f.calls.length,0);
});
