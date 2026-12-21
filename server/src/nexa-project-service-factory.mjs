import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { createProjectWorkstreamLifecycleStore } from "./mcp-development-workstream-tools.mjs";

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
      // This inert host-owned store cannot be substituted by a graph builder.
      // Legacy state is never reinterpreted as a new project registry.
      const workstreamLifecycle=spec.legacy?null:createProjectWorkstreamLifecycleStore({graph:{...binding,layout}});
      // Atomic publication: no partial graph is ever returned.
      for(const svc of seen) serviceOwners.set(svc,p.project_id);
      const graph=Object.freeze({...binding,layout,policy,services:Object.freeze(services),workstreamLifecycle,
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

// Concrete host composition for provisioned new projects. The existing
// factory owns single-flight publication, layout validation and quarantine.
// No new store, legacy migration or recovery action is inferred from a read.
export function createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,gitRunner,buildLegacyGraph,
  checkpointMode="disabled",authorizeCheckpointCreate,authorizeJournalMutation}={}) {
  if(typeof gitRunner!=="function")fail("PROJECT_SCOPED_GIT_RUNNER_REQUIRED");
  if(!["disabled","read_only","create"].includes(checkpointMode)
    ||(checkpointMode==="create"?typeof authorizeCheckpointCreate!=="function":authorizeCheckpointCreate!==undefined))
    fail("PROJECT_CHECKPOINT_HOST_CONFIGURATION_REQUIRED");
  const readCommands=new Set([
    JSON.stringify(["worktree","list","--porcelain","-z"]),
    JSON.stringify(["rev-parse","--show-toplevel"]),
    JSON.stringify(["rev-parse","--git-dir"]),
    JSON.stringify(["rev-parse","--git-common-dir"]),
    JSON.stringify(["rev-parse","--verify","HEAD"]),
    JSON.stringify(["symbolic-ref","--quiet","--short","HEAD"])
  ]);
  async function buildGraph(spec) {
    if(spec.legacy||spec.migration_mode!=="new_project")fail("PROJECT_SERVICE_SCOPE_REQUIRED");
    const {binding,layout,policy}=spec;
    const graph=Object.freeze({...binding,layout,policy});
    const [{createProjectWorkspaceReadService},{createProjectTransactionObserver,createProjectWorkstreamTransactions},
      {createDevOperationJournalService,createProjectWorkspaceSnapshotService},{createPiProjectExecutionJournal,createProjectJournalHealthObserver},
      {createPiExecutionHistoryValidator}]=await Promise.all([
      import("./mcp-development-workstream-tools.mjs"),import("./file-transactions.mjs"),
      import("./mcp-development-journal-tools.mjs"),import("./pi-project-execution-journal.mjs"),
      import("./pi-execution-state-store.mjs")]);
    const repo=binding.repository_root,trees=layout.worktree_root;
    const tx=createProjectTransactionObserver({graph});
    // Require already provisioned physical state; never silently initialize
    // a missing namespace, registry or journal during graph construction.
    const workstreamTx=createProjectWorkstreamTransactions({graph});
    const identities=new Map();
    async function requireProvisionedJournal() {
      for(const dir of [layout.state_root,layout.journal_root,path.join(layout.journal_root,"events")]){
        await safeDirectory(dir);
        const info=await lstat(dir,{bigint:true}),key=String(info.dev)+":"+String(info.ino);
        if(!info.isDirectory()||!info.ino||(identities.has(dir)&&identities.get(dir)!==key))
          fail("PROJECT_JOURNAL_STORAGE_UNSAFE");
        identities.set(dir,key);
      }
      const head=path.join(layout.journal_root,"head.json"),info=await lstat(head);
      if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>65536||!equal(await realpath(head),head))
        fail("PROJECT_JOURNAL_STORAGE_UNSAFE");
    }
    await safeDirectory(layout.state_root);await safeDirectory(trees);
    await workstreamTx.readRegistryBytes();await requireProvisionedJournal();
    // This observation transport has no shell, arbitrary argv, caller
    // cwd, remote operations or Git mutation capability.
    async function observeScopedGit(args,options,allowSnapshotStatus=false,allowCheckpointIgnore=false) {
      // The private checkpoint source validates development-path policy
      // before reaching this transport. Reject noncanonical pathspecs again.
      const checkpointIgnore=allowCheckpointIgnore&&Array.isArray(args)&&args.length===4
        &&args[0]==="check-ignore"&&args[1]==="--quiet"&&args[2]==="--"
        &&typeof args[3]==="string"&&args[3].length<=4096
        &&!/[\\:\u0000]/u.test(args[3])&&args[3].split("/").every(s=>s&&s!=="."&&s!=="..");
      if(!Array.isArray(args)||(!readCommands.has(JSON.stringify(args))&&!checkpointIgnore
        &&!(allowSnapshotStatus&&JSON.stringify(args)==='["status","--porcelain=v1","-z","--untracked-files=all"]'))
        ||!options||Object.keys(options).join(",")!=="cwd"||!absolute(options.cwd))
        fail("PROJECT_GIT_OBSERVATION_SCOPE_REQUIRED");
      const cwd=options.cwd;
      if(args[0]==="worktree"){
        if(!equal(cwd,repo))fail("PROJECT_GIT_OBSERVATION_SCOPE_REQUIRED");
      } else if(!workspacePattern.test(path.basename(cwd))||!equal(path.dirname(cwd),trees))
        fail("PROJECT_GIT_OBSERVATION_SCOPE_REQUIRED");
      await safeDirectory(repo);await safeDirectory(trees);await safeDirectory(cwd);
      return gitRunner(Object.freeze([...args]),Object.freeze({cwd}));
    }
    const observeGit=(args,options)=>observeScopedGit(args,options);
    const git={observe:observeGit};
    const {AsyncLocalStorage}=await import("node:async_hooks");
    const activeScope=new AsyncLocalStorage();
    const fields=["project_id","repository_id","project_revision","workspace_id","workspace_revision","workstream_id"];
    const mismatch=()=>fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
    function scopeOf(value){
      if(!value||typeof value!=="object"||Object.keys(value).length!==fields.length
        ||fields.some(k=>!Object.hasOwn(value,k)))mismatch();
      const c=Object.freeze({...value});
      if(c.project_id!==binding.project_id||c.repository_id!==binding.repository_id
        ||c.project_revision!==binding.project_revision||!rev(c.workspace_revision)
        ||typeof c.workspace_id!=="string"||!workspacePattern.test(c.workspace_id)
        ||typeof c.workstream_id!=="string")mismatch();
      return c;
    }
    const lifecycle=createProjectWorkstreamLifecycleStore({graph});
    async function requireLiveOwner(scope){
      // Read the same registry as the lifecycle publisher without entering
      // journal health observation recursively while the append lock is held.
      let current;
      try {current=await lifecycle.readLifecycle(scope);}
      catch(error){
        if(["STALE_PROJECT_LIFECYCLE_BINDING","PROJECT_WORKSTREAM_LIFECYCLE_SCOPE_REQUIRED"].includes(error.code))mismatch();
        throw error;
      }
      if(current.workstream_state!=="active"||current.lifecycle_state!=="active")mismatch();
    }
    async function authorize(scope,action){
      await requireProvisionedJournal();
      await requireLiveOwner(scope);
      if(typeof authorizeJournalMutation!=="function")fail("PROJECT_JOURNAL_AUTHORIZATION_REQUIRED");
      const granted=await authorizeJournalMutation(scope,action);
      await requireLiveOwner(scope);
      if(action?.reason==="GRANT_LOST"&&action.stage==="close_undispatched"){
        if(granted?.approved!==true||!["mcp_multi_project_core","mcp_multi_project_git"].includes(granted.suite)
          ||typeof granted.input_manifest_sha256!=="string"||!/^[a-f0-9]{64}$/u.test(granted.input_manifest_sha256))
          fail("PROJECT_JOURNAL_AUTHORIZATION_REQUIRED");
        return {suite:granted.suite,input_manifest_sha256:granted.input_manifest_sha256};
      }
      if(granted!==true)fail("PROJECT_JOURNAL_AUTHORIZATION_REQUIRED");
    }
    function match(value,scope){
      if(!value||value.workspace_id!==scope.workspace_id||value.workstream_id!==scope.workstream_id
        ||fields.some(k=>Object.hasOwn(value,k)&&value[k]!==scope[k]))mismatch();
    }
    // Only the live reconciled callback may request this failed terminal.
    // Bind both operations to the physical starts, the exact request and
    // transaction. This cannot issue a grant or create a successful proof.
    const {getMcpOperationReconciliationContext}=await import("./mcp-operation-reconciliation-context.mjs");
    function closedJob(r){
      return r?.cleanup_pending===false&&r.workspace_writes===false
        &&(r.launch_prevented===true?r.job_terminated===undefined&&r.passed===false:r.job_terminated===true)
        &&typeof r.input_manifest_sha256==="string"&&/^[a-f0-9]{64}$/u.test(r.input_manifest_sha256);
    }
    async function abortedClose(c,events,childId,stage,result){
      if(!closedJob(result))mismatch();
      const active=getMcpOperationReconciliationContext();
      const parent=events.find(e=>e.operation_id===active?.operation_id&&e.stage==="operation_started");
      const children=events.filter(e=>e.parent_operation_id===parent?.operation_id&&e.stage==="operation_started");
      const child=children[0];
      if(!active||active.tool_name!=="dev_run_tests"||parent?.tool_name!==active.tool_name
        ||parent.operation_type!=="mcp_mutation"||parent.reconciliation_key!==active.reconciliation_key
        ||parent.request_fingerprint_sha256!==active.request_fingerprint_sha256
        ||children.length!==1||child.operation_id!==childId||child.tool_name!==parent.tool_name
        ||child.operation_type!=="test_evidence"||await tx.assertCaptureFence(c)!==true)mismatch();
      for(const e of [parent,child])match(scopeOf(e.project_scope),c);
      await authorize(c,Object.freeze({stage,reason:"GRANT_LOST",suite:child.result.suite,
        launch_prevented:result.launch_prevented===true,input_manifest_sha256:result.input_manifest_sha256,
        parent_operation_id:parent.operation_id,child_operation_id:childId,
        reconciliation_key:active.reconciliation_key,request_fingerprint_sha256:active.request_fingerprint_sha256}));
      if(await tx.assertCaptureFence(c)!==true)mismatch();
    }
    const refusedDispatch=new WeakSet();
    async function closeUndispatched(c,events,event){
      const active=getMcpOperationReconciliationContext();
      const parent=events.find(e=>e.operation_id===event.operation_id&&e.stage==="operation_started");
      if(active?.tool_name!=="dev_run_tests"||active.operation_id!==event.operation_id
        ||parent?.tool_name!==active.tool_name||parent.operation_type!=="mcp_mutation"
        ||parent.reconciliation_key!==active.reconciliation_key
        ||parent.request_fingerprint_sha256!==active.request_fingerprint_sha256
        ||events.some(e=>e.parent_operation_id===event.operation_id)
        ||await tx.assertCaptureFence(c)!==true)mismatch();
      match(scopeOf(parent.project_scope),c);
      // The host consumes the one-shot launch capability and awaits cleanup
      // before asking for authority to close this specific parent.
      const proof=await authorize(c,Object.freeze({stage:"close_undispatched",reason:"GRANT_LOST",launch_prevented:true,
        parent_operation_id:event.operation_id,reconciliation_key:active.reconciliation_key,
        request_fingerprint_sha256:active.request_fingerprint_sha256}));
      if(await tx.assertCaptureFence(c)!==true)mismatch();
      event.result={...proof,outcome:"failed_no_effect",verification_aborted:"GRANT_LOST",passed:false,
        launch_prevented:true,workspace_writes:false,cleanup_pending:false,reconciliation_required:false};
    }
    async function abortParent(c,events,event,child){
      if(child.parent_operation_id!==event.operation_id||child.tool_name!=="dev_run_tests")mismatch();
      await abortedClose(c,events,child.operation_id,"close_failed_parent",child.result);
      event.result={outcome:"verification_aborted",verification_aborted:"GRANT_LOST",passed:false,
        child_operation_id:child.operation_id,child_terminal_hash:child.event_hash};
    }
    function rejectedResult(result){
      return {suite:result.suite,head:result.head,workspace_snapshot_id:result.workspace_snapshot_id,
        verification_aborted:"GRANT_LOST",passed:false,job_terminated:true,cleanup_pending:false,
        workspace_writes:false,input_manifest_sha256:result.input_manifest_sha256};
    }
    const raw=createDevOperationJournalService({storageRoot:layout.journal_root,
      resolutionEvidenceRoot:repo,backgroundRecovery:false,projectStorageGuard:requireProvisionedJournal,
      async projectAppendGuard(event,events){
        const projection=event.execution_projection;
        const c=scopeOf(projection?projection.intent.context:activeScope.getStore());
        match(event,c);
        if(projection)match(projection.state,c);
        else {
          if(event.operation_type==="pi_execution_projection")mismatch();
          if(event.stage!=="operation_started"){
            const start=events.find(e=>e.operation_id===event.operation_id&&e.stage==="operation_started");
            match(scopeOf(start?.project_scope),c);
          }
        }
        const ids=new Map();
        for(const e of events){
          if(e.operation_type==="pi_execution_projection"&&e.stage==="operation_completed"
            &&!e.execution_projection)mismatch();
          if(ids.has(e.workspace_id)&&ids.get(e.workspace_id)!==e.workstream_id)mismatch();
          ids.set(e.workspace_id,e.workstream_id);
        }
        const owners=new Map();
        for(const [id,stream] of ids){
          const owner=await workstream.lookupWorkspace(id);
          if(!owner||owner.workstream_id!==stream)mismatch();
          owners.set(id,owner);
        }
        journal.execution.validateScopes(events,owners);
        if(!projection)journal.execution.validateHistory(events.filter(e=>e.execution_projection!==undefined));
        const closing=event.tool_name==="dev_run_tests"&&event.stage==="operation_completed";
        if(event.tool_name==="dev_run_tests"&&event.stage==="operation_failed"
          &&event.operation_type==="mcp_mutation"&&refusedDispatch.has(getMcpOperationReconciliationContext())
          &&!events.some(e=>e.parent_operation_id===event.operation_id)){
          await closeUndispatched(c,events,event);
        }else if(closing&&event.operation_type==="test_evidence"&&event.result?.verification_aborted==="GRANT_LOST"){
          if(event.result.passed!==false)mismatch();
          await abortedClose(c,events,event.operation_id,"close_failed_test",event.result);
        }else{
          const failed=closing&&event.operation_type==="mcp_mutation"&&events.find(e=>
            e.parent_operation_id===event.operation_id&&e.stage==="operation_completed"
            &&e.operation_type==="test_evidence"&&e.result?.verification_aborted==="GRANT_LOST");
          if(failed)await abortParent(c,events,event,failed);
          else try{
            await authorize(c,Object.freeze({stage:event.stage,operation_type:event.operation_type,tool_name:event.tool_name}));
          }catch(error){
            // This guard runs before hashing or writing the event. Never
            // retry a terminal after a physical publication error.
            if(!closing||error.code!=="PERMISSION_DENIED")throw error;
            if(event.operation_type==="test_evidence"){
              await abortedClose(c,events,event.operation_id,"close_failed_test",event.result);
              event.result=rejectedResult(event.result);
            }else if(event.operation_type==="mcp_mutation"){
              const child=events.find(e=>e.parent_operation_id===event.operation_id&&e.stage==="operation_completed"
                &&e.operation_type==="test_evidence"&&e.result?.job_terminated===true&&e.result.cleanup_pending===false);
              if(!child)throw error;
              await abortParent(c,events,event,child);
            }else throw error;
          }
        }
        if(closing&&await tx.assertCaptureFence(c)!==true)fail("PROJECT_SNAPSHOT_FENCE_REQUIRED");
        return c;
      },
      async resolutionContextResolver(){fail("PROJECT_RECOVERY_NOT_ENABLED");}});
    const journal={storageRoot:layout.journal_root};
    for(const name of ["verify","status","readExecutionProjections","getOperation"])
      journal[name]=async(...args)=>{await requireProvisionedJournal();return raw[name](...args);};
    for(const name of ["appendExecutionProjection","transitionExecutionProjection"])
      journal[name]=async(value,options)=>{
        if(options?.validateHistory!==journal.execution.validateHistory||options.recoverOnReadFailure)
          fail("PROJECT_JOURNAL_OPTIONS_INVALID");
        await requireProvisionedJournal();
        return raw[name](value,{...options,recoverOnReadFailure:false});
      };
    journal.begin=async(input,scope)=>{
      const c=scopeOf(scope),value=structuredClone(input);
      match(value,c);
      if(value.operation_type==="pi_execution_projection"||value.execution_projection!==undefined
        ||value.project_scope!==undefined)mismatch();
      await authorize(c,"begin");
      return activeScope.run(c,()=>raw.begin(value));
    };
    async function terminal(name,id,input,scope){
      const c=scopeOf(scope);
      if(typeof id!=="string")mismatch();
      const value=structuredClone(input??{});
      if(fields.some(k=>Object.hasOwn(value,k)&&value[k]!==c[k]))mismatch();
      const closing=name==="complete"&&closedJob(value.result)
        &&["mcp_multi_project_core","mcp_multi_project_git"].includes(value.result.suite);
      if(closing&&value.result.verification_aborted==="GRANT_LOST"){
        await requireProvisionedJournal();
        await abortedClose(c,(await raw.verify()).events,id,"before_failed_test",value.result);
      }else try{await authorize(c,name);}
      catch(error){
        if(!closing||error.code!=="PERMISSION_DENIED")throw error;
        await requireProvisionedJournal();
        await abortedClose(c,(await raw.verify()).events,id,"before_failed_test",value.result);
        value.result=rejectedResult(value.result);
      }
      const started=(await raw.verify()).events.find(e=>e.operation_id===id&&e.stage==="operation_started");
      match(started,c);
      match(scopeOf(started.project_scope),c);
      return activeScope.run(c,()=>raw[name](id,value));
    }
    for(const name of ["complete","fail"])
      journal[name]=(id,input,scope)=>terminal(name,id,input,scope);
    journal.markDegraded=async(reason,id,scope)=>{
      const c=scopeOf(scope);
      try{
        await terminal("fail",id,{result:{outcome:"ambiguous_effect",reconciliation_required:true,
          failure_code:"TERMINAL_PUBLICATION_FAILED"}},c);
      }catch(error){
        if(error.code==="PROJECT_JOURNAL_SCOPE_MISMATCH")throw error;
        // A failed terminal cannot be retried. Keep this project blocked
        // without passing an operation ID that could cause another append.
        await raw.markDegraded("Scoped terminal publication unavailable");
      }
    };
    journal.executeReconciled=async(input,callback)=>{
      const c=scopeOf(input?.context);
      await authorize(c,"executeReconciled");
      const {tool_name,reconciliation_key,request_fingerprint_sha256,resolve_workspace_scope}=input;
      const lookup={context:c,tool_name,reconciliation_key,request_fingerprint_sha256};
      const prior=await journal.execution.queryOperation(lookup);
      if(prior.operation_id)return {reconciled:true,operation:prior};
      const result=await activeScope.run(c,()=>raw.executeReconciled({...lookup,
        async resolve_workspace_scope(){
          const value=await resolve_workspace_scope();
          match(value,c);return {workspace_id:c.workspace_id,workstream_id:c.workstream_id};
        }},async()=>{
          try{await authorize(c,"dispatch");return await callback();}
          catch(error){
            const active=getMcpOperationReconciliationContext();
            if(tool_name==="dev_run_tests"&&active?.operation_id&&error.code==="PERMISSION_DENIED")
              refusedDispatch.add(active);
            throw error;
          }
        }));
      match(result.operation,c);
      if(result.reconciled){
        const verified=await journal.execution.queryOperation(lookup);
        if(!verified.operation_id||verified.operation_id!==result.operation.operation_id)mismatch();
        return {reconciled:true,operation:verified};
      }
      return result;
    };
    journal.recoverExecutionPublication=async()=>fail("PROJECT_RECOVERY_NOT_ENABLED");
    const validateHistory=createPiExecutionHistoryValidator({projectScope:binding});
    let health;
    const workstream=createProjectWorkspaceReadService({graph,gitRunner:observeGit,
      async assertTransactionAvailable(context){
        return await tx.assertTransactionAvailable(context)===true
          &&await health.assertJournalHealthy(context)===true;
      }});
    const services=Object.freeze({journal,workstream,transaction:tx,git});
    const scopedGraph=Object.freeze({...graph,services});
    health=createProjectJournalHealthObserver({graph:scopedGraph,validateHistory});
    journal.health=health;
    journal.execution=createPiProjectExecutionJournal({graph:scopedGraph,validateHistory});
    Object.freeze(journal);
    const snapshot=createProjectWorkspaceSnapshotService({graph:scopedGraph,
      assertCaptureFence:tx.assertCaptureFence,
      gitRunner:(args,options)=>observeScopedGit(args,options,true)});
    git.captureSnapshot=snapshot.capture;
    Object.freeze(git);
    // Construction remains inert: neither mode provisions or repairs storage.
    // The public Git observer never receives the private checkpoint transport.
    let checkpoint=Object.freeze({available:false,reason:"PROJECT_CHECKPOINT_NOT_ENABLED"});
    if(checkpointMode!=="disabled"){
      const {createProjectCheckpointReadService,createProjectCheckpointCreateService}=await import("./mcp-development-checkpoint-tools.mjs");
      checkpoint=checkpointMode==="read_only"
        ?createProjectCheckpointReadService({graph:scopedGraph})
        :createProjectCheckpointCreateService({graph:scopedGraph,
          gitRunner:(args,options)=>observeScopedGit(args,options,true,true),
          authorizeCreate:scope=>authorizeCheckpointCreate(scope)});
    }
    return {binding,layout,policy,services:Object.freeze({...services,checkpoint})};
  }
  return createNexaProjectServiceFactory({stateRoot,worktreeRoot,buildGraph,buildLegacyGraph});
}
