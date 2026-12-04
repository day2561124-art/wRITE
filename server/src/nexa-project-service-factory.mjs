import path from "node:path";
import { lstat, realpath } from "node:fs/promises";

const legacy="writer_workbench";
const projectPattern=/^(?:writer_workbench|nexa_project_[a-f0-9]{32})$/u;
const repoPattern=/^nexa_repository_[a-f0-9]{32}$/u;
const workspacePattern=/^dev_workspace_[a-f0-9]{24}$/u;
const fail=code=>{throw Object.assign(new Error(code),{code});};
const absolute=p=>typeof p==="string" && path.isAbsolute(p) && path.resolve(p)===p;
const canonical=p=>process.platform==="win32"?p.toLowerCase():p;
const equal=(a,b)=>absolute(a)&&absolute(b)&&canonical(a)===canonical(b);
const inside=(a,b)=>{
  const r=path.relative(canonical(a),canonical(b));
  return r==="" || (!path.isAbsolute(r)&&r!==".."&&!r.startsWith(".."+path.sep));
};
const overlap=(a,b)=>inside(a,b)||inside(b,a);
const rev=n=>Number.isSafeInteger(n)&&n>0;
const graphNames=Object.freeze(["workstream","journal","checkpoint","transaction","git"]);
function projectSnapshot(p) {
  if(!p || typeof p.project_id!=="string" || !projectPattern.test(p.project_id) ||
    typeof p.repository_id!=="string" || !repoPattern.test(p.repository_id) ||
    p.state!=="active" || p.state_namespace!==p.project_id || !rev(p.revision) ||
    !rev(p.registry_revision) || !absolute(p.root) ||
    typeof p.remote!=="string" || !/^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+\.git$/u.test(p.remote) ||
    typeof p.branch!=="string" || !p.branch || typeof p.profile!=="string" || !p.profile)
    fail("INVALID_PROJECT_SERVICE_CONTEXT");
  return Object.freeze({project_id:p.project_id,repository_id:p.repository_id,revision:p.revision,
    root:p.root,remote:p.remote,branch:p.branch,profile:p.profile,state_namespace:p.state_namespace,state:p.state});
}
function identity(p) {
  // registry_revision is intentionally not included: registering another
  // project must not create a second graph over these same stores.
  return JSON.stringify([p.project_id,p.repository_id,p.revision,p.root,p.remote,p.branch,p.profile]);
}
async function safeDirectory(p,allowAbsent=false) {
  if(!absolute(p)) fail("INVALID_SERVICE_ROOT");
  try {
    const s=await lstat(p);
    if(!s.isDirectory() || s.isSymbolicLink() || !equal(p,await realpath(p))) fail("UNSAFE_SERVICE_ROOT");
  } catch(e) {
    if(e.code==="ENOENT" && allowAbsent) return;
    throw e;
  }
}

// Host composition contract only. No registry mutation, network, mkdir, Git
// command, or legacy migration is performed here. Builders must be trusted
// server-side adapters that explicitly inject every dependency and do not
// fall back to production singletons. Service constructors must be inert:
// no background recovery, IO mutation or effects until separately admitted.
// A rejected graph is quarantined for the lifetime of the factory.
export function createNexaProjectServiceFactory({stateRoot,worktreeRoot,buildGraph,buildLegacyGraph}={}) {
  if(!absolute(stateRoot)||!absolute(worktreeRoot)||overlap(stateRoot,worktreeRoot)||
    typeof buildGraph!=="function" || (buildLegacyGraph!==undefined&&typeof buildLegacyGraph!=="function"))
    fail("PROJECT_SERVICE_HOST_CONFIGURATION_REQUIRED");
  const entries=new Map(), serviceOwners=new WeakMap(), reservedRepositories=new Map();
  async function getProjectServices(input) {
    const p=projectSnapshot(input), signature=identity(p);
    if(overlap(stateRoot,p.root)||overlap(worktreeRoot,p.root)) fail("PROJECT_SERVICE_ROOT_OVERLAP");
    const existing=entries.get(p.project_id);
    if(existing) {
      if(existing.signature!==signature) fail("PROJECT_SERVICE_REBIND_REQUIRED");
      return existing.promise;
    }
    for(const other of reservedRepositories.values())
      if(other.repository_id===p.repository_id || overlap(other.root,p.root) ||
         other.remote.toLowerCase()===p.remote.toLowerCase()) fail("PROJECT_SERVICE_REPOSITORY_COLLISION");
    if(p.project_id===legacy && !buildLegacyGraph) fail("LEGACY_SERVICE_ADAPTER_REQUIRED");
    reservedRepositories.set(p.project_id,p);
    const entry={signature,promise:null};
    // Insert the single-flight reservation before invoking any adapter.
    entries.set(p.project_id,entry);
    entry.promise=Promise.resolve().then(async()=>{
      await safeDirectory(stateRoot);
      await safeDirectory(worktreeRoot);
      await safeDirectory(p.root);
      const state=path.join(stateRoot,p.project_id);
      const worktrees=path.join(worktreeRoot,p.project_id);
      await safeDirectory(state,true);
      await safeDirectory(worktrees,true);
      const layout=Object.freeze({state_root:state,worktree_root:worktrees,
        workstream_registry:path.join(state,"workstreams.json"),journal_root:path.join(state,"journal"),
        checkpoint_root:path.join(state,"checkpoints"),transaction_root:path.join(state,"transactions"),
        integration_root:path.join(state,"integrations"),test_lock:path.join(state,"verification.lock")});
      for(const k of ["journal_root","checkpoint_root","transaction_root","integration_root"])
        await safeDirectory(layout[k],true);
      const binding=Object.freeze({project_id:p.project_id,repository_id:p.repository_id,
        project_revision:p.revision,repository_root:p.root});
      const policy=Object.freeze({remote:"origin",canonicalUrl:p.remote,targetBranch:p.branch,
        allowedProtocols:Object.freeze(["https"]),profile:p.profile});
      const spec=Object.freeze({binding,layout,policy,legacy:p.project_id===legacy,
        // Legacy adapters must explicitly map historical storage; never
        // silently initialize new stores or reinterpret old journal hashes.
        migration_mode:p.project_id===legacy?"explicit_legacy_adapter":"new_project"});
      const g=await (spec.legacy?buildLegacyGraph:buildGraph)(spec);
      if(!g || g.binding!==binding || g.layout!==layout || g.policy!==policy ||
        !g.services || typeof g.services!=="object") fail("PROJECT_SERVICE_GRAPH_SCOPE_MISMATCH");
      const seen=new Set();
      const services={};
      for(const name of graphNames) {
        const svc=g.services[name];
        if(!svc || typeof svc!=="object" || Array.isArray(svc) || seen.has(svc))
          fail("INVALID_PROJECT_SERVICE_GRAPH");
        if(serviceOwners.has(svc)) fail("PROJECT_SERVICE_INSTANCE_REUSE");
        seen.add(svc);services[name]=svc;
      }
      if(typeof services.workstream.resolveExecutionContext!=="function")
        fail("INVALID_PROJECT_WORKSTREAM_SERVICE");
      // Atomic publication: no partial graph is ever returned.
      for(const svc of seen) serviceOwners.set(svc,p.project_id);
      const graph=Object.freeze({...binding,layout,policy,services:Object.freeze(services),
        async resolveExecutionContext(input,options={}) {
          // Only the already selected workspace ID and preparation flag are
          // forwarded. Mutations still require the dispatcher fence/grant.
          if(!input||typeof input!=="object"||Object.keys(input).some(k=>k!=="workspace_id")||
             typeof input.workspace_id!=="string" ||
             !(workspacePattern.test(input.workspace_id)||
               (spec.legacy&&input.workspace_id==="dev_workspace_shared_repository_v1"&&options.mutation!==true)) ||
             Object.keys(options).some(k=>k!=="mutation") ||
             (options.mutation!==undefined&&typeof options.mutation!=="boolean"))
            fail("PROJECT_WORKSPACE_SCOPE_REQUIRED");
          return services.workstream.resolveExecutionContext(
            {workspace_id:input.workspace_id},{mutation:options.mutation===true});
        }});
      return graph;
    });
    return entry.promise;
  }
  return Object.freeze({getProjectServices});
}
