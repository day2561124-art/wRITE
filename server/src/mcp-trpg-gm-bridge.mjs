import {pathToFileURL} from 'node:url';
import {lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
// Tool names and risk classes must match the audited TRPG contract.
const readNames=new Set([
  'trpg.gm.get_asset_metadata',
  'trpg.gm.get_campaign_context',
  'trpg.gm.get_character_context',
  'trpg.gm.get_character_import',
  'trpg.gm.get_hosting_asset_preview',
  'trpg.gm.get_live_character',
  'trpg.gm.get_npc_perspective',
  'trpg.gm.get_pending_actions',
  'trpg.gm.get_pinned_scenario',
  'trpg.gm.get_player_presence',
  'trpg.gm.get_publication_delivery',
  'trpg.gm.get_round_context',
  'trpg.gm.get_round_compensation',
  'trpg.gm.get_round_progress',
  'trpg.gm.get_scenario_context',
  'trpg.gm.get_scenario_import',
  'trpg.gm.list_hosting_history',
  'trpg.gm.list_hosting_media_status',
  'trpg.gm.list_hosting_resources',
  'trpg.gm.list_performances',
  'trpg.gm.list_player_prompts',
  'trpg.gm.list_rolls',
  'trpg.gm.list_scenario_versions',
  'trpg.gm.list_story_events',
]);
const attachmentName='trpg.gm.stage_scenario_attachment';
const characterAttachmentName='trpg.gm.stage_character_attachment';
const hostingAttachmentName='trpg.gm.stage_hosting_asset';
const previewName='trpg.gm.preview_scenario_publish',publishName='trpg.gm.publish_scenario';
const writeNames=new Set([
  'trpg.gm.advance_world_time',
  'trpg.gm.change_npc_perspective',
  'trpg.gm.change_story_event',
  'trpg.gm.claim_round',
  'trpg.gm.commit_round_result',
  'trpg.gm.compensate_round_result',
  'trpg.gm.create_player_invitation',
  'trpg.gm.correct_narrative',
  'trpg.gm.edit_hosting_world',
  'trpg.gm.edit_media_rules',
  'trpg.gm.manage_character_import',
  'trpg.gm.manage_performance',
  'trpg.gm.manage_player_prompt',
  'trpg.gm.open_round',
  'trpg.gm.pin_scenario_version',
  'trpg.gm.publish_narratives',
  'trpg.gm.roll_dice',
  'trpg.gm.transition_campaign',
  'trpg.gm.transition_round',
  'trpg.gm.trigger_hosting_media',
  attachmentName,
  hostingAttachmentName,
  characterAttachmentName,
  previewName,
  publishName,
]);
const error=code=>({isError:true,content:[{type:'text',text:JSON.stringify({error:{code,retryable:false}})}]});
const empty=()=>Object.freeze({tools:Object.freeze([]),instruction:'',callTool:async()=>error('TOOL_NOT_AUTHORIZED')});
// The operator configures the protected dependency at startup. Tool input never
// selects imports. A dedicated dispatcher must not execute the desktop checkout.
export async function resolveTRPGAdapterModule(name, {
 dist=process.env.NEXA_TRPG_ADAPTER_DIST,
 taskAuthorizationRoot=process.env.NEXA_PI_TASK_AUTHORIZATION_ROOT,
}={}) {
 if(!['writer-workbench.js','workbench-security.js'].includes(name))throw Error('INVALID_TRPG_ADAPTER_MODULE');
 const dedicated=path.basename(path.dirname(taskAuthorizationRoot??'')).toLowerCase()==='writerworkbench-pimaintenance-v3';
 if(dist===undefined){
  if(dedicated)throw Error('PROTECTED_TRPG_ADAPTER_REQUIRED');
  return pathToFileURL('E:\\TRPG\\apps\\gm-adapter\\dist\\'+name);
 }
 if(!path.isAbsolute(dist))throw Error('INVALID_TRPG_ADAPTER_DIST');
 const directory=await lstat(dist);
 if(!directory.isDirectory()||directory.isSymbolicLink())throw Error('INVALID_TRPG_ADAPTER_DIST');
 const root=await realpath(dist), file=path.join(root,name), info=await lstat(file);
 if(!info.isFile()||info.isSymbolicLink())throw Error('INVALID_TRPG_ADAPTER_MODULE');
 return pathToFileURL(file);
}
const loadModule=async()=>import((await resolveTRPGAdapterModule('writer-workbench.js')).href);
export function isTRPGTransportTrusted({ipc=typeof process.send==='function',trustedLocalOwner=process.argv.includes('--trusted-local-owner')}={}){
 // Stdio under the local Windows owner can read its private credential file.
 // Remote IPC needs a verified request token. Only an OS-owner process argument trusts the local Pi CLI.
 return ipc===false||trustedLocalOwner===true;
}
export async function loadTRPGGMBridge({load=loadModule,disabled=process.argv.includes('--pi-worker')||process.env.WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL==='1'||process.env.MCP_TOOL_PROFILE==='chatgpt_public'||!isTRPGTransportTrusted(),onDisabled=()=>process.stderr.write('TRPG_GM_BRIDGE_DISABLED\n')}={}){
 if(disabled)return empty();
 try{
  const provider=await load(),bridge=await provider.loadWriterWorkbenchBridge();
  if(bridge===null)return empty();
  if(bridge?.protocol!=='trpg-writer-workbench-bridge/1.0'||!Array.isArray(bridge.tools)||bridge.tools.length>readNames.size+writeNames.size||typeof bridge.instruction!=='string'||bridge.instruction.length>4096)throw Error();
  const byName=new Map();
  for(const tool of bridge.tools){
   const read=readNames.has(tool.name),write=writeNames.has(tool.name);
   if((!read&&!write)||byName.has(tool.name)||tool.risk!==(read?'read':'high-risk-write')||tool.annotations?.readOnlyHint!==read||tool.inputSchema?.type!=='object'||tool.inputSchema.additionalProperties!==false||typeof tool.handler!=='function')throw Error();
   byName.set(tool.name,tool);
  }
  return Object.freeze({tools:Object.freeze([...byName.values()]),instruction:bridge.instruction,
   async callTool(name,args){
    const tool=byName.get(name);if(!tool)return error('TOOL_NOT_AUTHORIZED');
    try{return await tool.handler(args);}
    catch{return {isError:true,content:[{type:'text',text:JSON.stringify({error:{code:'TRPG_GATEWAY_UNAVAILABLE',retryable:true,instruction:'Do not infer whether a write committed. Preserve the original command and idempotency key.'}})}]};}
   }});
 }catch{onDisabled();return empty();}
}
export function trpgPublicToolDefinition(tool){
 return {name:tool.name,description:'['+tool.risk+'] '+tool.description,inputSchema:tool.inputSchema,annotations:tool.annotations,
  _meta:{'trpg/execution_domain':'TRPG_GM_CONFIDENTIAL','trpg/authority':'TRPG campaign credential; never Writer/Canon or engineering authority',
   ...(tool.name===characterAttachmentName?{'openai/fileParams':['file'],'trpg/idempotency':'Keep the selected attachment ID and operation key on retry. New spreadsheets are private GM review jobs.'}:tool.name===hostingAttachmentName?{'openai/fileParams':['file'],'trpg/idempotency':'Keep the selected attachment ID and operation key on retry. New assets are GM-only until explicitly granted.'}:tool.name===attachmentName?{'openai/fileParams':['file'],'trpg/idempotency':'The qualified attachment SHA-256 identifies the draft request; never publish through this tool.'}:tool.name===previewName?{'trpg/approval':'Preview only. Review the returned plan without changing the live world.'}:tool.name===publishName?{'trpg/approval':'Use the exact preview receipt and revision after explicit campaign publication authorization. On uncertainty, check status or retry the same receipt.'}:writeNames.has(tool.name)?{'trpg/idempotency':'Preserve GMResolution idempotency_key on retries; audit and transactions belong to TRPG, not Writer development journal.'}:{})}};
}

export function trpgGatewayFailureCode(result) {
 const payload=result?.content?.[0]?.text;
 if(result?.isError!==true||typeof payload!=='string'||payload.length>4096)return null;
 try {
  const fault=JSON.parse(payload).error;
  if(fault?.status===401&&fault.code==='UNAUTHORIZED')return 'TRPG_GATEWAY_CREDENTIAL_REJECTED';
  if(['TRPG_GATEWAY_UNAVAILABLE','GATEWAY_UNAVAILABLE'].includes(fault?.code))return 'TRPG_GATEWAY_UNAVAILABLE';
 } catch { /* A malformed result has no credential authority. */ }
 return null;
}

const loadSecurityModule=async()=>import((await resolveTRPGAdapterModule('workbench-security.js')).href);
async function defaultSecurityLoader(){
 const args=process.argv.filter(value=>value.startsWith('--workbench-security-config='));
 if(args.length>1)throw Error('INVALID_PRIVATE_CONFIGURATION');
 const {loadWorkbenchSecurity}=await loadSecurityModule();
 return loadWorkbenchSecurity(args.length?{configFile:args[0].slice('--workbench-security-config='.length)}:{});
}
/** Per-request cryptographic authentication for IPC; no model metadata grants trust. */
export function createWorkbenchTransportBoundary({ipc=typeof process.send==='function',trustedLocalOwner=process.argv.includes('--trusted-local-owner'),loadSecurity=defaultSecurityLoader}={}){
 const local=ipc===false||trustedLocalOwner===true;
 let security=null,loading=null,principal=null,gmOnly=false;
 const knownGM=name=>readNames.has(name)||writeNames.has(name);
 return Object.freeze({
  get local(){return local;},get gmOnly(){return gmOnly;},
  isToolAllowed(name){return !gmOnly||knownGM(name);},
  async authorize(message){
   if(!local){
    const proof=message?.params?._meta?.workbench_http_access_token;
    if(typeof proof!=='string'||proof.length>8192)return {ok:false,code:'AUTHENTICATION_REQUIRED'};
    let decision;
    try{
     if(!security){loading??=Promise.resolve().then(loadSecurity);try{security=await loading;}finally{loading=null;}}
     if(typeof security?.verifier?.authorize!=='function')return {ok:false,code:'AUTHENTICATION_UNAVAILABLE'};
     decision=await security.verifier.authorize({authorization:'Bearer '+proof});
    }catch{return {ok:false,code:'AUTHENTICATION_UNAVAILABLE'};}
    if(!decision.ok)return {ok:false,code:decision.code};
    if(principal!==null&&principal!==decision.principal.key)return {ok:false,code:'MCP_SESSION_OWNER_MISMATCH'};
    principal=decision.principal.key;
   }
   if(message?.method==='tools/call'&&knownGM(message.params?.name)||message?.params?._meta?.workbench_purpose==='GM')gmOnly=true;
   if(gmOnly&&!['initialize','ping','tools/list','tools/call','notifications/initialized'].includes(message?.method))return {ok:false,code:'GM_CONNECTION_METHOD_DENIED'};
   if(gmOnly&&message?.method==='tools/call'&&!knownGM(message.params?.name))return {ok:false,code:'GM_CONNECTION_TOOL_DENIED'};
   return {ok:true,local,principal};
  },
  close(){security?.close?.();security=null;},
 });
}
