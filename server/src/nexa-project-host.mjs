import { hashExecutionInput } from "./pi-execution-contract.mjs";
import { parseGitPorcelainV1Z } from "./git-status-porcelain.mjs";
import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { createNexaScopedProjectServiceFactory } from "./nexa-project-service-factory.mjs";
import { createProjectOwnershipSnapshotReader } from "./mcp-development-workstream-tools.mjs";
import { createNexaProjectWorkspaceRouter } from "./nexa-project-workspace-router.mjs";
import { createPiStandingAuthorizationReader } from "./pi-standing-authorization.mjs";
import { createPiProjectMcpIngress } from "./pi-project-execution-binding.mjs";
import { dev_read_file, dev_list_directory } from "./mcp-development-readonly-tools.mjs";

import { multiProjectVerificationPlan, loadProductionMultiProjectRelease } from "./nexa-multi-project-verification.mjs";
import { prepareAppContainerPowerShell } from "./mcp-powershell-appcontainer.mjs";
import { runFixedIsolatedVerification } from "./mcp-fixed-isolated-verification.mjs";

const fixedVerifiers=new WeakSet();
// Internal host composition only. Tests inject a simulated launcher here.
// No ingress argument can select a launcher, release directory or command.
export function createProjectFixedVerifier({releaseRoot,prepare=prepareAppContainerPowerShell,
  multiProjectRelease=loadProductionMultiProjectRelease({releaseRoot})}={}){
  if(multiProjectRelease?.enabled!==true||typeof prepare!=="function")deny();
  const reviewed=multiProjectRelease.reviewedGit;
  const release=Object.freeze({enabled:true,...(reviewed?{reviewedGit:Object.freeze({...reviewed,
    manifestBytes:Buffer.from(reviewed.manifestBytes)})}:{})});
  function ready(binding,suite){
    if(!binding||binding.profile!==suite||!(suite==="mcp_multi_project_core"
      ||(suite==="mcp_multi_project_git"&&release.reviewedGit)))return false;
    multiProjectVerificationPlan(suite,binding);
    return true;
  }
  async function run(binding,suite,authorize,admit){
    const check=async()=>{
      if(!ready(binding,suite)||await authorize()!==true)deny();
    };
    await check();
    return runFixedIsolatedVerification({suite,context:binding,multiProjectRelease:release,
      authorizeLaunch:async()=>{
        try{await check();return true;}
        catch(error){if(error.code==="PERMISSION_DENIED")return false;throw error;}
      },
      authorizePostRead:()=>check().then(()=>true,()=>false),
      withPrepared:async (launch,discard)=>{
        await check();
        return admit(async()=>{
          const r=await launch();
          // Preserve a proven, cleaned failure. Truncated output cannot
          // certify a pass, even if the isolated process reported exit 0.
          return r.stdout_truncated||r.stderr_truncated?{...r,passed:false}:r;
        },discard);
      },
      prepare:async options=>{
        await check();
        const staged=await prepare(options);
        return {get manifest(){return staged.manifest;},cleanup:()=>staged.cleanup(),async run(){
          const r=await staged.run();
          if(!r||typeof r.execution_ok!=="boolean"||typeof r.ok!=="boolean"||typeof r.timed_out!=="boolean"
            ||r.signal!=null||typeof r.stdout_truncated!=="boolean"||typeof r.stderr_truncated!=="boolean"
            ||typeof r.stdout!=="string"||typeof r.stderr!=="string"
            ||!Number.isSafeInteger(r.duration_ms)||r.duration_ms<0
            ||(r.cleanup_pending!==undefined&&r.cleanup_pending!==false)
            ||(r.execution_ok?(!Number.isSafeInteger(r.exit_code)||r.timed_out):r.exit_code!==null)
            ||r.ok!==(r.execution_ok&&r.exit_code===0))deny();
          return r;
        }};
      }});
  }
  const service=Object.freeze({ready,run});
  fixedVerifiers.add(service);
  return service;
}

const deny=()=>{throw Object.assign(new Error("PERMISSION_DENIED"),{code:"PERMISSION_DENIED"});};
const keys=["project_id","repository_id","workspace_id","workstream_id","project_revision","workspace_revision"];
const matches=(actual,expected)=>actual&&expected&&keys.every(k=>actual[k]===expected[k]);
const overlaps=(a,b)=>{
  const r=path.relative(a,b);
  return !r||(!path.isAbsolute(r)&&r!==".."&&!r.startsWith(".."+path.sep));
};

// Trusted composition only. Registration, allocation, policy issuance, store
// provisioning and production activation remain independent host operations.
export function createNexaProjectHost({registry,stateRoot,worktreeRoot,policyRoot,legacyBinding,
  gitRunner,authorize,authorizeCheckpointCreate,verification,authorizeVerificationClose}={}){
  if(verification!==undefined&&!fixedVerifiers.has(verification))deny();
  if(!registry||typeof registry.resolve!=="function"||typeof registry.createProjectMutationHost!=="function"
    ||typeof authorize!=="function"||typeof gitRunner!=="function"
    ||typeof policyRoot!=="string"||!path.isAbsolute(policyRoot)||path.resolve(policyRoot)!==policyRoot
    ||[stateRoot,worktreeRoot].some(dir=>overlaps(dir,policyRoot)||overlaps(policyRoot,dir)))deny();
  const sessions=new AsyncLocalStorage();
  const current=()=>{
    const state=sessions.getStore();
    if(!state?.active)deny();
    return state;
  };
  async function grant(scope,action){
    const state=current(),bound=state.bound;
    if(!bound||!matches(bound.intent.context,scope)
      ||bound.intent.standing_authorization.principal!==state.principal)deny();
    if(action?.reason==="GRANT_LOST"){
      if(action.stage==="close_undispatched"){
        if(action.child_operation_id!==undefined||state.cleaned||!state.discard)deny();
        const proof=await state.discard();
        if(proof.launch_prevented!==true)deny();
        action={...action,suite:proof.suite,input_manifest_sha256:proof.input_manifest_sha256};
      }
      const {cleaned}=state;
      if(!cleaned||!["close_undispatched","before_failed_test","close_failed_test","close_failed_parent"].includes(action.stage)
        ||action.launch_prevented!==cleaned.launch_prevented||action.input_manifest_sha256!==cleaned.input_manifest_sha256
        ||action.suite!==cleaned.suite||action.reconciliation_key!==cleaned.reconciliation_key
        ||action.request_fingerprint_sha256!==cleaned.request_fingerprint_sha256
        ||action.parent_operation_id!==cleaned.operation_id||typeof authorizeVerificationClose!=="function"
        ||await authorizeVerificationClose(Object.freeze({...action,principal:state.principal,context:scope}))!==true
        ||!state.active)deny();
      if(action.stage==="close_undispatched")return Object.freeze({approved:true,suite:cleaned.suite,
        input_manifest_sha256:cleaned.input_manifest_sha256});
      return true;
    }
    if(await authorize({phase:"journal",principal:state.principal,context:scope,action,
      request:structuredClone(bound.intent)})!==true)deny();
    if(await bound.reader.checkAdmissionPolicy(bound.intent,bound.binding)!==true||!state.active)deny();
    return true;
  }
  const factory=createNexaScopedProjectServiceFactory({stateRoot,worktreeRoot,gitRunner,
    authorizeJournalMutation:grant,...(authorizeCheckpointCreate?{checkpointMode:"create",
      authorizeCheckpointCreate:async c=>await grant(c,"checkpoint_create")&&await authorizeCheckpointCreate(c)===true}:{})});
  const ownership=registry.createWorkspaceOwnershipLookup(createProjectOwnershipSnapshotReader({stateRoot,worktreeRoot,legacyBinding}));
  const router=createNexaProjectWorkspaceRouter({registry,getProjectServices:factory.getProjectServices,
    lookupWorkspace:ownership.lookupWorkspace});

  async function select(principal,c,mutation){
    const route=await router.resolveRoute({principal,project_id:c.project_id,repository_id:c.repository_id,
      workspace_id:c.workspace_id,expected_project_revision:c.project_revision,
      expected_workspace_revision:c.workspace_revision},{mutation});
    if(!matches(route.binding,c)||overlaps(route.binding.repository_root,policyRoot)
      ||overlaps(policyRoot,route.binding.repository_root))deny();
    return route;
  }
  async function resolveProjectWorkspace({principal,context}){
    return (await select(principal,context,true)).binding;
  }
  async function readerFor(id){
    const state=current();
    if(!/^nexa_project_[a-f0-9]{32}$/u.test(id)||id!==state.project)deny();
    const root=path.join(policyRoot,id);
    for(const dir of [policyRoot,root]){
      const info=await lstat(dir);
      if(!info.isDirectory()||info.isSymbolicLink()||await realpath(dir)!==dir)deny();
    }
    const reader=createPiStandingAuthorizationReader({root,resolveWorkspace:deny,resolveProjectWorkspace});
    return Object.freeze({...reader,async bind(intent,identity){
      if(intent.context.project_id!==id||identity.authenticatedPrincipal!==state.principal||state.bound)deny();
      const route=await select(state.principal,intent.context,true);
      const bound=await reader.bind(intent,identity);
      if(!state.active)deny();
      state.bound=Object.freeze({intent:bound,reader,...route});
      return bound;
    }});
  }
  async function withMutationFence(effect,run){
    const state=current(),bound=state.bound;
    if(!bound||!matches(bound.intent.context,effect.context)||state.principal!==effect.principal)deny();
    const host=registry.createProjectMutationHost({graph:bound.graph,authorizeMutation:async request=>{
      if(!state.active||request.principal!==state.principal||!matches(request.context,bound.intent.context)
        ||!bound.intent.requested_actions.some(a=>a.capability===request.action.capability
          &&a.step_id===request.action.step_id&&a.idempotency_key===request.reconciliation_key
          &&hashExecutionInput(a)===hashExecutionInput(request.action)))deny();
      return grant(request.context,request.action.capability);
    }});
    return host.withMutationFence(effect,run);
  }
  async function observeStatus(binding,args,scope){
    const state=current(),bound=state.bound;
    const include=args.includeUntracked??true;
    if(typeof include!=="boolean"||!matches(binding,scope)||!binding.root
      ||!/^[a-f0-9]{40}$/u.test(binding.current_head??""))deny();
    const check=async()=>{
      const live=(await select(state.principal,scope,false)).binding;
      if(live.root!==binding.root||live.current_head!==binding.current_head||live.branch!==binding.branch
        ||await bound.reader.checkAdmissionPolicy(bound.intent,live)!==true||!state.active)deny();
    };
    await check();
    const result=await gitRunner(Object.freeze(["--no-optional-locks","-c","core.fsmonitor=false",
      "status","--porcelain=v1","-z",include?"--untracked-files=all":"--untracked-files=no"]),
      Object.freeze({cwd:binding.root}));
    if(result?.execution_ok!==true||result.exit_code!==0||result.signal!==null||result.timed_out!==false
      ||result.stdout_truncated!==false||result.stderr_truncated!==false||result.truncated
      ||result.stderr!==""||typeof result.stdout!=="string"||result.stdout.includes("\uFFFD")
      ||Buffer.byteLength(result.stdout)>8192)deny();
    const entries=parseGitPorcelainV1Z(result.stdout);
    await check();
    return {workspace_context:scope,execution_ok:true,exit_code:0,signal:null,timed_out:false,
      raw_truncated:false,stderr_truncated:false,head:binding.current_head,branch:binding.branch,
      include_untracked:include,clean:entries.length===0,entries};
  }
  async function callProjectTool({binding,principal,request,options}){
    const state=current(),scope=options.projectContext;
    if(state.principal!==principal||!matches(scope,state.bound?.intent.context)||!matches(binding,scope)
      ||binding.root!==state.bound.binding.root||request.arguments.workspace_id!==scope.workspace_id)deny();
    const resolver=async({workspace_id})=>{
      if(workspace_id!==scope.workspace_id)deny();
      return binding;
    };
    const args=request.arguments,opts={workspaceContextResolver:resolver};
    let result;
    if(request.name==="dev_read_file")result=await dev_read_file({...args,maxBytes:args.maxBytes??8192},opts);
    else if(request.name==="dev_list_directory")result=await dev_list_directory({...args,maxEntries:args.maxEntries??50},opts);
    else if(request.name==="dev_git_status"){
      result=await observeStatus(binding,args,scope);
      if(!matches(result?.workspace_context,scope))deny();
    }else deny();
    if(!state.active||result.workspace_context?.workspace_id!==scope.workspace_id
      ||result.workspace_context.workstream_id!==scope.workstream_id)deny();
    return {...result,project_scope:scope};
  }
  // An incomplete verification configuration must not admit a job that
  // cannot be reconciled if the ordinary grant is lost.
  const scopedVerifier=verification&&typeof authorizeVerificationClose==="function"&&Object.freeze({
    ready:verification.ready,async run(binding,suite,check,admit){
    const state=current();
    const {getMcpOperationReconciliationContext}=await import("./mcp-operation-reconciliation-context.mjs");
    try{
      const observe=async execute=>{
        const output=await execute();
        const active=getMcpOperationReconciliationContext();
        const prevented=output.launch_prevented===true;
        if(active?.tool_name!=="dev_run_tests"||!active.operation_id
          ||(prevented?output.job_terminated!==undefined||output.passed!==false:output.job_terminated!==true)
          ||output.cleanup_pending!==false||output.workspace_writes!==false||output.suite!==suite)deny();
        state.cleaned=Object.freeze({...active,suite,launch_prevented:prevented,input_manifest_sha256:output.input_manifest_sha256});
        return output;
      };
      return await verification.run(binding,suite,check,(launch,discard)=>{
        state.discard=()=>observe(discard);
        return admit(()=>observe(launch));
      });
    }finally{delete state.discard;delete state.cleaned;}
  }});
  const ingress=createPiProjectMcpIngress({router,authorize,readerFor,withMutationFence,verification:scopedVerifier,callProjectTool});
  async function enter(method,input,auth){
    if(auth?.ok!==true||auth.local!==false||typeof auth.principal!=="string"||!auth.principal.trim())deny();
    const state={active:true,principal:auth.principal,project:input?.context?.project_id};
    try{return await sessions.run(state,()=>ingress[method](input,auth));}
    finally{state.active=false;}
  }
  const host=Object.freeze({handles:ingress.handles,laneFor:ingress.laneFor,resolveProjectWorkspace,
    execute:(input,auth)=>enter("execute",input,auth),inspect:(input,auth)=>enter("inspect",input,auth)});
  projectHosts.add(host);
  return host;
}

const projectHosts=new WeakSet();
// A process-local, one-shot composition boundary. Only trusted startup code
// can install a constructed host before the MCP server takes the slot.
// No request, transport metadata, environment flag or path is accepted here.
export function createNexaProjectStartupSlot(){
  let installed=null,consumed=false;
  return Object.freeze({
    install(host){
      if(consumed||installed!==null||!projectHosts.has(host))deny();
      installed=host;
    },
    take(){
      if(consumed)deny();
      consumed=true;
      const host=installed;
      installed=null;
      return host;
    }
  });
}
const startupSlot=createNexaProjectStartupSlot();
export const installNexaProjectHostForStartup=startupSlot.install;
export const takeNexaProjectHostForStartup=startupSlot.take;
