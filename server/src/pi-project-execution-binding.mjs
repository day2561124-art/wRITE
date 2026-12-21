import { capabilityDefinition, createExecutionIntent, hashExecutionInput } from "./pi-execution-contract.mjs";

const projectId = /^nexa_project_[a-f0-9]{32}$/u;
const repositoryId = /^nexa_repository_[a-f0-9]{32}$/u;
const workspaceId = /^dev_workspace_[a-f0-9]{24}$/u;
const workstreamId = /^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u;
const keys = ["project_id", "repository_id", "workstream_id", "workspace_id",
  "project_revision", "workspace_revision"];
const valid = (value, pattern) => typeof value === "string" && pattern.test(value);
const revision = value => Number.isSafeInteger(value) && value >= 1;
const fail = code => { throw Object.assign(new Error(code), { code }); };

// Internal preparation only. The authenticated transport, not the request,
// supplies the principal. No grant, dispatch, lease, or effect is created.
// Legacy ingress is unchanged; do not call this from production until the
// project-scoped journal, lifecycle fence and dispatch authorization are wired.
export function createPiProjectExecutionBinding({ router } = {}) {
  if (typeof router?.resolve !== "function") fail("PROJECT_ROUTER_REQUIRED");
  async function prepare(source, { authentication } = {}) {
    if (authentication?.ok !== true || authentication.local !== false
      || typeof authentication.principal !== "string" || !authentication.principal.trim())
      fail("PERMISSION_DENIED");
    const principal = authentication.principal;
    // Validate JSON before cloning; never retain caller-owned mutable input
    // across the asynchronous router boundary.
    hashExecutionInput(source);
    const request = JSON.parse(JSON.stringify(source));
    const c = request?.context;
    if (!c || Object.keys(c).length !== keys.length || keys.some(k => !Object.hasOwn(c, k))
      || !valid(c.project_id, projectId) || !valid(c.repository_id, repositoryId)
      || !valid(c.workspace_id, workspaceId) || !valid(c.workstream_id, workstreamId)
      || !revision(c.project_revision) || !revision(c.workspace_revision)
      || request.bootstrap !== undefined || Object.hasOwn(request, "standing_authorization")
      || !Array.isArray(request.requested_actions) || !request.requested_actions.length)
      fail("EXPLICIT_PROJECT_SCOPE_REQUIRED");
    const definitions = request.requested_actions.map(a => capabilityDefinition(a?.capability));
    // Global host, main, integration and lifecycle bootstrap actions are
    // deliberately unavailable in this pre-authorization adapter.
    if (definitions.some(d => !["workspace", "workstream", "checkpoint",
      "operation", "operation_list", "provenance", "capability"].includes(d.scope)
      || d.capability.startsWith("windows.")
      || ["workspace.create", "workspace.create_isolated", "workspace.powershell_isolated"].includes(d.capability)))
      fail("PROJECT_CAPABILITY_NOT_READY");
    const mutation = definitions.some(d => d.effect);
    const binding = await router.resolve({
      principal, project_id: c.project_id, repository_id: c.repository_id,
      workspace_id: c.workspace_id, expected_project_revision: c.project_revision,
      expected_workspace_revision: c.workspace_revision,
    }, { mutation });
    if (!binding || binding.effect_authorized !== false
      || (mutation && (binding.mutation_allowed !== true || binding.workstream_state !== "active")))
      fail("PROJECT_BINDING_NOT_READY");
    // Only the router result is permitted as the contract validator's
    // internal second argument. The full request remains immutable.
    const intent = createExecutionIntent(request, binding);
    const projectBinding = Object.freeze(Object.fromEntries(
      [...keys, "healthy", "workspace_type", "lifecycle_state", "state_namespace",
        "workstream_state", "mutation_allowed", "effect_authorized"]
        .map(k => [k, binding[k]])));
    return Object.freeze({ intent, projectBinding, effect_authorized: false });
  }
  return Object.freeze({ prepare });
}

// Host-only candidate. No implicit legacy path, ambient transport, or grant.
// The existing controller for legacy workspaces stays on its explicit route.
export function createPiProjectExecutionController({router,authorize,callProjectTool,withMutationFence,verification,standingAuthorization}={}) {
  if(standingAuthorization!==undefined&&(typeof standingAuthorization?.bind!=="function"
    ||typeof standingAuthorization?.authorize!=="function"))fail("PROJECT_CONTROLLER_HOST_REQUIRED");
  if(typeof router?.resolveRoute!=="function"||typeof authorize!=="function"||typeof callProjectTool!=="function"
    ||(withMutationFence!==undefined&&typeof withMutationFence!=="function"))fail("PROJECT_CONTROLLER_HOST_REQUIRED");

  async function bind(input,authentication,inspection){
    if(authentication?.ok!==true||authentication.local!==false||typeof authentication.principal!=="string"
      ||!authentication.principal.trim())fail("PERMISSION_DENIED");
    const principal=authentication.principal;
    const auth=Object.freeze({ok:true,local:false,principal});
    hashExecutionInput(input);
    const request=JSON.parse(JSON.stringify(input)),context=Object.freeze({...request?.context});
    if(Object.keys(context).length!==keys.length||!valid(context.project_id,projectId)
      ||!valid(context.repository_id,repositoryId)||!valid(context.workspace_id,workspaceId)
      ||!valid(context.workstream_id,workstreamId)||!revision(context.project_revision)||!revision(context.workspace_revision))
      fail("EXPLICIT_PROJECT_SCOPE_REQUIRED");
    if(inspection&&(Object.keys(request).sort().join(",")!=="context,operation_id"
      ||!valid(request.operation_id,/^pi_operation_[a-f0-9]{32}$/u)))fail("PI_OPERATION_CONTEXT_REQUIRED");

    let graph,binding,intent;
    async function verifyStanding(value){
      const proof=value?.standing_authorization;
      if(!standingAuthorization&&!proof)return;
      if(!standingAuthorization||!proof||proof.principal!==principal)fail("PERMISSION_DENIED");
      if(await standingAuthorization.authorize(value)!==true)fail("PERMISSION_DENIED");
    }
    async function check(phase){
      if(await authorize(Object.freeze({phase,principal,context,request:structuredClone(request)}))!==true)
        fail("PERMISSION_DENIED");
      if(phase==="admit"&&standingAuthorization){
        if(typeof router.revalidateOwner!=="function"||typeof standingAuthorization.checkAdmissionPolicy!=="function"
          ||await router.revalidateOwner(principal,{binding,graph})!==true
          ||await standingAuthorization.checkAdmissionPolicy(intent,binding)!==true)fail("PERMISSION_DENIED");
      }else if(intent)await verifyStanding(intent);
    }
    const projectRouter=Object.freeze({async resolve(query,options){
      if(query.principal!==principal)fail("PERMISSION_DENIED");
      const selected=await router.resolveRoute(query,options);
      const live=selected?.binding;
      if(!selected?.graph||!live||keys.some(k=>live[k]!==context[k])||live.effect_authorized!==false
        ||live.repository_root!==selected.graph.repository_root||live.state_namespace!==context.project_id
        ||live.workspace_type!=="isolated_worktree"||live.healthy!==true||live.lifecycle_state!=="active"
        ||(graph&&(graph!==selected.graph||binding.root!==live.root)))
        fail("PROJECT_SERVICE_SCOPE_MISMATCH");
      await check(inspection?"inspect":"resolve");
      graph=selected.graph;binding=live;
      return live;
    }});
    if(inspection){
      await projectRouter.resolve({principal,project_id:context.project_id,repository_id:context.repository_id,
        workspace_id:context.workspace_id,expected_project_revision:context.project_revision,
        expected_workspace_revision:context.workspace_revision},{mutation:false});
    }else{
      ({intent}=await createPiProjectExecutionBinding({router:projectRouter}).prepare(request,{authentication:auth}));
      if(standingAuthorization){
        const selected=await standingAuthorization.bind(intent,{authenticatedPrincipal:principal});
        intent=createExecutionIntent({...intent,standing_authorization:selected.standing_authorization},binding);
        await verifyStanding(intent);
      }
    }
    const journal=graph.services?.journal?.execution;
    if(!journal||journal.storageRoot!==graph.layout.journal_root)fail("PROJECT_JOURNAL_BINDING_REQUIRED");
    const {createPiReliableExecutionStore}=await import("./pi-reliable-execution-store.mjs");
    if(inspection){
      const store=createPiReliableExecutionStore({journal,projectBinding:binding});
      const record=await store.inspect(request);
      intent=record.intent;
      await check("inspect");
      return record;
    }
    const mutation=intent.requested_actions.some(a=>capabilityDefinition(a.capability).effect);
    if(mutation&&!withMutationFence)fail("PROJECT_DISPATCH_NOT_READY");
    if(intent.requested_actions.some(a=>a.capability==="workspace.create_checkpoint")){
      const service=graph.services.checkpoint;
      if(typeof service?.create!=="function"||typeof service.assertCreateReady!=="function"
        ||await service.assertCreateReady(context)!==true)fail("PROJECT_DISPATCH_NOT_READY");
    }
    for(const action of intent.requested_actions){
      if(action.capability!=="verification.focused")continue;
      if(!verification||typeof verification.ready!=="function"||typeof verification.run!=="function"
        ||action.input.suite!==binding.profile||Object.keys(action.input).length!==1
        ||verification.ready(binding,action.input.suite)!==true)fail("PROJECT_DISPATCH_NOT_READY");
    }
    const common={projectBinding:binding,projectRouter,authentication:auth};
    if(standingAuthorization)common.projectStanding=standingAuthorization;
    if(mutation)common.projectMutationHost={graph,verification,withMutationFence:async (effect,run)=>{
      await check("mutation");
      return withMutationFence(effect,guard=>{
        if(typeof guard!=="function")fail("PERMISSION_DENIED");
        return run(async()=>{await check("mutation");return await guard()===true;});
      });
    }};
    const store=createPiReliableExecutionStore({...common,journal,admissionGuard:()=>check("admit")});
    const {createPiReliableMcpAdapter}=await import("./pi-mcp-reliable-adapter.mjs");
    const {createPiReliableExecutionEngine}=await import("./pi-reliable-execution-engine.mjs");
    const adapter=createPiReliableMcpAdapter({...common,projectJournal:journal,projectTransport:{
      project_id:binding.project_id,repository_id:binding.repository_id,project_revision:binding.project_revision,
      async callTool(tool,options){
        if(keys.some(k=>options.projectContext?.[k]!==context[k]))fail("PERMISSION_DENIED");
        await check("dispatch");
        return callProjectTool({binding,principal,request:tool,options});
      }}});
    return createPiReliableExecutionEngine({store,adapter}).execute(intent);
  }
  return Object.freeze({
    execute:(source,{authentication}={})=>bind(source,authentication,false),
    inspect:(selector,{authentication}={})=>bind(selector,authentication,true),
  });
}

// The MCP server constructs this once. An absent host deliberately rejects
// every scoped request. No request field can install a host or a grant.
export function createPiProjectMcpIngress(host=null){
  const markers=["project_id","repository_id","project_revision","workspace_revision"];
  function handles(input){
    if(!input||typeof input!=="object")return false;
    if(markers.some(key=>Object.hasOwn(input,key)))return true;
    if(!Object.hasOwn(input,"context"))return false;
    const c=input.context;
    return c?.project_id!=="writer_workbench"||markers.slice(1).some(key=>Object.hasOwn(c,key));
  }
  // Scheduling hint only. Authentication and live scope checks always run
  // inside route, including when a request is malformed or the host is off.
  function laneFor(encoded){
    if(typeof encoded!=="string"||encoded.length>524288)return null;
    let input;
    try{input=JSON.parse(encoded);}catch{return null;}
    const c=input?.context;
    if(!handles(input)||!c||Object.keys(c).length!==keys.length||!valid(c.project_id,projectId)
      ||!valid(c.repository_id,repositoryId)||!valid(c.workspace_id,workspaceId)||!valid(c.workstream_id,workstreamId)
      ||!revision(c.project_revision)||!revision(c.workspace_revision))return null;
    return "scoped-pi:"+c.project_id;
  }
  async function route(value,authentication,inspection){
    if(!host)fail("PROJECT_ROUTE_DISABLED");
    if(authentication?.ok!==true||authentication.local!==false||typeof authentication.principal!=="string"
      ||!authentication.principal.trim())fail("PERMISSION_DENIED");
    const auth=Object.freeze({ok:true,local:false,principal:authentication.principal});
    hashExecutionInput(value);
    let request=structuredClone(value);
    const c=request?.context;
    if(!c||Object.keys(c).length!==keys.length||!valid(c.project_id,projectId)
      ||!valid(c.repository_id,repositoryId)||!valid(c.workspace_id,workspaceId)||!valid(c.workstream_id,workstreamId)
      ||!revision(c.project_revision)||!revision(c.workspace_revision))fail("EXPLICIT_PROJECT_SCOPE_REQUIRED");
    const reader=await host.readerFor(c.project_id);
    if(!reader)fail("PERMISSION_DENIED");
    const controller=createPiProjectExecutionController({router:host.router,authorize:host.authorize,
      callProjectTool:host.callProjectTool,withMutationFence:host.withMutationFence,verification:host.verification,standingAuthorization:reader});
    if(inspection)return controller.inspect(request,{authentication:auth});
    if(request.request_kind==="autonomous_engineering"){
      if(Object.hasOwn(request,"workspace_id"))fail("EXPLICIT_PROJECT_SCOPE_REQUIRED");
      const {context,...ordinary}=request;
      const {adaptAuthorizedPiRequest}=await import("./pi-execution-policy.mjs");
      request=await adaptAuthorizedPiRequest({...ordinary,workspace_id:c.workspace_id},{
        projectContext:context,resolveWorkspace:(_,options)=>host.router.resolve({principal:auth.principal,
          project_id:c.project_id,repository_id:c.repository_id,workspace_id:c.workspace_id,
          expected_project_revision:c.project_revision,expected_workspace_revision:c.workspace_revision},options)
      });
    }
    return controller.execute(request,{authentication:auth});
  }
  return Object.freeze({handles,laneFor,execute:(input,auth)=>route(input,auth,false),
    inspect:(input,auth)=>route(input,auth,true)});
}
