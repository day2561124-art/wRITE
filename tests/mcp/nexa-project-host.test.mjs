import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { realpath, mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { createNexaProjectRegistry } from "../../server/src/nexa-project-registry.mjs";
import { createProjectWorkspaceAllocationPublisher,
  createProjectOwnershipSnapshotReader } from "../../server/src/mcp-development-workstream-tools.mjs";
import { createPiStandingPolicyPublisher } from "../../server/src/pi-standing-authorization.mjs";

// Native disposable Git fixtures. Never select host Git for an AppContainer.
const exec=promisify(execFile);
const principal="mp-operator", authentication={ok:true,local:false,principal};
async function fixture(t,probe,alphaProfile="node",principal=authentication.principal){
  if(process.env.NEXA_SANDBOX_TOOLCHAIN||process.env.NEXA_REVIEWED_GIT_EXECUTABLE)
    throw new Error("NATIVE_PROJECT_FIXTURE_REQUIRED");
  const home=await realpath(await mkdtemp(path.join(tmpdir(),"mp-")));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:3}));
  const [storageRoot,stateRoot,worktreeRoot,policyRoot]=["catalog","state","trees","policies"].map(p=>path.join(home,p));
  for(const dir of [storageRoot,stateRoot,worktreeRoot,policyRoot])await mkdir(dir);
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:SYSTEMROOT|PATH|TEMP|TMP|WINDIR|COMSPEC|PATHEXT)$/iu.test(k)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
    GIT_OPTIONAL_LOCKS:"0",GIT_ALLOW_PROTOCOL:"",GIT_TERMINAL_PROMPT:"0"});
  const gitRunner=async(args,{cwd})=>{
    const {stdout,stderr}=await exec("git",["-c","core.fsmonitor=false",...args],
      {cwd,env,windowsHide:true,timeout:15000,maxBuffer:262144});
    return {stdout,stderr,execution_ok:true,exit_code:0,timed_out:false,signal:null,stdout_truncated:false,stderr_truncated:false};
  };
  const catalog={};
  for(const [key,profile] of [["alpha",alphaProfile],["bravo","python-unittest"]]){
    const root=path.join(home,key),remote="https://github.com/example/"+key+".git";
    await mkdir(root);await gitRunner(["init","-b","main","--template="],{cwd:root});
    await gitRunner(["remote","add","origin",remote],{cwd:root});
    await mkdir(path.join(root,"tests"));
    await writeFile(path.join(root,"tests/sample.txt"),key);
    await gitRunner(["add","--","tests/sample.txt"],{cwd:root});
    await gitRunner(["-c","user.name=Fixture","-c","user.email=test@example.invalid","commit","--no-gpg-sign","-m","fixture"],{cwd:root});
    catalog[key]={root,profile,branch:"main",remote};
  }
  const authorize=({principal:actor})=>actor===principal;
  const config={storageRoot,catalog,authorize,initialProjectStores:{stateRoot,worktreeRoot,policyRoot}};
  if(probe)return probe(config,gitRunner);
  const registry=createNexaProjectRegistry(config);
  await registry.initialize({principal});
  const projects=[];
  let revision=0;
  for(const key of ["alpha","bravo"]){
    const p=await registry.registerAndActivate({principal,catalog_key:key,expected_revision:revision});
    revision=p.registry_revision;
    const state=path.join(stateRoot,p.project_id),trees=path.join(worktreeRoot,p.project_id);
    const grants=path.join(policyRoot,p.project_id);
    projects.push({p,state,trees,grants,key,contexts:[]});
  }
  const ownership=createProjectOwnershipSnapshotReader({stateRoot,worktreeRoot});
  const allocation=registry.createWorkspaceOwnershipLookup({...ownership,authorizeAllocation:authorize,
    ...createProjectWorkspaceAllocationPublisher({stateRoot,worktreeRoot,gitRunner})});
  for(const [which,digit] of [[0,"a"],[1,"b"],[0,"c"]]){
    const {p,contexts}=projects[which];
    const source={project_id:p.project_id,repository_id:p.repository_id,project_revision:p.revision,
      workspace_id:"dev_workspace_"+digit.repeat(24),workstream_id:"dev_workstream_20261213-000000_"+digit.repeat(12)};
    const owner=await allocation.allocateWorkspace({principal,...source});
    contexts.push({...source,workspace_revision:owner.revision});
  }
  return {projects,registry,stateRoot,worktreeRoot,policyRoot,gitRunner,authorize,
    startupConfig:{storageRoot,catalog,initialProjectStores:{stateRoot,worktreeRoot,policyRoot}}};
}

// Real stdio/IPC transport through the existing HTTP child adapter. No HTTP
// listener, deployed service, production grant, or fixture-controlled production
// startup path. The test-owned preload composes real disposable project stores.
async function nativeProjectWireFixture(t){
  const {createHash,randomUUID}=await import("node:crypto");
  const {createTestOAuthCredentials,testOAuthEnvironment}=await import("./fixtures/workbench-http-test-security.mjs");
  const {createNexaProjectHost}=await import("../../server/src/nexa-project-host.mjs");
  const actor="r5-test-owner";
  const {projects,startupConfig,...config}=await fixture(t,undefined,"node",actor);
  const [a,b]=projects,host=createNexaProjectHost(config);
  const temporary=path.dirname(config.stateRoot);
  const preload=path.join(temporary,"project-startup.mjs");
  const dataRoot=path.join(temporary,"legacy-data");
  await mkdir(dataRoot);
  const registryUrl=new URL("../../server/src/nexa-project-registry.mjs",import.meta.url).href;
  const hostUrl=new URL("../../server/src/nexa-project-host.mjs",import.meta.url).href;
  // Only this generated fixture module grants its test-only actor access to
  // the fresh registry and its two disposable repositories.
  const source=[
    'import {createNexaProjectRegistry} from '+JSON.stringify(registryUrl)+';',
    'import {createNexaProjectHost,installNexaProjectHostForStartup} from '+JSON.stringify(hostUrl)+';',
    'import {execFile} from "node:child_process";',
    'import {promisify} from "node:util";',
    'const exec=promisify(execFile), settings='+JSON.stringify(startupConfig)+';',
    'const authorize=({principal})=>principal==='+JSON.stringify(actor)+';',
    'const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:SYSTEMROOT|PATH|TEMP|TMP|WINDIR|COMSPEC|PATHEXT)$/iu.test(k)));',
    'Object.assign(env,{GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",GIT_OPTIONAL_LOCKS:"0",GIT_ALLOW_PROTOCOL:"",GIT_TERMINAL_PROMPT:"0"});',
    'const gitRunner=async(args,{cwd})=>{const {stdout,stderr}=await exec("git",["-c","core.fsmonitor=false",...args],{cwd,env,windowsHide:true,timeout:15000,maxBuffer:262144});return {stdout,stderr,execution_ok:true,exit_code:0,timed_out:false,signal:null,stdout_truncated:false,stderr_truncated:false};};',
    'const registry=createNexaProjectRegistry({...settings,authorize});',
    'installNexaProjectHostForStartup(createNexaProjectHost({registry,...settings.initialProjectStores,gitRunner,authorize}));'
  ].join("\n");
  await writeFile(preload,source,{flag:"wx"});
  const expectedSha256=createHash("sha256").update(source).digest("hex");
  for(const x of projects){
    const publisher=createPiStandingPolicyPublisher({root:x.grants,resolveWorkspace:()=>assert.fail("legacy lookup"),
      resolveProjectWorkspace:host.resolveProjectWorkspace});
    const plan={schema_version:3,project_id:x.p.project_id,repository_id:x.p.repository_id,project_revision:x.p.revision,
      scopes:x.contexts.map(({workspace_id,workspace_revision,workstream_id})=>({workspace_id,workspace_revision,workstream_id})),
      principal:actor,capabilities:["filesystem.read"],expires_at_ms:Date.now()+900000};
    const {plan_sha256}=await publisher.preview(plan);
    const issued=await publisher.issue(plan,plan_sha256);
    x.revoke=()=>publisher.revoke(issued.policy_id);
  }
  const {proof,invalidProof,publicJwk}=createTestOAuthCredentials();
  const environment=Object.fromEntries(Object.entries(process.env).filter(([k])=>
    /^(?:SYSTEMROOT|PATH|TEMP|TMP|WINDIR|COMSPEC|PATHEXT|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMW6432)$/iu.test(k)));
  Object.assign(environment,{...testOAuthEnvironment(publicJwk),MCP_TOOL_PROFILE:"chatgpt_developer",
    WRITE_DATA_ROOT:dataRoot,WRITER_WORKBENCH_TEST_JOURNAL_GROUP:randomUUID(),
    WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL:"1",WRITER_WORKBENCH_ISOLATED_TEST_CHECKPOINT:"1",
    WRITER_WORKBENCH_ISOLATED_TEST_TRANSACTION:"1"});
  assert.equal(process.env.NEXA_MANAGED_PROJECT_ROOT,undefined,"candidate must not use managed repository");
  return {projects,a,b,actor,temporary,preload,expectedSha256,proof,invalidProof,environment,randomUUID};
}

// Native HTTP listener with test-only host composition. The installed Windows
// startup policy remains unchanged and must be independently validated.
test("native HTTP listener isolates projects and reopens scoped receipts", {timeout:540000},async t=>{
  const {spawn}=await import("node:child_process");
  const {createServer}=await import("node:net");
  const {fileURLToPath,pathToFileURL}=await import("node:url");
  const {projects,a,b,actor,temporary,preload,expectedSha256,proof,invalidProof,environment,randomUUID}=await nativeProjectWireFixture(t);
  const httpUrl=new URL("../../server/src/mcp-http-server.mjs",import.meta.url).href;
  const adapterUrl=new URL("../../server/src/mcp-http-stdio-adapter.mjs",import.meta.url).href;
  const root=fileURLToPath(new URL("../..",import.meta.url));
  const wrapper=path.join(temporary,"http-adapter-fixture.mjs"),entry=path.join(temporary,"http-entry-fixture.mjs");
  // Only the fixture parent's exact adapter import is substituted. The
  // existing HTTP server, adapter, pinned spawner and MCP child are real.
  await writeFile(wrapper,[
    'export * from '+JSON.stringify(adapterUrl)+';',
    'import {createNexaProjectChildSpawner} from '+JSON.stringify(adapterUrl)+';',
    'import {spawn} from "node:child_process";',
    'let taken=false;export function takeNexaProjectChildSpawnerForHttp(){if(taken)throw Error("FIXTURE_STARTUP_ALREADY_TAKEN");taken=true;',
    'return createNexaProjectChildSpawner({modulePath:'+JSON.stringify(preload)+',expectedSha256:'+JSON.stringify(expectedSha256)+',spawnProcess:(exe,args,options)=>{',
    'const child=spawn(exe,args,options);const report=(kind,extra={})=>process.send?.({kind,pid:child.pid,...extra},()=>{});',
    'report("fixture-child-spawn");child.once("exit",(code,signal)=>report("fixture-child-exit",{code,signal}));',
    'child.once("close",(code,signal)=>report("fixture-child-close",{code,signal,connected:child.connected}));return child;}});}'
  ].join("\n"),{flag:"wx"});
  await writeFile(entry,[
    'import {registerHooks} from "node:module";',
    'const parentUrl='+JSON.stringify(httpUrl)+',wrapperUrl='+JSON.stringify(pathToFileURL(wrapper).href)+';',
    'registerHooks({resolve(specifier,context,nextResolve){if(context.parentURL===parentUrl&&specifier==="./mcp-http-stdio-adapter.mjs")return {url:wrapperUrl,shortCircuit:true};return nextResolve(specifier,context);}});',
    'process.on("message",message=>{if(message==="fixture-shutdown")process.emit("SIGTERM");});',
    'await import(parentUrl);'
  ].join("\n"),{flag:"wx"});
  const reserve=createServer();
  await new Promise((resolve,reject)=>{reserve.once("error",reject);reserve.listen(0,"127.0.0.1",resolve);});
  const port=reserve.address().port;
  await new Promise((resolve,reject)=>reserve.close(error=>error?reject(error):resolve()));
  const configFile=path.join(temporary,"http.json");
  await writeFile(configFile,JSON.stringify({host:"127.0.0.1",port}),{flag:"wx"});
  const child=spawn(process.execPath,[entry,"--config",configFile],{
    cwd:root,env:{...environment,MCP_HTTP_SESSION_IDLE_TIMEOUT_MS:"600000",MCP_HTTP_CHILD_CALL_TIMEOUT_MS:"120000"},
    windowsHide:true,stdio:["ignore","ignore","pipe","ipc"]});
  let stderr="",closed=null,spawnError=null;const events=[];
  child.stderr.on("data",chunk=>{stderr=(stderr+chunk.toString()).slice(-24000);});
  child.on("message",message=>{if(/^fixture-child-(spawn|exit|close)$/u.test(message?.kind??""))events.push(message);});
  child.once("error",error=>{spawnError=error;});
  const done=new Promise(resolve=>child.once("close",(code,signal)=>{closed={code,signal};resolve(closed);}));
  const url="http://127.0.0.1:"+port;
  async function until(check,label,timeout=30000){
    const end=Date.now()+timeout;
    while(Date.now()<end){const result=await check();if(result)return result;
      if(spawnError||closed)throw Error(label+": "+String(spawnError??JSON.stringify(closed))+"\n"+stderr);
      await new Promise(resolve=>setTimeout(resolve,100));}
    throw Error(label+"\n"+stderr);
  }
  async function rpc(session,method,params={},token=proof,notification=false){
    const message={jsonrpc:"2.0",...(notification?{}:{id:randomUUID()}),method,
      params:{...params,_meta:{workbench_http_access_token:token}}};
    const response=await fetch(url+"/mcp",{method:"POST",headers:{
      "content-type":"application/json",accept:"application/json, text/event-stream",
      ...(session?{"mcp-session-id":session.id,"mcp-protocol-version":session.version}:{})},
      body:JSON.stringify(message),signal:AbortSignal.timeout(120000)});
    const body=await response.text();let payload=null;
    if(body.trim()){try{payload=JSON.parse(body);}catch{
      for(const line of body.split(/\r?\n/u).filter(line=>line.startsWith("data:"))){
        const value=JSON.parse(line.slice(5).trim());if(value.id===message.id)payload=value;}
    }}
    return {status:response.status,headers:response.headers,payload,body};
  }
  function success(response){
    assert.equal(response.status,200,response.body);
    assert.ok(response.payload?.result,response.body);
    assert.notEqual(response.payload.result.isError,true,response.body);
    return response.payload.result;
  }
  const unpack=response=>JSON.parse(success(response).content[0].text);
  async function open(){
    const init=await rpc(null,"initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"mp-http-fixture",version:"1"}});
    const session={id:init.headers.get("mcp-session-id"),version:success(init).protocolVersion};
    assert.ok(session.id);
    const ready=await rpc(session,"notifications/initialized",{},proof,true);
    assert.ok([200,202,204].includes(ready.status),ready.body);
    return session;
  }
  async function closeSession(session){
    const response=await fetch(url+"/mcp",{method:"DELETE",headers:{"mcp-session-id":session.id,
      "mcp-protocol-version":session.version},signal:AbortSignal.timeout(15000)});
    assert.ok([200,202,204].includes(response.status),await response.text());
  }
  const intent=(context,intent_id="http-read")=>({request_kind:"autonomous_engineering",context,intent_id,
    goal:"Read through the owned loopback listener",requested_actions:[{step_id:"read",capability:"filesystem.read",input:{path:"tests/sample.txt"}}]});
  const execute=(session,value,token)=>rpc(session,"tools/call",{name:"dev_pi_execute_intent",arguments:{intent_json:JSON.stringify(value)}},token);
  const inspect=(session,context,operation_id)=>rpc(session,"tools/call",{name:"dev_pi_execution_status",arguments:{context,operation_id}});
  async function denied(job,code){
    const response=await job;assert.ok(response.payload?.error||response.payload?.result?.isError,response.body);
    if(code)assert.match(response.body,code);
  }
  let workerPid=null;
  try{
    const health=await until(async()=>{
      try{const response=await fetch(url+"/health",{signal:AbortSignal.timeout(1500)});if(!response.ok)return null;
        const facts=await response.json();return facts.pid===child.pid?facts:null;}catch{return null;}
    },"OWNED_HTTP_LISTENER_NOT_READY");
    assert.equal(health.pid,child.pid);workerPid=health.pi_durable_worker?.pid??null;
    const sessions=[await open(),await open()];
    assert.notEqual(sessions[0].id,sessions[1].id);
    const records=await Promise.all(projects.map((x,i)=>execute(sessions[i],intent(x.contexts[0])).then(unpack)));
    assert.notEqual(records[0].state.operation_id,records[1].state.operation_id);
    for(const [i,x] of projects.entries()){
      const record=records[i];assert.equal(record.state.status,"COMPLETED",JSON.stringify(record.result));
      assert.equal(record.intent.standing_authorization.principal,actor);
      assert.equal(record.receipts[0].evidence.content,x.key);
      assert.deepEqual(record.receipts[0].evidence.project_scope,x.contexts[0]);
      assert.match(record.journal_receipt.event_hash,/^[a-f0-9]{64}$/u);
    }
    await denied(execute(sessions[0],intent(a.contexts[0]),invalidProof),/INVALID_TOKEN/u);
    await denied(inspect(sessions[1],b.contexts[0],records[0].state.operation_id));
    await denied(execute(sessions[0],intent({...a.contexts[0],repository_id:b.contexts[0].repository_id},"wrong-repository")));
    await closeSession(sessions[0]);
    const retired=await rpc(sessions[0],"ping");assert.equal(retired.status,404,retired.body);
    const fresh=await open();assert.notEqual(fresh.id,sessions[0].id);
    const replay=unpack(await inspect(fresh,a.contexts[0],records[0].state.operation_id));
    assert.equal(replay.projection_hash,records[0].projection_hash);
    await a.revoke();await denied(execute(fresh,intent(a.contexts[0],"revoked-read")));
    const unaffected=unpack(await inspect(sessions[1],b.contexts[0],records[1].state.operation_id));
    assert.equal(unaffected.projection_hash,records[1].projection_hash);
    await closeSession(fresh);await closeSession(sessions[1]);
    await until(()=>events.filter(x=>x.kind==="fixture-child-close").length===3,"HTTP_CHILD_CLOSE_TIMEOUT");
    const spawned=events.filter(x=>x.kind==="fixture-child-spawn");assert.equal(spawned.length,3);
    for(const {pid} of spawned){
      const exit=events.find(x=>x.kind==="fixture-child-exit"&&x.pid===pid);
      const close=events.find(x=>x.kind==="fixture-child-close"&&x.pid===pid);
      assert.ok(exit&&close);assert.equal(close.code,exit.code);assert.equal(close.signal,exit.signal);
      assert.equal(close.connected,false);
    }
  }finally{
    if(child.connected&&!closed)child.send("fixture-shutdown",()=>{});
    let timer;
    try{await Promise.race([done,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("HTTP_PARENT_CLOSE_TIMEOUT\n"+stderr)),20000);})]);}
    catch(error){if(!closed)child.kill();throw error;}finally{clearTimeout(timer);}
    assert.equal(closed.code,0,stderr);
  }
  const after=await fetch(url+"/health",{signal:AbortSignal.timeout(2000)}).then(()=>true,()=>false);
  assert.equal(after,false,"fixture HTTP port must be released");
  if(workerPid){
    const deadline=Date.now()+15000;let live=true;
    while(Date.now()<deadline){try{process.kill(workerPid,0);}catch(error){if(error.code==="ESRCH"){live=false;break;}throw error;}
      await new Promise(resolve=>setTimeout(resolve,100));}
    assert.equal(live,false,"fixture worker must drain");
  }
  console.log(JSON.stringify({kind:"NATIVE_LOOPBACK_HTTP_PROJECT_ACCEPTANCE",protected_installer_exercised:false,projects:2,
    child_generations:events.filter(x=>x.kind==="fixture-child-close").length,parent_closed:true,port_released:true}));
});

test("native IPC project startup preserves scoped receipts across child restart", {timeout:540000},async t=>{
  const {spawn}=await import("node:child_process");
  const {createStdioSession,createNexaProjectChildSpawner}=await import("../../server/src/mcp-http-stdio-adapter.mjs");
  const {projects,a,b,actor,preload,expectedSha256,proof,invalidProof,environment,randomUUID}=await nativeProjectWireFixture(t);
  const children=[];
  const launch=createNexaProjectChildSpawner({modulePath:preload,expectedSha256,spawnProcess:(exe,args,options)=>{
    const child=spawn(exe,args,{...options,env:{...environment,MCP_REQUEST_TRACING:"1"}});
    const record={child,exit:null,close:null,disconnected:false,stderr:"",stdoutBytes:0,ipcMessages:0};
    record.closed=new Promise(resolve=>child.once("close",(code,signal)=>{record.close={code,signal};resolve();}));
    child.once("exit",(code,signal)=>{record.exit={code,signal};});
    child.once("disconnect",()=>{record.disconnected=true;});
    child.stderr.on("data",chunk=>{record.stderr=(record.stderr+chunk.toString()).slice(-16000);});
    child.stdout.on("data",chunk=>{record.stdoutBytes+=chunk.length;});
    child.on("message",()=>{record.ipcMessages++;});
    children.push(record);
    return child;
  }});
  const session=createStdioSession({spawnProcess:launch,readonlyRetryMaxAttempts:0,
    callTimeoutMs:90000,longToolCallTimeoutMs:120000});
  const request=(method,params={},token=proof)=>new Promise((resolve,reject)=>session.call(
    {jsonrpc:"2.0",id:randomUUID(),method,params:{...params,_meta:{workbench_http_access_token:token}}},
    (error,response)=>error?reject(error):resolve(response)));
  const unpack=response=>{
    assert.equal(response.error,undefined,JSON.stringify(response.error));
    assert.notEqual(response.result?.isError,true,JSON.stringify(response.result));
    return JSON.parse(response.result.content[0].text);
  };
  const denied=async(job,code)=>{
    const result=await job;
    assert.ok(result.error||result.result?.isError,JSON.stringify(result));
    if(code)assert.match(JSON.stringify(result),code);
  };
  const intent=context=>({request_kind:"autonomous_engineering",context,intent_id:"ipc-read",
    goal:"Read the disposable project fixture",requested_actions:[
      {step_id:"read",capability:"filesystem.read",input:{path:"tests/sample.txt"}}]});
  const execute=(value,token)=>request("tools/call",{name:"dev_pi_execute_intent",arguments:{intent_json:JSON.stringify(value)}},token);
  const inspect=(context,operation_id)=>request("tools/call",{name:"dev_pi_execution_status",arguments:{context,operation_id}});
  async function waitClosed(record){
    let timer;
    try{
      await Promise.race([record.closed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(
        Error("OWNED_CHILD_CLOSE_TIMEOUT: "+JSON.stringify({pid:record.child.pid,exit:record.exit,connected:record.child.connected,stderr:record.stderr}))),15000);})]);
    }finally{clearTimeout(timer);}
    assert.ok(record.exit,"exit not observed");
    assert.deepEqual(record.close,record.exit);
    assert.equal(record.child.connected,false);
    assert.equal(record.disconnected,true);
    assert.ok(record.stdoutBytes>0);
    assert.ok(record.ipcMessages>0);
  }
  try{
    const init=await request("initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"mp-ipc-fixture",version:"1"}});
    assert.ok(init.result,JSON.stringify(init));
    session.send({jsonrpc:"2.0",method:"notifications/initialized",params:{_meta:{workbench_http_access_token:proof}}});
    const records=await Promise.all(projects.map(x=>execute(intent(x.contexts[0])).then(unpack)));
    assert.notEqual(records[0].state.operation_id,records[1].state.operation_id);
    for(const [i,x] of projects.entries()){
      const record=records[i];
      assert.equal(record.state.status,"COMPLETED",JSON.stringify(record.result));
      assert.equal(record.intent.standing_authorization.principal,actor);
      assert.equal(record.receipts[0].evidence.content,x.key);
      assert.deepEqual(record.receipts[0].evidence.project_scope,x.contexts[0]);
      assert.match(record.journal_receipt.event_hash,/^[a-f0-9]{64}$/u);
    }
    await denied(execute(intent(a.contexts[0]),invalidProof),/INVALID_TOKEN/u);
    await denied(execute({...intent({...a.contexts[0],repository_id:b.contexts[0].repository_id}),intent_id:"wrong-repository"}));
    await denied(inspect(b.contexts[0],records[0].state.operation_id));
    const old=children[0];
    const restart=await session.restart();
    assert.equal(restart.generation,2);
    assert.equal(children.length,2);
    await waitClosed(old);
    for(const [i,x] of projects.entries()){
      const status=unpack(await inspect(x.contexts[0],records[i].state.operation_id));
      assert.equal(status.projection_hash,records[i].projection_hash);
    }
    await a.revoke();
    await denied(execute({...intent(a.contexts[0]),intent_id:"revoked-read"}));
    const remaining=unpack(await inspect(b.contexts[0],records[1].state.operation_id));
    assert.equal(remaining.projection_hash,records[1].projection_hash);
  }finally{
    session.close();
    await Promise.all(children.map(waitClosed));
  }
});



const fixedSuite="mcp_multi_project_core";
async function stagedVerification(t){
  const {createHash}=await import("node:crypto");
  const {multiProjectVerificationPlan}=await import("../../server/src/nexa-multi-project-verification.mjs");
  const sha=data=>createHash("sha256").update(data).digest("hex");
  const root=await realpath(await mkdtemp(path.join(tmpdir(),"verify-")));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const binding={workspace_type:"isolated_worktree",healthy:true,lifecycle_state:"active",workstream_state:"active",
    workspace_id:"dev_workspace_"+"a".repeat(24),root,mutation_allowed:true,profile:fixedSuite,current_head:"d".repeat(40)};
  const plan=multiProjectVerificationPlan(fixedSuite,binding);
  const bytes=Buffer.from("// disposable fixed input\n");
  const files=plan.sandbox_paths.map(file=>({path:file,sha256:sha(bytes),bytes:bytes.length}));
  for(const file of files){
    await mkdir(path.dirname(path.join(root,file.path)),{recursive:true});
    await writeFile(path.join(root,file.path),bytes);
  }
  const manifest={input_manifest_sha256:sha(JSON.stringify(files)),input_file_count:files.length};
  const receipt={...manifest,isolation_mode:"appcontainer",execution_mode:"fixed_node",toolchain:"node",
    runner_mode:plan.runner_mode,workspace_writes:false,job_terminated:true,artifacts:[],execution_ok:true,ok:true,exit_code:0,
    timed_out:false,stdout:"",stderr:"",stdout_truncated:false,stderr_truncated:false,duration_ms:10};
  return {root,binding,manifest,receipt,files,bytes};
}

test("fixed project verification rechecks grants, exact inputs and complete runner evidence",async t=>{
  const {createProjectFixedVerifier}=await import("../../server/src/nexa-project-host.mjs");
  const {root,binding,manifest,receipt,files}=await stagedVerification(t);
  const run=async({patch,revoked,changed,cleanupError}={})=>{
    let runs=0,cleanups=0,admissions=0,active=true;
    const verifier=createProjectFixedVerifier({multiProjectRelease:{enabled:true},prepare:async options=>{
      assert.equal(options.fixedMultiProjectCore,true);
      assert.equal(options.cwd,root);
      assert.deepEqual(options.sandbox_paths,files.map(f=>f.path));
      active=!revoked;
      return {manifest,async run(){
        runs++;
        if(changed)await writeFile(path.join(root,files[0].path),"changed");
        return {...receipt,...patch};
      },async cleanup(){cleanups++;if(cleanupError)throw Error("cleanup");}};
    }});
    try{return await verifier.run(binding,fixedSuite,async()=>active,async launch=>{
      admissions++;
      return launch();
    });}
    finally{
      assert.equal(runs,revoked?0:1);assert.equal(cleanups,1);
      assert.equal(admissions,revoked?0:1);
    }
  };
  assert.equal((await run()).passed,true);
  assert.equal((await run({patch:{exit_code:1,ok:false}})).passed,false);
  await assert.rejects(run({revoked:true}),/PERMISSION_DENIED/);
  for(const patch of [{stdout_truncated:true},{stderr_truncated:true}]){
    const rejected=await run({patch});
    assert.equal(rejected.passed,false);
    assert.equal(rejected.job_terminated,true);
    assert.equal(rejected.cleanup_pending,false);
    assert.equal(rejected[Object.keys(patch)[0]],true);
  }
  for(const patch of [{job_terminated:false},{stdout_truncated:undefined},{stderr_truncated:undefined},
    {duration_ms:null},{input_file_count:63},{timed_out:undefined},{cleanup_pending:true},{signal:"SIGTERM"}])
    await assert.rejects(run({patch}));
  await assert.rejects(run({cleanupError:true}),/cleanup/);
  const drift=await run({changed:true});
  assert.equal(drift.passed,false);
  assert.equal(drift.post_input_verified,false);
  let admitted=0;
  const blocked=createProjectFixedVerifier({multiProjectRelease:{enabled:true},prepare:async()=>{throw Error("blocked");}});
  const attempt=()=>blocked.run(binding,fixedSuite,async()=>true,()=>{admitted++;});
  await assert.rejects(attempt(),/blocked/);
  await rm(path.join(root,files[0].path));
  await assert.rejects(attempt(),e=>e.message!=="blocked");
  assert.equal(admitted,0);
});

test("fixed project verification persists scoped child proof and never replays on restart",{timeout:600000},async t=>{
  const {createNexaProjectHost,createProjectFixedVerifier}=await import("../../server/src/nexa-project-host.mjs");
  const {projects,...config}=await fixture(t,undefined,fixedSuite);
  const a=projects[0],context=a.contexts[0],root=path.join(a.trees,context.workspace_id);
  const {manifest,receipt,files,bytes}=await stagedVerification(t);
  for(const f of files){
    await mkdir(path.dirname(path.join(root,f.path)),{recursive:true});
    await writeFile(path.join(root,f.path),bytes);
  }
  let runs=0,cleanup=0;
  const verification=createProjectFixedVerifier({multiProjectRelease:{enabled:true},prepare:async plan=>{
    assert.equal(plan.cwd,root);
    return {manifest,async run(){runs++;return receipt;},async cleanup(){cleanup++;}};
  }});
  const make=()=>createNexaProjectHost({...config,verification,authorizeVerificationClose:()=>assert.fail('unexpected close')});
  const host=make();
  const publisher=createPiStandingPolicyPublisher({root:a.grants,resolveWorkspace:()=>assert.fail("legacy lookup"),
    resolveProjectWorkspace:host.resolveProjectWorkspace});
  const {project_id,repository_id,project_revision,...workspace}=context;
  const plan={schema_version:3,principal,project_id,repository_id,project_revision,scopes:[workspace],
    capabilities:["verification.focused"],expires_at_ms:Date.now()+1800000};
  const preview=await publisher.preview(plan);
  await publisher.issue(plan,preview.plan_sha256);
  const intent={request_kind:"autonomous_engineering",context,intent_id:"fixed-verification",
    goal:"Verify scoped release fixture",requested_actions:[
      {step_id:"verify",capability:"verification.focused",input:{suite:fixedSuite}}]};
  await assert.rejects(createNexaProjectHost(config).execute(intent,authentication),{code:"PROJECT_DISPATCH_NOT_READY"});
  const wrong=structuredClone(intent);
  wrong.requested_actions[0].input.suite="mcp_multi_project_git";
  await assert.rejects(host.execute(wrong,authentication),{code:"PERMISSION_DENIED"});
  assert.equal(runs,0);
  const result=await host.execute(intent,authentication);
  assert.equal(result.state.status,"COMPLETED",JSON.stringify(result.result));
  const proof=result.receipts[0].evidence.original_result;
  assert.equal(proof.suite,fixedSuite);
  assert.equal(proof.verification_manifest_gate_result,"passed");
  for(const field of ["verification_manifest_sha256","workspace_snapshot_id","test_terminal_event_hash"])
    assert.match(proof[field],/^[a-f0-9]{64}$/u);
  const cold=await make().execute(intent,authentication);
  assert.deepEqual(cold.receipts[0],result.receipts[0]);
  assert.equal(runs,1);
  assert.equal(cleanup,1);
});

test("fixed project verification revoked while preparing leaves no open physical effects",{timeout:600000},async t=>{
  const {createNexaProjectHost,createProjectFixedVerifier}=await import("../../server/src/nexa-project-host.mjs");
  const {projects,...config}=await fixture(t,undefined,fixedSuite);
  const a=projects[0],context=a.contexts[0],root=path.join(a.trees,context.workspace_id);
  const {manifest,receipt,files,bytes}=await stagedVerification(t);
  for(const f of files){
    await mkdir(path.dirname(path.join(root,f.path)),{recursive:true});
    await writeFile(path.join(root,f.path),bytes);
  }
  let runs=0,cleanup=0;
  const verification=createProjectFixedVerifier({multiProjectRelease:{enabled:true},prepare:async plan=>{
    assert.equal(plan.cwd,root);
    await publisher.revoke(grant.policy_id);
    return {manifest,async run(){runs++;return receipt;},async cleanup(){cleanup++;}};
  }});
  const make=()=>createNexaProjectHost({...config,verification,authorizeVerificationClose:()=>assert.fail('unexpected close')});
  const host=make();
  const publisher=createPiStandingPolicyPublisher({root:a.grants,resolveWorkspace:()=>assert.fail("legacy lookup"),
    resolveProjectWorkspace:host.resolveProjectWorkspace});
  const {project_id,repository_id,project_revision,...workspace}=context;
  const plan={schema_version:3,principal,project_id,repository_id,project_revision,scopes:[workspace],
    capabilities:["verification.focused"],expires_at_ms:Date.now()+1800000};
  const preview=await publisher.preview(plan);
  const grant=await publisher.issue(plan,preview.plan_sha256);
  const intent={request_kind:"autonomous_engineering",context,intent_id:"fixed-verification",
    goal:"Verify scoped release fixture",requested_actions:[
      {step_id:"verify",capability:"verification.focused",input:{suite:fixedSuite}}]};
  const incomplete=createNexaProjectHost({...config,verification});
  await assert.rejects(incomplete.execute(intent,authentication),{code:"PROJECT_DISPATCH_NOT_READY"});
  assert.equal(cleanup,0);
  const run=host.execute(intent,authentication);
  await run.then(record=>assert.notEqual(record.state.status,"COMPLETED"),
    error=>assert.match(error.code??error.message,/PERMISSION_DENIED|PROJECT_JOURNAL_AUTHORIZATION_REQUIRED/));
  assert.equal(runs,0);
  assert.equal(cleanup,1);
  const {createDevOperationJournalService}=await import("../../server/src/mcp-development-journal-tools.mjs");
  const journal=createDevOperationJournalService({storageRoot:path.join(a.state,"journal"),
    resolutionEvidenceRoot:root,backgroundRecovery:false});
  const verified=await journal.verify();
  assert.ok(verified.events.length>0);
  assert.ok(verified.events.every(e=>e.operation_type==="pi_execution_projection"));
  assert.deepEqual(verified.active_operations,[]);
  assert.equal((await make().resolveProjectWorkspace({principal,context:a.contexts[1]})).healthy,true);
});

for(const point of ["with lost lock","before dispatch","single denial","before launch","during execution","before completion","at parent completion","with changed snapshot"]){
test("fixed project verification closes only original evidence "+point,{timeout:600000},async t=>{
  const {createNexaProjectHost,createProjectFixedVerifier}=await import("../../server/src/nexa-project-host.mjs");
  const {projects,...config}=await fixture(t,undefined,fixedSuite);
  const a=projects[0],context=a.contexts[0],root=path.join(a.trees,context.workspace_id);
  const {manifest,receipt,files,bytes}=await stagedVerification(t);
  for(const f of files){
    await mkdir(path.dirname(path.join(root,f.path)),{recursive:true});
    await writeFile(path.join(root,f.path),bytes);
  }
  let runs=0,cleanup=0;
  const verification=createProjectFixedVerifier({multiProjectRelease:{enabled:true},prepare:async plan=>{
    assert.equal(plan.cwd,root);
    return {manifest,async run(){
      runs++;
      if(point==="during execution"){
        await publisher.revoke(grant.policy_id);
        await writeFile(path.join(root,files[0].path),"changed after revocation");
      }
      if(point==="with changed snapshot")await writeFile(path.join(root,"tests/sample.txt"),"external");
      return receipt;
    },async cleanup(){cleanup++;}};
  }});
  const closes=[];
  let revoked=false,childOpen=false;
  const make=()=>createNexaProjectHost({...config,verification,authorize:async request=>{
    const {phase,action}=request;
    if(action?.operation_type==="test_evidence"&&action.stage==="operation_started")childOpen=true;
    if(point==="single denial"&&phase==="journal"&&action==="dispatch"&&!revoked){
      revoked=true;
      return false;
    }
    if(point==="with lost lock"&&phase==="journal"&&action?.operation_type==="test_evidence"
      &&action.stage==="operation_completed"){
      const lock=path.join(a.state,"transactions","file-write.lock");
      await readFile(lock);
      await writeFile(lock,"foreign owner");
      revoked=true;
    }
    if(!revoked&&phase==="journal"&&((point==="before dispatch"&&action==="dispatch")
      ||(point==="before launch"&&childOpen&&action==="verification.focused")
      ||(point==="before completion"&&action==="complete")
      ||(point==="at parent completion"&&action?.operation_type==="mcp_mutation"&&action.stage==="operation_completed"))){
      await publisher.revoke(grant.policy_id);
      revoked=true;
    }
    return config.authorize(request);
  },authorizeVerificationClose:async evidence=>{
    assert.deepEqual(evidence.context,context);
    assert.equal(evidence.principal,principal);
    assert.equal(evidence.suite,fixedSuite);
    assert.equal(evidence.reason,"GRANT_LOST");
    closes.push(evidence);
    return true;
  }});
  const host=make();
  const publisher=createPiStandingPolicyPublisher({root:a.grants,resolveWorkspace:()=>assert.fail("legacy lookup"),
    resolveProjectWorkspace:host.resolveProjectWorkspace});
  const {project_id,repository_id,project_revision,...workspace}=context;
  const plan={schema_version:3,principal,project_id,repository_id,project_revision,scopes:[workspace],
    capabilities:["verification.focused"],expires_at_ms:Date.now()+1800000};
  const preview=await publisher.preview(plan);
  const grant=await publisher.issue(plan,preview.plan_sha256);
  const intent={request_kind:"autonomous_engineering",context,intent_id:"fixed-verification",
    goal:"Verify scoped release fixture",requested_actions:[
      {step_id:"verify",capability:"verification.focused",input:{suite:fixedSuite}}]};
  const run=host.execute(intent,authentication);
  await run.then(record=>assert.notEqual(record.state.status,"COMPLETED"),
    error=>assert.match(error.code??error.message,/PERMISSION_DENIED|PROJECT_JOURNAL_AUTHORIZATION_REQUIRED/));
  assert.equal(runs,["before launch","before dispatch","single denial"].includes(point)?0:1);
  assert.equal(cleanup,1);
  const {createDevOperationJournalService}=await import("../../server/src/mcp-development-journal-tools.mjs");
  const journal=createDevOperationJournalService({storageRoot:path.join(a.state,"journal"),
    resolutionEvidenceRoot:root,backgroundRecovery:false});
  const verified=await journal.verify();
  assert.ok(verified.events.length>0);
  const effects=verified.events.filter(e=>e.operation_type!=="pi_execution_projection");
  if(point==="with lost lock"){
    assert.equal(revoked,true);
    assert.equal(effects.filter(e=>e.stage==="operation_started").length,2);
    assert.ok(!effects.some(e=>e.stage==="operation_completed"&&e.result?.passed!==false));
    assert.equal(closes.length,0);
    return;
  }
  if(point==="before dispatch"||point==="single denial"){
    assert.equal(revoked,true);
    assert.equal(effects.length,2);
    const [parent,done]=effects;
    assert.equal(done.operation_id,parent.operation_id);
    assert.equal(done.stage,"operation_failed");
    assert.equal(done.result.launch_prevented,true);
    assert.equal(done.result.verification_aborted,"GRANT_LOST");
    assert.equal(done.result.cleanup_pending,false);
    assert.equal(closes.length,1);
    assert.equal(closes[0].child_operation_id,undefined);
    assert.deepEqual(verified.active_operations,[]);
    assert.deepEqual(verified.dangling_operations,[]);
    const cold=await journal.getOperation({operation_id:parent.operation_id});
    assert.equal(cold.automatic_replay_allowed,false);
    assert.equal(cold.reconciliation_state,"no_effect");
    assert.equal(cold.original_result.verification_aborted,"GRANT_LOST");
    assert.equal(cold.original_result.input_manifest_sha256,manifest.input_manifest_sha256);
    assert.equal(cold.original_result.parent_terminal_hash,done.event_hash);
    assert.equal(cold.original_result.test_operation_id,undefined);
    return;
  }
  assert.equal(effects.length,4);
  const [parent,child,terminal,done]=effects;
  assert.equal(child.parent_operation_id,parent.operation_id);
  assert.equal(terminal.operation_id,child.operation_id);
  assert.equal(done.operation_id,parent.operation_id);
  if(point==="at parent completion"){
    assert.equal(terminal.result.passed,true);
    assert.equal(done.result.verification_aborted,"GRANT_LOST");
    assert.equal(done.result.passed,false);
    assert.equal(closes.length,1);
  }else{
    assert.equal(terminal.result.passed,false);
    if(point==="with changed snapshot"){
      assert.equal(terminal.result.post_snapshot_verified,false);
      assert.equal(terminal.result.verification_manifest_gate_result,"failed");
      assert.equal(closes.length,0);
    }else{
      assert.equal(terminal.result.verification_aborted,"GRANT_LOST");
      assert.ok(closes.length>=2);
    }
  }
  assert.equal(terminal.result.cleanup_pending,false);
  if(point==="before launch"){
    assert.equal(terminal.result.launch_prevented,true);
    assert.equal(terminal.result.job_terminated,undefined);
  }else assert.equal(terminal.result.job_terminated,true);
  if(point!=="with changed snapshot"){
    assert.equal(done.result.verification_aborted,"GRANT_LOST");
    assert.equal(done.result.child_terminal_hash,terminal.event_hash);
    const cold=await journal.getOperation({operation_id:parent.operation_id});
    assert.equal(cold.automatic_replay_allowed,false);
    assert.equal(cold.original_result.passed,false);
    assert.equal(cold.original_result.test_operation_id,child.operation_id);
    assert.equal(cold.original_result.test_terminal_event_hash,terminal.event_hash);
    assert.equal(cold.original_result.verification_aborted,"GRANT_LOST");
    assert.equal(cold.original_result.launch_prevented,point==="before launch");
  }
  assert.ok(closes.every(c=>c.child_operation_id===child.operation_id&&c.parent_operation_id===parent.operation_id));
  assert.equal(verified.ambiguous_terminal_count,0);
  assert.deepEqual(verified.dangling_operations,[]);
  assert.deepEqual(verified.active_operations,[]);
  assert.equal((await make().resolveProjectWorkspace({principal,context:a.contexts[1]})).healthy,true);
});
}

test("multiple physical worktrees use separate policy, execution and receipt stores", {timeout:900000},async t=>{
  const {createNexaProjectHost}=await import("../../server/src/nexa-project-host.mjs");
  const {projects,...config}=await fixture(t);
  const [a,b]=projects;
  const make=()=>createNexaProjectHost(config),host=make();
  for(const x of projects){
    const publisher=createPiStandingPolicyPublisher({root:x.grants,resolveWorkspace:()=>assert.fail("legacy lookup"),
      resolveProjectWorkspace:host.resolveProjectWorkspace});
    const plan={schema_version:3,project_id:x.p.project_id,repository_id:x.p.repository_id,project_revision:x.p.revision,
      scopes:x.contexts.map(({workspace_id,workspace_revision,workstream_id})=>({workspace_id,workspace_revision,workstream_id})),
      principal,capabilities:["filesystem.read","filesystem.write","filesystem.list","git.status"],expires_at_ms:Date.now()+1800000};
    const {plan_sha256}=await publisher.preview(plan);
    const issued=await publisher.issue(plan,plan_sha256);
    x.revoke=()=>publisher.revoke(issued.policy_id);
  }
  const intent=(context,key)=>({request_kind:"autonomous_engineering",context,intent_id:"parallel-fixture",
    goal:"Isolated project read and write",requested_actions:[
      {step_id:"read",capability:"filesystem.read",input:{path:"tests/sample.txt"}},
      {step_id:"write",capability:"filesystem.write",input:{path:"tests/result.txt",content:key},depends_on:["read"]},
      {step_id:"status",capability:"git.status",input:{},depends_on:["write"]}]});
  const run=(x,execution=host)=>execution.execute(intent(x.contexts[0],x.key),authentication);
  const records=await Promise.all(projects.map(x=>run(x)));
  assert.notEqual(records[0].state.operation_id,records[1].state.operation_id);
  for(const [i,x] of projects.entries()){
    const r=records[i],context=x.contexts[0];
    assert.equal(r.state.status,"COMPLETED",JSON.stringify(r.result));
    assert.equal(r.intent.standing_authorization.principal,principal);
    assert.ok(r.journal_receipt.event_id);
    assert.match(r.journal_receipt.event_hash,/^[a-f0-9]{64}$/u);
    const status=r.receipts[2].evidence;
    assert.deepEqual(status.workspace_context,context);
    assert.deepEqual(status.entries,[{path:"tests/result.txt",status:"??",original_path:null}]);
    assert.equal(status.clean,false);
    assert.equal(r.receipts[0].evidence.content,x.key);
    assert.deepEqual(r.receipts[0].evidence.project_scope,context);
    assert.equal(await readFile(path.join(x.trees,context.workspace_id,"tests/result.txt"),"utf8"),x.key);
    assert.equal((await make().inspect({context,operation_id:r.state.operation_id},authentication)).projection_hash,r.projection_hash);
  }
  const second=a.contexts[1];
  await assert.rejects(readFile(path.join(a.trees,second.workspace_id,"tests/result.txt")),{code:"ENOENT"});
  const next=intent(second,"second");next.intent_id="same-project-other-worktree";
  next.requested_actions[2].input.includeUntracked=false;
  const secondRecord=await host.execute(next,authentication);
  assert.equal(secondRecord.state.status,"COMPLETED",JSON.stringify(secondRecord.result));
  assert.equal(secondRecord.receipts[2].evidence.clean,true);
  assert.equal(await readFile(path.join(a.trees,second.workspace_id,"tests/result.txt"),"utf8"),"second");
  await assert.rejects(host.inspect({context:b.contexts[0],operation_id:records[0].state.operation_id},authentication));
  // The scoped Pi contract is narrower than the legacy tool defaults.
  const folder=path.join(a.trees,second.workspace_id,"tests");
  await writeFile(path.join(folder,"large.txt"),"x".repeat(8193));
  for(let i=0;i<50;i++)await writeFile(path.join(folder,"entry"+i+".txt"),"x");
  const limits=await host.execute({...intent(second,"unused"),intent_id:"check-pi-limits",requested_actions:[
    {step_id:"list",capability:"filesystem.list",input:{path:"tests"}},
    {step_id:"large",capability:"filesystem.read",input:{path:"tests/large.txt"},depends_on:["list"]}]},authentication);
  assert.equal(limits.receipts[0].evidence.returned_entries,50);
  assert.equal(limits.receipts[0].evidence.truncated,true);
  assert.notEqual(limits.state.status,"COMPLETED");
  assert.equal(JSON.stringify(limits).includes("x".repeat(8193)),false);
  await a.revoke();
  await assert.rejects(run(a),{code:"PERMISSION_DENIED"});
  const before=await readFile(path.join(b.state,"journal","head.json"));
  await writeFile(path.join(a.state,"journal","head.json"),"corrupt");
  await assert.rejects(run(a));
  assert.equal((await run(b,make())).projection_hash,records[1].projection_hash);
  assert.deepEqual(await readFile(path.join(b.state,"journal","head.json")),before);
});

// Native-only exercise of two fixed test profiles. The child source is constant
// fixture data, never repository content selected by an external caller.
test("registered Node and Python fixtures isolate cancellation, crash, temp and Git conflict", {timeout:240000},async t=>{
  const {projects,registry,stateRoot,worktreeRoot,gitRunner}=await fixture(t);
  const ownership=registry.createWorkspaceOwnershipLookup(createProjectOwnershipSnapshotReader({stateRoot,worktreeRoot}));
  const [a,b]=projects;
  async function select(x,index=0){
    const c=x.contexts[index];
    const p=await registry.resolve({principal,project_id:c.project_id,repository_id:c.repository_id,
      expected_project_revision:c.project_revision});
    const owner=await ownership.lookupWorkspace(c.workspace_id);
    assert.equal(owner.project_id,p.project_id);
    assert.equal(owner.repository_id,p.repository_id);
    assert.equal(owner.revision,c.workspace_revision);
    assert.equal(owner.workstream_id,c.workstream_id);
    return {cwd:owner.root,profile:p.profile,repository:p.root};
  }
  const [left,right,other]=await Promise.all([select(a),select(b),select(a,1)]);
  assert.equal(left.profile,"node");
  assert.equal(right.profile,"python-unittest");
  const nodeSource=[
    'import test from "node:test";',
    'import {readFileSync,writeFileSync} from "node:fs";',
    'import {tmpdir} from "node:os";',
    'import path from "node:path";',
    'import assert from "node:assert/strict";',
    'test("alpha",async()=>{',
    '  assert.equal(readFileSync("tests/sample.txt","utf8"),"alpha");',
    '  assert.equal(process.env.PYTHONPATH,undefined);',
    '  writeFileSync(path.join(tmpdir(),"report"),"node",{flag:"wx"});',
    '  if(process.env.FIXTURE_CASE==="crash")process.exit(17);',
    '  if(process.env.FIXTURE_CASE==="wait"){console.log("fixture-ready");await new Promise(r=>setTimeout(r,30000));}',
    '});'
  ].join("\n");
  const pySource=[
    "import os, pathlib, tempfile, unittest, time",
    "class Bravo(unittest.TestCase):",
    "    def test_isolation(self):",
    "        self.assertEqual(pathlib.Path('tests/sample.txt').read_text(), 'bravo')",
    "        self.assertNotIn('NODE_OPTIONS', os.environ)",
    "        with (pathlib.Path(tempfile.gettempdir()) / 'report').open('x') as f:",
    "            f.write('python')",
    "        time.sleep(0.6)",
    "if __name__ == '__main__': unittest.main()"
  ].join("\n");
  for(const [target,name,source] of [[left,"check.mjs",nodeSource],[right,"check.py",pySource]]){
    await writeFile(path.join(target.cwd,"tests",name),source,{flag:"wx"});
  }
  async function launch(target,mode){
    const dir=await mkdtemp(path.join(path.dirname(stateRoot),"job-"));
    const env={TEMP:dir,TMP:dir,TMPDIR:dir,FIXTURE_CASE:mode};
    for(const k of ["SystemRoot","WINDIR","PATH"])if(process.env[k])env[k]=process.env[k];
    const options={cwd:target.cwd,env,windowsHide:true,timeout:45000,maxBuffer:65536};
    let job;
    if(target.profile==="node"){
      const controller=new AbortController();
      job=exec(process.execPath,["--test","--test-isolation=none","tests/check.mjs"],{...options,signal:controller.signal});
      if(mode==="wait"){
        let output="";
        job.child.stdout.on("data",chunk=>{
          output+=chunk;
          if(output.includes("fixture-ready"))controller.abort();
        });
      }
    }else if(target.profile==="python-unittest"&&mode==="run"){
      job=exec(process.platform==="win32"?"python.exe":"python3",["-I","-B","tests/check.py"],options);
    }else assert.fail("unregistered test profile");
    const closed=new Promise(resolve=>job.child.once("close",(code,signal)=>resolve({code,signal})));
    const result=await job.then(value=>({value}),error=>({error}));
    const exit=await closed;
    const report=await readFile(path.join(dir,"report"),"utf8");
    return {...result,exit,report,dir};
  }
  for(const mode of ["wait","crash","run"]){
    const [alpha,bravo]=await Promise.all([launch(left,mode),launch(right,"run")]);
    assert.notEqual(alpha.dir,bravo.dir);
    assert.equal(alpha.report,"node");
    assert.equal(bravo.report,"python");
    assert.ifError(bravo.error);
    assert.deepEqual(bravo.exit,{code:0,signal:null});
    assert.match(bravo.value.stderr,/Ran 1 test/u);
    if(mode==="wait"){
      assert.equal(alpha.error?.code,"ABORT_ERR");
      assert.ok(alpha.exit.signal||alpha.exit.code!==0);
    }else if(mode==="crash")assert.equal(alpha.exit.code,17);
    else {assert.ifError(alpha.error);assert.deepEqual(alpha.exit,{code:0,signal:null});}
  }

  // Exercise Git's actual conflict classification without merging, resetting
  // or checking out another branch in either disposable workspace.
  const git=async(cwd,...args)=>(await gitRunner(args,{cwd})).stdout.trim();
  const head=cwd=>git(cwd,"rev-parse","HEAD");
  const before=await Promise.all([head(left.repository),head(right.cwd),git(right.cwd,"status","--porcelain")]);
  for(const [target,value] of [[left,"left"],[other,"right"]]){
    await writeFile(path.join(target.cwd,"tests/sample.txt"),value);
    await git(target.cwd,"-c","user.name=Fixture","-c","user.email=test@example.invalid",
      "commit","--no-gpg-sign","-m","conflict","--","tests/sample.txt");
  }
  const revisions=await Promise.all([head(left.cwd),head(other.cwd)]);
  await assert.rejects(git(left.repository,"merge-tree","--write-tree",...revisions),
    error=>error.code===1&&!error.killed&&error.signal===null&&/CONFLICT.*tests\/sample\.txt/u.test(error.stdout));
  assert.deepEqual(await Promise.all([head(left.cwd),head(other.cwd)]),revisions);
  assert.deepEqual(await Promise.all([head(left.repository),head(right.cwd),git(right.cwd,"status","--porcelain")]),before);
});

test("initial project stores reject overlaps and keep an existing workspace available after a failed admission",async t=>{
  await fixture(t,async(config,gitRunner)=>{
    const {stateRoot,worktreeRoot,policyRoot}=config.initialProjectStores;
    assert.throws(()=>createNexaProjectRegistry({...config,initialProjectStores:{
      stateRoot,worktreeRoot,policyRoot:config.catalog.bravo.root}}),{code:"STATE_REPOSITORY_OVERLAP"});
    const registry=createNexaProjectRegistry(config);
    await registry.initialize({principal});
    const first={principal,catalog_key:"alpha",expected_revision:0};
    await assert.rejects(registry.register(first),{code:"PROJECT_PROVISIONING_REQUIRED"});
    const a=await registry.registerAndActivate(first);
    const allocation=registry.createWorkspaceOwnershipLookup({
      ...createProjectOwnershipSnapshotReader({stateRoot,worktreeRoot}),authorizeAllocation:config.authorize,
      ...createProjectWorkspaceAllocationPublisher({stateRoot,worktreeRoot,gitRunner})});
    const workspace_id="dev_workspace_"+"d".repeat(24);
    await allocation.allocateWorkspace({principal,project_id:a.project_id,repository_id:a.repository_id,
      project_revision:a.revision,workspace_id,workstream_id:"dev_workstream_20261213-000001_"+"d".repeat(12)});
    const next={principal,catalog_key:"bravo",expected_revision:a.registry_revision};
    const snapshot=()=>readFile(path.join(config.storageRoot,"registry.json"));
    const before=await snapshot();
    async function unchanged(){
      assert.deepEqual(await snapshot(),before);
      assert.equal((await allocation.lookupWorkspace(workspace_id)).project_id,a.project_id);
    }
    const attempt=authorize=>createNexaProjectRegistry({...config,authorize}).registerAndActivate(next);
    for(const action of ["register","activate","provision"]){
      await assert.rejects(attempt(q=>q.action!==action),{code:"PERMISSION_DENIED"});
      await unchanged();
    }
    let foreign;
    await assert.rejects(attempt(async q=>{
      if(q.action==="provision"&&!foreign){
        foreign=path.join(policyRoot,q.target);
        await mkdir(foreign);
        await writeFile(path.join(foreign,"sentinel"),"preserve");
      }
      return true;
    }),{code:"PROJECT_STORE_EXISTS"});
    assert.equal(await readFile(path.join(foreign,"sentinel"),"utf8"),"preserve");
    await unchanged();
    let checks=0;
    await assert.rejects(attempt(q=>q.action!=="provision"||++checks<=3),{code:"PERMISSION_DENIED"});
    await assert.rejects(registry.registerAndActivate(next),{code:"PROJECT_OPERATIONS_ACTIVE"});
    await unchanged();
  });
});

test("initial project stores validate bytes again after the last grant callback",async t=>{
  await fixture(t,async config=>{
    let changed=false;
    const registry=createNexaProjectRegistry({...config,authorize:async q=>{
      if(q.action==="provision"&&!changed){
        const head=path.join(config.initialProjectStores.stateRoot,q.target,"journal","head.json");
        try{await readFile(head);}
        catch(e){if(e.code==="ENOENT")return true;throw e;}
        await writeFile(head,"altered");
        changed=true;
      }
      return true;
    }});
    await registry.initialize({principal});
    const snapshot=()=>readFile(path.join(config.storageRoot,"registry.json"));
    const before=await snapshot();
    await assert.rejects(registry.registerAndActivate({principal,catalog_key:"alpha",expected_revision:0}),
      {code:"PROJECT_STORE_CHANGED"});
    assert.equal(changed,true);
    assert.deepEqual(await snapshot(),before);
  });
});

test("project startup slot accepts only a constructed host once before startup",async t=>{
  const {createNexaProjectHost,createNexaProjectStartupSlot}=await import("../../server/src/nexa-project-host.mjs");
  const {projects,...config}=await fixture(t);
  const host=createNexaProjectHost(config);
  const disabled=createNexaProjectStartupSlot();
  assert.equal(disabled.take(),null);
  assert.throws(()=>disabled.install(host),{code:"PERMISSION_DENIED"});
  assert.throws(()=>disabled.take(),{code:"PERMISSION_DENIED"});
  const slot=createNexaProjectStartupSlot();
  assert.throws(()=>slot.install({...host}),{code:"PERMISSION_DENIED"});
  slot.install(host);
  assert.throws(()=>slot.install(host),{code:"PERMISSION_DENIED"});
  assert.equal(slot.take(),host);
  assert.throws(()=>slot.install(host),{code:"PERMISSION_DENIED"});
  assert.throws(()=>slot.take(),{code:"PERMISSION_DENIED"});
});

test("initial project stores reject an altered staged catalog before publishing",async t=>{
  await fixture(t,async config=>{
    const {readdir}=await import("node:fs/promises");
    let changed=false;
    const registry=createNexaProjectRegistry({...config,authorize:async q=>{
      if(q.action==="provision"&&!changed){
        const staged=(await readdir(config.storageRoot)).find(name=>/^registry-[0-9a-f-]+\.tmp$/u.test(name));
        if(staged){
          await writeFile(path.join(config.storageRoot,staged),"changed");
          changed=true;
        }
      }
      return true;
    }});
    await registry.initialize({principal});
    const snapshot=()=>readFile(path.join(config.storageRoot,"registry.json"));
    const before=await snapshot();
    await assert.rejects(registry.registerAndActivate({principal,catalog_key:"alpha",expected_revision:0}),
      {code:"REGISTRY_STAGE_CHANGED"});
    assert.equal(changed,true);
    assert.deepEqual(await snapshot(),before);
  });
});
