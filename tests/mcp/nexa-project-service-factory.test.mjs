import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,rm,symlink,unlink,rmdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {createNexaProjectServiceFactory} from "../../server/src/nexa-project-service-factory.mjs";

const error=code=>({code});
async function fixture(t) {
  const temp=await mkdtemp(path.join(tmpdir(),"nexa-service-"));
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
