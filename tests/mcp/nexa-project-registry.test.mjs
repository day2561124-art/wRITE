import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fingerprintMcpMutationRequest } from "../../server/src/mcp-operation-reconciliation-context.mjs";
import { createNexaProjectRegistry } from "../../server/src/nexa-project-registry.mjs";

// The native Git verification runner supplies this exact staged executable.
// Ordinary local tests may use host Git; an isolated run must never fall back.
function fixtureGitExecutable(env=process.env) {
  const tools=env.NEXA_SANDBOX_TOOLCHAIN, pinned=env.NEXA_REVIEWED_GIT_EXECUTABLE;
  if(tools===undefined&&pinned===undefined)return "git";
  if(typeof tools!=="string"||!path.isAbsolute(tools)||path.resolve(tools)!==tools||
      typeof pinned!=="string"||pinned!==path.join(tools,"reviewed-git","cmd","git.exe"))
    throw new Error("REVIEWED_GIT_FIXTURE_BINDING_REQUIRED");
  return pinned;
}
const gitExecutable=fixtureGitExecutable();
const fixtureGitEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/iu.test(k)));
Object.assign(fixtureGitEnv,{GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
  GIT_TERMINAL_PROMPT:"0",GIT_OPTIONAL_LOCKS:"0",GIT_ALLOW_PROTOCOL:""});
const { execWithFixedGitFileCapture, usesFixedGitFileCapture } = await import("../../server/src/nexa-appcontainer-pipe-drain.mjs");
const fixtureGit=(args)=>usesFixedGitFileCapture(gitExecutable)
  ? execWithFixedGitFileCapture(gitExecutable,args,{env:fixtureGitEnv,timeout:10000,windowsHide:true}).stdout
  : execFileSync(gitExecutable,args,{env:fixtureGitEnv,timeout:10000,windowsHide:true});
const makeRegistry=options=>createNexaProjectRegistry({...options,gitExecutable});

async function fixture(t) {
  const root=await realpath(await mkdtemp(path.join(tmpdir(),"nexa-mp-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=path.join(root,"state"); await mkdir(store);
  const catalog={};
  for(const key of ["writer_workbench","world"]) {
    const dir=path.join(root,key); await mkdir(dir);
    fixtureGit(["init","-q","--template=",dir]);
    const remote="https://github.com/example/"+key+".git";
    fixtureGit(["-C",dir,"remote","add","origin",remote]);
    catalog[key]={root:dir,remote,branch:"main",profile:"node",legacy:key==="writer_workbench"};
  }
  const authorize=({principal})=>principal==="operator";
  const make=()=>makeRegistry({storageRoot:store,catalog,authorize});
  return {store,catalog,make,principal:"operator"};
}
const code=c=>({code:c});
test("initialize, register, activate, restart, independent roots and legacy ID",async t=>{
  const f=await fixture(t); const r=f.make(); const principal=f.principal;
  await assert.rejects(r.list({principal}),code("REGISTRY_NOT_INITIALIZED"));
  await r.initialize({principal});
  await assert.rejects(r.initialize({principal}),code("REGISTRY_ALREADY_INITIALIZED"));
  const a=await r.register({principal,catalog_key:"writer_workbench",expected_revision:0});
  assert.equal(a.project_id,"writer_workbench");
  await assert.rejects(r.resolve({principal,project_id:a.project_id,repository_id:a.repository_id}),code("PROJECT_NOT_ACTIVE"));
  const b=await r.register({principal,catalog_key:"world",expected_revision:1});
  assert.notEqual(a.repository_id,b.repository_id);
  await r.activate({principal,project_id:a.project_id,expected_revision:2});
  await r.activate({principal,project_id:b.project_id,expected_revision:3});
  const restarted=f.make();
  const contexts=await Promise.all([a,b].map(x=>restarted.resolve({principal,project_id:x.project_id,repository_id:x.repository_id})));
  assert.notEqual(contexts[0].root,contexts[1].root);
  assert.notEqual(contexts[0].state_namespace,contexts[1].state_namespace);
  assert.equal(contexts[0].registry_revision,4);
  assert.equal(Object.hasOwn((await restarted.list({principal})).projects[0],"root"),false);
  await assert.rejects(restarted.resolve({principal,project_id:a.project_id,repository_id:b.repository_id}),code("REPOSITORY_SCOPE_MISMATCH"));
  await assert.rejects(restarted.resolve({principal,project_id:a.project_id,repository_id:a.repository_id,expected_project_revision:1}),code("STALE_REGISTRY_REVISION"));
});
test("global ownership lookup reads every registered identity and rejects duplicates or unstable sources",async t=>{
  const f=await fixture(t),principal=f.principal;
  // Public list deliberately hides the legacy project; host ownership must not.
  const r=makeRegistry({storageRoot:f.store,catalog:f.catalog,authorize:q=>q.principal===principal
    &&(q.action!=="inspect"||q.target!=="writer_workbench")});
  await r.initialize({principal});
  const legacy=await r.register({principal,catalog_key:"writer_workbench",expected_revision:0});
  const world=await r.register({principal,catalog_key:"world",expected_revision:1});
  await r.activate({principal,project_id:world.project_id,expected_revision:2});
  assert.equal((await r.list({principal})).projects.length,1);
  const id="dev_workspace_"+"1".repeat(24),workstream_id="dev_workstream_20261210-000000_"+"2".repeat(12);
  let duplicate=false,unavailable=false,badBinding=false,drift=false,calls=[];
  const reader=async(p,workspaceId)=>{
    assert.equal(workspaceId,id);calls.push(p.project_id);
    if(unavailable&&p.project_id===legacy.project_id)throw Object.assign(new Error("fixture unavailable"),{code:"SOURCE_UNAVAILABLE"});
    const owns=p.project_id===world.project_id||duplicate;
    return {project_id:p.project_id,repository_id:badBinding?legacy.repository_id:p.repository_id,project_revision:p.revision,
      registry_sha256:drift&&calls.length>2?"b".repeat(64):"a".repeat(64),
      owner:owns?{project_id:p.project_id,repository_id:p.repository_id,workspace_id:id,workstream_id,revision:1,
        root:path.join(path.dirname(f.store),"trees",p.project_id,id)}:null};
  };
  assert.throws(()=>r.createWorkspaceOwnershipLookup(),code("WORKSPACE_OWNERSHIP_HOST_REQUIRED"));
  const lookup=r.createWorkspaceOwnershipLookup({readProjectOwnership:reader});
  assert.equal((await lookup.lookupWorkspace(id)).project_id,world.project_id);
  assert.deepEqual(calls,[legacy.project_id,world.project_id,legacy.project_id,world.project_id]);
  duplicate=true;await assert.rejects(lookup.lookupWorkspace(id),code("DUPLICATE_GLOBAL_WORKSPACE_ID"));duplicate=false;
  unavailable=true;await assert.rejects(lookup.lookupWorkspace(id),code("SOURCE_UNAVAILABLE"));unavailable=false;
  badBinding=true;await assert.rejects(lookup.lookupWorkspace(id),code("WORKSPACE_OWNERSHIP_SOURCE_UNVERIFIED"));badBinding=false;
  drift=true;calls=[];await assert.rejects(lookup.lookupWorkspace(id),code("STALE_WORKSPACE_OWNERSHIP_OBSERVATION"));drift=false;
  await assert.rejects(lookup.lookupWorkspace("dev_workspace_shared_repository_v1"),code("WORKSPACE_OWNERSHIP_SCOPE_REQUIRED"));
  const empty=r.createWorkspaceOwnershipLookup({readProjectOwnership:async(p,w)=>({...await reader(p,w),owner:null})});
  assert.equal(await empty.lookupWorkspace(id),null);
});
test("global ownership lookup composes physical new and legacy registries without initializing missing stores",async t=>{
  const {createProjectOwnershipSnapshotReader,createProjectWorkstreamRegistryCodec}=await import("../../server/src/mcp-development-workstream-tools.mjs");
  const {createHash}=await import("node:crypto");
  const f=await fixture(t),principal=f.principal,r=f.make();
  await r.initialize({principal});
  const legacy=await r.register({principal,catalog_key:"writer_workbench",expected_revision:0});
  const world=await r.register({principal,catalog_key:"world",expected_revision:1});
  const p=await r.activate({principal,project_id:world.project_id,expected_revision:2});
  const stateRoot=path.join(path.dirname(f.store),"project-state"),worktreeRoot=path.join(path.dirname(f.store),"trees");
  await mkdir(stateRoot);await mkdir(worktreeRoot);
  const state=path.join(stateRoot,p.project_id),trees=path.join(worktreeRoot,p.project_id);
  await mkdir(state);
  const {projectRoot}=await import("../../server/src/project-paths.mjs");
  const fixtureParent=path.join(projectRoot,"tests",".tmp");await mkdir(fixtureParent,{recursive:true});
  const legacyFixture=await mkdtemp(path.join(fixtureParent,"legacy-allocation-"));
  t.after(()=>rm(legacyFixture,{recursive:true,force:true}));
  const legacyDirectory=path.join(legacyFixture,"development_runtime");await mkdir(legacyDirectory);
  const legacyPath=path.join(legacyDirectory,"workstream_registry.json");
  const reader=createProjectOwnershipSnapshotReader({stateRoot,worktreeRoot,legacyBinding:{
    repository_id:legacy.repository_id,repository_root:f.catalog.writer_workbench.root,registry_path:legacyPath}});
  const lookup=r.createWorkspaceOwnershipLookup(reader);
  const id="dev_workspace_"+"1".repeat(24),legacyId="dev_workspace_"+"2".repeat(24),head="3".repeat(40),now="2026-12-10T00:00:00.000Z";
  const binding={project_id:p.project_id,repository_id:p.repository_id,project_revision:p.revision,repository_root:f.catalog.world.root};
  const layout={state_root:state,worktree_root:trees,workstream_registry:path.join(state,"workstreams.json"),transaction_root:path.join(state,"transactions")};
  const codec=createProjectWorkstreamRegistryCodec({binding,layout});
  const record=(workspace_id,relative)=>{const workstream_id="dev_workstream_20261210-000000_"+workspace_id.at(-1).repeat(12);
    return {schema_version:1,workstream_id,revision:1,label:"fixture",purpose:"primary",state:"active",mode:"isolated",
      base_head:head,created_at:now,updated_at:now,last_activity_at:now,parent_workstream_id:null,depends_on:[],declared_scope:[],metadata:{},
      workspace_id,workspace:{workspace_id,workstream_id,workspace_type:"isolated_worktree",state:"active",repository_root:".",
        worktree_relative_path:relative,branch_name:"dev-ws/"+workspace_id.slice("dev_workspace_".length),base_head:head,
        created_at:now,updated_at:now,locked:true,lock_reason:"fixture",git_worktree_head:head,revision:1,last_error:null}};};
  const payload=records=>({schema_version:1,revision:1,updated_at:now,workstreams:records});
  const writeLegacy=async workspaceId=>{
    const value=payload([record(workspaceId,"../.writer-workbench-worktrees/"+workspaceId)]);
    await writeFile(legacyPath,JSON.stringify({...value,checksum_sha256:createHash("sha256").update(JSON.stringify(value)).digest("hex")}));
  };
  await assert.rejects(lookup.lookupWorkspace(id),code("ENOENT"));
  await writeLegacy(legacyId);
  await assert.rejects(lookup.lookupWorkspace(id),code("ENOENT"));
  await writeFile(layout.workstream_registry,codec.encode(payload([record(id,codec.workspaceRelativePath(id))])));
  assert.equal((await lookup.lookupWorkspace(id)).root,path.join(trees,id));
  assert.equal((await lookup.lookupWorkspace(legacyId)).root,path.join(path.dirname(f.catalog.writer_workbench.root),".writer-workbench-worktrees",legacyId));
  assert.equal(await lookup.lookupWorkspace("dev_workspace_"+"f".repeat(24)),null);
  await writeLegacy(id);
  await assert.rejects(lookup.lookupWorkspace(id),code("DUPLICATE_GLOBAL_WORKSPACE_ID"));
  await writeLegacy(legacyId);
  await writeFile(legacyPath,"{}");
  await assert.rejects(lookup.lookupWorkspace(id));
  const noLegacy=r.createWorkspaceOwnershipLookup(createProjectOwnershipSnapshotReader({stateRoot,worktreeRoot}));
  await assert.rejects(noLegacy.lookupWorkspace(id),code("LEGACY_OWNERSHIP_BINDING_REQUIRED"));
  // The physical fixture publisher models the later guarded workspace
  // creator. No real Git worktree is allocated by this host-contract test.
  await writeLegacy(legacyId);
  const candidate="dev_workspace_"+"4".repeat(24);
  const request={principal,project_id:p.project_id,repository_id:p.repository_id,project_revision:p.revision,
    workspace_id:candidate,workstream_id:"dev_workstream_20261210-000000_"+"4".repeat(12)};
  let allowed=true,uncertain=false,published=0;
  const peer=f.make();
  const adapter={...reader,authorizeAllocation:q=>allowed&&q.principal===principal,
    async publishWorkspace(q,guard){
      if(uncertain)return;
      await assert.rejects(peer.createWorkspaceOwnershipLookup(adapter).allocateWorkspace(q),code("REGISTRY_LOCKED"));
      await assert.rejects(peer.activate({principal,project_id:legacy.project_id,expected_revision:3}),code("REGISTRY_LOCKED"));
      assert.equal(await guard(),true);
      const existing=codec.decode(await readFile(layout.workstream_registry));
      const next={...existing,revision:existing.revision+1,
        workstreams:[...existing.workstreams,record(q.workspace_id,codec.workspaceRelativePath(q.workspace_id))]};
      await writeFile(layout.workstream_registry,codec.encode(next));published++;
    }};
  assert.throws(()=>r.createWorkspaceOwnershipLookup({...reader,authorizeAllocation:()=>true}),code("WORKSPACE_ALLOCATION_HOST_REQUIRED"));
  const allocation=r.createWorkspaceOwnershipLookup(adapter);
  allowed=false;await assert.rejects(allocation.allocateWorkspace(request),code("PERMISSION_DENIED"));allowed=true;
  await assert.rejects(allocation.allocateWorkspace({...request,workspace_id:legacyId}),code("WORKSPACE_ID_ALREADY_ALLOCATED"));
  const owner=await allocation.allocateWorkspace(request);
  assert.equal(owner.workspace_id,candidate);assert.equal(owner.workstream_id,request.workstream_id);assert.equal(published,1);
  assert.equal((await peer.createWorkspaceOwnershipLookup(reader).lookupWorkspace(candidate)).revision,1);
  await assert.rejects(allocation.allocateWorkspace(request),code("WORKSPACE_ID_ALREADY_ALLOCATED"));
  assert.equal(published,1);
  // Real physical allocation through the same host fence, scoped transaction,
  // reviewed fixture Git runner and ownership reader. Existing fake records
  // are never treated as actual Git worktrees.
  const {createProjectWorkspaceAllocationPublisher,createProjectWorkspaceReadService}=await import("../../server/src/mcp-development-workstream-tools.mjs");
  await mkdir(trees);
  fixtureGit(["-C",binding.repository_root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","--no-gpg-sign","-m","fixture base"]);
  const runner=async(args,{cwd})=>({stdout:String(fixtureGit(["-C",cwd,...args])),exit_code:0});
  const publisher=createProjectWorkspaceAllocationPublisher({stateRoot,worktreeRoot,gitRunner:runner});
  const physical=r.createWorkspaceOwnershipLookup({...reader,authorizeAllocation:()=>true,...publisher});
  const physicalId="dev_workspace_"+"6".repeat(24);
  const physicalRequest={...request,workspace_id:physicalId,workstream_id:"dev_workstream_20261210-000000_"+"6".repeat(12)};
  const physicalOwner=await physical.allocateWorkspace(physicalRequest);
  assert.equal(physicalOwner.revision,1);
  assert.equal(physicalOwner.root,path.join(trees,physicalId));
  const physicalRead=createProjectWorkspaceReadService({graph:{...binding,layout},gitRunner:runner,assertTransactionAvailable:()=>true});
  const observed=await physicalRead.resolveExecutionContext({workspace_id:physicalId},{mutation:true});
  assert.equal(observed.healthy,true);
  assert.equal(observed.root,physicalOwner.root);
  assert.equal(observed.workstream_id,physicalRequest.workstream_id);
  assert.equal(observed.current_head,observed.base_head);
  assert.equal((await physical.lookupWorkspace(physicalId)).revision,1);
  await assert.rejects(physical.allocateWorkspace(physicalRequest),code("WORKSPACE_ID_ALREADY_ALLOCATED"));
  // The legacy creator uses the same lock but retains its historical
  // selection, revision-2 publication and reconciliation contract.
  await r.activate({principal,project_id:legacy.project_id,expected_revision:3});
  const legacyRoot=f.catalog.writer_workbench.root,legacyTrees=path.join(path.dirname(legacyRoot),".writer-workbench-worktrees");
  const gate=physical.createLegacyAllocationGate({legacyBinding:{repository_id:legacy.repository_id,
    repository_root:legacyRoot,registry_path:legacyPath,worktree_root:legacyTrees},
    getPrincipal:()=>principal,authorizeLegacyAllocation:()=>true});
  const newLegacyId="dev_workspace_"+"7".repeat(24);
  const scope={workstream_id:"dev_workstream_20261210-000000_"+"7".repeat(12),recovery:false,
    repository_root:legacyRoot,registry_path:legacyPath,worktree_root:legacyTrees};
  await assert.rejects(gate.withAllocation({...scope,registry_path:layout.workstream_registry},()=>assert.fail("foreign store")),
    code("LEGACY_ALLOCATION_SCOPE_REQUIRED"));
  await assert.rejects(gate.withAllocation(scope,g=>g.beforeEffect(physicalId)),code("WORKSPACE_ID_ALREADY_ALLOCATED"));
  const legacyResult=await gate.withAllocation(scope,async g=>{
    await assert.rejects(physical.allocateWorkspace({...request,workspace_id:newLegacyId}),code("REGISTRY_LOCKED"));
    assert.equal(await g.beforeEffect(newLegacyId),true);
    assert.equal(await g.assertAdmittedFence(newLegacyId),true);
    const existing=JSON.parse(await readFile(legacyPath,"utf8"));
    const nextRecord=record(newLegacyId,"../.writer-workbench-worktrees/"+newLegacyId);
    nextRecord.workspace.revision=2;
    const value={...payload([...existing.workstreams,nextRecord]),revision:existing.revision+1};
    await writeFile(legacyPath,JSON.stringify({...value,checksum_sha256:createHash("sha256").update(JSON.stringify(value)).digest("hex")}));
    return nextRecord.workspace;
  });
  assert.equal(legacyResult.revision,2);
  assert.equal((await physical.lookupWorkspace(newLegacyId)).project_id,"writer_workbench");
  const replay=await gate.withAllocation(scope,async g=>{
    assert.equal(await g.verifyExisting(newLegacyId,2),true);
    return {...legacyResult,workspace_reconciled:true};
  });
  assert.equal(replay.workspace_reconciled,true);
  // Exercise the actual historical creator, not just a fixture publisher.
  const {createDevWorkstreamRegistryService}=await import("../../server/src/mcp-development-workstream-tools.mjs");
  fixtureGit(["-C",legacyRoot,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","--no-gpg-sign","-m","legacy fixture base"]);
  const legacyHead=String(fixtureGit(["-C",legacyRoot,"rev-parse","HEAD"])).trim();
  let selected="dev_workspace_"+"8".repeat(24);
  const actualLegacy=createDevWorkstreamRegistryService({registryPath:legacyPath,repositoryRoot:legacyRoot,
    worktreeRootPath:legacyTrees,headReader:async()=>legacyHead,gitRunner:runner,
    workspaceIdGenerator:()=>selected,allocationGate:gate});
  const created=await actualLegacy.begin({label:"actual guarded legacy workspace",purpose:"primary"});
  selected=physicalId;
  await assert.rejects(actualLegacy.createIsolated({workstream_id:created.workstream_id,
    expected_workstream_revision:created.revision}),code("WORKSPACE_ID_ALREADY_ALLOCATED"));
  selected="dev_workspace_"+"8".repeat(24);
  const actual=await actualLegacy.createIsolated({workstream_id:created.workstream_id,
    expected_workstream_revision:created.revision});
  assert.equal(actual.workspace_id,selected);
  assert.equal(actual.revision,2);
  assert.equal(actual.locked,true);
  assert.equal(actual.git_worktree_head,legacyHead);
  assert.equal((await physical.lookupWorkspace(selected)).workstream_id,created.workstream_id);
  uncertain=true;
  const next={...request,workspace_id:"dev_workspace_"+"5".repeat(24),workstream_id:"dev_workstream_20261210-000000_"+"5".repeat(12)};
  await assert.rejects(allocation.allocateWorkspace(next),code("WORKSPACE_ALLOCATION_PUBLICATION_UNVERIFIED"));
  const lockPath=path.join(f.store,"registry.lock"),lockBytes=await readFile(lockPath);
  await assert.rejects(peer.createWorkspaceOwnershipLookup(adapter).allocateWorkspace(next),code("REGISTRY_LOCKED"));
  await assert.rejects(peer.createWorkspaceOwnershipLookup(reader).lookupWorkspace(candidate),code("REGISTRY_LOCKED"));
  assert.deepEqual(await readFile(lockPath),lockBytes);
});
test("denied registration, duplicate identity, stale revision and unknown entry",async t=>{
  const f=await fixture(t);const r=f.make();const principal=f.principal;
  await assert.rejects(r.initialize({principal:"guest"}),code("PERMISSION_DENIED"));
  await r.initialize({principal});
  await assert.rejects(r.register({principal:"guest",catalog_key:"world",expected_revision:0}),code("PERMISSION_DENIED"));
  await assert.rejects(r.register({principal,catalog_key:"missing",expected_revision:0}),code("UNKNOWN_CATALOG_ENTRY"));
  await r.register({principal,catalog_key:"world",expected_revision:0});
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:0}),code("STALE_REGISTRY_REVISION"));
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:1}),code("PROJECT_ALREADY_REGISTERED"));
  assert.equal((await r.list({principal})).revision,1);
});
test("remote drift and push remote override fail closed",async t=>{
  const f=await fixture(t);const r=f.make();const principal=f.principal;
  await r.initialize({principal});
  const a=await r.register({principal,catalog_key:"world",expected_revision:0});
  await r.activate({principal,project_id:a.project_id,expected_revision:1});
  fixtureGit(["-C",f.catalog.world.root,"remote","set-url","--push","origin","https://github.com/example/other.git"]);
  await assert.rejects(r.resolve({principal,project_id:a.project_id,repository_id:a.repository_id}),code("REPOSITORY_IDENTITY_MISMATCH"));
});
test("corrupt registry and existing lock are never silently reset",async t=>{
  const f=await fixture(t);const r=f.make();const principal=f.principal;
  await r.initialize({principal});
  const p=path.join(f.store,"registry.json");
  const original=await readFile(p,"utf8");
  await writeFile(path.join(f.store,"registry.lock"),"fixture");
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:0}),code("REGISTRY_LOCKED"));
  assert.equal(await readFile(p,"utf8"),original);
  await rm(path.join(f.store,"registry.lock"));
  await writeFile(p,"{}");
  await assert.rejects(r.list({principal}),code("CORRUPT_REGISTRY"));
  await assert.rejects(r.initialize({principal}),code("REGISTRY_ALREADY_INITIALIZED"));
});
test("catalog rejects overlapping roots and state storage",async t=>{
  const f=await fixture(t);const authorize=()=>true;
  assert.throws(()=>makeRegistry({storageRoot:f.store,catalog:{...f.catalog,other:{...f.catalog.world,remote:"https://github.com/example/other.git"}},authorize}),code("CATALOG_COLLISION"));
  assert.throws(()=>makeRegistry({storageRoot:f.catalog.world.root,catalog:f.catalog,authorize}),code("STATE_REPOSITORY_OVERLAP"));
});
test("authorization revoked during observation rejects writes and context resolution",async t=>{
  const f=await fixture(t); const principal=f.principal;
  let actionToRevoke=null, checks=0;
  const r=makeRegistry({storageRoot:f.store,catalog:f.catalog,authorize:({action})=>action!==actionToRevoke || ++checks===1});
  await r.initialize({principal});
  actionToRevoke="register";
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:0}),code("PERMISSION_DENIED"));
  assert.equal((await r.list({principal})).revision,0);
  actionToRevoke=null;
  const a=await r.register({principal,catalog_key:"world",expected_revision:0});
  actionToRevoke="activate"; checks=0;
  await assert.rejects(r.activate({principal,project_id:a.project_id,expected_revision:1}),code("PERMISSION_DENIED"));
  assert.equal((await r.list({principal})).revision,1);
  actionToRevoke=null;
  await r.activate({principal,project_id:a.project_id,expected_revision:1});
  actionToRevoke="resolve"; checks=0;
  await assert.rejects(r.resolve({principal,project_id:a.project_id,repository_id:a.repository_id}),code("PERMISSION_DENIED"));
});
test("retirement requires lifecycle fence, preserves history and rejects new contexts",async t=>{
  const f=await fixture(t); const principal=f.principal;
  const r=f.make(); await r.initialize({principal});
  const a=await r.register({principal,catalog_key:"world",expected_revision:0});
  await r.activate({principal,project_id:a.project_id,expected_revision:1});
  const args={principal,project_id:a.project_id,expected_revision:2};
  await assert.rejects(r.retire(args),code("RETIREMENT_FENCE_REQUIRED"));
  let busy=true, released=0, revoked=false, revokeOnAcquire=false;
  const fenced=makeRegistry({storageRoot:f.store,catalog:f.catalog,authorize:({action})=>action!=="retire" || !revoked,
    acquireRetirementFence:async scope=>{
      assert.equal(scope.project_id,a.project_id); assert.equal(scope.repository_id,a.repository_id);
      if(busy) return null;
      if(revokeOnAcquire) revoked=true;
      return async()=>{released++;};
    }});
  await assert.rejects(fenced.retire(args),code("PROJECT_OPERATIONS_ACTIVE"));
  busy=false; revokeOnAcquire=true;
  await assert.rejects(fenced.retire(args),code("PERMISSION_DENIED"));
  assert.equal(released,1); assert.equal((await r.list({principal})).revision,2);
  revoked=false; revokeOnAcquire=false;
  const retired=await fenced.retire(args);
  assert.equal(retired.state,"retired"); assert.equal(released,2);
  assert.equal((await f.make().list({principal})).projects[0].project_id,a.project_id);
  await assert.rejects(r.resolve({principal,project_id:a.project_id,repository_id:a.repository_id}),code("PROJECT_NOT_ACTIVE"));
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:3}),code("PROJECT_ALREADY_REGISTERED"));
});
test("legacy project cannot retire before migration and unknown projects fail closed",async t=>{
  const f=await fixture(t); const principal=f.principal; const r=f.make();
  await r.initialize({principal});
  const a=await r.register({principal,catalog_key:"writer_workbench",expected_revision:0});
  await assert.rejects(r.retire({principal,project_id:a.project_id,expected_revision:1}),code("LEGACY_RETIREMENT_DISABLED"));
  await assert.rejects(r.resolve({principal,project_id:"unknown",repository_id:a.repository_id}),code("PROJECT_NOT_FOUND"));
});
test("interrupted registry writer blocks new contexts without deleting lock or staged bytes",async t=>{
  const f=await fixture(t);const principal=f.principal;const r=f.make();
  await r.initialize({principal});
  const a=await r.register({principal,catalog_key:"world",expected_revision:0});
  await r.activate({principal,project_id:a.project_id,expected_revision:1});
  const args={principal,project_id:a.project_id,repository_id:a.repository_id};
  const lock=path.join(f.store,"registry.lock"), staging=path.join(f.store,"registry-interrupted.tmp");
  const original=await readFile(path.join(f.store,"registry.json"),"utf8");
  await writeFile(lock,"interrupted writer"); await writeFile(staging,"partial write");
  const restarted=f.make();
  await assert.rejects(restarted.resolve(args),code("REGISTRY_LOCKED"));
  await assert.rejects(restarted.register({principal,catalog_key:"writer_workbench",expected_revision:2}),code("REGISTRY_LOCKED"));
  assert.equal(await readFile(lock,"utf8"),"interrupted writer");
  assert.equal(await readFile(staging,"utf8"),"partial write");
  assert.equal(await readFile(path.join(f.store,"registry.json"),"utf8"),original);
  assert.equal((await restarted.list({principal})).revision,2);
});
test("concurrent registry writes admit at most one revision and preserve the other project",async t=>{
  const f=await fixture(t);const principal=f.principal;const r=f.make(); await r.initialize({principal});
  const results=await Promise.allSettled([r,f.make()].map((x,i)=>x.register({principal,catalog_key:i===0?"world":"writer_workbench",expected_revision:0})));
  assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
  const denied=results.find(x=>x.status==="rejected");
  assert.ok(["REGISTRY_LOCKED","STALE_REGISTRY_REVISION"].includes(denied.reason.code));
  assert.equal((await r.list({principal})).revision,1);
  assert.equal((await r.list({principal})).projects.length,1);
});

test("isolated fixture requires exact reviewed Git path and never falls back",()=>{
  const tools=path.resolve("fixture-tools"), expected=path.join(tools,"reviewed-git","cmd","git.exe");
  assert.equal(fixtureGitExecutable({}),"git");
  assert.equal(fixtureGitExecutable({NEXA_SANDBOX_TOOLCHAIN:tools,NEXA_REVIEWED_GIT_EXECUTABLE:expected}),expected);
  for(const env of [{NEXA_SANDBOX_TOOLCHAIN:tools},{NEXA_REVIEWED_GIT_EXECUTABLE:expected},
    {NEXA_SANDBOX_TOOLCHAIN:tools,NEXA_REVIEWED_GIT_EXECUTABLE:"git"},
    {NEXA_SANDBOX_TOOLCHAIN:tools,NEXA_REVIEWED_GIT_EXECUTABLE:path.join(tools,"other","git.exe")},
    {NEXA_SANDBOX_TOOLCHAIN:"relative",NEXA_REVIEWED_GIT_EXECUTABLE:expected}])
    assert.throws(()=>fixtureGitExecutable(env),/REVIEWED_GIT_FIXTURE_BINDING_REQUIRED/);
});

function mutationRequest(project,principal="operator") {
  const context={project_id:project.project_id,repository_id:project.repository_id,project_revision:project.revision,
    workspace_revision:1,workspace_id:"dev_workspace_"+"a".repeat(24),workstream_id:"dev_workstream_20261209-000000_"+"b".repeat(12)};
  const action={step_id:"write",capability:"filesystem.write",input:{path:"package.json",content:"fixture"},
    depends_on:[],idempotency_key:"fixture-lifecycle-mutation"};
  return {principal,context,action,tool_name:"dev_create_file",reconciliation_key:action.idempotency_key,
    request_fingerprint_sha256:fingerprintMcpMutationRequest("dev_create_file",{...action.input,workspace_id:context.workspace_id})};
}
const graphFor=(p,root)=>({project_id:p.project_id,repository_id:p.repository_id,project_revision:p.revision,repository_root:root});
test("physical lifecycle fence excludes retirement and competing registry instances while preserving independent projects",async t=>{
  const f=await fixture(t),principal=f.principal;
  const otherRoot=path.join(path.dirname(f.store),"other");await mkdir(otherRoot);
  fixtureGit(["init","-q","--template=",otherRoot]);
  const remote="https://github.com/example/other.git";fixtureGit(["-C",otherRoot,"remote","add","origin",remote]);
  const catalog={...f.catalog,other:{root:otherRoot,remote,branch:"main",profile:"node"}};
  let retiredChecks=0,allowed=true;
  const make=()=>makeRegistry({storageRoot:f.store,catalog,authorize:({principal:p})=>p===principal,
    acquireRetirementFence:async()=>{retiredChecks++;return async()=>{};}});
  const r=make();await r.initialize({principal});
  const a0=await r.register({principal,catalog_key:"world",expected_revision:0});
  const a=await r.activate({principal,project_id:a0.project_id,expected_revision:1});
  const b0=await r.register({principal,catalog_key:"other",expected_revision:2});
  const b=await r.activate({principal,project_id:b0.project_id,expected_revision:3});
  const makeHost=(registry,p,root)=>registry.createProjectMutationHost({graph:graphFor(p,root),
    authorizeMutation:async req=>allowed&&req.principal===principal});
  const h=makeHost(r,a,f.catalog.world.root),h2=makeHost(make(),a,f.catalog.world.root);
  const other=makeHost(make(),b,otherRoot),request=mutationRequest(a);
  let escaped;
  await h.withMutationFence(request,async check=>{
    escaped=check;
    assert.equal(await check(),true);
    await assert.rejects(h2.withMutationFence(request,()=>assert.fail("competing operation")),code("PROJECT_OPERATIONS_ACTIVE"));
    await assert.rejects(make().retire({principal,project_id:a.project_id,expected_revision:4}),code("PROJECT_OPERATIONS_ACTIVE"));
    assert.equal(retiredChecks,0);
    await other.withMutationFence(mutationRequest(b),async otherCheck=>{
      assert.equal(await otherCheck(),true);assert.equal(await check(),true);
    });
    allowed=false;await assert.rejects(check(),code("PERMISSION_DENIED"));allowed=true;
    assert.equal(await check(),true);
  });
  await assert.rejects(escaped(),code("PROJECT_LIFECYCLE_FENCE_LOST"));
  const result=await make().retire({principal,project_id:a.project_id,expected_revision:4});
  assert.equal(result.state,"retired");assert.equal(retiredChecks,1);
  await assert.rejects(h.withMutationFence(request,()=>assert.fail("retired project")),code("PROJECT_NOT_ACTIVE"));
  await other.withMutationFence(mutationRequest(b),async check=>assert.equal(await check(),true));
});
test("lifecycle fence requires exact request and independent mutation authority",async t=>{
  const f=await fixture(t),principal=f.principal,r=f.make();
  await r.initialize({principal});
  const registered=await r.register({principal,catalog_key:"world",expected_revision:0});
  const p=await r.activate({principal,project_id:registered.project_id,expected_revision:1});
  const graph=graphFor(p,f.catalog.world.root),request=mutationRequest(p);
  assert.throws(()=>r.createProjectMutationHost({graph}),code("PROJECT_MUTATION_HOST_REQUIRED"));
  const denied=r.createProjectMutationHost({graph,authorizeMutation:()=>false});
  await assert.rejects(denied.withMutationFence(request,()=>assert.fail("unauthorized")),code("PERMISSION_DENIED"));
  const host=r.createProjectMutationHost({graph,authorizeMutation:()=>true});
  for(const bad of [{tool_name:"dev_apply_patch"},{request_fingerprint_sha256:"0".repeat(64)},
    {context:{...request.context,project_revision:1}},{context:{...request.context,repository_id:"nexa_repository_"+"c".repeat(32)}}]){
    await assert.rejects(host.withMutationFence({...request,...bad},()=>assert.fail("invalid scope")),code("PROJECT_LIFECYCLE_SCOPE_REQUIRED"));
  }
  await assert.rejects(host.withMutationFence(request,()=>{throw new Error("fixture callback failure");}),/fixture callback failure/);
  await host.withMutationFence(request,async check=>assert.equal(await check(),true));
});
test("interrupted cross-process lifecycle owner is never silently reclaimed",async t=>{
  const f=await fixture(t),principal=f.principal;
  const make=()=>makeRegistry({storageRoot:f.store,catalog:f.catalog,authorize:()=>true,acquireRetirementFence:async()=>async()=>{}});
  const r=make();await r.initialize({principal});
  const registered=await r.register({principal,catalog_key:"world",expected_revision:0});
  const p=await r.activate({principal,project_id:registered.project_id,expected_revision:1});
  const graph=graphFor(p,f.catalog.world.root),request=mutationRequest(p);
  const moduleUrl=new URL("../../server/src/nexa-project-registry.mjs",import.meta.url).href;
  const codeText="import {createNexaProjectRegistry} from "+JSON.stringify(moduleUrl)+";"+
    "const o=JSON.parse(process.argv[1]);const r=createNexaProjectRegistry({...o.options,authorize:()=>true});"+
    "const h=r.createProjectMutationHost({graph:o.graph,authorizeMutation:()=>true});"+
    "await h.withMutationFence(o.request,async check=>{await check();process.exit(23);});";
  assert.throws(()=>execFileSync(process.execPath,["--input-type=module","-e",codeText,
    JSON.stringify({options:{storageRoot:f.store,catalog:f.catalog,gitExecutable},graph,request})],
    {env:process.env,timeout:30000,windowsHide:true,stdio:"pipe"}),e=>e.status===23);
  const lock=path.join(f.store,p.project_id+".lifecycle.lock"),original=await readFile(lock,"utf8");
  assert.ok(original.trim());
  const restarted=make(),host=restarted.createProjectMutationHost({graph,authorizeMutation:()=>true});
  await assert.rejects(host.withMutationFence(request,()=>assert.fail("orphan lock")),code("PROJECT_OPERATIONS_ACTIVE"));
  await assert.rejects(restarted.retire({principal,project_id:p.project_id,expected_revision:2}),code("PROJECT_OPERATIONS_ACTIVE"));
  assert.equal(await readFile(lock,"utf8"),original);
  assert.equal((await restarted.list({principal})).revision,2);
});

async function lifecycleFixture(t) {
  const f=await fixture(t),principal=f.principal,r=f.make();
  await r.initialize({principal});
  const registered=await r.register({principal,catalog_key:"world",expected_revision:0});
  const p=await r.activate({principal,project_id:registered.project_id,expected_revision:1});
  const graph=graphFor(p,f.catalog.world.root),fileRequest=mutationRequest(p);
  let observation={context:{...fileRequest.context},workstream_revision:7,workstream_state:"active",lifecycle_state:"active"};
  let allowed=true,writes=0,hook=null,escaped=null;
  const request=operation=>({principal,context:{...observation.context},workstream_revision:observation.workstream_revision,operation});
  const host=(registry=r)=>registry.createProjectLifecycleHost({graph,
    authorizeLifecycle:req=>allowed&&req.principal===principal,
    readLifecycle:async()=>structuredClone(observation),
    applyLifecycle:async({request:req,next_state,next_context,next_workstream_revision},beforeEffect)=>{
      escaped=beforeEffect;
      assert.ok(Object.isFrozen(req)&&Object.isFrozen(req.context)&&Object.isFrozen(next_context));
      await hook?.(beforeEffect);
      assert.equal(await beforeEffect(),true);
      assert.equal(next_context.workspace_revision,req.context.workspace_revision+1);
      assert.equal(next_workstream_revision,req.workstream_revision+1);
      observation={...observation,context:{...next_context},workstream_revision:next_workstream_revision,workstream_state:next_state};
      writes++;
      return structuredClone(observation);
    }});
  return {f,r,graph,fileRequest,request,host,observation:()=>structuredClone(observation),
    change:patch=>{observation={...observation,...patch};},allow:value=>{allowed=value;},
    hook:value=>{hook=value;},writes:()=>writes,escaped:()=>escaped};
}

test("workstream transitions share the existing physical mutation fence across registry instances",async t=>{
  const x=await lifecycleFixture(t),h=x.host(),peer=x.host(x.f.make());
  const mutation=x.r.createProjectMutationHost({graph:x.graph,authorizeMutation:()=>true});
  await mutation.withMutationFence(x.fileRequest,async check=>{
    await assert.rejects(peer.transition(x.request("pause")),code("PROJECT_OPERATIONS_ACTIVE"));
    await assert.rejects(peer.transition(x.request("complete")),code("PROJECT_OPERATIONS_ACTIVE"));
    assert.equal(x.writes(),0);assert.equal(await check(),true);
  });
  x.hook(async()=>{
    await assert.rejects(mutation.withMutationFence(x.fileRequest,()=>assert.fail("competing file effect")),code("PROJECT_OPERATIONS_ACTIVE"));
    await assert.rejects(peer.transition(x.request("pause")),code("PROJECT_OPERATIONS_ACTIVE"));
  });
  const paused=await h.transition(x.request("pause"));
  assert.equal(paused.workstream_state,"paused");
  assert.equal(paused.workstream_revision,8);
  assert.equal(paused.context.workspace_revision,2);
  await assert.rejects(x.escaped()(),code("PROJECT_LIFECYCLE_FENCE_LOST"));
  x.hook(null);
  const resumed=await peer.transition(x.request("resume"));
  assert.equal(resumed.workstream_state,"active");
  assert.equal(resumed.context.workspace_revision,3);
  assert.equal(resumed.workstream_revision,9);
  assert.equal((await h.transition(x.request("complete"))).workstream_state,"completed");
  await assert.rejects(h.transition(x.request("resume")),code("INVALID_PROJECT_LIFECYCLE_TRANSITION"));
  assert.equal(x.writes(),3);
});

test("workstream lifecycle host rejects stale bindings, unsupported operations and authority drift before effects",async t=>{
  const x=await lifecycleFixture(t),h=x.host();
  assert.throws(()=>x.r.createProjectLifecycleHost({graph:x.graph}),code("PROJECT_LIFECYCLE_HOST_REQUIRED"));
  for(const request of [
    {...x.request("pause"),operation:"owner_change"},
    {...x.request("pause"),operation:"remove"},
    {...x.request("pause"),extra:true},
    {...x.request("pause"),workstream_revision:6},
    {...x.request("pause"),context:{...x.fileRequest.context,workspace_revision:2}},
    {...x.request("pause"),context:{...x.fileRequest.context,repository_id:"nexa_repository_"+"c".repeat(32)}}
  ]) {
    await assert.rejects(h.transition(request),e=>["PROJECT_LIFECYCLE_SCOPE_REQUIRED","STALE_PROJECT_LIFECYCLE_BINDING"].includes(e.code));
  }
  x.allow(false);
  await assert.rejects(h.transition(x.request("pause")),code("PERMISSION_DENIED"));
  x.allow(true);
  x.hook(()=>x.allow(false));
  await assert.rejects(h.transition(x.request("pause")),code("PERMISSION_DENIED"));
  x.allow(true);
  x.hook(()=>x.change({workstream_revision:8}));
  await assert.rejects(h.transition(x.request("pause")),code("STALE_PROJECT_LIFECYCLE_BINDING"));
  x.hook(()=>x.change({context:{...x.fileRequest.context,workspace_revision:2}}));
  await assert.rejects(h.transition(x.request("pause")),code("STALE_PROJECT_LIFECYCLE_BINDING"));
  x.hook(null);
  x.change({context:{...x.fileRequest.context},workstream_state:"blocked"});
  await assert.rejects(h.transition(x.request("resume")),code("INVALID_PROJECT_LIFECYCLE_TRANSITION"));
  assert.equal(x.writes(),0);
  assert.equal((await h.transition(x.request("abandon"))).workstream_state,"abandoned");
});

test("pause and resume invalidate old execution bindings even after active state returns",async t=>{
  const x=await lifecycleFixture(t),h=x.host();
  const liveHost=x.r.createProjectMutationHost({graph:x.graph,
    authorizeMutation:req=>x.observation().workstream_state==="active"
      &&req.context.workspace_revision===x.observation().context.workspace_revision});
  const stale=x.fileRequest,oldTransition=x.request("pause");
  await liveHost.withMutationFence(stale,async check=>assert.equal(await check(),true));
  await h.transition(oldTransition);
  await assert.rejects(liveHost.withMutationFence(stale,()=>assert.fail("paused mutation")),code("PERMISSION_DENIED"));
  await h.transition(x.request("resume"));
  await assert.rejects(liveHost.withMutationFence(stale,()=>assert.fail("old binding revived")),code("PERMISSION_DENIED"));
  await assert.rejects(h.transition(oldTransition),code("STALE_PROJECT_LIFECYCLE_BINDING"));
  const fresh={...stale,context:{...x.observation().context}};
  await liveHost.withMutationFence(fresh,async check=>assert.equal(await check(),true));
});

test("unverified lifecycle publication retains the physical fence across registry instances",async t=>{
  const x=await lifecycleFixture(t);
  const host=x.r.createProjectLifecycleHost({graph:x.graph,authorizeLifecycle:()=>true,
    readLifecycle:()=>x.observation(),
    applyLifecycle:async(publication,beforeEffect)=>{
      assert.equal(await beforeEffect(),true);
      // A plausible receipt and correct workstream state alone cannot
      // prove invalidation of the previous workspace revision.
      x.change({workstream_state:publication.next_state,workstream_revision:publication.next_workstream_revision});
      return {ok:true};
    }});
  await assert.rejects(host.transition(x.request("pause")),code("PROJECT_LIFECYCLE_PUBLICATION_UNVERIFIED"));
  const lock=path.join(x.f.store,x.graph.project_id+".lifecycle.lock");
  const bytes=await readFile(lock,"utf8");
  const restarted=x.f.make(),mutation=restarted.createProjectMutationHost({graph:x.graph,authorizeMutation:()=>true});
  await assert.rejects(mutation.withMutationFence(x.fileRequest,()=>assert.fail("uncertain publication reopened")),code("PROJECT_OPERATIONS_ACTIVE"));
  await assert.rejects(x.host(restarted).transition(x.request("resume")),code("PROJECT_OPERATIONS_ACTIVE"));
  assert.equal(await readFile(lock,"utf8"),bytes);
});

test("factory durable lifecycle and independent authorization share the real project mutation fence",async t=>{
  const {createNexaProjectServiceFactory}=await import("../../server/src/nexa-project-service-factory.mjs");
  const {createProjectWorkstreamRegistryCodec}=await import("../../server/src/mcp-development-workstream-tools.mjs");
  const f=await fixture(t),principal=f.principal,r=f.make();
  await r.initialize({principal});
  const registered=await r.register({principal,catalog_key:"world",expected_revision:0});
  const p=await r.activate({principal,project_id:registered.project_id,expected_revision:1});
  const project=await r.resolve({principal,project_id:p.project_id,repository_id:p.repository_id});
  const stateRoot=path.join(path.dirname(f.store),"project-state"),worktreeRoot=path.join(path.dirname(f.store),"worktrees");
  await mkdir(stateRoot);await mkdir(worktreeRoot);
  const buildGraph=({binding,layout,policy})=>({binding,layout,policy,services:{
    workstream:{resolveExecutionContext:()=>assert.fail("not a Git routing test")},
    journal:{},checkpoint:{},transaction:{},git:{}}});
  const factory=()=>createNexaProjectServiceFactory({stateRoot,worktreeRoot,buildGraph});
  const graph=await factory().getProjectServices(project);
  await mkdir(graph.layout.state_root);
  const codec=createProjectWorkstreamRegistryCodec({binding:graph,layout:graph.layout});
  const fileRequest=mutationRequest(p),first=fileRequest.context;
  const second={...first,workspace_id:"dev_workspace_"+"c".repeat(24),workstream_id:"dev_workstream_20261209-000000_"+"d".repeat(12)};
  const now="2026-12-10T00:00:00.000Z",head="3".repeat(40);
  const record=c=>({schema_version:1,workstream_id:c.workstream_id,revision:7,label:"fixture",purpose:"primary",
    state:"active",mode:"isolated",base_head:head,created_at:now,updated_at:now,last_activity_at:now,
    parent_workstream_id:null,depends_on:[],declared_scope:[],metadata:{},workspace_id:c.workspace_id,
    workspace:{workspace_id:c.workspace_id,workstream_id:c.workstream_id,workspace_type:"isolated_worktree",
      state:"active",repository_root:".",worktree_relative_path:codec.workspaceRelativePath(c.workspace_id),
      branch_name:"dev-ws/"+c.workspace_id.slice("dev_workspace_".length),base_head:head,created_at:now,
      updated_at:now,locked:true,lock_reason:"fixture",git_worktree_head:head,revision:1,last_error:null}});
  const registryPath=graph.layout.workstream_registry;
  await writeFile(registryPath,codec.encode({schema_version:1,revision:7,updated_at:now,workstreams:[record(first),record(second)]}));
  const original=await readFile(registryPath),peerRegistry=f.make(),peerGraph=await factory().getProjectServices(project);
  let checks=0,denyAt=Infinity;
  const authorizeLifecycle=req=>req.principal===principal&&++checks<denyAt;
  const lifecycle=r.createProjectLifecycleHost({graph,authorizeLifecycle});
  const peer=peerRegistry.createProjectLifecycleHost({graph:peerGraph,authorizeLifecycle});
  const mutation=peerRegistry.createProjectMutationHost({graph:peerGraph,authorizeMutation:()=>true});
  const req=(context,workstream_revision,operation)=>({principal,context,workstream_revision,operation});
  const effect=async check=>assert.equal(await check(),true);
  assert.throws(()=>r.createProjectLifecycleHost({graph,authorizeLifecycle,readLifecycle:()=>{}}),
    code("PROJECT_DURABLE_LIFECYCLE_OVERRIDE_DENIED"));
  assert.throws(()=>r.createProjectMutationHost({graph:{...graph,workstreamLifecycle:null},authorizeMutation:()=>true}),
    code("PROJECT_DURABLE_LIFECYCLE_REQUIRED"));
  await assert.rejects(lifecycle.transition(req({...first,repository_id:"nexa_repository_"+"f".repeat(32)},7,"pause")),
    code("PROJECT_LIFECYCLE_SCOPE_REQUIRED"));
  denyAt=3;checks=0;
  await assert.rejects(lifecycle.transition(req(first,7,"pause")),code("PERMISSION_DENIED"));
  assert.deepEqual(await readFile(registryPath),original);
  denyAt=Infinity;checks=0;
  await mutation.withMutationFence(fileRequest,async check=>{
    await assert.rejects(peer.transition(req(first,7,"pause")),code("PROJECT_OPERATIONS_ACTIVE"));
    assert.equal(await check(),true);
  });
  const paused=await lifecycle.transition(req(first,7,"pause"));
  assert.equal(paused.workstream_state,"paused");assert.equal(paused.workstream_revision,8);
  assert.equal(paused.context.workspace_revision,2);
  await assert.rejects(mutation.withMutationFence(fileRequest,()=>assert.fail("stale effect")),
    code("STALE_PROJECT_LIFECYCLE_BINDING"));
  await assert.rejects(mutation.withMutationFence({...fileRequest,context:paused.context},()=>assert.fail("paused effect")),
    code("WORKSPACE_MUTATION_DENIED"));
  const resumed=await peer.transition(req(paused.context,8,"resume"));
  assert.equal(resumed.workstream_state,"active");assert.equal(resumed.context.workspace_revision,3);
  await assert.rejects(mutation.withMutationFence(fileRequest,()=>assert.fail("revived old effect")),
    code("STALE_PROJECT_LIFECYCLE_BINDING"));
  await mutation.withMutationFence({...fileRequest,context:resumed.context},effect);
  const completed=await lifecycle.transition(req(resumed.context,9,"complete"));
  assert.equal(completed.workstream_state,"completed");
  await assert.rejects(mutation.withMutationFence({...fileRequest,context:completed.context},()=>assert.fail("terminal effect")),
    code("WORKSPACE_MUTATION_DENIED"));
  const abandoned=await peer.transition(req(second,7,"abandon"));
  assert.equal(abandoned.workstream_state,"abandoned");
  const final=codec.decode(await readFile(registryPath));
  assert.equal(final.revision,11);
  assert.deepEqual(final.workstreams.map(x=>[x.state,x.revision,x.workspace.revision]),
    [["completed",10,4],["abandoned",8,2]]);
  assert.equal((await peerGraph.workstreamLifecycle.readLifecycle(completed.context)).workstream_state,"completed");
});
