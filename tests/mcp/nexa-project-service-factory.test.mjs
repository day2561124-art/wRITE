import test, {describe} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,rm,symlink,unlink,rmdir,writeFile,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {createNexaProjectServiceFactory} from "../../server/src/nexa-project-service-factory.mjs";
import {createNexaProjectWorkspaceRouter} from "../../server/src/nexa-project-workspace-router.mjs";
import {createProjectWorkstreamRegistryCodec,decodeWorkstreamRegistryBytes,createProjectWorkstreamLifecycleStore} from "../../server/src/mcp-development-workstream-tools.mjs";

const error=code=>({code});
async function fixture(t) {
  // Keep physical Journal and transaction staging paths below the
  // Windows AppContainer monitor's legacy .NET path limit.
  const temp=await mkdtemp(path.join(tmpdir(),"s-"));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const root=await import("node:fs/promises").then(fs=>fs.realpath(temp));
  const stateRoot=path.join(root,"state"),worktreeRoot=path.join(root,"worktrees");
  const project=async (c,legacy=false)=>{
    const repo=path.join(root,"repo-"+c); await mkdir(repo);
    const id=legacy?"writer_workbench":"nexa_project_"+c.repeat(32);
    return {project_id:id,repository_id:"nexa_repository_"+c.repeat(32),revision:2,registry_revision:3,
      root:repo,remote:"https://github.com/example/"+c+".git",branch:legacy?"main":"trunk",
      profile:"node",state_namespace:id,state:"active"};
  };
  await mkdir(stateRoot);await mkdir(worktreeRoot);
  const a=await project("a"),b=await project("b"),legacy=await project("c",true);
  const calls=[];
  function graph(spec) {
    calls.push(spec);
    return {binding:spec.binding,layout:spec.layout,policy:spec.policy,services:{
      workstream:{async resolveExecutionContext(input,opts){return {input,opts,project_id:spec.binding.project_id};}},
      journal:{},checkpoint:{},transaction:{},git:{}}};
  }
  const make=opts=>createNexaProjectServiceFactory({stateRoot,worktreeRoot,buildGraph:graph,...opts});
  return {a,b,legacy,stateRoot,worktreeRoot,calls,graph,make};
}
test("single-flight composition and distinct project stores, services and Git policies",async t=>{
  const f=await fixture(t),factory=f.make();
  const [a,again,b]=await Promise.all([factory.getProjectServices(f.a),
    factory.getProjectServices({...f.a,registry_revision:4}),factory.getProjectServices(f.b)]);
  assert.equal(a,again);assert.equal(f.calls.length,2);
  assert.notEqual(a.layout.journal_root,b.layout.journal_root);
  assert.notEqual(a.layout.checkpoint_root,b.layout.checkpoint_root);
  assert.notEqual(a.layout.worktree_root,b.layout.worktree_root);
  for(const key of Object.keys(a.services))assert.notEqual(a.services[key],b.services[key]);
  assert.equal(b.policy.targetBranch,"trunk");assert.equal(a.policy.canonicalUrl,f.a.remote);
  assert.ok(Object.isFrozen(a.layout));assert.ok(Object.isFrozen(a.services));
});
test("stale revision and changed repository identity cannot create parallel graph over old stores",async t=>{
  const f=await fixture(t),factory=f.make();await factory.getProjectServices(f.a);
  await assert.rejects(factory.getProjectServices({...f.a,revision:3}),error("PROJECT_SERVICE_REBIND_REQUIRED"));
  await assert.rejects(factory.getProjectServices({...f.b,repository_id:f.a.repository_id}),error("PROJECT_SERVICE_REPOSITORY_COLLISION"));
  await assert.rejects(factory.getProjectServices({...f.b,root:f.a.root}),error("PROJECT_SERVICE_REPOSITORY_COLLISION"));
  assert.equal(f.calls.length,1);
});
test("legacy requires explicit adapter and does not fall back to ordinary graph builder",async t=>{
  const f=await fixture(t);
  await assert.rejects(f.make().getProjectServices(f.legacy),error("LEGACY_SERVICE_ADAPTER_REQUIRED"));
  let legacyCalled=0;
  const factory=f.make({buildLegacyGraph:spec=>{legacyCalled++;assert.equal(spec.migration_mode,"explicit_legacy_adapter");return f.graph(spec);}});
  const a=await factory.getProjectServices(f.legacy);
  assert.equal(legacyCalled,1);assert.equal(a.project_id,"writer_workbench");
  const shared="dev_workspace_shared_repository_v1";
  await a.resolveExecutionContext({workspace_id:shared});
  await assert.rejects(a.resolveExecutionContext({workspace_id:shared},{mutation:true}),error("PROJECT_WORKSPACE_SCOPE_REQUIRED"));
});
test("mismatched binding or shared service instances fail without publication",async t=>{
  const f=await fixture(t);
  const invalid=f.make({buildGraph:spec=>({...f.graph(spec),binding:{...spec.binding}})});
  await assert.rejects(invalid.getProjectServices(f.a),error("PROJECT_SERVICE_GRAPH_SCOPE_MISMATCH"));
  const common={};
  const reused=f.make({buildGraph:spec=>{const g=f.graph(spec);g.services.journal=common;return g;}});
  await reused.getProjectServices(f.a);
  await assert.rejects(reused.getProjectServices(f.b),error("PROJECT_SERVICE_INSTANCE_REUSE"));
  await assert.rejects(reused.getProjectServices(f.b),error("PROJECT_SERVICE_INSTANCE_REUSE"));
});
test("workspace requests cannot select root, shell, or cross-project shared workspace",async t=>{
  const f=await fixture(t),a=await f.make().getProjectServices(f.a);
  const workspace_id="dev_workspace_"+"a".repeat(24);
  const c=await a.resolveExecutionContext({workspace_id},{mutation:true});
  assert.deepEqual(c.input,{workspace_id});assert.equal(c.opts.mutation,true);
  await assert.rejects(a.resolveExecutionContext({workspace_id,root:f.b.root}),error("PROJECT_WORKSPACE_SCOPE_REQUIRED"));
  await assert.rejects(a.resolveExecutionContext({workspace_id},{command:"test"}),error("PROJECT_WORKSPACE_SCOPE_REQUIRED"));
  await assert.rejects(a.resolveExecutionContext({workspace_id:"dev_workspace_shared_repository_v1"}),error("PROJECT_WORKSPACE_SCOPE_REQUIRED"));
});
test("failed graph construction is quarantined and cannot automatically retry",async t=>{
  const f=await fixture(t);let attempts=0;
  const factory=f.make({buildGraph:()=>{attempts++;throw Error("builder failed");}});
  await assert.rejects(factory.getProjectServices(f.a),/builder failed/);
  await assert.rejects(factory.getProjectServices(f.a),/builder failed/);
  assert.equal(attempts,1);
});
test("repository and namespace root overlaps are denied",async t=>{
  const f=await fixture(t);
  assert.throws(()=>createNexaProjectServiceFactory({stateRoot:f.stateRoot,worktreeRoot:f.stateRoot,buildGraph:f.graph}),error("PROJECT_SERVICE_HOST_CONFIGURATION_REQUIRED"));
  await assert.rejects(f.make().getProjectServices({...f.a,root:f.stateRoot}),error("PROJECT_SERVICE_ROOT_OVERLAP"));
  const namespace=path.join(f.stateRoot,f.a.project_id);
  await symlink(f.b.root,namespace,process.platform==="win32"?"junction":"dir");
  try {
    await assert.rejects(f.make().getProjectServices(f.a),error("UNSAFE_SERVICE_ROOT"));
  } finally {
    if(process.platform==="win32") await rmdir(namespace);
    else await unlink(namespace);
  }
});

test("project workstream codec preserves legacy checksum format and binds the derived isolated workspace mapping",async t=>{
  const f=await fixture(t),factory=f.make(),a=await factory.getProjectServices(f.a),b=await factory.getProjectServices(f.b);
  const binding=g=>({project_id:g.project_id,repository_id:g.repository_id,project_revision:g.project_revision,repository_root:g.repository_root});
  const codec=g=>createProjectWorkstreamRegistryCodec({binding:binding(g),layout:g.layout});
  const ca=codec(a),cb=codec(b),workspace_id="dev_workspace_"+"1".repeat(24),
    workstream_id="dev_workstream_20261210-000000_"+"2".repeat(12),
    now="2026-12-10T00:00:00.000Z",head="3".repeat(40);
  const record={schema_version:1,workstream_id,revision:7,label:"fixture",purpose:"primary",
    state:"active",mode:"isolated",base_head:head,created_at:now,updated_at:now,last_activity_at:now,
    parent_workstream_id:null,depends_on:[],declared_scope:[],metadata:{},workspace_id,
    workspace:{workspace_id,workstream_id,workspace_type:"isolated_worktree",state:"active",repository_root:".",
      worktree_relative_path:ca.workspaceRelativePath(workspace_id),branch_name:"dev-ws/"+workspace_id.slice("dev_workspace_".length),
      base_head:head,created_at:now,updated_at:now,locked:true,lock_reason:"fixture",git_worktree_head:head,revision:1,last_error:null}};
  const registry={schema_version:1,revision:7,updated_at:now,workstreams:[record]};
  const bytes=ca.encode(registry),decoded=ca.decode(Buffer.from(bytes));
  assert.equal(decoded.workstreams[0].workspace.worktree_relative_path,
    path.relative(a.repository_root,path.join(a.layout.worktree_root,workspace_id)).replaceAll(path.sep,"/"));
  assert.notEqual(ca.workspaceRelativePath(workspace_id),cb.workspaceRelativePath(workspace_id));
  assert.equal(ca.encode(decoded),bytes);
  assert.throws(()=>cb.decode(Buffer.from(bytes)),/workspace worktree_relative_path/);
  assert.throws(()=>decodeWorkstreamRegistryBytes(Buffer.from(bytes)),/workspace worktree_relative_path/);
  const legacy=structuredClone(decoded);
  legacy.workstreams[0].workspace.worktree_relative_path="../.writer-workbench-worktrees/"+workspace_id;
  assert.throws(()=>ca.encode(legacy),/workspace worktree_relative_path/);
  const corrupt=JSON.parse(bytes);corrupt.workstreams[0].label="changed";
  assert.throws(()=>ca.decode(Buffer.from(JSON.stringify(corrupt))),/checksum mismatch/);
  const duplicate=structuredClone(decoded);
  const second=structuredClone(record);second.workstream_id="dev_workstream_20261210-000000_"+"4".repeat(12);
  second.workspace.workstream_id=second.workstream_id;duplicate.workstreams.push(second);
  assert.throws(()=>ca.encode(duplicate),/DUPLICATE_PROJECT_WORKSPACE_ID/);
  const shared=structuredClone(decoded);
  shared.workstreams[0].mode="shared";shared.workstreams[0].workspace_id="dev_workspace_shared_repository_v1";shared.workstreams[0].workspace=null;
  assert.throws(()=>ca.encode(shared),/PROJECT_SHARED_WORKSPACE_DENIED/);
  assert.throws(()=>createProjectWorkstreamRegistryCodec({binding:binding(a),layout:b.layout}),error("PROJECT_WORKSTREAM_CODEC_SCOPE_REQUIRED"));
  assert.throws(()=>createProjectWorkstreamRegistryCodec({binding:binding(a),layout:{...a.layout,workstream_registry:b.layout.workstream_registry}}),error("PROJECT_WORKSTREAM_CODEC_SCOPE_REQUIRED"));
});

async function lifecycleFixture(t) {
  const f=await fixture(t),factory=f.make(),a=await factory.getProjectServices(f.a),b=await factory.getProjectServices(f.b);
  const now="2026-12-10T00:00:00.000Z",head="3".repeat(40);
  async function seed(g) {
    await mkdir(g.layout.state_root,{recursive:true});
    const codec=createProjectWorkstreamRegistryCodec({binding:g,layout:g.layout}),
      workspace_id="dev_workspace_"+g.project_id.at(-1).repeat(24),
      workstream_id="dev_workstream_20261210-000000_"+g.project_id.at(-1).repeat(12);
    const record={schema_version:1,workstream_id,revision:7,label:"fixture",purpose:"primary",
      state:"active",mode:"isolated",base_head:head,created_at:now,updated_at:now,last_activity_at:now,
      parent_workstream_id:null,depends_on:[],declared_scope:[],metadata:{},workspace_id,
      workspace:{workspace_id,workstream_id,workspace_type:"isolated_worktree",state:"active",repository_root:".",
        worktree_relative_path:codec.workspaceRelativePath(workspace_id),branch_name:"dev-ws/"+workspace_id.slice("dev_workspace_".length),
        base_head:head,created_at:now,updated_at:now,locked:true,lock_reason:"fixture",git_worktree_head:head,revision:1,last_error:null}};
    await writeFile(g.layout.workstream_registry,codec.encode({schema_version:1,revision:7,updated_at:now,workstreams:[record]}));
    const context={project_id:g.project_id,repository_id:g.repository_id,project_revision:g.project_revision,
      workspace_revision:1,workspace_id,workstream_id};
    return {g,codec,context,store:createProjectWorkstreamLifecycleStore({graph:g}),path:g.layout.workstream_registry};
  }
  return {a:await seed(a),b:await seed(b)};
}
function publication(c,r,operation,next_state) {
  return {request:{principal:"fixture",context:c,workstream_revision:r,operation},next_state,
    next_context:{...c,workspace_revision:c.workspace_revision+1},next_workstream_revision:r+1};
}
// Independent temporary roots allow both physical workflows to make progress
// within the fixed runner deadline. No shared mocks or process-wide overrides.
describe("independent scoped service graphs",{concurrency:2},()=>{
test("concrete scoped factory composes provisioned journals, ownership and exact transaction observation",async t=>{
  const {a,b}=await lifecycleFixture(t);
  const {createNexaScopedProjectServiceFactory}=await import("../../server/src/nexa-project-service-factory.mjs");
  const {createProjectFileTransactions,createTransactionId}=await import("../../server/src/file-transactions.mjs");
  const stateRoot=path.dirname(a.g.layout.state_root),worktreeRoot=path.dirname(a.g.layout.worktree_root);
  const project=x=>({project_id:x.g.project_id,repository_id:x.g.repository_id,revision:x.g.project_revision,
    registry_revision:3,root:x.g.repository_root,state:"active",state_namespace:x.g.project_id,
    remote:x.g.policy.canonicalUrl,branch:x.g.policy.targetBranch,profile:x.g.policy.profile});
  const paths=x=>{const root=path.join(x.g.layout.worktree_root,x.context.workspace_id),common=path.join(x.g.repository_root,".git");
    return {root,common,gitDir:path.join(common,"worktrees",x.context.workspace_id),head:"3".repeat(40),
      branch:"dev-ws/"+x.context.workspace_id.slice("dev_workspace_".length)};};
  for(const x of [a,b]){
    const p=paths(x);await mkdir(p.root,{recursive:true});await mkdir(p.gitDir,{recursive:true});
  }
  let statusFault={};
  let calls=0,statusA="?? snapshot.txt\0";
  const gitRunner=async(args,{cwd})=>{
    calls++;
    const x=[a,b].find(x=>cwd===x.g.repository_root||cwd===paths(x).root);
    assert.ok(x);
    const p=paths(x);
    if(args[0]==="status"){
      assert.deepEqual(args,["status","--porcelain=v1","-z","--untracked-files=all"]);
      assert.equal(cwd,paths(x).root);
      return {stdout:x===a?statusA:"",exit_code:0,...statusFault};
    }
    if(args[0]==="check-ignore"){
      assert.deepEqual(args,["check-ignore","--quiet","--","server/empty"]);
      assert.equal(cwd,paths(a).root);
      return {stdout:"",exit_code:1};
    }
    if(args[0]==="worktree")return {stdout:["worktree "+p.root,"HEAD "+p.head,"branch refs/heads/"+p.branch,"locked fixture","",""].join("\0"),exit_code:0};
    return {stdout:({"--show-toplevel":p.root,"--git-dir":p.gitDir,"--git-common-dir":p.common,"--verify":p.head,"--quiet":p.branch}[args[1]])+"\n",exit_code:0};
  };
  let checkpointAllowed=false,journalAllowed=true;
  const make=()=>createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,gitRunner,
    authorizeJournalMutation:async()=>journalAllowed,
    checkpointMode:"create",authorizeCheckpointCreate:async scope=>checkpointAllowed&&scope.workspace_id===a.context.workspace_id});
  assert.throws(()=>createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,gitRunner,checkpointMode:"create"}),error("PROJECT_CHECKPOINT_HOST_CONFIGURATION_REQUIRED"));
  assert.throws(()=>createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,gitRunner,authorizeCheckpointCreate:()=>true}),error("PROJECT_CHECKPOINT_HOST_CONFIGURATION_REQUIRED"));
  await assert.rejects(make().getProjectServices(project(a)),{code:"ENOENT"});
  await assert.rejects(readFile(path.join(a.g.layout.journal_root,"head.json")),{code:"ENOENT"});
  for(const x of [a,b]){
    await mkdir(path.join(x.g.layout.journal_root,"events"),{recursive:true});
    await writeFile(path.join(x.g.layout.journal_root,"head.json"),JSON.stringify({schema_version:1,latest_sequence:0,latest_event_id:null,latest_event_hash:null}));
  }
  const factory=make(),[ga,gb]=await Promise.all([factory.getProjectServices(project(a)),factory.getProjectServices(project(b))]);
  assert.equal(calls,0);
  assert.notEqual(ga.services.journal,gb.services.journal);
  assert.notEqual(ga.services.journal.storageRoot,gb.services.journal.storageRoot);
  assert.equal(ga.services.checkpoint.available,true);
  assert.equal(ga.services.checkpoint.read_only,false);
  assert.notEqual(ga.services.checkpoint,gb.services.checkpoint);
  assert.equal(ga.services.checkpoint.gc,undefined);
  assert.equal(ga.services.checkpoint.recover,undefined);
  await assert.rejects(ga.services.checkpoint.list(),{code:"ENOENT"});
  await assert.rejects(readFile(path.join(ga.layout.checkpoint_root,"registry.json")),{code:"ENOENT"});
  const disabled=await createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,gitRunner}).getProjectServices(project(a));
  assert.equal(disabled.services.checkpoint.available,false);
  const reader=await createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,gitRunner,checkpointMode:"read_only"}).getProjectServices(project(a));
  assert.equal(reader.services.checkpoint.read_only,true);
  assert.equal(reader.services.checkpoint.create,undefined);
  await assert.rejects(reader.services.checkpoint.list(),{code:"ENOENT"});
  await assert.rejects(ga.services.git.observe(["check-ignore","--quiet","--","server/empty"],{cwd:paths(a).root}),error("PROJECT_GIT_OBSERVATION_SCOPE_REQUIRED"));
  assert.equal(ga.services.journal.initialize,undefined);
  assert.equal(ga.services.journal.reconcileDangling,undefined);
  await assert.rejects(ga.services.journal.recoverExecutionPublication(),error("PROJECT_RECOVERY_NOT_ENABLED"));
  assert.deepEqual(await ga.services.journal.execution.readExecutionProjections(),[]);
  await assert.rejects(ga.services.git.observe(["status"],{cwd:paths(a).root}),error("PROJECT_GIT_OBSERVATION_SCOPE_REQUIRED"));
  await assert.rejects(ga.services.git.observe(["rev-parse","--verify","HEAD"],{cwd:paths(b).root}),error("PROJECT_GIT_OBSERVATION_SCOPE_REQUIRED"));
  const resolve=x=>x===a?ga.resolveExecutionContext({workspace_id:a.context.workspace_id},{mutation:true}):gb.resolveExecutionContext({workspace_id:b.context.workspace_id});
  assert.equal((await resolve(a)).current_head,paths(a).head);
  assert.equal((await resolve(b)).root,paths(b).root);
  const tx=createProjectFileTransactions({graph:ga,workspaceRoot:paths(a).root});
  const lock=await tx.acquireProjectLock(createTransactionId());
  try{
    await assert.rejects(resolve(a),error("PROJECT_WORKSPACE_TRANSACTION_UNAVAILABLE"));
    assert.equal((await resolve(b)).root,paths(b).root);
    await tx.runWithProjectLock(lock,async()=>assert.equal((await resolve(a)).root,paths(a).root));
  } finally{await tx.releaseProjectLock(lock);}
  const {computeWorkspaceSnapshot}=await import("../../server/src/mcp-development-journal-tools.mjs");
  const {createHash}=await import("node:crypto");
  const snapshots=ga.services.git;
  assert.equal(await ga.services.transaction.assertCaptureFence(a.context),false);
  await assert.rejects(snapshots.captureSnapshot(a.context),error("PROJECT_SNAPSHOT_FENCE_REQUIRED"));
  await assert.rejects(snapshots.captureSnapshot(b.context),error("PROJECT_SNAPSHOT_SCOPE_MISMATCH"));
  await assert.rejects(snapshots.captureSnapshot({...a.context,root:paths(b).root}),error("PROJECT_SNAPSHOT_SCOPE_MISMATCH"));
  await assert.rejects(snapshots.observe(["status","--porcelain=v1","-z","--untracked-files=all"],{cwd:paths(a).root}),error("PROJECT_GIT_OBSERVATION_SCOPE_REQUIRED"));
  await assert.rejects(computeWorkspaceSnapshot({...a.context,root:paths(a).root}),error("PROJECT_SNAPSHOT_BINDING_REQUIRED"));
  await writeFile(path.join(paths(a).root,"snapshot.txt"),"scoped content");
  const captureLock=await tx.acquireProjectLock(createTransactionId());
  try{
    await tx.runWithProjectLock(captureLock,async()=>{
      assert.equal(await ga.services.transaction.assertCaptureFence(a.context),true);
      assert.equal(await gb.services.transaction.assertCaptureFence(b.context),false);
      await assert.rejects(gb.services.git.captureSnapshot(b.context),error("PROJECT_SNAPSHOT_FENCE_REQUIRED"));
      for(const fault of [{exit_code:undefined},{exit_code:1},{exit_code:null},{timed_out:true},
        {signal:"SIGTERM"},{stdout_truncated:true},{stderr_truncated:true},{execution_ok:false}]){
        statusFault=fault;
        await assert.rejects(snapshots.captureSnapshot(a.context),error("PROJECT_SNAPSHOT_GIT_OBSERVATION_INVALID"));
      }
      statusFault={};
      const snapshot=await snapshots.captureSnapshot(a.context);
      assert.equal(snapshot.head,paths(a).head);
      assert.equal(snapshot.manifest.length,1);
      assert.equal(snapshot.manifest[0].sha256,createHash("sha256").update("scoped content").digest("hex"));
      assert.equal(snapshot.diagnostics.fingerprint_cache_source,"none");
      assert.equal(snapshot.diagnostics.fingerprint_cache_published,false);
      assert.equal(snapshot.diagnostics.fingerprint_cache_persistent_published,false);
      assert.equal(snapshot.diagnostics.authority_available,false);
    });
  }finally{await tx.releaseProjectLock(captureLock);}
  assert.equal(await ga.services.transaction.assertCaptureFence(a.context),false);
  await assert.rejects(snapshots.captureSnapshot(a.context),error("PROJECT_SNAPSHOT_FENCE_REQUIRED"));
  const {createProjectCheckpointSourceCapture}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
  const source=createProjectCheckpointSourceCapture({graph:ga,gitRunner});
  await assert.rejects(source.prepare(a.context),error("PROJECT_CHECKPOINT_FENCE_REQUIRED"));
  await assert.rejects(source.prepare(b.context),error("PROJECT_CHECKPOINT_SCOPE_MISMATCH"));
  await rm(path.join(paths(a).root,"snapshot.txt"));
  await mkdir(path.join(paths(a).root,"server","empty"),{recursive:true});
  const artifact=path.join(paths(a).root,"server","capture.txt");
  await writeFile(artifact,"checkpoint source");
  statusA="?? server/capture.txt\0";
  const sourceLock=await tx.acquireProjectLock(createTransactionId());let prepared;
  try{
    await tx.runWithProjectLock(sourceLock,async()=>{
      prepared=await source.prepare(a.context);
      assert.equal(prepared.capture.artifacts.length,2);
      assert.equal(prepared.capture.logicalBytes,Buffer.byteLength("checkpoint source"));
      assert.deepEqual(prepared.capture.emptyDirectories,["server/empty"]);
      assert.equal(await prepared.assertUnchanged(),true);
      statusA="M  server/capture.txt\0";
      await assert.rejects(source.prepare(a.context),error("CHECKPOINT_UNSUPPORTED_INDEX_STATE"));
      statusA="?? server/capture.txt\0";
      await writeFile(artifact,"changed checkpoint source");
      await assert.rejects(prepared.assertUnchanged(),error("CHECKPOINT_SOURCE_CHANGED"));
    });
  }finally{await tx.releaseProjectLock(sourceLock);}
  await assert.rejects(prepared.assertUnchanged(),error("PROJECT_CHECKPOINT_FENCE_REQUIRED"));
  assert.equal((await ga.services.journal.verify()).events.length,0);
  await assert.rejects(readFile(path.join(ga.layout.checkpoint_root,"registry.json")),{code:"ENOENT"});
  const j=ga.services.journal;
  const probe={operation_type:"filesystem_patch",tool_name:"dev_apply_patch",workspace_id:a.context.workspace_id,
    workstream_id:a.context.workstream_id,targets:[{path:"src/test.txt"}]};
  const unchanged=await readFile(path.join(ga.layout.journal_root,"head.json"));
  await assert.rejects(j.begin({...probe,workspace_id:b.context.workspace_id},a.context),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  await assert.rejects(j.begin(probe),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  await assert.rejects(j.begin({...probe,operation_type:"pi_execution_projection",
    tool_name:"pi.execution.persist"},a.context),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  for(const scope of [b.context,{...a.context,project_revision:a.context.project_revision-1},
    {...a.context,workspace_revision:a.context.workspace_revision+1},{...a.context,workstream_id:b.context.workstream_id}]){
    await assert.rejects(j.begin(probe,scope),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  }
  journalAllowed=false;
  await assert.rejects(j.begin(probe,a.context),error("PROJECT_JOURNAL_AUTHORIZATION_REQUIRED"));
  journalAllowed=true;
  await assert.rejects(disabled.services.journal.begin(probe,a.context),error("PROJECT_JOURNAL_AUTHORIZATION_REQUIRED"));
  await assert.rejects(j.executeReconciled({context:b.context},()=>assert.fail("foreign callback")),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  const {rename:moveDirectory}=await import("node:fs/promises");
  const eventsPath=path.join(ga.layout.journal_root,"events"),moved=eventsPath+".old";
  await moveDirectory(eventsPath,moved);
  await assert.rejects(j.verify(),{code:"ENOENT"});
  await assert.rejects(readFile(eventsPath),{code:"ENOENT"});
  await mkdir(eventsPath);
  await assert.rejects(j.verify(),error("PROJECT_JOURNAL_STORAGE_UNSAFE"));
  await rmdir(eventsPath);await moveDirectory(moved,eventsPath);
  assert.deepEqual(await readFile(path.join(ga.layout.journal_root,"head.json")),unchanged);
  assert.equal((await j.verify()).events.length,0);
  const {createProjectCheckpointReadService}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
  const {canonicalJson}=await import("../../server/src/mcp-development-journal-tools.mjs");
  const hash=value=>createHash("sha256").update(canonicalJson(value)).digest("hex");
  const cp=createProjectCheckpointReadService({graph:ga}),other=createProjectCheckpointReadService({graph:gb});
  const checkpointRoot=ga.layout.checkpoint_root,registryPath=path.join(checkpointRoot,"registry.json");
  assert.equal(cp.read_only,true);
  assert.equal(cp.create,undefined);assert.equal(cp.recover,undefined);assert.equal(cp.gc,undefined);
  await assert.rejects(cp.list(),{code:"ENOENT"});
  await assert.rejects(readFile(registryPath),{code:"ENOENT"});
  const {createProjectCheckpointProvisioner}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
  assert.throws(()=>createProjectCheckpointProvisioner({graph:ga}),error("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED"));
  let provisionAllowed=false;
  const pa=createProjectCheckpointProvisioner({graph:ga,authorizeProvision:scope=>provisionAllowed&&scope.workspace_id===a.context.workspace_id});
  assert.equal(ga.services.checkpoint.provision,undefined);
  await assert.rejects(pa.provision(a.context),error("PROJECT_CHECKPOINT_FENCE_REQUIRED"));
  await assert.rejects(pa.provision(b.context),error("PROJECT_CHECKPOINT_SCOPE_MISMATCH"));
  const initLease=await tx.acquireProjectLock(createTransactionId());
  try{
    await tx.runWithProjectLock(initLease,async()=>{
      await assert.rejects(pa.provision(a.context),error("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED"));
      await assert.rejects(readFile(registryPath),{code:"ENOENT"});
      provisionAllowed=true;
      const receipt=await pa.provision(a.context);
      assert.equal(receipt.initialized,true);
      assert.equal(receipt.registry_revision,0);
      const initial=await readFile(registryPath);
      assert.equal(receipt.registry_sha256,createHash("sha256").update(initial).digest("hex"));
      await assert.rejects(pa.provision(a.context),error("PROJECT_CHECKPOINT_STORE_ALREADY_EXISTS"));
      assert.deepEqual(await readFile(registryPath),initial);
      assert.equal((await j.verify()).events.length,0);
    });
  }finally{await tx.releaseProjectLock(initLease);}
  const bInitTx=createProjectFileTransactions({graph:gb,workspaceRoot:paths(b).root});
  const bInitLease=await bInitTx.acquireProjectLock(createTransactionId());
  try{
    await bInitTx.runWithProjectLock(bInitLease,async()=>{
      const root=gb.layout.checkpoint_root;
      const {readdir:readDirs}=await import("node:fs/promises");
      let allowAfterRoot=false;
      const pb=createProjectCheckpointProvisioner({graph:gb,authorizeProvision:async scope=>{
        assert.deepEqual(scope,b.context);
        if(allowAfterRoot)return true;
        try{await readDirs(root);return false;}catch(e){if(e.code==="ENOENT")return true;throw e;}
      }});
      await assert.rejects(pb.provision(b.context),error("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED"));
      assert.deepEqual(await readDirs(root),[]);
      await assert.rejects(other.list(),{code:"ENOENT"});
      allowAfterRoot=true;
      await assert.rejects(pb.provision(b.context),error("PROJECT_CHECKPOINT_STORE_ALREADY_EXISTS"));
      assert.deepEqual(await readDirs(root),[]);
      // Test fixture only: discard the deliberately incomplete empty root.
      await rm(root,{recursive:true});
      assert.equal((await pb.provision(b.context)).initialized,true);
      assert.equal((await gb.services.journal.verify()).events.length,0);
    });
  }finally{await bInitTx.releaseProjectLock(bInitLease);}
  assert.equal((await cp.list()).total,0);
  assert.equal((await cp.status()).health,"healthy");
  const checkpoint_id="dev_checkpoint_"+"1".repeat(32),now="2026-12-11T00:00:00.000Z";
  const content={schema_version:1,format:"git-head-overlay-v1",git_head:paths(a).head,
    workspace_snapshot_id:"4".repeat(64),artifacts:[],capture_coverage:{complete:true}};
  const checkpoint_content_id=hash(content);
  const operation=await j.begin({operation_type:"checkpoint_create",tool_name:"dev_workspace_create_checkpoint",
    workspace_id:a.context.workspace_id,workstream_id:a.context.workstream_id,
    result:{checkpoint_id,git_head:content.git_head,workspace_snapshot_id:content.workspace_snapshot_id}},a.context);
  const base={schema_version:1,checkpoint_id,checkpoint_content_id,workspace_id:a.context.workspace_id,
    workstream_id:a.context.workstream_id,workstream_base_head:content.git_head,git_head:content.git_head,
    workspace_snapshot_id:content.workspace_snapshot_id,created_at:now,label:null,internal_purpose:null,state:"active",
    artifact_count:0,logical_bytes:0,provenance_operation_id:operation.operation_id};
  const identity={...base,manifest_identity:hash(base)};
  await writeFile(path.join(checkpointRoot,"manifests/content",checkpoint_content_id+".json"),JSON.stringify(content));
  await writeFile(path.join(checkpointRoot,"manifests/checkpoints",checkpoint_id+".json"),JSON.stringify(identity));
  const emptyBytes=await readFile(registryPath);
  await assert.rejects(cp.list(),error("CHECKPOINT_STORE_CORRUPT"));
  assert.deepEqual(await readFile(registryPath),emptyBytes);
  const {schema_version,artifact_count,logical_bytes,workstream_base_head,...entry}=identity;
  entry.deleted_at=null;
  const payload={schema_version:1,revision:1,updated_at:now,checkpoints:[entry]};
  const registry=JSON.stringify({...payload,checksum_sha256:hash(payload)});
  await writeFile(registryPath,registry);
  await assert.rejects(cp.list(),error("PROJECT_CHECKPOINT_PROVENANCE_MISMATCH"));
  const completed=await j.complete(operation.operation_id,{result:{checkpoint_id,checkpoint_content_id,
    manifest_identity:identity.manifest_identity,content:"must-not-persist",secret_content:"must-not-persist"}},a.context);
  assert.equal(completed.result.checkpoint_content_id,checkpoint_content_id);
  assert.equal(completed.result.content,undefined);
  assert.equal(completed.result.secret_content,undefined);
  const persisted=(await j.verify()).events.find(e=>e.operation_id===operation.operation_id&&e.stage==="operation_completed");
  assert.equal(persisted.result.checkpoint_content_id,checkpoint_content_id);
  assert.equal(persisted.result.content,undefined);
  assert.equal(persisted.result.secret_content,undefined);
  assert.equal((await cp.list()).total,1);
  assert.equal((await cp.get({checkpoint_id})).health,"healthy");
  assert.equal((await cp.status()).health,"healthy");
  assert.equal((await other.list()).total,0);
  await assert.rejects(other.get({checkpoint_id}),error("CHECKPOINT_NOT_FOUND"));
  const lockPath=path.join(checkpointRoot,"maintenance.lock");
  await writeFile(lockPath,JSON.stringify({pid:2147483647,hostname:"fixture",acquired_at:now}));
  await assert.rejects(cp.list(),error("CHECKPOINT_STORE_BUSY"));
  assert.ok((await readFile(lockPath)).length);
  await unlink(lockPath);
  const {link}=await import("node:fs/promises");
  const foreignRegistry=path.join(gb.layout.checkpoint_root,"registry.json");
  await unlink(foreignRegistry);await link(registryPath,foreignRegistry);
  try{await assert.rejects(cp.list(),error("CHECKPOINT_STORE_CORRUPT"));}
  finally{await unlink(foreignRegistry);}
  assert.equal(await readFile(registryPath,"utf8"),registry);
  const {createProjectCheckpointCreateService}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
  const writer=ga.services.checkpoint;
  assert.equal(writer.read_only,false);assert.equal(writer.gc,undefined);assert.equal(writer.recover,undefined);
  await assert.rejects(writer.create(a.context),error("PROJECT_CHECKPOINT_FENCE_REQUIRED"));
  const writeLock=await tx.acquireProjectLock(createTransactionId());
  try{
    await tx.runWithProjectLock(writeLock,async()=>{
      await assert.rejects(writer.create(a.context),error("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED"));
      assert.equal(await readFile(registryPath,"utf8"),registry);
      checkpointAllowed=true;
      const padded={...JSON.parse(registry),padding:""};
      padded.padding="x".repeat(4*1024*1024-100-Buffer.byteLength(JSON.stringify(padded)));
      await writeFile(registryPath,JSON.stringify(padded));
      const headBeforeQuota=(await j.verify()).head;
      await assert.rejects(writer.create(a.context,{label:"quota"}),error("CHECKPOINT_QUOTA_EXCEEDED"));
      assert.deepEqual((await j.verify()).head,headBeforeQuota);
      await assert.rejects(readFile(lockPath),{code:"ENOENT"});
      assert.equal(await readFile(registryPath,"utf8"),JSON.stringify(padded));
      await writeFile(registryPath,registry);
      const first=await writer.create(a.context,{label:"scoped persisted"});
      const second=await writer.create(a.context,{label:"scoped deduplicated"});
      assert.notEqual(first.checkpoint_id,second.checkpoint_id);
      assert.equal(first.checkpoint_content_id,second.checkpoint_content_id);
      assert.equal(first.stored_bytes,Buffer.byteLength("changed checkpoint source"));
      assert.equal(second.stored_bytes,0);
      assert.equal(second.deduped_bytes,first.stored_bytes);
      assert.equal((await cp.get({checkpoint_id:first.checkpoint_id})).health,"healthy");
      assert.equal((await cp.list()).total,3);
      assert.equal((await cp.status()).health,"healthy");
      await assert.rejects(other.get({checkpoint_id:first.checkpoint_id}),{code:"ENOENT"});
      const {events}=await j.verify();
      assert.equal(events.find(e=>e.operation_id===first.provenance_operation_id&&e.stage==="operation_completed").result.checkpoint_content_id,first.checkpoint_content_id);
      // A fixture-owned retained lock over a fully published store is
      // evidence for review, never proof that another owner has exited.
      const {createProjectCheckpointRecoveryInspector}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
      const inspector=createProjectCheckpointRecoveryInspector({graph:ga,authorizeInspect:scope=>scope.workspace_id===a.context.workspace_id});
      const request={checkpoint_id:first.checkpoint_id,review_history:true};
      const unlocked=await inspector.inspect(a.context,request);
      assert.equal(unlocked.full_store_verified,false);
      assert.equal(unlocked.recovery_plan,null);
      const marker=Buffer.from("413552a0-94dd-4b39-b215-0c2c70ebd62c\n");
      const registryBefore=await readFile(registryPath);
      const headFile=path.join(ga.layout.journal_root,"head.json"),headBefore=await readFile(headFile);
      await writeFile(lockPath,marker,{flag:"wx"});
      try{
        await writeFile(lockPath,"unrecognized lock");
        const invalidMarker=await inspector.inspect(a.context,request);
        assert.equal(invalidMarker.recovery_plan,null);
        assert.equal(await readFile(lockPath,"utf8"),"unrecognized lock");
        await writeFile(lockPath,marker);
        const review=await inspector.inspect(a.context,request);
        assert.equal(review.journal_review.classification,"published_identity_completed_terminal");
        assert.equal(review.history_verified,true);
        assert.equal(review.full_store_verified,true);
        assert.equal(review.recovery_authorized,false);
        assert.equal(review.recovery_plan.action,"review_completed_publication_lock_release");
        assert.equal(review.recovery_plan.checkpoint_count,3);
        assert.equal(review.recovery_plan.content_count,2);
        assert.equal(review.recovery_plan.physical_blob_bytes,first.stored_bytes);
        assert.equal(review.recovery_plan.requires_independent_host_quiescence,true);
        assert.equal(review.recovery_plan.requires_fresh_evidence,true);
        assert.equal(review.recovery_plan.effect_authorized,false);
        assert.equal((await inspector.inspect(a.context,request)).evidence_sha256,review.evidence_sha256);
        const unknown=path.join(checkpointRoot,"registry.unreviewed.tmp");
        await writeFile(unknown,"unexpected",{flag:"wx"});
        try{await assert.rejects(inspector.inspect(a.context,request),error("CHECKPOINT_STORE_CORRUPT"));}
        finally{await unlink(unknown);}
        const orphan=path.join(checkpointRoot,"manifests","content","f".repeat(64)+".json");
        await writeFile(orphan,"unexpected",{flag:"wx"});
        try{await assert.rejects(inspector.inspect(a.context,request),error("CHECKPOINT_STORE_CORRUPT"));}
        finally{await unlink(orphan);}
        assert.deepEqual(await readFile(lockPath),marker);
        assert.deepEqual(await readFile(registryPath),registryBefore);
        assert.deepEqual(await readFile(headFile),headBefore);
        assert.deepEqual((await j.verify()).events,events);
        await assert.rejects(cp.list(),error("CHECKPOINT_STORE_BUSY"));

        const {createProjectCheckpointRecoveryService}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
        const authorizeInspect=scope=>scope.workspace_id===a.context.workspace_id;
        assert.equal(inspector.releaseCompletedPublicationLock,undefined);
        assert.throws(()=>createProjectCheckpointRecoveryService({graph:ga,authorizeInspect}),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        // Model the trusted host contract, not a production quiescence proof.
        let exclusive=false,prepareAllowed=false,completeAllowed=true,authorityCalls=0;
        const receipts=[];
        const recovery=createProjectCheckpointRecoveryService({graph:ga,authorizeInspect,
          async withRecoveryAuthority(binding,run){
            authorityCalls++;
            assert.deepEqual(binding.scope,a.context);
            assert.equal(binding.action,"release_completed_publication_lock");
            assert.equal(binding.checkpoint_id,first.checkpoint_id);
            let active=true;
            try{return await run({
              async assertExclusive(v){assert.deepEqual(v,binding);return active&&exclusive;},
              async recordPrepared(v){
                assert.deepEqual(v,binding);
                assert.deepEqual(await readFile(lockPath),marker);
                if(!prepareAllowed)return false;
                receipts.push({stage:"PREPARED",decision_id:v.decision_id});return true;
              },
              async recordCompleted(v){
                assert.deepEqual(v,binding);
                await assert.rejects(readFile(lockPath),{code:"ENOENT"});
                if(!completeAllowed)return false;
                receipts.push({stage:"COMPLETED",decision_id:v.decision_id});return true;
              },
            });}finally{active=false;}
          }});
        const fresh=await recovery.inspect(a.context,request);
        const releaseRequest={checkpoint_id:first.checkpoint_id,decision_id:"gpt-fixture-release",expected_evidence_sha256:fresh.evidence_sha256};
        await assert.rejects(recovery.releaseCompletedPublicationLock(a.context,{...releaseRequest,expected_evidence_sha256:"0".repeat(64)}),error("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE"));
        assert.equal(authorityCalls,0);
        await assert.rejects(recovery.releaseCompletedPublicationLock(a.context,releaseRequest),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        exclusive=true;
        await assert.rejects(recovery.releaseCompletedPublicationLock(a.context,releaseRequest),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        assert.deepEqual(receipts,[]);
        assert.deepEqual(await readFile(lockPath),marker);
        prepareAllowed=true;
        const released=await recovery.releaseCompletedPublicationLock(a.context,releaseRequest);
        assert.equal(released.maintenance_lock_released,true);
        assert.equal(released.receipt_recorded,true);
        assert.deepEqual(receipts.map(r=>r.stage),["PREPARED","COMPLETED"]);
        await assert.rejects(readFile(lockPath),{code:"ENOENT"});
        await assert.rejects(recovery.releaseCompletedPublicationLock(a.context,releaseRequest),error("PROJECT_CHECKPOINT_OBSERVATION_UNSTABLE"));
        assert.equal((await cp.list()).total,3);
        // A failed completion receipt must not recreate the removed lock
        // or return success. The host must reconcile its prepared record.
        await writeFile(lockPath,marker,{flag:"wx"});
        completeAllowed=false;
        const uncertain=await recovery.inspect(a.context,request);
        await assert.rejects(recovery.releaseCompletedPublicationLock(a.context,{...releaseRequest,
          decision_id:"gpt-fixture-uncertain",expected_evidence_sha256:uncertain.evidence_sha256}),error("PROJECT_CHECKPOINT_RECOVERY_OUTCOME_UNCERTAIN"));
        assert.deepEqual(receipts.map(r=>r.stage),["PREPARED","COMPLETED","PREPARED"]);
        await assert.rejects(readFile(lockPath),{code:"ENOENT"});
        assert.deepEqual(await readFile(registryPath),registryBefore);
        assert.deepEqual(await readFile(headFile),headBefore);
        assert.deepEqual((await j.verify()).events,events);

        // Exercise actual receipt files and recreation of the host adapter.
        // Quiescence remains a fixture-only trusted host dependency.
        const {createProjectCheckpointRecoveryAuthority}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
        const receiptRoot=path.join(path.dirname(path.dirname(ga.layout.state_root)),"recovery-receipts",ga.project_id);
        await mkdir(receiptRoot,{recursive:true});
        let decisionAllowed=true,hostExclusive=true,boundDecision;
        // The simulated host keeps the trusted state outside the receipt tree.
        const {lstat,rename}=await import("node:fs/promises");
        const dir=await lstat(receiptRoot,{bigint:true});
        let anchor={directory_id:String(dir.dev)+":"+String(dir.ino),records_sha256:hash([])};
        let publicationOwned=false;
        const hostOptions={graph:ga,receiptRoot,
          authorizeDecision:()=>decisionAllowed,
          async withExclusiveQuiescence(binding,run){
            boundDecision=binding;
            let active=true;
            try{return await run({
              assertStoppedPublisher(candidate){
                return publicationOwned&&candidate.checkpoint_id===first.checkpoint_id
                  &&candidate.maintenance_lock_sha256===hashMarker;
              },
              verifyReceiptState(state){assert.deepEqual(Object.keys(state).sort(),["directory_id","records_sha256"]);
                return state.directory_id===anchor.directory_id&&state.records_sha256===anchor.records_sha256;},
              advanceReceiptState(previous,next){
                if(previous.directory_id!==anchor.directory_id||previous.records_sha256!==anchor.records_sha256)return false;
                anchor=structuredClone(next);return true;
              },
              assertExclusive:async candidate=>{
              assert.deepEqual(candidate,binding);return active&&hostExclusive;
            }});}finally{active=false;}
          }};
        const makeAuthority=()=>createProjectCheckpointRecoveryAuthority(hostOptions);
        assert.throws(()=>createProjectCheckpointRecoveryAuthority({...hostOptions,withExclusiveQuiescence:undefined}),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        assert.throws(()=>createProjectCheckpointRecoveryAuthority({...hostOptions,receiptRoot:ga.layout.state_root}),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        const durable=createProjectCheckpointRecoveryService({graph:ga,authorizeInspect,withRecoveryAuthority:makeAuthority()});
        await writeFile(lockPath,marker,{flag:"wx"});
        const durableReview=await durable.inspect(a.context,request);
        const hashMarker=durableReview.maintenance_lock_sha256;
        const durableRequest={...releaseRequest,decision_id:"gpt-fixture-durable",expected_evidence_sha256:durableReview.evidence_sha256};
        decisionAllowed=false;
        await assert.rejects(durable.releaseCompletedPublicationLock(a.context,durableRequest),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        decisionAllowed=true;hostExclusive=false;
        await assert.rejects(durable.releaseCompletedPublicationLock(a.context,durableRequest),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        assert.deepEqual(await readFile(lockPath),marker);
        const {readdir:receiptNames}=await import("node:fs/promises");
        assert.deepEqual(await receiptNames(receiptRoot),[]);
        hostExclusive=true;
        await assert.rejects(durable.releaseCompletedPublicationLock(a.context,durableRequest),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        assert.deepEqual(await receiptNames(receiptRoot),[]);
        assert.deepEqual(await readFile(lockPath),marker);
        publicationOwned=true;
        assert.equal((await durable.releaseCompletedPublicationLock(a.context,durableRequest)).receipt_recorded,true);
        const completedBinding=boundDecision;
        const names=(await receiptNames(receiptRoot)).sort();
        assert.equal(names.length,2);
        const entries=await Promise.all(names.map(async n=>JSON.parse(await readFile(path.join(receiptRoot,n),"utf8"))));
        assert.deepEqual(entries.map(e=>e.stage).sort(),["COMPLETED","PREPARED"]);
        for(const e of entries){assert.deepEqual(e.binding,completedBinding);assert.equal(e.binding_sha256,hash(completedBinding));}
        const neverRun=()=>assert.fail("unexpected recovery callback");
        await assert.rejects(makeAuthority()(completedBinding,neverRun),error("PROJECT_CHECKPOINT_RECOVERY_DECISION_REPLAY"));
        await assert.rejects(makeAuthority()({...completedBinding,scope:b.context},neverRun),error("PROJECT_CHECKPOINT_RECOVERY_REQUEST_INVALID"));
        for(const field of ["checkpoint_id","evidence_sha256","maintenance_lock_sha256","ownership_registry_sha256","journal_head_sha256","registry_sha256"]){
          await assert.rejects(makeAuthority()({...completedBinding,[field]:[completedBinding[field]]},neverRun),error("PROJECT_CHECKPOINT_RECOVERY_REQUEST_INVALID"));
        }
        for(const field of ["workspace_id","workstream_id"]){
          const scope={...completedBinding.scope,[field]:[completedBinding.scope[field]]};
          await assert.rejects(makeAuthority()({...completedBinding,scope},neverRun),error("PROJECT_CHECKPOINT_RECOVERY_REQUEST_INVALID"));
        }
        const nextDecision={...completedBinding,decision_id:"gpt-fixture-revoked"};
        let checks=0;
        const revoked=createProjectCheckpointRecoveryAuthority({...hostOptions,authorizeDecision:()=>++checks<=2});
        await assert.rejects(revoked(nextDecision,neverRun),error("HOST_RECOVERY_AUTHORITY_REQUIRED"));
        const displaced=receiptRoot+".saved";
        await rename(receiptRoot,displaced);
        try{
          await mkdir(receiptRoot);
          await assert.rejects(makeAuthority()(completedBinding,neverRun),error("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED"));
          await rmdir(receiptRoot);
        }finally{await rename(displaced,receiptRoot);}
        const receiptsGone=async names=>{
          for(const name of names)await rename(path.join(receiptRoot,name),path.join(receiptRoot,"..",name));
          try{await assert.rejects(makeAuthority()(nextDecision,neverRun),error("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED"));}
          finally{for(const name of names)await rename(path.join(receiptRoot,"..",name),path.join(receiptRoot,name));}
        };
        await receiptsGone(names);
        // Unknown/partial records cannot be ignored on a cold scan.
        const corrupt=path.join(receiptRoot,"f".repeat(64)+".prepared.json");
        await writeFile(corrupt,"{}",{flag:"wx"});
        try{await assert.rejects(makeAuthority()({...completedBinding,decision_id:"gpt-fixture-corrupt"},neverRun),error("PROJECT_CHECKPOINT_RECOVERY_RECEIPT_CORRUPT"));}
        finally{await unlink(corrupt);}
        const pending={...completedBinding,decision_id:"gpt-fixture-pending"};
        await assert.rejects(makeAuthority()(pending,async lease=>{
          assert.equal(await lease.recordPrepared({...pending,evidence_sha256:"0".repeat(64)}),false);
          assert.equal(await lease.recordPrepared(pending),true);
          assert.equal(await lease.recordPrepared(pending),false);
          throw new Error("fixture interruption after durable prepare");
        }),/fixture interruption after durable prepare/u);
        assert.equal((await receiptNames(receiptRoot)).length,3);
        await receiptsGone((await receiptNames(receiptRoot)).filter(name=>!names.includes(name)));
        await assert.rejects(makeAuthority()({...completedBinding,decision_id:"gpt-fixture-next"},neverRun),error("PROJECT_CHECKPOINT_RECOVERY_RECONCILIATION_REQUIRED"));
        await assert.rejects(readFile(lockPath),{code:"ENOENT"});
        assert.deepEqual(await readFile(registryPath),registryBefore);
        assert.deepEqual(await readFile(headFile),headBefore);
        assert.deepEqual((await j.verify()).events,events);
      }finally{
        try{await unlink(lockPath);}catch(e){if(e.code!=="ENOENT")throw e;}
      } // Only fixture-owned locks are used in this test.
    });
  }finally{await tx.releaseProjectLock(writeLock);}
  await assert.rejects(readFile(lockPath),{code:"ENOENT"});
  const started=await j.begin({operation_type:"filesystem_patch",tool_name:"dev_apply_patch",
    workspace_id:a.context.workspace_id,workstream_id:a.context.workstream_id,targets:[{path:"src/test.txt"}]},a.context);
  assert.equal((await resolve(a)).root,paths(a).root);
  const beforeDenied=(await j.verify()).events;
  const initialOwner=await readFile(a.path);
  try {
    const updated=a.codec.decode(initialOwner);
    updated.workstreams[0].workspace.revision++;
    updated.workstreams[0].revision++;
    updated.revision++;
    await writeFile(a.path,a.codec.encode(updated));
    const reopened=await make().getProjectServices(project(a));
    await assert.rejects(reopened.services.journal.complete(started.operation_id,{},
      {...a.context,workspace_revision:a.context.workspace_revision+1}),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  } finally {await writeFile(a.path,initialOwner);}
  const paused=a.codec.decode(initialOwner);
  paused.workstreams[0].state="paused";
  paused.workstreams[0].workspace.revision++;
  paused.workstreams[0].revision++;
  paused.revision++;
  const inactive={...a.context,workspace_revision:a.context.workspace_revision+1};
  const attempt=()=>j.begin({operation_type:"filesystem_patch",tool_name:"dev_apply_patch",
    workspace_id:inactive.workspace_id,workstream_id:inactive.workstream_id,targets:[{path:"src/test.txt"}]},inactive);
  try {
    await writeFile(a.path,a.codec.encode(paused));
    await assert.rejects(attempt(),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
    assert.deepEqual((await j.verify()).events,beforeDenied);
  } finally {await writeFile(a.path,initialOwner);}
  const observer=await make().getProjectServices(project(a));
  journalAllowed=false;
  await observer.services.journal.markDegraded("lost approval",started.operation_id,a.context);
  journalAllowed=true;
  assert.equal((await observer.services.journal.status()).writes_available,false);
  await assert.rejects(j.complete(started.operation_id,{},b.context),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  await assert.rejects(j.fail(started.operation_id,{},b.context),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  await assert.rejects(j.markDegraded("foreign",started.operation_id,b.context),error("PROJECT_JOURNAL_SCOPE_MISMATCH"));
  assert.deepEqual((await j.verify()).events,beforeDenied);
  await j.fail(started.operation_id,{result:{outcome:"ambiguous_effect",reconciliation_required:true}},a.context);
  await assert.rejects(resolve(a),error("PROJECT_WORKSPACE_TRANSACTION_UNAVAILABLE"));
  assert.equal((await resolve(b)).root,paths(b).root);
  assert.equal((await gb.services.journal.status()).latest_sequence,0);
  // Exercise a real interruption after immutable identity publication, not
  // just an admission refusal. Revocation must not authorize a terminal write
  // or registry replacement, and the uncertain store stays locked.
  const {readdir}=await import("node:fs/promises");
  await writeFile(foreignRegistry,emptyBytes);
  const bRoot=gb.layout.checkpoint_root,bLockPath=path.join(bRoot,"maintenance.lock");
  const bIdentities=path.join(bRoot,"manifests/checkpoints");
  const aRegistryBefore=await readFile(registryPath);
  let revoked=false;
  const bWriter=createProjectCheckpointCreateService({graph:gb,gitRunner,
    authorizeCreate:async scope=>{
      assert.deepEqual(scope,b.context);
      if((await readdir(bIdentities)).length)revoked=true;
      return !revoked;
    }});
  const bTx=createProjectFileTransactions({graph:gb,workspaceRoot:paths(b).root});
  const bLease=await bTx.acquireProjectLock(createTransactionId());
  try{
    await bTx.runWithProjectLock(bLease,async()=>{
      const preexisting=Buffer.from("fixture-owned maintenance lock");
      await writeFile(bLockPath,preexisting);
      await assert.rejects(bWriter.create(b.context),error("CHECKPOINT_STORE_BUSY"));
      assert.deepEqual(await readFile(bLockPath),preexisting);
      assert.equal((await gb.services.journal.verify()).events.length,0);
      await unlink(bLockPath);
      await assert.rejects(bWriter.create(b.context),error("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED"));
      assert.equal(revoked,true);
      assert.deepEqual(await readFile(foreignRegistry),emptyBytes);
      assert.equal((await readdir(bIdentities)).length,1);
      assert.ok((await readFile(bLockPath)).length);
      const {events}=await gb.services.journal.verify();
      assert.equal(events.length,1);
      assert.equal(events[0].stage,"operation_started");
      assert.equal(events[0].operation_type,"checkpoint_create");
      assert.equal(events[0].workspace_id,b.context.workspace_id);
      assert.equal(events[0].workstream_id,b.context.workstream_id);
      assert.equal((await readdir(bIdentities))[0],events[0].result.checkpoint_id+".json");
      const {createProjectCheckpointRecoveryInspector}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
      assert.throws(()=>createProjectCheckpointRecoveryInspector({graph:gb}),error("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED"));
      let inspectAllowed=false;
      const inspector=createProjectCheckpointRecoveryInspector({graph:gb,authorizeInspect:scope=>inspectAllowed&&scope.workspace_id===b.context.workspace_id});
      const request={checkpoint_id:events[0].result.checkpoint_id};
      await assert.rejects(inspector.inspect(b.context,request),error("PROJECT_CHECKPOINT_AUTHORIZATION_REQUIRED"));
      await assert.rejects(inspector.inspect(a.context,request),error("PROJECT_CHECKPOINT_SCOPE_MISMATCH"));
      inspectAllowed=true;
      const lockBefore=await readFile(bLockPath),headPath=path.join(gb.layout.journal_root,"head.json"),headBefore=await readFile(headPath);
      const report=await inspector.inspect(b.context,request);
      assert.equal(report.root_present,true);
      assert.deepEqual(report.missing_directories,[]);
      assert.equal(report.maintenance_lock_present,true);
      assert.equal(report.maintenance_lock_sha256,createHash("sha256").update(lockBefore).digest("hex"));
      assert.equal(report.registry_revision,0);
      assert.equal(report.candidate.registry_entry_present,false);
      assert.equal(report.candidate.provenance_operation_id,events[0].operation_id);
      assert.equal(report.candidate.content_verified,true);
      assert.equal(report.candidate.missing_blob_count,0);
      assert.equal(report.history_verified,false);
      assert.equal(report.full_store_verified,false);
      assert.equal(report.recovery_authorized,false);
      assert.equal(report.review_required,true);
      assert.match(report.evidence_sha256,/^[a-f0-9]{64}$/u);
      assert.equal((await inspector.inspect(b.context,request)).evidence_sha256,report.evidence_sha256);
      const reviewedRequest={...request,review_history:true};
      const reviewed=await inspector.inspect(b.context,reviewedRequest);
      assert.equal(reviewed.history_verified,true);
      assert.equal(reviewed.full_store_verified,false);
      assert.equal(reviewed.recovery_authorized,false);
      assert.equal(reviewed.journal_review.classification,"unpublished_identity_pending_terminal");
      assert.equal(reviewed.journal_review.unresolved_operation_count,1);
      assert.equal(reviewed.journal_review.latest_event_hash,events[0].event_hash);
      assert.equal(reviewed.journal_review.candidate_start_hash,events[0].event_hash);
      assert.equal(reviewed.journal_review.candidate_terminal_hash,null);
      assert.equal((await inspector.inspect(b.context,reviewedRequest)).evidence_sha256,reviewed.evidence_sha256);
      const appendLock=path.join(gb.layout.journal_root,"append.lock");
      await writeFile(appendLock,"fixture lock");
      try{
        await assert.rejects(inspector.inspect(b.context,reviewedRequest),error("PROJECT_CHECKPOINT_JOURNAL_UNAVAILABLE"));
        assert.equal(await readFile(appendLock,"utf8"),"fixture lock");
      }finally{await unlink(appendLock);}
      const eventsDir=path.join(gb.layout.journal_root,"events"),eventFile=path.join(eventsDir,(await readdir(eventsDir))[0]);
      const eventBefore=await readFile(eventFile);
      try{
        const tampered=JSON.parse(eventBefore);tampered.result.checkpoint_id="dev_checkpoint_"+"f".repeat(32);
        await writeFile(eventFile,JSON.stringify(tampered));
        await assert.rejects(inspector.inspect(b.context,reviewedRequest),/Journal event hash mismatch/u);
      }finally{await writeFile(eventFile,eventBefore);}
      assert.deepEqual(await readFile(bLockPath),lockBefore);
      assert.deepEqual(await readFile(headPath),headBefore);
      assert.deepEqual(await readFile(foreignRegistry),emptyBytes);
      // Restoring bytes does not restore the immutable prefix's physical
      // version. The warm Journal verifier must continue to reject it.
      assert.deepEqual(await readFile(eventFile),eventBefore);
      await assert.rejects(gb.services.journal.verify(),/Journal event-file snapshot changed a previously verified immutable prefix/u);
      await assert.rejects(other.list(),error("CHECKPOINT_STORE_BUSY"));
    });
  }finally{await bTx.releaseProjectLock(bLease);}
  assert.ok((await readFile(bLockPath)).length);
  assert.deepEqual(await readFile(foreignRegistry),emptyBytes);
  assert.deepEqual(await readFile(registryPath),aRegistryBefore);
});
async function projectControllerFixture(t){
  const {a,b}=await lifecycleFixture(t);
  const {createNexaScopedProjectServiceFactory}=await import("../../server/src/nexa-project-service-factory.mjs");
  const {createPiProjectExecutionController}=await import("../../server/src/pi-project-execution-binding.mjs");
  const {REQUIRED_DECISION_BOUNDARIES}=await import("../../server/src/pi-execution-contract.mjs");
  const projects=new Map(),owners=new Map(),paths=new Map(),calls=[];
  const stateRoot=path.dirname(a.g.layout.state_root),worktreeRoot=path.dirname(a.g.layout.worktree_root);
  for(const x of [a,b]){
    const {project_id,repository_id,project_revision,workspace_id,workstream_id}=x.context;
    const repo=x.g.repository_root,root=path.join(x.g.layout.worktree_root,workspace_id);
    const common=path.join(repo,".git"),gitDir=path.join(common,"worktrees",workspace_id);
    const branch="dev-ws/"+workspace_id.slice("dev_workspace_".length),head="3".repeat(40);
    await mkdir(root,{recursive:true});await mkdir(gitDir,{recursive:true});
    await mkdir(path.join(x.g.layout.journal_root,"events"),{recursive:true});
    await writeFile(path.join(x.g.layout.journal_root,"head.json"),JSON.stringify({
      schema_version:1,latest_sequence:0,latest_event_id:null,latest_event_hash:null}));
    await writeFile(path.join(root,"sample.txt"),project_id);
    projects.set(project_id,{project_id,repository_id,revision:project_revision,registry_revision:3,
      root:repo,state:"active",state_namespace:project_id,remote:x.g.policy.canonicalUrl,branch:"trunk",profile:x.g.policy.profile});
    owners.set(workspace_id,{project_id,repository_id,workspace_id,workstream_id,revision:1,root});
    const info={root,common,gitDir,branch,head};
    paths.set(repo,info);paths.set(root,info);
  }
  let staged=false;
  const gitRunner=async(args,{cwd})=>{
    const p=paths.get(cwd);
    if(args[0]==="status")return {stdout:staged?"M  tests/selected.txt\0":"?? tests/selected.txt\0",exit_code:0};
    if(args[0]==="check-ignore")return {stdout:"",exit_code:1};
    if(args[0]==="worktree")return {stdout:["worktree "+p.root,"HEAD "+p.head,"branch refs/heads/"+p.branch,
      "locked fixture","",""].join("\0"),exit_code:0};
    return {stdout:({"--show-toplevel":p.root,"--git-dir":p.gitDir,"--git-common-dir":p.common,
      "--verify":p.head,"--quiet":p.branch}[args[1]])+"\n",exit_code:0};
  };
  const granted=new Set(projects.keys());
  const authentication={ok:true,local:false,principal:"operator"};
  const makeFactory=(mode="create")=>createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,gitRunner,
    ...(mode==="disabled"?{}:{checkpointMode:"create",authorizeCheckpointCreate:c=>mode==="create"&&granted.has(c.project_id)}),
    authorizeJournalMutation:c=>granted.has(c.project_id)});
  const factoryForProvision=makeFactory();
  function controller({writes=false,mode}={}){
    const factory=makeFactory(mode);
    const router=createNexaProjectWorkspaceRouter({registry:{async resolve(q){
      assert.equal(q.principal,"operator");return projects.get(q.project_id);
    }},lookupWorkspace:async id=>owners.get(id),getProjectServices:factory.getProjectServices});
    return createPiProjectExecutionController({router,
      ...(writes?{async withMutationFence(effect,run){
        const scope=effect.context;
        let held=true;
        try{return await run(async()=>held&&granted.has(scope.project_id));}
        finally{held=false;}
      }}:{}),
      authorize:({principal,context})=>principal==="operator"&&granted.has(context.project_id),
      async callProjectTool({binding,request}){
        assert.equal(request.name,"dev_read_file");
        assert.equal(request.arguments.workspace_id,binding.workspace_id);
        const value=await readFile(path.join(binding.root,"sample.txt"),"utf8");
        assert.equal(value,binding.project_id);calls.push(value);return {ok:true,value};
      }});
  }
  const source=context=>({schema_version:1,intent_id:"same-id",goal:"Read from selected project",context,
    constraints:["Fixture only"],requested_actions:[{step_id:"read",capability:"filesystem.read",
      input:{path:"sample.txt"},depends_on:[]}],mutation_plan:[],
    verification:{focused:[],affected:[],full:[]},completion_conditions:["Read"],
    permissions:{read:true,workspace_create:false,write:false,tests:false,commit:false,integrate:false,push:false},
    decision_boundaries:[...REQUIRED_DECISION_BOUNDARIES]});
  return {a,b,controller,source,authentication,owners,granted,calls,projects,gitRunner,
    factoryForProvision,makeFactory,setStaged:value=>{staged=value;}};
}
async function checkpointFixture(t){
  const fixture=await projectControllerFixture(t);
  const {a,b,controller,source,authentication,owners,projects,factoryForProvision}=fixture;
  const {hashExecutionInput}=await import("../../server/src/pi-execution-contract.mjs");
  const root=owners.get(b.context.workspace_id).root;
  await mkdir(path.join(root,"tests"));
  await writeFile(path.join(root,"tests","selected.txt"),"only B");
  const {createProjectCheckpointProvisioner}=await import("../../server/src/mcp-development-checkpoint-tools.mjs");
  const {createProjectFileTransactions,createTransactionId}=await import("../../server/src/file-transactions.mjs");
  const graph=await factoryForProvision.getProjectServices(projects.get(b.context.project_id));
  const tx=createProjectFileTransactions({graph,workspaceRoot:owners.get(b.context.workspace_id).root});
  const lock=await tx.acquireProjectLock(createTransactionId());
  try{
    const provision=createProjectCheckpointProvisioner({graph,authorizeProvision:c=>c.project_id===b.context.project_id});
    await tx.runWithProjectLock(lock,()=>provision.provision(b.context));
  }finally{await tx.releaseProjectLock(lock);}
  const checkpoint=source(b.context),cpInput={label:"Scoped durable checkpoint"};
  checkpoint.intent_id="checkpoint-b";checkpoint.permissions.write=true;
  checkpoint.requested_actions=[{step_id:"save",capability:"workspace.create_checkpoint",input:cpInput,
    depends_on:[],idempotency_key:"project-controller-checkpoint-only-b"}];
  checkpoint.mutation_plan=[{step_id:"save",target:b.context.workspace_id,expected_change:"Checkpoint",
    input_sha256:hashExecutionInput(cpInput)}];
  return {...fixture,graph,checkpoint};
}
test("project controller checkpoint reconciles after restart from physical child evidence",async t=>{
  const {graph,checkpoint,controller,authentication,makeFactory,projects,b,owners,a,calls}=await checkpointFixture(t);
  const saved=await controller({writes:true}).execute(checkpoint,{authentication});
  assert.equal(saved.state.status,"COMPLETED",JSON.stringify(saved.result));
  const evidence=JSON.parse(saved.receipts.at(-1).evidence.content[0].text);
  assert.match(evidence.checkpoint_id,/^dev_checkpoint_[a-f0-9]{32}$/u);
  assert.equal(evidence.workspace_id,b.context.workspace_id);
  const bytes=await readFile(path.join(graph.layout.checkpoint_root,"registry.json"));
  const events=(await graph.services.journal.verify()).events.filter(e=>e.operation_type==="checkpoint_create");
  assert.deepEqual(events.map(e=>e.stage),["operation_started","operation_completed"]);
  assert.equal(events[1].result.checkpoint_id,evidence.checkpoint_id);
  const recorded=await graph.services.journal.getOperation({operation_id:events[0].parent_operation_id});
  assert.equal(recorded.original_result.checkpoint_id,evidence.checkpoint_id);
  assert.equal(recorded.original_result.workspace_snapshot_id,evidence.workspace_snapshot_id);
  // A fresh adapter with only the admitted action and the physical Journal
  // must be able to reconcile before receiving any Pi success receipt.
  const coldFactory=makeFactory(),coldGraph=await coldFactory.getProjectServices(projects.get(b.context.project_id));
  const projectRouter=createNexaProjectWorkspaceRouter({registry:{async resolve(q){return projects.get(q.project_id);}},
    lookupWorkspace:async id=>owners.get(id),getProjectServices:coldFactory.getProjectServices});
  const projectBinding=await projectRouter.resolve({principal:authentication.principal,project_id:b.context.project_id,
    repository_id:b.context.repository_id,workspace_id:b.context.workspace_id,
    expected_project_revision:b.context.project_revision,expected_workspace_revision:b.context.workspace_revision},{mutation:true});
  const {createPiReliableMcpAdapter}=await import("../../server/src/pi-mcp-reliable-adapter.mjs");
  const observer=createPiReliableMcpAdapter({authentication,projectRouter,projectBinding,
    projectJournal:coldGraph.services.journal.execution,projectTransport:{project_id:b.context.project_id,
      repository_id:b.context.repository_id,project_revision:b.context.project_revision,callTool:()=>assert.fail("replayed")}});
  const recovered=await observer.reconcile(checkpoint,"save");
  assert.equal(recovered.verdict,"completed");
  assert.equal(recovered.receipt.evidence.original_result.checkpoint_content_id,evidence.checkpoint_content_id);
  assert.equal(recovered.receipt.evidence.original_result.manifest_identity,evidence.manifest_identity);
  assert.equal(recovered.receipt.evidence.original_result.provenance_operation_id,events[0].operation_id);
  assert.equal((await controller({writes:true}).execute(checkpoint,{authentication})).projection_hash,saved.projection_hash);
  assert.deepEqual(await readFile(path.join(graph.layout.checkpoint_root,"registry.json")),bytes);
  await assert.rejects(readFile(path.join(a.g.layout.checkpoint_root,"registry.json")),{code:"ENOENT"});
  assert.equal(calls.length,0);
});
test("project controller isolates parallel Pi histories, scope revisions and live grants",async t=>{
  const {a,b,controller,source,authentication,owners,granted,calls,projects}=await projectControllerFixture(t);
  const first=controller(),run=(c,x)=>c.execute(source(x.context),{authentication});
  await assert.rejects(first.execute(source(a.context),{}),error("PERMISSION_DENIED"));
  await assert.rejects(run(first,{context:{...a.context,workspace_revision:2}}));
  const [ra,rb]=await Promise.all([run(first,a),run(first,b)]);
  assert.equal(ra.state.status,"COMPLETED");assert.equal(rb.state.status,"COMPLETED");
  assert.notEqual(ra.state.operation_id,rb.state.operation_id);
  assert.deepEqual(calls.slice().sort(),[...projects.keys()].sort());
  const cold=controller();
  const inspect=(x,r)=>cold.inspect({context:x.context,operation_id:r.state.operation_id},{authentication});
  assert.equal((await inspect(a,ra)).projection_hash,ra.projection_hash);
  await assert.rejects(inspect(b,ra),error("UNKNOWN_PI_OPERATION"));
  assert.equal((await run(cold,a)).projection_hash,ra.projection_hash);
  granted.delete(a.context.project_id);
  await assert.rejects(run(cold,a),error("PERMISSION_DENIED"));
  await assert.rejects(inspect(a,ra),error("PERMISSION_DENIED"));
  assert.equal((await run(cold,b)).projection_hash,rb.projection_hash);
  assert.equal(calls.length,2);
  const {hashExecutionInput}=await import("../../server/src/pi-execution-contract.mjs");
  const write=source(b.context),input={path:"tests/selected.txt",content:"only B"};
  write.intent_id="file-write";
  write.permissions.write=true;
  write.requested_actions=[{step_id:"write",capability:"filesystem.write",input,
    depends_on:[],idempotency_key:"project-controller-only-b"}];
  write.mutation_plan=[{step_id:"write",target:input.path,expected_change:"Fixture",input_sha256:hashExecutionInput(input)}];
  await mkdir(path.join(owners.get(b.context.workspace_id).root,"tests"));
  await assert.rejects(first.execute(write,{authentication}),error("PROJECT_DISPATCH_NOT_READY"));
  const effect=await controller({writes:true}).execute(write,{authentication});
  assert.equal(effect.state.status,"COMPLETED",JSON.stringify(effect.result));
  const target=x=>path.join(owners.get(x.context.workspace_id).root,input.path);
  assert.equal(await readFile(target(b),"utf8"),input.content);
  await assert.rejects(readFile(target(a)),{code:"ENOENT"});
  const duplicate=await controller({writes:true}).execute(write,{authentication});
  assert.equal(duplicate.projection_hash,effect.projection_hash);
  assert.equal(calls.length,2);
});
test("project controller rejects disabled, revoked and staged checkpoints before the parent effect",async t=>{
  const {graph,checkpoint,controller,authentication,setStaged}=await checkpointFixture(t);
  const first=controller();
  await assert.rejects(first.execute(checkpoint,{authentication}),error("PROJECT_DISPATCH_NOT_READY"));
  const before=(await graph.services.journal.verify()).head;
  for(const [mode,code] of [["disabled","PROJECT_DISPATCH_NOT_READY"],["denied","PERMISSION_DENIED"]]){
    await assert.rejects(controller({writes:true,mode}).execute(checkpoint,{authentication}),error(code));
    assert.deepEqual((await graph.services.journal.verify()).head,before);
  }
  setStaged(true);
  const unsupported=structuredClone(checkpoint);
  unsupported.intent_id="checkpoint-staged";
  unsupported.requested_actions[0].idempotency_key="project-controller-staged";
  const stopped=await controller({writes:true}).execute(unsupported,{authentication});
  assert.notEqual(stopped.state.status,"COMPLETED");
  const history=await graph.services.journal.verify();
  assert.equal(history.events.some(e=>e.operation_type==="mcp_mutation"
    &&e.tool_name==="dev_workspace_create_checkpoint"),false);
  assert.equal(history.ambiguous_terminal_count,0);
  setStaged(false);
  const {healthy}=await graph.services.journal.health.observe(checkpoint.context);
  assert.equal(healthy,true);
});
});
test("project read service uses durable owner bytes and scoped Git observations without global fallback",async t=>{
  const {a,b}=await lifecycleFixture(t);
  const {createProjectWorkspaceReadService}=await import("../../server/src/mcp-development-workstream-tools.mjs");
  const g=a.g,id=a.context.workspace_id,root=path.join(g.layout.worktree_root,id),
    common=path.join(g.repository_root,".git"),gitDir=path.join(common,"worktrees",id),
    head="3".repeat(40),branch="dev-ws/"+id.slice("dev_workspace_".length);
  await mkdir(root,{recursive:true});await mkdir(gitDir,{recursive:true});
  let gateAllowed=true,observations=0,wrongCommon=false,changeDuringRead=false,gitFault={};
  const service=createProjectWorkspaceReadService({graph:g,
    async assertTransactionAvailable(c){assert.deepEqual(c,a.context);return gateAllowed;},
    async gitRunner(args,{cwd}){
      observations++;
      if(args[0]==="worktree"){
        assert.equal(cwd,g.repository_root);
        return {stdout:["worktree "+root,"HEAD "+head,"branch refs/heads/"+branch,"locked fixture","",""].join("\0"),exit_code:0};
      }
      assert.equal(cwd,root);
      const value={"--show-toplevel":root,"--git-dir":gitDir,"--git-common-dir":wrongCommon?b.g.repository_root:common,
        "--verify":head,"--quiet":branch}[args[1]];
      if(changeDuringRead&&args[0]==="symbolic-ref")await a.store.applyLifecycle(publication(a.context,7,"pause","paused"),()=>true);
      assert.ok(value);return {stdout:value+"\n",exit_code:0,...gitFault};
    }});
  assert.equal((await service.lookupWorkspace(id)).revision,1);
  assert.equal(await service.lookupWorkspace(b.context.workspace_id),null);
  const initialOwnership=await service.readOwnershipSnapshot(id);
  assert.equal(initialOwnership.owner.revision,1);
  assert.equal(initialOwnership.project_id,g.project_id);
  assert.equal(initialOwnership.repository_id,g.repository_id);
  assert.equal(initialOwnership.project_revision,g.project_revision);
  assert.match(initialOwnership.registry_sha256,/^[a-f0-9]{64}$/u);
  assert.equal((await service.readOwnershipSnapshot(b.context.workspace_id)).owner,null);
  for(const fault of [{exit_code:undefined},{exit_code:2},{signal:"SIGTERM"},{timed_out:true},{truncated:true}]){
    gitFault=fault;
    await assert.rejects(service.resolveExecutionContext({workspace_id:id}),error("PROJECT_WORKSPACE_GIT_OBSERVATION_INVALID"));
  }
  gitFault={};
  assert.equal((await service.resolveExecutionContext({workspace_id:id},{mutation:true})).current_head,head);
  await assert.rejects(service.resolveExecutionContext({workspace_id:id,root:b.g.repository_root}),error("PROJECT_WORKSPACE_SCOPE_REQUIRED"));
  await assert.rejects(service.resolveExecutionContext({workspace_id:b.context.workspace_id}),error("WORKSPACE_NOT_FOUND"));
  gateAllowed=false;const calls=observations;
  await assert.rejects(service.resolveExecutionContext({workspace_id:id}),error("PROJECT_WORKSPACE_TRANSACTION_UNAVAILABLE"));
  assert.equal(observations,calls);gateAllowed=true;
  wrongCommon=true;
  await assert.rejects(service.resolveExecutionContext({workspace_id:id}),error("WORKSPACE_CONTEXT_MISMATCH"));
  wrongCommon=false;changeDuringRead=true;
  await assert.rejects(service.resolveExecutionContext({workspace_id:id}),error("STALE_PROJECT_WORKSPACE_OBSERVATION"));
  assert.equal((await service.lookupWorkspace(id)).revision,2);
  await assert.rejects(service.resolveExecutionContext({workspace_id:id},{mutation:true}),error("WORKSPACE_MUTATION_DENIED"));
});
test("durable lifecycle publication atomically advances both revisions and survives recreation",async t=>{
  const {a,b}=await lifecycleFixture(t),other=await readFile(b.path),original=await readFile(a.path);
  let guards=0;
  const pause=publication(a.context,7,"pause","paused");
  const result=await a.store.applyLifecycle(pause,async()=>{
    guards++;assert.deepEqual(await readFile(a.path),original);return true;
  });
  assert.equal(guards,1);assert.equal(result.workstream_revision,8);
  assert.equal(result.context.workspace_revision,2);
  const recreated=createProjectWorkstreamLifecycleStore({graph:a.g});
  await assert.rejects(recreated.readLifecycle(a.context),error("STALE_PROJECT_LIFECYCLE_BINDING"));
  const paused=await recreated.readLifecycle(pause.next_context);
  assert.equal(paused.workstream_state,"paused");assert.equal(paused.workstream_revision,8);
  const resume=publication(pause.next_context,8,"resume","active");
  await recreated.applyLifecycle(resume,()=>true);
  const active=await a.store.readLifecycle(resume.next_context);
  assert.equal(active.workstream_state,"active");assert.equal(active.workstream_revision,9);
  const persisted=a.codec.decode(await readFile(a.path));
  assert.equal(persisted.revision,9);assert.equal(persisted.workstreams[0].workspace.revision,3);
  assert.deepEqual(await readFile(b.path),other);
  await assert.rejects(a.store.readLifecycle(pause.next_context),error("STALE_PROJECT_LIFECYCLE_BINDING"));
});
test("durable lifecycle store rejects stale versions, invalid transitions and revoked guards without publication",async t=>{
  const {a,b}=await lifecycleFixture(t),original=await readFile(a.path);
  let guards=0;const gate=()=>{guards++;return true;};
  await assert.rejects(a.store.applyLifecycle(publication(b.context,7,"pause","paused"),gate),error("PROJECT_WORKSTREAM_LIFECYCLE_SCOPE_REQUIRED"));
  await assert.rejects(a.store.applyLifecycle(publication(a.context,6,"pause","paused"),gate),error("STALE_PROJECT_LIFECYCLE_BINDING"));
  await assert.rejects(a.store.applyLifecycle(publication(a.context,7,"resume","active"),gate),error("INVALID_PROJECT_LIFECYCLE_TRANSITION"));
  const p=publication(a.context,7,"pause","paused");
  await assert.rejects(a.store.applyLifecycle({...p,next_workstream_revision:9},gate),error("PROJECT_WORKSTREAM_LIFECYCLE_PUBLICATION_INVALID"));
  assert.equal(guards,0);assert.deepEqual(await readFile(a.path),original);
  await assert.rejects(a.store.applyLifecycle(p,()=>false),error("PROJECT_LIFECYCLE_FENCE_LOST"));
  assert.deepEqual(await readFile(a.path),original);
  const end=publication(a.context,7,"complete","completed");
  await a.store.applyLifecycle(end,gate);
  await assert.rejects(a.store.applyLifecycle(publication(end.next_context,8,"resume","active"),gate),error("INVALID_PROJECT_LIFECYCLE_TRANSITION"));
  assert.equal((await a.store.readLifecycle(end.next_context)).workstream_state,"completed");
  assert.equal(guards,1);
});

test("factory-owned durable lifecycle prevents routing with stale ownership or cached state",async t=>{
  const {a,b}=await lifecycleFixture(t);
  let ownerRevision=1,serviceState="active";
  const c=a.context,g=a.g,root=path.join(g.layout.worktree_root,c.workspace_id);
  // The physical Git observer is injected here; the durable store and bytes
  // are real. The later full host composition test covers real Git identity.
  const p={project_id:g.project_id,repository_id:g.repository_id,revision:g.project_revision,
    registry_revision:3,root:g.repository_root,state_namespace:g.project_id,remote:g.policy.canonicalUrl,
    branch:g.policy.targetBranch,profile:g.policy.profile,state:"active"};
  assert.ok(g.workstreamLifecycle);
  assert.notEqual(g.workstreamLifecycle,b.g.workstreamLifecycle);
  const router=createNexaProjectWorkspaceRouter({registry:{async resolve(){return p;}},
    lookupWorkspace:async()=>({project_id:c.project_id,repository_id:c.repository_id,
      workspace_id:c.workspace_id,workstream_id:c.workstream_id,revision:ownerRevision,root}),
    getProjectServices:async()=>({...g,async resolveExecutionContext(){
      return {workspace_id:c.workspace_id,workstream_id:c.workstream_id,workspace_type:"isolated_worktree",
        root,branch:"dev-ws/"+c.workspace_id.slice("dev_workspace_".length),base_head:"3".repeat(40),current_head:"3".repeat(40),
        git_common_dir:path.join(g.repository_root,".git"),git_dir:path.join(g.repository_root,".git","worktrees",c.workspace_id),
        lifecycle_state:"active",workstream_state:serviceState,healthy:true,mutation_allowed:serviceState==="active"};
    }})});
  const q={principal:"fixture",project_id:c.project_id,repository_id:c.repository_id,workspace_id:c.workspace_id};
  assert.equal((await router.resolve(q,{mutation:true})).workspace_revision,1);
  const pause=publication(c,7,"pause","paused");
  await g.workstreamLifecycle.applyLifecycle(pause,()=>true);
  await assert.rejects(router.resolve(q,{mutation:true}),error("STALE_PROJECT_LIFECYCLE_BINDING"));
  ownerRevision=2;
  await assert.rejects(router.resolve(q,{mutation:true}),error("WORKSPACE_MUTATION_DENIED"));
  await assert.rejects(router.resolve(q),error("PROJECT_DURABLE_LIFECYCLE_MISMATCH"));
  serviceState="paused";assert.equal((await router.resolve(q)).workstream_state,"paused");
  const resume=publication(pause.next_context,8,"resume","active");
  await g.workstreamLifecycle.applyLifecycle(resume,()=>true);
  ownerRevision=3;serviceState="active";
  await assert.rejects(router.resolve({...q,expected_workspace_revision:1},{mutation:true}),error("STALE_WORKSPACE_BINDING"));
  assert.equal((await router.resolve(q,{mutation:true})).workspace_revision,3);
});
