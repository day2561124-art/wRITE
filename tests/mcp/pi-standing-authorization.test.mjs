import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPiStandingAuthorizationReader, createPiStandingPolicyPublisher } from "../../server/src/pi-standing-authorization.mjs";
import { adaptPiEngineeringIngress } from "../../server/src/pi-engineering-ingress.mjs";
import { createPiTaskPolicy } from "../../server/src/pi-task-authorization.mjs";
import { createPiProductionExecutionController, assertPiManagedMcpCall } from "../../server/src/pi-production-execution-controller.mjs";
import { createPiProductionRouteStore } from "../../server/src/pi-production-execution-route.mjs";
import { createDevOperationJournalService } from "../../server/src/mcp-development-journal-tools.mjs";
import { createExecutionIntent, hashExecutionInput, REQUIRED_DECISION_BOUNDARIES } from "../../server/src/pi-execution-contract.mjs";

const workspace = (w, s) => ({ project_id: "writer_workbench", workspace_id: "dev_workspace_" + w.repeat(24),
  workstream_id: "dev_workstream_20261125-010000_" + s.repeat(12), workspace_type: "isolated_worktree",
  state: "active", workstream_state: "active", lifecycle_state: "active", healthy: true, mutation_allowed: true });
const first = workspace("a", "b"), second = workspace("c", "d"), unrelated = workspace("e", "f");
const principal = "verified-operator-fixture";
const authentication = { ok: true, local: false, principal };
const scope = ({ workspace_id, workstream_id }) => ({ workspace_id, workstream_id });
const plan = () => ({ schema_version: 1, project_id: "writer_workbench", principal,
  scopes: [scope(first), scope(second)], capabilities: ["filesystem.write", "filesystem.read"], expires_at_ms: 1000 });
const source = (id, ws = first, overrides = {}) => ({ request_kind: "standing_engineering",
  intent_id: id, goal: "Exact GPT engineering request " + id, workspace_id: ws.workspace_id,
  requested_actions: [{ step_id: "write", capability: "filesystem.write", input: { path: id + ".txt", content: "fixture" } }],
  ...overrides });

test("project standing policy is selected by authenticated scope, pinned durably and revoked without fallback",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"pi-scoped-policy-"));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const project_id="nexa_project_"+"a".repeat(32),repository_id="nexa_repository_"+"b".repeat(32);
  const target={...scope(first),workspace_revision:5};
  const context={project_id,repository_id,project_revision:4,...target};
  const spec={schema_version:3,project_id,repository_id,project_revision:4,principal,scopes:[target],
    capabilities:["filesystem.read","filesystem.write"],expires_at_ms:900};
  let current={...first,...context,state_namespace:project_id,effect_authorized:false},now=200;
  const config={root,clock:()=>now,resolveWorkspace:()=>assert.fail("legacy fallback"),
    resolveProjectWorkspace:async query=>{
      assert.equal(query.principal,principal);
      assert.deepEqual(query.context,context);
      return current;
    }};
  const publisher=createPiStandingPolicyPublisher(config),reader=()=>createPiStandingAuthorizationReader(config);
  const request={context,requested_actions:[{capability:"filesystem.write"}]};
  const bind=(value=request,actor=principal)=>reader().bindIfApplicable(value,{authenticatedPrincipal:actor});
  const denied={code:"PERMISSION_DENIED"};
  await assert.rejects(bind(),denied);
  for(const patch of [{scopes:[scope(first)]},{scopes:[target,target]},{project_id:"writer_workbench"},
    {capabilities:["windows.service.ensure_running"]},{capabilities:["git.push"]},{capabilities:["git.commit"]},
    {capabilities:["verification.focused"]},{capabilities:["verification.affected"]},{project_revision:0}]){
    await assert.rejects(publisher.preview({...spec,...patch}),{code:"INVALID_STANDING_POLICY_PLAN"});
  }
  current.profile="mcp_multi_project_core";
  const verification={...spec,capabilities:["verification.focused"]};
  const selected=await publisher.preview(verification);
  const grant=await publisher.issue(verification,selected.plan_sha256);
  const verify=input=>bind({context,requested_actions:[{capability:"verification.focused",input}]});
  const verifiedGrant=await verify({suite:current.profile});
  await reader().authorize(verifiedGrant);
  for(const input of [{},{suite:"mcp_multi_project_git"},{suite:current.profile,args:[]},{suite:"mcp"}])
    await assert.rejects(verify(input),denied);
  current.profile="node";
  await assert.rejects(reader().authorize(verifiedGrant),denied);
  await publisher.revoke(grant.policy_id);
  const preview=await publisher.preview(spec);
  assert.equal(preview.publication_performed,false);
  await assert.rejects(publisher.issue(spec,"0".repeat(64)),{code:"STANDING_POLICY_APPROVAL_MISMATCH"});
  const issued=await publisher.issue(spec,preview.plan_sha256);
  await assert.rejects(publisher.issue(spec,preview.plan_sha256),{code:"STANDING_POLICY_SCOPE_ALREADY_APPROVED"});
  const bound=await bind();
  assert.equal(bound.standing_authorization.policy_id,issued.policy_id);
  await reader().authorize(bound);
  await assert.rejects(bind(bound),denied);
  await assert.rejects(bind(request,"other"),denied);
  await assert.rejects(bind({...request,requested_actions:[{capability:"git.commit"}]}),denied);
  for(const drift of [{project_id:"nexa_project_"+"c".repeat(32)},{repository_id:"nexa_repository_"+"d".repeat(32)},
    {project_revision:5},{workspace_revision:6},{workstream_id:second.workstream_id},{workspace_id:second.workspace_id}]){
    await assert.rejects(bind({...request,context:{...context,...drift}}),denied);
    await assert.rejects(reader().authorize({...bound,context:{...context,...drift}}),denied);
  }
  const {rename,rmdir}=await import("node:fs/promises");
  const approved=path.join(root,issued.policy_id+".approved.json");
  for(const target of [approved,root]){
    const saved=target+".saved";
    let moved=false;
    const changed=createPiStandingAuthorizationReader({...config,resolveProjectWorkspace:async()=>{
      await rename(target,saved);moved=true;
      if(target===root)await mkdir(root);
      return current;
    }});
    try{
      await assert.rejects(changed.authorize(bound),denied);
      assert.equal(moved,true);
    }finally{
      if(moved){
        if(target===root)await rmdir(root);
        await rename(saved,target);
      }
    }
  }
  const original=current;
  for(const drift of [{workspace_revision:6},{project_revision:5},{workstream_state:"paused"},{repository_id:"invalid"}]){
    current={...original,...drift};
    await assert.rejects(reader().authorize(bound),denied);
  }
  // Exercise the host-selected grant on disk through a real project Journal.
  current=original;
  const {createPiProjectExecutionController}=await import("../../server/src/pi-project-execution-binding.mjs");
  const {createNexaScopedProjectServiceFactory}=await import("../../server/src/nexa-project-service-factory.mjs");
  const {createNexaProjectWorkspaceRouter}=await import("../../server/src/nexa-project-workspace-router.mjs");
  const {createProjectWorkstreamRegistryCodec}=await import("../../server/src/mcp-development-workstream-tools.mjs");
  const stateRoot=path.join(root,"state"),worktreeRoot=path.join(root,"trees"),repo=path.join(root,"repo");
  const state=path.join(stateRoot,project_id),journal_root=path.join(state,"journal"),trees=path.join(worktreeRoot,project_id);
  const {workspace_id,workstream_id}=context,workspaceRoot=path.join(trees,workspace_id);
  const common=path.join(repo,".git"),gitDir=path.join(common,"worktrees",workspace_id);
  const branch="dev-ws/"+workspace_id.slice("dev_workspace_".length),head="3".repeat(40);
  for(const folder of [path.join(journal_root,"events"),workspaceRoot,gitDir])await mkdir(folder,{recursive:true});
  await writeFile(path.join(journal_root,"head.json"),JSON.stringify({
    schema_version:1,latest_sequence:0,latest_event_id:null,latest_event_hash:null}));
  const registryPath=path.join(state,"workstreams.json"),time="2026-12-10T00:00:00.000Z";
  const codec=createProjectWorkstreamRegistryCodec({binding:{project_id,repository_id,
    project_revision:context.project_revision,repository_root:repo},layout:{
    state_root:state,worktree_root:trees,workstream_registry:registryPath}});
  const recordInfo={schema_version:1,workstream_id,revision:7,label:"fixture",purpose:"primary",
    state:"active",mode:"isolated",base_head:head,created_at:time,updated_at:time,last_activity_at:time,
    parent_workstream_id:null,depends_on:[],declared_scope:[],metadata:{},workspace_id,
    workspace:{workspace_id,workstream_id,workspace_type:"isolated_worktree",state:"active",repository_root:".",
      worktree_relative_path:codec.workspaceRelativePath(workspace_id),branch_name:branch,
      base_head:head,created_at:time,updated_at:time,locked:true,lock_reason:"fixture",git_worktree_head:head,
      revision:context.workspace_revision,last_error:null}};
  await writeFile(registryPath,codec.encode({schema_version:1,revision:7,updated_at:time,workstreams:[recordInfo]}));
  const factory=createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,authorizeJournalMutation:()=>true,
    gitRunner:async args=>({exit_code:0,stdout:args[0]==="worktree"?
      ["worktree "+workspaceRoot,"HEAD "+head,"branch refs/heads/"+branch,"locked fixture","",""].join("\0"):
      ({"--show-toplevel":workspaceRoot,"--git-dir":gitDir,"--git-common-dir":common,"--verify":head,"--quiet":branch}[args[1]])+"\n"})});
  const router=createNexaProjectWorkspaceRouter({getProjectServices:factory.getProjectServices,
    registry:{resolve:async()=>({project_id,repository_id,revision:context.project_revision,registry_revision:4,
      root:repo,state:"active",state_namespace:project_id,remote:"https://github.com/example/fixture.git",branch:"main",profile:"node"})},
    lookupWorkspace:async()=>({project_id,repository_id,workspace_id,workstream_id,revision:5,root:workspaceRoot})});
  const liveReader=()=>createPiStandingAuthorizationReader({...config,resolveProjectWorkspace:({principal,context:c})=>
    router.resolve({principal,project_id,repository_id,workspace_id,expected_workspace_revision:c.workspace_revision,
      expected_project_revision:c.project_revision},{mutation:true})});
  let calls=0;
  const controller=()=>createPiProjectExecutionController({router,standingAuthorization:liveReader(),
    authorize:()=>true,callProjectTool:async()=>{calls++;return {ok:true};}});
  const task={schema_version:1,intent_id:"standing-read",goal:"Read fixture",context,
    requested_actions:[{step_id:"read",capability:"filesystem.read",input:{path:"sample.txt"},depends_on:[]}],
    mutation_plan:[],constraints:["Fixture only"],verification:{focused:[],affected:[],full:[]},
    completion_conditions:["Read fixture"],decision_boundaries:[...REQUIRED_DECISION_BOUNDARIES],
    permissions:{read:true,workspace_create:false,write:false,tests:false,commit:false,integrate:false,push:false}};
  const {createPiProjectMcpIngress}=await import("../../server/src/pi-project-execution-binding.mjs");
  const disabled=createPiProjectMcpIngress();
  const host=createPiProjectMcpIngress({router,authorize:()=>true,
    readerFor:id=>{assert.equal(id,project_id);return liveReader();},
    callProjectTool:async()=>{calls++;return {ok:true};}});
  const compact={request_kind:"autonomous_engineering",context,intent_id:"compact-project-read",
    goal:task.goal,requested_actions:task.requested_actions};
  assert.equal(disabled.handles(task),true);
  assert.equal(disabled.laneFor(JSON.stringify(compact)),"scoped-pi:"+project_id);
  for(const candidate of [null,"{","{}","x".repeat(524289),JSON.stringify({context:{project_id}}),
    JSON.stringify({context:{...context,project_revision:0}}),
    JSON.stringify({context:{project_id:"writer_workbench",...scope(first)}})]){
    assert.equal(disabled.laneFor(candidate),null);
  }
  assert.equal(disabled.handles({context:{project_id:"writer_workbench",...scope(first)}}),false);
  assert.equal(disabled.handles({workspace_id:first.workspace_id}),false);
  assert.equal(disabled.handles({context:{workspace_id:first.workspace_id}}),true);
  assert.equal(disabled.handles({project_id}),true);
  await assert.rejects(disabled.execute(compact,authentication),{code:"PROJECT_ROUTE_DISABLED"});
  await assert.rejects(host.execute(compact,{...authentication,local:true}),denied);
  for(const patch of [{context:{...context,workspace_revision:4}},{context:{...context,root}},
    {standing_authorization:bound.standing_authorization},{workspace_id:context.workspace_id},
    {command:"unapproved"},{task_authorization_id:"fake"},{request_kind:"reconcile_only"}]){
    await assert.rejects(host.execute({...compact,...patch},authentication));
  }
  const dispatched=await host.execute(compact,authentication);
  assert.equal(dispatched.state.status,"COMPLETED");
  assert.deepEqual(dispatched.intent.context,context);
  assert.deepEqual(dispatched.intent.standing_authorization,bound.standing_authorization);
  const selector={context,operation_id:dispatched.state.operation_id};
  assert.equal((await host.inspect(selector,authentication)).projection_hash,dispatched.projection_hash);
  await assert.rejects(host.inspect(selector,{...authentication,principal:"other"}),denied);
  await assert.rejects(disabled.inspect(selector,authentication),{code:"PROJECT_ROUTE_DISABLED"});
  assert.equal(calls,1);
  calls=0;
  const run=()=>controller().execute(task,{authentication});
  await assert.rejects(controller().execute({...task,standing_authorization:bound.standing_authorization},{authentication}));
  const record=await run();
  assert.equal(record.state.status,"COMPLETED");
  assert.deepEqual(record.intent.standing_authorization,bound.standing_authorization);
  const inspect=auth=>controller().inspect({context,operation_id:record.state.operation_id},{authentication:auth});
  assert.equal((await inspect(authentication)).projection_hash,record.projection_hash);
  await assert.rejects(inspect({...authentication,principal:"foreign"}),denied);
  assert.equal((await run()).projection_hash,record.projection_hash);
  assert.equal(calls,1);
  current=original;now=900;
  await assert.rejects(reader().authorize(bound),denied);
  now=300;await publisher.revoke(issued.policy_id);
  await assert.rejects(run(),denied);
  await assert.rejects(inspect(authentication),denied);
  assert.equal(calls,1);
  await assert.rejects(bind(),denied);
  await assert.rejects(reader().authorize(bound),denied);
  const replacement=await publisher.issue(spec,preview.plan_sha256);
  assert.notEqual(replacement.policy_id,issued.policy_id);
  await assert.rejects(run());
  await assert.rejects(inspect(authentication),denied);
  assert.equal(calls,1);
  await assert.rejects(reader().authorize(bound),denied);
  assert.equal((await bind()).standing_authorization.policy_id,replacement.policy_id);
});

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-standing-authority-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const grants = path.join(root, "protected-fixture"); await mkdir(grants);
  const contexts = new Map([first, second, unrelated].map(ws => [ws.workspace_id, ws]));
  let now = 100;
  const resolveWorkspace = async ({ workspace_id }) => contexts.get(workspace_id);
  const reader = () => createPiStandingAuthorizationReader({ root: grants, resolveWorkspace, clock: () => now });
  const publisher = createPiStandingPolicyPublisher({ root: grants, resolveWorkspace, clock: () => now });
  const journal = createDevOperationJournalService({ storageRoot: path.join(root, "journal") });
  const route = createPiProductionRouteStore({ journal });
  await route.change({ mode: "pi_default", expected_revision: 0, decision_id: "gpt-standing-policy-fixture", gate_hash: "a".repeat(64) },
    { validateGate: async () => true });
  const calls = [];
  const controller = () => createPiProductionExecutionController({ journal, route,
    authorizeTask: createPiTaskPolicy({ required: true, authorizeStanding: reader().authorize }),
    selectBootstrapStandingPolicy: reader().selectForBootstrap,
    transport: { resolveWorkspace,
      queryOperation: () => assert.fail("no reconciliation expected"),
      callTool: async ({ name, arguments: args }) => {
        await assertPiManagedMcpCall();
        calls.push({ name, args });
        return { ok: true };
      },
    } });
  const adapt = (request, auth = authentication, approvalSource) => adaptPiEngineeringIngress(request, {
    authentication: auth, resolveWorkspace, standingApprovalSource: reader().bind,
    automaticStandingApprovalSource: reader().bindIfApplicable, approvalSource,
    requireTaskAuthorization: true,
  });
  const approve = async (input = plan()) => {
    const preview = await publisher.preview(input);
    return publisher.issue(input, preview.plan_sha256);
  };
  return { grants, contexts, reader, publisher, journal, calls, controller, adapt, approve, setTime: value => { now = value; } };
}

test("independent policy permits multiple distinct goals in exactly two approved workstreams across durable worker reconstruction", async t => {
  const f = await fixture(t);
  await assert.rejects(f.adapt(source("before-approval")), { code: "PERMISSION_DENIED" });
  const preview = await f.publisher.preview(plan());
  assert.equal(preview.publication_performed, false);
  assert.deepEqual(await readdir(f.grants), []);
  const policy = await f.publisher.issue(plan(), preview.plan_sha256);
  const intents = await Promise.all([
    f.adapt(source("first-work")), f.adapt(source("second-goal")), f.adapt(source("other-workstream", second)),
  ]);
  for (const intent of intents) {
    assert.equal(intent.task_authorization_id, undefined);
    assert.deepEqual(intent.standing_authorization, { policy_id: policy.policy_id, policy_sha256: policy.policy_sha256, principal });
    await f.controller().submit(intent, { authentication });
  }
  const worker = f.controller();
  const pending = await worker.discover();
  assert.equal(pending.length, 3);
  for (const operation of pending) {
    const complete = await worker.execute(operation.intent);
    assert.equal(complete.state.status, "COMPLETED");
    assert.deepEqual(complete.intent.standing_authorization, intents[0].standing_authorization);
  }
  assert.equal(f.calls.length, 3);
  await assert.rejects(f.adapt(source("outside", unrelated)), { code: "PERMISSION_DENIED" });
  assert.equal((await f.journal.status()).chain_verified, true);
});

test("untrusted transport cannot supply standing evidence, combine grants, use protected capabilities or create a new record directly", async t => {
  const f = await fixture(t);
  await f.approve();
  const intent = await f.adapt(source("genuine"));
  await assert.rejects(f.adapt(intent), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.adapt(source("forged", first, { standing_authorization: intent.standing_authorization })), { code: "PERMISSION_DENIED" });
  for (const auth of [null, { ok: true, local: true, principal }, { ok: true, local: false, principal: "different" }]) {
    await assert.rejects(f.adapt(source("wrong-identity"), auth), { code: "PERMISSION_DENIED" });
  }
  await assert.rejects(f.controller().submit(intent), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.controller().submit(intent, { authentication: { ...authentication, principal: "other" } }), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.controller().admit(intent), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.controller().execute(intent), { code: "PERMISSION_DENIED" });
  assert.throws(() => createExecutionIntent({ ...intent, task_authorization_id: "pi_task_" + "a".repeat(32) }), { code: "INVALID_STANDING_AUTHORIZATION" });
  await assert.rejects(createPiTaskPolicy({ required: false })(intent), { code: "PERMISSION_DENIED" });
  for (const capability of ["host.powershell", "workspace.powershell_isolated", "windows.service.ensure_running",
    "windows.powershell.run_approved", "workspace.begin_workstream", "git.push", "git.integrate"]) {
    await assert.rejects(f.adapt(source("protected", first, { requested_actions: [{ step_id: "run", capability, input: {} }] })),
      { code: "PERMISSION_DENIED" });
    await assert.rejects(f.publisher.preview({ ...plan(), capabilities: [capability] }), { code: "INVALID_STANDING_POLICY_PLAN" });
  }
  assert.deepEqual(f.calls, []);
});

test("revocation, changed workstream identity, expiry and altered policy evidence stop queued effects", async t => {
  const f = await fixture(t);
  const policy = await f.approve();
  const paused = await f.adapt(source("paused"));
  await f.controller().submit(paused, { authentication });
  f.contexts.set(first.workspace_id, { ...first, workstream_id: unrelated.workstream_id });
  const blocked = await f.controller().execute(paused);
  assert.equal(blocked.state.last_error.code, "PERMISSION_DENIED");
  f.contexts.set(first.workspace_id, first);
  const expired = await f.adapt(source("expired"));
  await f.controller().submit(expired, { authentication });
  f.setTime(1000);
  assert.equal((await f.controller().execute(expired)).state.last_error.code, "PERMISSION_DENIED");
  f.setTime(150);
  const changed = await f.adapt(source("changed"));
  await f.controller().submit(changed, { authentication });
  const file = path.join(f.grants, policy.policy_id + ".approved.json");
  const original = await readFile(file, "utf8");
  const tampered = JSON.parse(original); tampered.issued_at_ms++;
  await writeFile(file, JSON.stringify(tampered));
  assert.equal((await f.controller().execute(changed)).state.last_error.code, "PERMISSION_DENIED");
  await writeFile(file, original);
  const revoked = await f.adapt(source("revoked", second));
  await f.controller().submit(revoked, { authentication });
  await f.publisher.revoke(policy.policy_id);
  assert.equal((await f.controller().execute(revoked)).state.last_error.code, "PERMISSION_DENIED");
  await assert.rejects(f.adapt(source("after-revocation")), { code: "PERMISSION_DENIED" });
  assert.equal((await f.publisher.list())[0].revoked, true);
  assert.deepEqual(f.calls, []);
});

test("operator review digest and overlapping policy protections are fail closed", async t => {
  const f = await fixture(t);
  const preview = await f.publisher.preview(plan());
  await assert.rejects(f.publisher.issue({ ...plan(), principal: "different" }, preview.plan_sha256),
    { code: "STANDING_POLICY_APPROVAL_MISMATCH" });
  await assert.rejects(f.publisher.preview({ ...plan(), scopes: [{ ...scope(first), workstream_id: unrelated.workstream_id }] }),
    { code: "STANDING_WORKSPACE_UNAVAILABLE" });
  await assert.rejects(f.publisher.preview({ ...plan(), expires_at_ms: 100 + 31 * 86400000 }),
    { code: "INVALID_STANDING_POLICY_PLAN" });
  const issued = await f.approve();
  await assert.rejects(f.publisher.issue(plan(), preview.plan_sha256), { code: "STANDING_POLICY_SCOPE_ALREADY_APPROVED" });
  await f.publisher.revoke(issued.policy_id);
  const replacement = await f.approve();
  assert.notEqual(replacement.policy_id, issued.policy_id);
  assert.equal((await f.adapt(source("replacement"))).standing_authorization.policy_id, replacement.policy_id);
});

test("explicit nonexpiring policy survives time and restart, but never revocation or scope changes", async t => {
  const f = await fixture(t);
  const permanent = { ...plan(), expires_at_ms: null };
  const preview = await f.publisher.preview(permanent);
  assert.equal(preview.plan.expires_at_ms, null);
  await assert.rejects(f.publisher.issue(plan(), preview.plan_sha256),
    { code: "STANDING_POLICY_APPROVAL_MISMATCH" });
  const issued = await f.publisher.issue(permanent, preview.plan_sha256);
  const before = await f.adapt(source("before"));
  await f.controller().submit(before, { authentication });
  f.setTime(100 + 365 * 86400000);
  const worker = f.controller();
  const pending = await worker.discover();
  assert.equal(pending.length, 1);
  assert.equal((await worker.execute(pending[0].intent)).state.status, "COMPLETED");
  const after = await f.adapt(source("after-year"));
  assert.equal(after.standing_authorization.policy_id, issued.policy_id);
  assert.equal(after.task_authorization_id, undefined);
  assert.equal((await f.publisher.list())[0].expired, false);
  await assert.rejects(f.approve({ ...plan(), expires_at_ms: 100 + 366 * 86400000 }),
    { code: "STANDING_POLICY_SCOPE_ALREADY_APPROVED" });
  await assert.rejects(f.adapt(source("outside-permanent", unrelated)), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.adapt(source("wrong-principal"), { ...authentication, principal: "other" }),
    { code: "PERMISSION_DENIED" });
  f.contexts.set(first.workspace_id, { ...first, healthy: false });
  // Ingress rejects an unhealthy workspace before policy binding; the reader
  // independently refuses an already-bound intent at the dispatch boundary.
  await assert.rejects(f.adapt(source("unhealthy")), { code: "WORKSPACE_IDENTITY_MISMATCH" });
  await assert.rejects(f.reader().authorize(after), { code: "PERMISSION_DENIED" });
  f.contexts.set(first.workspace_id, first);
  await f.controller().submit(after, { authentication });
  await f.publisher.revoke(issued.policy_id);
  assert.equal((await f.controller().execute(after)).state.last_error.code, "PERMISSION_DENIED");
  await assert.rejects(f.adapt(source("after-revoke-permanent")), { code: "PERMISSION_DENIED" });
  assert.equal((await f.publisher.list())[0].revoked, true);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.journal.status()).chain_verified, true);
});

test("permanence requires explicit null; malformed expiry and overlapping finite policies fail closed", async t => {
  const f = await fixture(t);
  const { expires_at_ms, ...omitted } = plan();
  for (const candidate of [omitted, { ...plan(), expires_at_ms: "never" },
    { ...plan(), expires_at_ms: false }, { ...plan(), expires_at_ms: 0 },
    { ...plan(), expires_at_ms: 100 + 31 * 86400000 }]) {
    await assert.rejects(f.publisher.preview(candidate), { code: "INVALID_STANDING_POLICY_PLAN" });
  }
  const finite = await f.approve();
  await assert.rejects(f.approve({ ...plan(), expires_at_ms: null }), { code: "STANDING_POLICY_SCOPE_ALREADY_APPROVED" });
  f.setTime(1000);
  assert.equal((await f.publisher.list()).find(p => p.policy_id === finite.policy_id).expired, true);
  const permanent = await f.approve({ ...plan(), expires_at_ms: null });
  assert.equal((await f.adapt(source("replacement-after-expiry"))).standing_authorization.policy_id, permanent.policy_id);
  f.setTime(999);
  // Clock rollback must not make the newer permanent record usable before issuance.
  await assert.rejects(f.reader().authorize({ ...(await f.adapt(source("old-record"))),
    standing_authorization: { policy_id: permanent.policy_id, policy_sha256: permanent.policy_sha256, principal } }),
    { code: "PERMISSION_DENIED" });
});

test("unified autonomous ingress binds an existing policy without caller authorization IDs", async t => {
  const f = await fixture(t);
  const auto = (id, ws = first, overrides = {}) => source(id, ws, { request_kind: "autonomous_engineering", ...overrides });
  const policy = await f.approve({ ...plan(), expires_at_ms: null });
  const neverFallback = () => assert.fail("standing policy must not use legacy binding");
  const bound = await f.adapt(auto("unified"), authentication, neverFallback);
  const legacy = await f.adapt(source("unified"));
  assert.deepEqual(bound, legacy);
  assert.equal(bound.task_authorization_id, undefined);
  assert.equal(bound.standing_authorization.policy_id, policy.policy_id);
  await f.controller().submit(bound, { authentication });
  assert.equal((await f.controller().execute(bound)).state.status, "COMPLETED");
  assert.equal(f.calls.length, 1);
  // An existing policy is not silently bypassed by requesting additional capabilities.
  await assert.rejects(f.adapt(auto("extra-capability", first, {
    requested_actions: [{ step_id: "verify", capability: "verification.focused", input: { suite: "mcp_hermetic_core" } }],
  }), authentication, neverFallback), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.adapt(auto("forged", first, { standing_authorization: bound.standing_authorization }),
    authentication, neverFallback), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.adapt(auto("local"), { ...authentication, local: true }, neverFallback),
    { code: "PERMISSION_DENIED" });
  await f.publisher.revoke(policy.policy_id);
  await assert.rejects(f.adapt(auto("revoked"), authentication, neverFallback), { code: "PERMISSION_DENIED" });
});

test("automatic legacy binding is consulted only for verified absence of standing history", async t => {
  const f = await fixture(t);
  const auto = (id, ws = first) => source(id, ws, { request_kind: "autonomous_engineering" });
  const seen = [];
  const oldBinding = async (request, identity) => {
    seen.push({ request, identity });
    // Exercise selection, not authorization. An independent binding must still approve.
    throw Object.assign(new Error("LEGACY_BINDING_NOT_APPROVED"), { code: "LEGACY_BINDING_NOT_APPROVED" });
  };
  await assert.rejects(f.adapt(auto("no-history"), authentication, oldBinding), { code: "LEGACY_BINDING_NOT_APPROVED" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].identity.authenticatedPrincipal, principal);
  const policy = await f.approve();
  await assert.rejects(f.adapt(auto("unrelated", unrelated), authentication, oldBinding), { code: "LEGACY_BINDING_NOT_APPROVED" });
  assert.equal(seen.length, 2);
  f.setTime(1000);
  await assert.rejects(f.adapt(auto("expired"), authentication, oldBinding), { code: "PERMISSION_DENIED" });
  assert.equal(seen.length, 2);
  const file = path.join(f.grants, policy.policy_id + ".approved.json");
  await writeFile(file, "invalid JSON");
  await assert.rejects(f.adapt(auto("corrupt-store", unrelated), authentication, oldBinding), { code: "PERMISSION_DENIED" });
  assert.equal(seen.length, 2);
  assert.deepEqual(f.calls, []);
});

const projectPlan = (overrides = {}) => ({
  schema_version: 2, project_id: "writer_workbench", scope: "project_bootstrap", principal,
  capabilities: ["filesystem.write", "filesystem.read"], expires_at_ms: null, ...overrides,
});
function bootstrapIntent(intent_id) {
  const begin = { step_id: "begin", capability: "workspace.begin_workstream", input: { label: "R16 bootstrap fixture" },
    idempotency_key: "begin-" + intent_id, depends_on: [] };
  const isolate = { step_id: "isolate", capability: "workspace.create_isolated", input: {},
    idempotency_key: "isolate-" + intent_id, depends_on: ["begin"] };
  return createExecutionIntent({
    schema_version: 1, bootstrap: true, intent_id, goal: "Register an isolated engineering workspace",
    context: { project_id: "writer_workbench", workspace_id: "dev_workspace_shared_repository_v1", workstream_id: null },
    requested_actions: [begin, isolate], constraints: [],
    permissions: { read: false, workspace_create: true, write: false, tests: false, commit: false, integrate: false, push: false },
    mutation_plan: [begin, isolate].map(action => ({ step_id: action.step_id, target: "bootstrap_workstream",
      expected_change: "Register the exact workspace lifecycle", input_sha256: hashExecutionInput(action.input) })),
    verification: { focused: [], affected: [], full: [] }, completion_conditions: ["Record durable workspace identity"],
    decision_boundaries: [...REQUIRED_DECISION_BOUNDARIES],
  });
}

test("one operator project approval covers multiple fresh workspaces while exact legacy scopes stay bounded", async t => {
  const f = await fixture(t);
  const legacy = await f.approve({ ...plan(), scopes: [scope(first)] });
  const project = await f.approve(projectPlan());
  const fresh = workspace("8", "9");
  const prior = await f.adapt(source("legacy-after-project", first));
  assert.equal(prior.standing_authorization.policy_id, legacy.policy_id);
  assert.equal(await f.reader().selectForBootstrap("other"), undefined);
  assert.equal(await f.reader().selectForBootstrap(principal), project.policy_sha256);
  await assert.rejects(f.approve(projectPlan()), { code: "STANDING_POLICY_SCOPE_ALREADY_APPROVED" });
  await assert.rejects(f.publisher.preview(projectPlan({ project_id: "different-project" })), { code: "INVALID_STANDING_POLICY_PLAN" });
  await assert.rejects(f.adapt(source("existing-unbound", second)), { code: "PERMISSION_DENIED" });
  const newWorkspaces = [second, fresh].map(ws => ({ ...ws, bootstrap_policy_sha256: project.policy_sha256 }));
  for (const ws of newWorkspaces) f.contexts.set(ws.workspace_id, ws);
  await assert.rejects(f.approve({ ...plan(), scopes: [scope(second)] }), { code: "STANDING_POLICY_SCOPE_ALREADY_APPROVED" });
  for (const [index, ws] of newWorkspaces.entries()) {
    const request = source("project-write-" + index, ws, { request_kind: "autonomous_engineering" });
    const bound = await f.adapt(request);
    assert.equal(bound.standing_authorization.policy_id, project.policy_id);
    await f.reader().authorize(bound);
    await assert.rejects(f.adapt(request, { ...authentication, principal: "other" }), { code: "PERMISSION_DENIED" });
  }
  const ws = newWorkspaces[0];
  const existing = await f.adapt(source("revoke-project", ws));
  await f.controller().submit(existing, { authentication });
  await f.publisher.revoke(project.policy_id);
  const replacement = await f.approve(projectPlan());
  assert.equal(await f.reader().selectForBootstrap(principal), replacement.policy_sha256);
  await assert.rejects(f.reader().authorize(existing), { code: "PERMISSION_DENIED" });
  await assert.rejects(f.adapt(source("revoked-workspace", ws, { request_kind: "autonomous_engineering" }), authentication,
    () => assert.fail("revoked matching project policy cannot fall back")), { code: "PERMISSION_DENIED" });
  const result = await f.controller().execute(existing);
  assert.equal(result.state.last_error.code, "PERMISSION_DENIED");
  assert.equal(f.calls.length, 0);
});

test("authenticated bootstrap policy provenance survives restart without changing caller keys", async t => {
  const f = await fixture(t);
  const historical = bootstrapIntent("existing-legacy-bootstrap");
  const legacy = await f.controller().admit(historical);
  const original = bootstrapIntent("authenticated-project");
  const approved = await f.approve(projectPlan());
  const admitted = await f.controller().submit(original, { authentication });
  assert.deepEqual(admitted.intent, original);
  const pending = await f.controller().discover();
  const proof = (await f.journal.readExecutionProjections()).find(event =>
    event.execution_projection.state.operation_id === admitted.state.operation_id && event.execution_projection.revision === 1);
  assert.equal(proof.result.bootstrap_policy_sha256, approved.policy_sha256);
  assert.equal(proof.result.bootstrap_principal_sha256, hashExecutionInput(principal));
  assert.equal(pending.find(item => item.state.operation_id === admitted.state.operation_id).state.intent_hash, admitted.state.intent_hash);
  await assert.rejects(f.controller().submit(original, { authentication: { ...authentication, principal: "other" } }),
    { code: "PERMISSION_DENIED" });
  await assert.rejects(f.controller().submit(original), { code: "PERMISSION_DENIED" });
  const replayedLegacy = await f.controller().submit(historical, { authentication });
  assert.equal(replayedLegacy.state.operation_id, legacy.state.operation_id);
  assert.equal((await f.journal.readExecutionProjections()).find(event =>
    event.execution_projection.state.operation_id === legacy.state.operation_id).result.bootstrap_policy_sha256, undefined);
  await f.publisher.revoke(approved.policy_id);
  assert.equal((await f.controller().submit(original, { authentication })).state.operation_id, admitted.state.operation_id);
});

test("a workspace with missing or rewritten bootstrap evidence never enters automatic legacy binding", async t => {
  const f = await fixture(t);
  const approved = await f.approve(projectPlan());
  f.contexts.set(second.workspace_id, { ...second, bootstrap_policy_sha256: approved.policy_sha256 });
  const file = path.join(f.grants, approved.policy_id + ".approved.json");
  const changed = JSON.parse(await readFile(file, "utf8"));
  changed.plan.capabilities = ["filesystem.write"];
  changed.plan_sha256 = hashExecutionInput(changed.plan);
  await writeFile(file, JSON.stringify(changed));
  const auto = id => source(id, second, { request_kind: "autonomous_engineering" });
  const forbiddenFallback = () => assert.fail("unresolved bootstrap proof must not use automatic legacy binding");
  await assert.rejects(f.adapt(auto("rewritten-policy"), authentication, forbiddenFallback), { code: "PERMISSION_DENIED" });
  await rm(file);
  await assert.rejects(f.adapt(auto("missing-policy"), authentication, forbiddenFallback), { code: "PERMISSION_DENIED" });
  const exact = await f.approve({ ...plan(), scopes: [scope(second)] });
  assert.equal((await f.adapt(auto("operator-exact-policy"))).standing_authorization.policy_id, exact.policy_id);
});
