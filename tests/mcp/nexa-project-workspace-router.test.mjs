import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createNexaProjectWorkspaceRouter } from "../../server/src/nexa-project-workspace-router.mjs";

const shared="dev_workspace_shared_repository_v1";
const err=code=>({code});
function fixture() {
  const root=path.resolve("synthetic-mp2-fixture");
  const project=(suffix,legacy=false)=>({
    project_id:legacy?"writer_workbench":"nexa_project_"+suffix.repeat(32),repository_id:"nexa_repository_"+suffix.repeat(32),
    state:"active",revision:2,registry_revision:4,root:path.join(root,"repo-"+suffix),
    state_namespace:legacy?"writer_workbench":"nexa_project_"+suffix.repeat(32),
    remote:"https://github.com/example/repo-"+suffix+".git",branch:legacy?"main":"trunk",profile:"node"
  });
  const a=project("a",true),b=project("b");
  const owner=(p,suffix)=>({project_id:p.project_id,repository_id:p.repository_id,
    workspace_id:"dev_workspace_"+suffix.repeat(24),workstream_id:"dev_workstream_20261202-120000_"+suffix.repeat(12),
    revision:1,root:path.join(root,"worktrees-"+suffix)});
  const oa=owner(a,"a"),ob=owner(b,"b");
  const owners=new Map([[oa.workspace_id,oa],[ob.workspace_id,ob]]);
  const projects=new Map([[a.project_id,a],[b.project_id,b]]);
  const calls=[];
  let resolveHook=null,serviceHook=null,contextHook=null,lifecycleHook=null;
  const router=createNexaProjectWorkspaceRouter({
    registry:{async resolve(q){
      if(q.principal!=="operator")throw Object.assign(new Error("PERMISSION_DENIED"),err("PERMISSION_DENIED"));
      const p=projects.get(q.project_id);
      if(!p || p.repository_id!==q.repository_id)throw Object.assign(new Error("REPOSITORY_SCOPE_MISMATCH"),err("REPOSITORY_SCOPE_MISMATCH"));
      if(resolveHook)resolveHook(p);
      return {...p};
    }},
    lookupWorkspace:async id=>owners.has(id)?{...owners.get(id)}:null,
    getProjectServices:async p=>{
      calls.push(p.project_id);
      const services={project_id:p.project_id,repository_id:p.repository_id,project_revision:p.revision,repository_root:p.root,
        async resolveExecutionContext({workspace_id},opts){
          const o=owners.get(workspace_id);
          const c=workspace_id===shared?{workspace_id,workstream_id:null,workspace_type:"shared",root:p.root,branch:"main",
            git_dir:path.join(p.root,".git"),git_common_dir:path.join(p.root,".git")}:
            {workspace_id,workstream_id:o.workstream_id,workspace_type:"isolated_worktree",root:o.root,
              branch:"dev-ws/"+workspace_id.slice("dev_workspace_".length),
              git_dir:path.join(p.root,".git","worktrees",workspace_id),git_common_dir:path.join(p.root,".git")};
          Object.assign(c,{base_head:"1".repeat(40),current_head:"2".repeat(40),lifecycle_state:"active",workstream_state:"active",healthy:true,mutation_allowed:true});
          return contextHook?contextHook(c,p,opts):c;
        }};
      services.workstreamLifecycle={project_id:p.project_id,repository_id:p.repository_id,project_revision:p.revision,
        async readLifecycle(context){
          const value={context,workstream_revision:7,workstream_state:"active",lifecycle_state:"active"};
          return lifecycleHook?lifecycleHook(value):value;
        }};
      return serviceHook?serviceHook(services,p):services;
    }
  });
  const req=(p,o)=>({principal:"operator",project_id:p.project_id,repository_id:p.repository_id,workspace_id:o.workspace_id});
  return {a,b,oa,ob,owners,projects,calls,router,req,setResolve:f=>resolveHook=f,setService:f=>serviceHook=f,setContext:f=>contextHook=f,setLifecycle:f=>lifecycleHook=f};
}
test("independent parallel project routing and project-specific target branch",async()=>{
  const f=fixture();
  const [a,b]=await Promise.all([f.router.resolve(f.req(f.a,f.oa)),f.router.resolve(f.req(f.b,f.ob),{mutation:true})]);
  assert.equal(a.target_branch,"main");assert.equal(b.target_branch,"trunk");
  assert.notEqual(a.repository_root,b.repository_root);assert.notEqual(a.state_namespace,b.state_namespace);
  assert.equal(b.effect_authorized,false);assert.equal(b.mutation_allowed,true);assert.ok(Object.isFrozen(b));
});
test("cross-project workspace and repository rejected before service creation",async()=>{
  const f=fixture();
  await assert.rejects(f.router.resolve(f.req(f.a,f.ob)),err("WORKSPACE_SCOPE_MISMATCH"));
  await assert.rejects(f.router.resolve({...f.req(f.a,f.oa),repository_id:f.b.repository_id}),err("REPOSITORY_SCOPE_MISMATCH"));
  await assert.rejects(f.router.resolve({...f.req(f.a,f.oa),workspace_id:"dev_workspace_"+"c".repeat(24)}),err("WORKSPACE_NOT_FOUND"));
  assert.equal(f.calls.length,0);
});
test("explicit scope only; no implicit shared fallback or caller roots",async()=>{
  const f=fixture();
  await assert.rejects(f.router.resolve({principal:"operator",workspace_id:shared}),err("EXPLICIT_PROJECT_SCOPE_REQUIRED"));
  await assert.rejects(f.router.resolve({...f.req(f.b,f.ob),workspace_id:shared}),err("LEGACY_SHARED_SCOPE_DENIED"));
  await assert.rejects(f.router.resolve({...f.req(f.a,f.oa),workspace_id:shared},{mutation:true}),err("LEGACY_SHARED_SCOPE_DENIED"));
  await assert.rejects(f.router.resolve({...f.req(f.a,f.oa),root:f.b.root}),err("EXPLICIT_PROJECT_SCOPE_REQUIRED"));
  const legacy=await f.router.resolve({...f.req(f.a,f.oa),workspace_id:shared});
  assert.equal(legacy.mutation_allowed,false);assert.equal(legacy.effect_authorized,false);
});
test("service and Git common directory mismatch denied",async()=>{
  const f=fixture();
  f.setService(s=>({...s,repository_root:f.b.root}));
  await assert.rejects(f.router.resolve(f.req(f.a,f.oa)),err("PROJECT_SERVICE_SCOPE_MISMATCH"));
  f.setService(null);f.setContext(c=>({...c,git_common_dir:path.join(f.b.root,".git")}));
  await assert.rejects(f.router.resolve(f.req(f.a,f.oa)),err("WORKSPACE_CONTEXT_MISMATCH"));
  f.setContext(c=>({...c,branch:"main"}));
  await assert.rejects(f.router.resolve(f.req(f.a,f.oa)),err("WORKSPACE_CONTEXT_MISMATCH"));
});
test("stale registry, workspace and explicit CAS revisions denied",async()=>{
  const f=fixture();
  await assert.rejects(f.router.resolve({...f.req(f.a,f.oa),expected_project_revision:1}),err("STALE_PROJECT_BINDING"));
  await assert.rejects(f.router.resolve({...f.req(f.a,f.oa),expected_workspace_revision:2}),err("STALE_WORKSPACE_BINDING"));
  f.setContext(c=>{f.a.registry_revision++;return c;});
  await assert.rejects(f.router.resolve(f.req(f.a,f.oa)),err("STALE_PROJECT_BINDING"));
  f.setContext(c=>{f.oa.revision++;return c;});
  await assert.rejects(f.router.resolve(f.req(f.a,f.oa)),err("STALE_WORKSPACE_BINDING"));
});
test("denied principal, unhealthy workspace and paused mutation never authorize effects",async()=>{
  const f=fixture();
  await assert.rejects(f.router.resolve({...f.req(f.a,f.oa),principal:"guest"}),err("PERMISSION_DENIED"));
  f.setContext(c=>({...c,healthy:false}));
  await assert.rejects(f.router.resolve(f.req(f.a,f.oa)),err("WORKSPACE_CONTEXT_MISMATCH"));
  f.setContext(c=>({...c,workstream_state:"paused"}));
  await assert.rejects(f.router.resolve(f.req(f.a,f.oa),{mutation:true}),err("WORKSPACE_MUTATION_DENIED"));
  const read=await f.router.resolve(f.req(f.a,f.oa));assert.equal(read.effect_authorized,false);
});

test("nonlegacy routing requires durable lifecycle identity and refuses stale service state",async()=>{
  const f=fixture(),q=f.req(f.b,f.ob);
  f.setService(s=>({...s,workstreamLifecycle:null}));
  await assert.rejects(f.router.resolve(q),err("PROJECT_DURABLE_LIFECYCLE_REQUIRED"));
  f.setService(null);
  f.setLifecycle(x=>({...x,context:{...x.context,workspace_revision:2}}));
  await assert.rejects(f.router.resolve(q),err("PROJECT_DURABLE_LIFECYCLE_MISMATCH"));
  f.setLifecycle(x=>({...x,workstream_state:"paused"}));
  await assert.rejects(f.router.resolve(q,{mutation:true}),err("WORKSPACE_MUTATION_DENIED"));
  await assert.rejects(f.router.resolve(q),err("PROJECT_DURABLE_LIFECYCLE_MISMATCH"));
  f.setContext(c=>({...c,workstream_state:"paused",mutation_allowed:false}));
  assert.equal((await f.router.resolve(q)).workstream_state,"paused");
  f.setContext(null);let observations=0;
  f.setLifecycle(x=>({...x,workstream_revision:7+observations++}));
  await assert.rejects(f.router.resolve(q),err("STALE_PROJECT_LIFECYCLE_BINDING"));
});
