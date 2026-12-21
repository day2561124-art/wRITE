import path from "node:path";

const LEGACY_PROJECT = "writer_workbench";
const LEGACY_SHARED = "dev_workspace_shared_repository_v1";
const projectId = /^(?:writer_workbench|nexa_project_[a-f0-9]{32})$/u;
const repositoryId = /^nexa_repository_[a-f0-9]{32}$/u;
const workspaceId = /^dev_workspace_[a-f0-9]{24}$/u;
const workstreamId = /^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u;
const commitId = /^[a-f0-9]{40}$/u;
const fail = code => { throw Object.assign(new Error(code), {code}); };
const revision = n => Number.isSafeInteger(n) && n >= 1;
const validId = (v, re) => typeof v === "string" && re.test(v);
const absolute = p => typeof p === "string" && path.isAbsolute(p) && path.resolve(p) === p;
const canonical = p => process.platform === "win32" ? p.toLowerCase() : p;
const samePath = (a,b) => absolute(a) && absolute(b) && canonical(a) === canonical(b);
function inside(parent,child) {
  if (!absolute(parent) || !absolute(child)) return false;
  const relative=path.relative(canonical(parent),canonical(child));
  return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".."+path.sep);
}
function validateProject(p, request) {
  if (!p || p.project_id !== request.project_id || p.repository_id !== request.repository_id ||
      p.state !== "active" || !revision(p.revision) || !revision(p.registry_revision) ||
      !absolute(p.root) || p.state_namespace !== p.project_id ||
      typeof p.remote !== "string" || !p.remote || typeof p.branch !== "string" || !p.branch ||
      typeof p.profile !== "string" || !p.profile) fail("INVALID_PROJECT_CONTEXT");
  if (request.expected_project_revision !== undefined && p.revision !== request.expected_project_revision)
    fail("STALE_PROJECT_BINDING");
  return Object.freeze({project_id:p.project_id,repository_id:p.repository_id,revision:p.revision,
    registry_revision:p.registry_revision,root:p.root,state_namespace:p.state_namespace,
    remote:p.remote,branch:p.branch,profile:p.profile,state:p.state});
}
function validateOwner(owner, request) {
  if (!owner) fail("WORKSPACE_NOT_FOUND");
  if (owner.workspace_id !== request.workspace_id || owner.project_id !== request.project_id ||
      owner.repository_id !== request.repository_id) fail("WORKSPACE_SCOPE_MISMATCH");
  if (!revision(owner.revision) || !absolute(owner.root) || !validId(owner.workstream_id,workstreamId))
    fail("INVALID_WORKSPACE_BINDING");
  if (request.expected_workspace_revision !== undefined && owner.revision !== request.expected_workspace_revision)
    fail("STALE_WORKSPACE_BINDING");
  return Object.freeze({workspace_id:owner.workspace_id,project_id:owner.project_id,
    repository_id:owner.repository_id,revision:owner.revision,root:owner.root,workstream_id:owner.workstream_id});
}
function validateWorkspace(c,p,owner,mutation) {
  if (!c || c.workspace_id !== owner.workspace_id || c.workstream_id !== owner.workstream_id ||
      c.workspace_type !== "isolated_worktree" || c.healthy !== true ||
      c.lifecycle_state !== "active" || !samePath(c.root,owner.root) ||
      samePath(c.root,p.root) || inside(p.root,c.root) || inside(c.root,p.root) ||
      !samePath(c.git_common_dir,path.join(p.root,".git")) ||
      !inside(path.join(p.root,".git","worktrees"),c.git_dir) ||
      !validId(c.current_head,commitId) || !validId(c.base_head,commitId) ||
      c.branch !== "dev-ws/"+owner.workspace_id.slice("dev_workspace_".length))
    fail("WORKSPACE_CONTEXT_MISMATCH");
  if (mutation && (c.mutation_allowed !== true || c.workstream_state !== "active"))
    fail("WORKSPACE_MUTATION_DENIED");
  return Object.freeze({workspace_id:c.workspace_id,workstream_id:c.workstream_id,
    workspace_type:c.workspace_type,root:c.root,branch:c.branch,base_head:c.base_head,current_head:c.current_head,
    git_dir:c.git_dir,git_common_dir:c.git_common_dir,lifecycle_state:c.lifecycle_state,
    workstream_state:c.workstream_state,healthy:true,mutation_allowed:c.mutation_allowed===true});
}
function sameBinding(a,b,fields) { return fields.every(k=>a[k]===b[k]); }
const lifecycleContextFields=["project_id","repository_id","project_revision","workspace_revision","workspace_id","workstream_id"];
const workstreamStates=new Set(["active","paused","blocked","completed","abandoned"]);
async function readDurableLifecycle(services,p,owner) {
  const store=services.workstreamLifecycle;
  if(typeof store?.readLifecycle!=="function"||store.project_id!==p.project_id||
     store.repository_id!==p.repository_id||store.project_revision!==p.revision)
    fail("PROJECT_DURABLE_LIFECYCLE_REQUIRED");
  const context=Object.freeze({project_id:p.project_id,repository_id:p.repository_id,project_revision:p.revision,
    workspace_revision:owner.revision,workspace_id:owner.workspace_id,workstream_id:owner.workstream_id});
  const observed=await store.readLifecycle(context);
  if(!observed||!observed.context||Object.keys(observed.context).length!==lifecycleContextFields.length||
     !sameBinding(observed.context,context,lifecycleContextFields)||!revision(observed.workstream_revision)||
     !workstreamStates.has(observed.workstream_state)||observed.lifecycle_state!=="active")
    fail("PROJECT_DURABLE_LIFECYCLE_MISMATCH");
  return Object.freeze({workstream_revision:observed.workstream_revision,workstream_state:observed.workstream_state,
    lifecycle_state:observed.lifecycle_state});
}

// Host-only read/preparation boundary. lookupWorkspace must be a trusted
// globally unique ownership index, not a caller-supplied hint. getProjectServices
// must compose exclusively from the supplied validated project snapshot.
// The returned context is NOT an effect authorization or a durable lease.
// The dispatcher must acquire a lifecycle/operation fence and revalidate before
// performing effects (later MP-2/MP-3 work).
export function createNexaProjectWorkspaceRouter({registry,lookupWorkspace,getProjectServices}={}) {
  if(typeof registry?.resolve!=="function" || typeof lookupWorkspace!=="function" ||
     typeof getProjectServices!=="function") fail("ROUTER_HOST_CONFIGURATION_REQUIRED");
  async function resolveRoute(request,{mutation=false}={}) {
    const fields=new Set(["principal","project_id","repository_id","workspace_id","expected_project_revision","expected_workspace_revision"]);
    if(!request || typeof request!=="object" || Array.isArray(request) ||
       Object.keys(request).some(k=>!fields.has(k)) || typeof request.principal!=="string" || !request.principal ||
       !validId(request.project_id,projectId) || !validId(request.repository_id,repositoryId) ||
       typeof mutation!=="boolean" ||
       (request.expected_project_revision!==undefined && !revision(request.expected_project_revision)) ||
       (request.expected_workspace_revision!==undefined && !revision(request.expected_workspace_revision)))
      fail("EXPLICIT_PROJECT_SCOPE_REQUIRED");
    // Copy before awaiting; never accept paths, service settings, or actor overrides.
    request=Object.freeze({...request});
    const shared=request.workspace_id===LEGACY_SHARED;
    if(shared && (request.project_id!==LEGACY_PROJECT || mutation ||
       request.expected_workspace_revision!==undefined)) fail("LEGACY_SHARED_SCOPE_DENIED");
    if(!shared && !validId(request.workspace_id,workspaceId)) fail("INVALID_WORKSPACE_ID");
    const registryRequest={principal:request.principal,project_id:request.project_id,repository_id:request.repository_id,
      expected_project_revision:request.expected_project_revision};
    const p=validateProject(await registry.resolve(registryRequest),request);
    const owner=shared?null:validateOwner(await lookupWorkspace(request.workspace_id),request);
    const services=await getProjectServices(p);
    if(!services || services.project_id!==p.project_id || services.repository_id!==p.repository_id ||
       services.project_revision!==p.revision || !samePath(services.repository_root,p.root) ||
       typeof services.resolveExecutionContext!=="function") fail("PROJECT_SERVICE_SCOPE_MISMATCH");
    const durable=p.project_id!==LEGACY_PROJECT?await readDurableLifecycle(services,p,owner):null;
    if(durable&&mutation&&durable.workstream_state!=="active") fail("WORKSPACE_MUTATION_DENIED");
    const raw=await services.resolveExecutionContext({workspace_id:request.workspace_id},{mutation});
    let context;
    if(shared) {
      if(!raw || raw.workspace_id!==LEGACY_SHARED || raw.workstream_id!==null || raw.workspace_type!=="shared" ||
         raw.healthy!==true || raw.lifecycle_state!=="active" || !samePath(raw.root,p.root) ||
         !samePath(raw.git_dir,path.join(p.root,".git")) || !samePath(raw.git_common_dir,path.join(p.root,".git")) ||
         !validId(raw.current_head,commitId) || !validId(raw.base_head,commitId)) fail("WORKSPACE_CONTEXT_MISMATCH");
      context=Object.freeze({workspace_id:LEGACY_SHARED,workstream_id:null,workspace_type:"shared",
        root:raw.root,branch:raw.branch,base_head:raw.base_head,current_head:raw.current_head,
        git_dir:raw.git_dir,git_common_dir:raw.git_common_dir,lifecycle_state:"active",workstream_state:null,
        healthy:true,mutation_allowed:false});
    } else context=validateWorkspace(raw,p,owner,mutation);
    if(durable&&(context.workstream_state!==durable.workstream_state||context.lifecycle_state!==durable.lifecycle_state))
      fail("PROJECT_DURABLE_LIFECYCLE_MISMATCH");
    const latest=validateProject(await registry.resolve(registryRequest),request);
    if(!sameBinding(p,latest,["project_id","repository_id","revision","registry_revision","root","state_namespace","remote","branch","profile"]))
      fail("STALE_PROJECT_BINDING");
    if(owner) {
      const after=validateOwner(await lookupWorkspace(request.workspace_id),request);
      if(!sameBinding(owner,after,["workspace_id","project_id","repository_id","revision","root","workstream_id"]))
        fail("STALE_WORKSPACE_BINDING");
    }
    if(durable) {
      const final=await readDurableLifecycle(services,p,owner);
      if(!sameBinding(durable,final,["workstream_revision","workstream_state","lifecycle_state"]))
        fail("STALE_PROJECT_LIFECYCLE_BINDING");
    }
    const binding=Object.freeze({...context,project_id:p.project_id,repository_id:p.repository_id,
      project_revision:p.revision,registry_revision:p.registry_revision,workspace_revision:owner?.revision??null,
      repository_root:p.root,remote:p.remote,target_branch:p.branch,profile:p.profile,state_namespace:p.state_namespace,
      effect_authorized:false});
    return Object.freeze({binding,graph:services});
  }
  // The internal dispatcher gets the graph selected in this same resolution.
  // Public observations continue to return only their frozen binding.
  async function resolve(request,options){return (await resolveRoute(request,options)).binding;}
  // Called from the Journal admission guard after full routing. A second
  // full route here would try to acquire the same physical append lock.
  async function revalidateOwner(principal,route){
    const {binding:b,graph}=route;
    if(!b||b.project_id===LEGACY_PROJECT||!Object.isFrozen(b)||b.effect_authorized!==false
      ||typeof principal!=="string"||!principal.trim())fail("PROJECT_SERVICE_SCOPE_MISMATCH");
    const q={principal,project_id:b.project_id,repository_id:b.repository_id,expected_project_revision:b.project_revision};
    const p=validateProject(await registry.resolve(q),q);
    const owner=validateOwner(await lookupWorkspace(b.workspace_id),{...q,
      workspace_id:b.workspace_id,expected_workspace_revision:b.workspace_revision});
    if(!samePath(p.root,b.repository_root)||!samePath(owner.root,b.root)
      ||owner.workstream_id!==b.workstream_id||p.remote!==b.remote||p.branch!==b.target_branch
      ||p.profile!==b.profile||await getProjectServices(p)!==graph)fail("STALE_PROJECT_BINDING");
    const durable=await readDurableLifecycle(graph,p,owner);
    if(durable.workstream_state!=="active"||durable.lifecycle_state!=="active")fail("WORKSPACE_MUTATION_DENIED");
    return true;
  }
  return Object.freeze({resolve,resolveRoute,revalidateOwner});
}
