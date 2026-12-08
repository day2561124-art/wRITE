import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,appendFile,readdir} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {EventEmitter} from 'node:events';
import path from 'node:path';
import os from 'node:os';
import {createDevOperationJournalService} from '../../server/src/mcp-development-journal-tools.mjs';
import {createPiProductionRouteStore} from '../../server/src/pi-production-execution-route.mjs';
import {createPiProductionExecutionController} from '../../server/src/pi-production-execution-controller.mjs';
import {createPiExecutionHistoryValidator} from '../../server/src/pi-execution-state-store.mjs';
import {createPiReliableMcpAdapter} from '../../server/src/pi-mcp-reliable-adapter.mjs';
import {runPiDurableWorker,PI_DURABLE_WORKER_PROTOCOL} from '../../server/src/pi-durable-worker.mjs';
import {createPiDurableWorkerSupervisor} from '../../server/src/pi-durable-worker-supervisor.mjs';
import {attachPiInspector,createPiInspectionClient} from '../../server/src/pi-durable-worker-protocol.mjs';
import {fingerprintMcpMutationRequest} from '../../server/src/mcp-operation-reconciliation-context.mjs';
import {hashExecutionInput,REQUIRED_DECISION_BOUNDARIES} from '../../server/src/pi-execution-contract.mjs';
const exec=promisify(execFile);
const context={project_id:'writer_workbench',workstream_id:'dev_workstream_20261015-000000_123456789012',workspace_id:'dev_workspace_123456789012345678901234'};
function intent(id,write=false){const input=write?{path:'scripts/async-once.mjs',content:'// once\n'}:{path:'package.json'};
 return {schema_version:1,intent_id:id,goal:'Durable dispatch acceptance',context,constraints:['Fixture only'],
  requested_actions:[{step_id:'action',capability:write?'filesystem.write':'filesystem.read',input,depends_on:[],...(write?{idempotency_key:'async-'+id}:{})}],
  mutation_plan:write?[{step_id:'action',target:input.path,expected_change:'Exact fixture effect',input_sha256:hashExecutionInput(input)}]:[],
  verification:{focused:[],affected:[],full:[]},completion_conditions:['Inspect durable facts'],
  permissions:{read:true,write:true,workspace_create:false,tests:false,commit:false,integrate:false,push:false},decision_boundaries:[...REQUIRED_DECISION_BOUNDARIES]};
}
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'pi-durable-'));
 t.after(async()=>{assert.equal(path.dirname(root),os.tmpdir());await rm(root,{recursive:true,force:true});});
 const storageRoot=path.join(root,'journal'),journal=createDevOperationJournalService({storageRoot});
 const route=createPiProductionRouteStore({journal});
 await route.change({mode:'pi_default',decision_id:'gpt-durable-fixture',gate_hash:'a'.repeat(64),expected_revision:0},{validateGate:async()=>true});
 return {root,journal,route,storageRoot};
}
function host(f,callTool=async()=>({ok:true}),extra={}){return createPiProductionExecutionController({journal:f.journal,route:f.route,
 transport:{callTool,queryOperation:args=>f.journal.getOperation(args),resolveWorkspace:async()=>({...context,state:'active',workspace_type:'isolated_worktree'})},...extra});}
test('submit durably publishes an enrolled operation without dispatch or an owner',async t=>{
 const f=await fixture(t);let calls=0;const h=host(f,async()=>{calls++;return {};});
 const r=await h.submit(intent('submit-before-dispatch',true));
 assert.equal(r.state.status,'CREATED');assert.equal(r.runtime.owner,null);assert.equal(calls,0);
 assert.equal(r.command.production_binding.worker_protocol,PI_DURABLE_WORKER_PROTOCOL);
 const cold=host({...f,journal:createDevOperationJournalService({storageRoot:f.storageRoot})});
 assert.equal((await cold.discover())[0].state.operation_id,r.state.operation_id);
 assert.equal((await cold.inspect({operation_id:r.state.operation_id,context})).projection_hash,r.projection_hash);
});
test('a fresh worker discovers a lost wake and completes exact prior admission',async t=>{
 const f=await fixture(t),i=intent('restart-discovery',true),original=await host(f).submit(i);
 const abort=new AbortController();let calls=0;
 const h=host(f,async()=>{calls++;return {ok:true};});
 await runPiDurableWorker({controller:h,signal:abort.signal,intervalMs:10,observe:e=>{if(e.kind==='idle')abort.abort();}});
 const r=await h.inspect({operation_id:original.state.operation_id,context});
 assert.equal(r.state.status,'COMPLETED');assert.equal(calls,1);assert.equal(r.runtime.owner,null);
 assert.equal((await h.discover()).length,0);
});
test('duplicate submit preserves identity and terminal receipt without another dispatch',async t=>{
 const f=await fixture(t),i=intent('duplicate-durable',true);let calls=0;const h=host(f,async()=>{calls++;return {ok:true};});
 const first=await h.submit(i),duplicate=await h.submit(i);assert.equal(duplicate.projection_hash,first.projection_hash);
 const done=await h.execute(i);assert.equal(done.state.operation_id,first.state.operation_id);
 assert.equal((await h.submit(i)).projection_hash,done.projection_hash);assert.equal(calls,1);
 await assert.rejects(h.submit({...i,goal:'Altered original request'}),{code:'INTENT_ID_CONFLICT'});
});
test('legacy production operations are not discovered until explicitly enrolled',async t=>{
 const f=await fixture(t),h=host(f),i=intent('legacy-selected'),other=intent('legacy-unselected');
 const r=await h.admit(i),untouched=await h.admit(other);assert.deepEqual(await h.discover(),[]);
 const selected=await h.submit(i);assert.equal(selected.state.operation_id,r.state.operation_id);assert.equal(selected.runtime.durable_worker,true);
 assert.deepEqual((await h.discover()).map(x=>x.state.operation_id),[r.state.operation_id]);
 assert.equal((await h.inspect({operation_id:untouched.state.operation_id,context})).projection_hash,untouched.projection_hash);
});
test('concurrent workers execute one physical effect under journal owner CAS',async t=>{
 const f=await fixture(t),i=intent('two-workers',true);const once=path.join(f.root,'effects');
 const h=host(f,async()=>{await appendFile(once,'X');await new Promise(r=>setTimeout(r,20));return {ok:true};});
 await h.submit(i);await Promise.all([h.execute(i),host(f,async()=>{await appendFile(once,'X');return {ok:true};}).execute(i)]);
 assert.equal(await readFile(once,'utf8'),'X');
 assert.equal((await h.inspect({intent_id:i.intent_id,context})).state.status,'COMPLETED');
});
test('durable admission enforces backpressure under concurrent submissions',async t=>{
 const f=await fixture(t),h=host(f,undefined,{pendingLimit:2});
 const results=await Promise.allSettled([h.submit(intent('capacity-one')),h.submit(intent('capacity-two')),h.submit(intent('capacity-three'))]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,2);
 assert.equal(results.find(r=>r.status==='rejected').reason.code,'PI_DURABLE_QUEUE_FULL');
 assert.equal((await h.discover()).length,2);
});
test('worker drain waits for the active effect and starts no subsequent operation',async t=>{
 const f=await fixture(t),h=host(f);await h.submit(intent('drain-first'));await h.submit(intent('drain-second'));
 const abort=new AbortController();let calls=0;const events=[];
 const running=host(f,async()=>{calls++;abort.abort();await new Promise(r=>setTimeout(r,10));return {ok:true};});
 await runPiDurableWorker({controller:running,signal:abort.signal,intervalMs:10,observe:e=>events.push(e.kind)});
 assert.equal(calls,1);assert.equal(events.at(-1),'drained');assert.equal((await h.discover()).length,1);
});
test('worker failure propagates rather than leaving a live abandoned owner loop',async()=>{
 const failure=Object.assign(Error('fixture'),{code:'JOURNAL_LOCK_CONTENDED'}),events=[];
 await assert.rejects(runPiDurableWorker({controller:{discover:async()=>{throw failure;},execute:async()=>{}},observe:e=>events.push(e.kind)}),failure);
 assert.equal(events.at(-1),'failed');
});

test("a worker defers an unclaimed failing task and an independent task completes through the same process", async t => {
  const f = await fixture(t);
  let now = 10_000;
  let writes = 0;
  const h = host(f, async () => { writes++; return { ok: true }; }, { workerClock: () => now });
  const blocked = await h.submit(intent("fixture-deferred"));
  const independent = await h.submit(intent("fixture-independent", true));
  const failure = Object.assign(new Error("temporary fixture capability failure"), { code: "TEMPORARY_UNAVAILABLE" });
  const seen = [];
  const abort = new AbortController();
  const source = { ...h, async execute(value) {
    seen.push(value.intent_id);
    if (value.intent_id === "fixture-deferred") throw failure;
    return h.execute(value);
  } };
  await runPiDurableWorker({ controller: source, signal: abort.signal, intervalMs: 10, observe: event => {
    if (event.kind === "idle" && seen.at(-1) === "fixture-independent") abort.abort();
  } });
  assert.deepEqual(seen, ["fixture-deferred", "fixture-independent"]);
  assert.equal(writes, 1);
  assert.equal((await h.inspect({ operation_id: independent.state.operation_id, context })).state.status, "COMPLETED");
  const reopened = host({ ...f, journal: createDevOperationJournalService({ storageRoot: f.storageRoot }) },
    undefined, { workerClock: () => now, pendingLimit: 1 });
  const args = { operation_id: blocked.state.operation_id, context };
  const first = (await reopened.inspect(args)).worker_deferral;
  assert.equal(first.code, "TEMPORARY_UNAVAILABLE");
  assert.equal(first.attempt, 1);
  assert.deepEqual(await reopened.discover(), []);
  now = first.retry_after_ms;
  assert.equal((await reopened.discover())[0].state.operation_id, blocked.state.operation_id);
  const second = await reopened.deferExecutionFailure(args, failure);
  assert.equal(second.attempt, 2);
  now = second.retry_after_ms;
  const exhausted = await reopened.deferExecutionFailure(args, failure);
  assert.equal(exhausted.attempt, 3);
  assert.equal(exhausted.retry_after_ms, null);
  now += 60_000;
  assert.deepEqual(await reopened.discover(), []);
  const afterExhaustion = await reopened.submit(intent("fixture-after-exhaustion"));
  assert.equal((await reopened.discover())[0].state.operation_id, afterExhaustion.state.operation_id);
  assert.equal((await f.journal.listOperations({ operation_type: "pi_worker_deferral" })).total, 3);
  assert.equal((await f.journal.status()).chain_verified, true);
});

test("an abandoned active claim exits the owner instead of counting a retry", async t => {
  const f = await fixture(t);
  const failure = new Error("fixture interruption after durable claim");
  const h = host(f, async () => assert.fail("the interrupted call never dispatched"), {
    executionHook: async point => { if (point === "after_claim") throw failure; },
  });
  const queued = await h.submit(intent("worker-abandoned-active-claim", true));
  await assert.rejects(runPiDurableWorker({ controller: h, intervalMs: 10, observe: () => {} }), failure);
  const state = await h.inspect({ operation_id: queued.state.operation_id, context });
  assert.equal(state.runtime.active_call.step_id, "action");
  assert.equal(state.worker_deferral, undefined);
  assert.equal((await f.journal.listOperations({ operation_type: "pi_worker_deferral" })).total, 0);
});

test("concurrent workers record only one deferral per operation progress and attempt", async t => {
  const f = await fixture(t);
  const original = host(f, undefined, { workerClock: () => 1000 });
  const peerJournal = createDevOperationJournalService({ storageRoot: f.storageRoot });
  const peer = host({ ...f, journal: peerJournal, route: createPiProductionRouteStore({ journal: peerJournal }) },
    undefined, { workerClock: () => 1200 });
  const admitted = await original.submit(intent("concurrent-worker-deferral"));
  const args = { operation_id: admitted.state.operation_id, context };
  const [a, b] = await Promise.all([
    original.deferExecutionFailure(args, Object.assign(new Error("first peer failure"), { code: "FIRST_PEER_FAILURE" })),
    peer.deferExecutionFailure(args, Object.assign(new Error("second peer failure"), { code: "SECOND_PEER_FAILURE" })),
  ]);
  assert.equal(a.attempt, 1);
  assert.equal(b.attempt, 1);
  assert.equal(a.retry_after_ms, b.retry_after_ms);
  assert.equal(a.code, b.code);
  assert.equal((await f.journal.listOperations({ operation_type: "pi_worker_deferral" })).total, 1);
  assert.deepEqual(await peer.discover(), []);
});

test('a pre-aborted worker performs no discovery or dispatch',async()=>{
 const abort=new AbortController();abort.abort();let calls=0;
 await runPiDurableWorker({controller:{discover:async()=>{calls++;return [];},execute:async()=>{calls++;}},signal:abort.signal,observe:()=>{}});
 assert.equal(calls,0);
});
test('the host forwards only the configured reviewed Git pin to its worker',()=>{
 const key='NEXA_REVIEWED_GIT_MANIFEST_SHA256';
 const other='NEXA_REVIEWED_GIT_UNAPPROVED_SOURCE';
 const previous=process.env[key],previousOther=process.env[other];
 const supervisors=[];
 try{
  process.env[other]='untrusted-fixture';
  for(const pin of [undefined,'a'.repeat(64)]){
   if(pin===undefined)delete process.env[key];else process.env[key]=pin;
   const supervisor=createPiDurableWorkerSupervisor({spawnProcess:(_node,_argv,options)=>{
    assert.equal(options.env[key],pin);
    assert.equal(Object.hasOwn(options.env,other),false);
    const child=new EventEmitter();child.pid=41000;child.stderr=new EventEmitter();child.connected=true;
    child.send=(_message,callback)=>callback();return child;
   }});
   supervisors.push(supervisor);
  }
 }finally{
  for(const supervisor of supervisors)supervisor.drain();
  if(previous===undefined)delete process.env[key];else process.env[key]=previous;
  if(previousOther===undefined)delete process.env[other];else process.env[other]=previousOther;
 }
});
test('the host supervisor restarts a failed worker and never restarts after drain',async()=>{
 const workers=[],messages=[];
 const supervisor=createPiDurableWorkerSupervisor({minRestartMs:10,maxRestartMs:20,spawnProcess:(_node,argv,options)=>{
  assert.equal(argv.at(-1),'--pi-worker');assert.equal(options.windowsHide,true);assert.equal(options.stdio[3],'ipc');
  const child=new EventEmitter();child.pid=40000+workers.length;child.stderr=new EventEmitter();child.connected=true;
  child.send=(message,callback)=>{messages.push(message);callback();};workers.push(child);return child;
 }});
 try{
  workers[0].emit('close',73,null);await new Promise(r=>setTimeout(r,30));assert.equal(workers.length,2);
  workers[1].emit('message',{protocol:PI_DURABLE_WORKER_PROTOCOL,kind:'ready',pid:workers[1].pid});
  assert.equal(supervisor.getStatus().state,'ready');assert.equal(supervisor.getStatus().restarts,1);
  supervisor.drain();assert.equal(messages.at(-1).kind,'drain');workers[1].emit('close',0,null);
  await new Promise(r=>setTimeout(r,30));assert.equal(workers.length,2);assert.equal(supervisor.getStatus().state,'stopped');
 }finally{supervisor.drain();}
});
test('concurrent session inspections use the ready worker and recheck a changed Journal', async t => {
 const f = await fixture(t);
 const { journal, route, storageRoot } = f;
 const controller=host(f);
 const firstOperation=await controller.submit(intent('ipc-exact-first'));
 const secondOperation=await controller.submit(intent('ipc-exact-second'));
 const startSequence=(await journal.verify()).head.latest_sequence;
 function channelPair() {
  const a = Object.assign(new EventEmitter(), { connected: true });
  const b = Object.assign(new EventEmitter(), { connected: true });
  a.send = (message, done) => { queueMicrotask(() => b.emit('message', message)); done(); };
  b.send = (message, done) => { queueMicrotask(() => a.emit('message', message)); done(); };
  return [a, b];
 }
 const [worker, workerProcess] = channelPair();
 worker.pid = 70001;
 worker.stderr = new EventEmitter();
 const supervisor = createPiDurableWorkerSupervisor({ spawnProcess: () => worker });
 t.after(() => supervisor.drain());
 let journalCalls = 0;
 let routeCalls = 0;
 let operationCalls = 0;
 t.after(attachPiInspector(workerProcess, (view,selector) => {
  if(view==='operation'){
   operationCalls+=1;
   return controller.inspectStatus(selector);
  }
  if (view === 'route') {
   routeCalls += 1;
   return route.inspect();
  }
  journalCalls += 1;
  return journal.status();
 }));
 await assert.rejects(supervisor.inspect('journal'), /PI_INSPECTION_NOT_READY/);
 worker.emit('message', { protocol: PI_DURABLE_WORKER_PROTOCOL, kind: 'ready', pid: worker.pid });
 const sessions = Array.from({ length: 2 }, () => {
  const [clientChannel, httpChannel] = channelPair();
  const client = createPiInspectionClient(clientChannel, { timeoutMs: 1000 });
  t.after(client.close);
  t.after(attachPiInspector(httpChannel, supervisor.inspect));
  return client;
 });
 const health = await Promise.all(sessions.map(client => client.inspect('journal')));
 assert.deepEqual(health.map(value => value.latest_sequence), [startSequence, startSequence]);
 assert.equal(journalCalls, 1);
 const started = await journal.begin({ operation_type: 'inspection_fixture', tool_name: 'fixture' });
 await journal.complete(started.operation_id);
 const [updated, routing] = await Promise.all([
  sessions[0].inspect('journal'), sessions[1].inspect('route'),
 ]);
 assert.equal(updated.latest_sequence, startSequence+2);
 assert.equal(routing.mode, 'pi_default');
 assert.equal(routeCalls, 1);
 await assert.rejects(sessions[0].inspect('dispatch'), /PI_INSPECTION_UNAVAILABLE/);
 const a={operation_id:firstOperation.state.operation_id,context};
 const b={operation_id:secondOperation.state.operation_id,context};
 const [one,duplicate,two]=await Promise.all([
  sessions[0].inspect('operation',a),sessions[1].inspect('operation',a),sessions[0].inspect('operation',b)]);
 assert.equal(operationCalls,2,'only exact in-flight selectors may coalesce');
 assert.equal(one.operation.state.operation_id,a.operation_id);
 assert.equal(duplicate.operation.projection_hash,one.operation.projection_hash);
 assert.equal(two.operation.state.operation_id,b.operation_id);
 const byIntent=await sessions[0].inspect('operation',{intent_id:'ipc-exact-first',context});
 assert.equal(byIntent.operation.projection_hash,one.operation.projection_hash);
 assert.equal(operationCalls,3);
 await assert.rejects(sessions[0].inspect('operation',{...a,context:{...context,workspace_id:'dev_workspace_'+'f'.repeat(24)}}),/WORKSPACE_CONTEXT_MISMATCH/);
 await assert.rejects(sessions[0].inspect('operation',{...a,command:'dispatch'}),/PI_INSPECTION_UNAVAILABLE/);
 await assert.rejects(sessions[0].inspect('journal',a),/PI_INSPECTION_UNAVAILABLE/);
 const beforeExecution=operationCalls;
 await controller.execute(intent('ipc-exact-first'));
 const refreshed=await sessions[0].inspect('operation',a);
 assert.equal(refreshed.operation.state.status,'COMPLETED');
 assert.equal(operationCalls,beforeExecution+1);
 const events = path.join(storageRoot, 'events');
 const [first] = (await readdir(events)).sort();
 await appendFile(path.join(events, first), 'invalid JSON');
 assert.equal((await sessions[0].inspect('journal')).chain_verified, false);
 await assert.rejects(sessions[1].inspect('route'), /PI_INSPECTION_FAILED|CORRUPT_STATE/);
 await assert.rejects(sessions[0].inspect('operation',a), /PI_INSPECTION_FAILED|CORRUPT_STATE/);
});
test('semantic snapshot reuse rejects altered prior bytes despite unchanged event hashes',async t=>{
 const f=await fixture(t),h=host(f);await h.submit(intent('semantic-prefix'));
 const history=await f.journal.readExecutionProjections(),validate=createPiExecutionHistoryValidator({minimumCacheEvents:0});
 validate(history);const changed=structuredClone(history);changed[0].execution_projection.state.last_error={code:'FORGED'};
 assert.throws(()=>validate(changed),{code:'CORRUPT_STATE'});
 const envelope=structuredClone(history);envelope[0].workspace_id='dev_workspace_'+'f'.repeat(24);
 assert.throws(()=>validate(envelope),{code:'CORRUPT_STATE'});
 assert.equal(validate(history).size,1);
});
test('semantic cache cannot be corrupted by a caller changing the returned map or events',async t=>{
 const f=await fixture(t),h=host(f);await h.submit(intent('semantic-isolation'));
 const history=await f.journal.readExecutionProjections(),validate=createPiExecutionHistoryValidator({minimumCacheEvents:0});
 const first=validate(history);const saved=[...first.values()][0];saved.execution_projection.state.status='FORGED';first.clear();
 const fresh=await f.journal.readExecutionProjections();assert.equal([...validate(fresh).values()][0].execution_projection.state.status,'CREATED');
 await h.execute(intent('semantic-isolation'));
 const later=validate(await f.journal.readExecutionProjections());assert.equal([...later.values()][0].execution_projection.state.status,'COMPLETED');
});
test('incremental validation rejects an invalid append and still accepts the prior verified prefix',async t=>{
 const f=await fixture(t),h=host(f);await h.submit(intent('semantic-bad-suffix'));
 const history=await f.journal.readExecutionProjections(),validate=createPiExecutionHistoryValidator({minimumCacheEvents:0});validate(history);
 assert.throws(()=>validate([...history,history[0]]),{code:'CORRUPT_STATE'});assert.equal(validate(history).size,1);
});
test('disabled production route rejects a durable submit before operation admission',async t=>{
 const f=await fixture(t);await f.route.change({mode:'pi_paused',expected_revision:1,decision_id:'gpt-durable-pause',gate_hash:null},{validateGate:async()=>true});
 await assert.rejects(host(f).submit(intent('disabled-submit')),{code:'PRODUCTION_ROUTE_DISABLED'});
 assert.equal((await f.journal.readExecutionProjections()).length,0);
});
test('corrupt physical journal blocks worker discovery without publishing a head',async t=>{
 const f=await fixture(t),h=host(f);await h.submit(intent('physical-corruption'));
 const head=await readFile(path.join(f.storageRoot,'head.json'),'utf8');
 const first=(await readdir(path.join(f.storageRoot,'events'))).sort()[0];await appendFile(path.join(f.storageRoot,'events',first),' ');
 await assert.rejects(h.discover());assert.equal(await readFile(path.join(f.storageRoot,'head.json'),'utf8'),head);
});
test('verification dispatch owns a separate bounded deadline while ordinary reads retain theirs',async()=>{
 let calls=0;const adapter=createPiReliableMcpAdapter({requestTimeoutMs:5,longRequestTimeoutMs:100,queryTimeoutMs:100,
  callTool:async()=>{calls++;await new Promise(r=>setTimeout(r,20));return {passed:true};},
  queryOperation:async()=>({}),resolveWorkspace:async()=>({...context,state:'active',workspace_type:'isolated_worktree'})});
 const i=intent('verification-deadline');i.permissions.tests=true;
 i.requested_actions=[{step_id:'action',capability:'verification.full',input:{suite:'all'},depends_on:[],idempotency_key:'async-verification-deadline'}];
 i.mutation_plan=[{step_id:'action',target:context.workspace_id,expected_change:'Bounded verification',input_sha256:hashExecutionInput({suite:'all'})}];i.verification.full=['action'];
 assert.equal((await adapter.execute(i,'action')).failed,false);
 await assert.rejects(adapter.execute(intent('ordinary-deadline'),'action'),{code:'TIMEOUT'});assert.equal(calls,2);
});
const urls=Object.fromEntries(['mcp-development-journal-tools','pi-production-execution-route','pi-production-execution-controller','mcp-operation-reconciliation-context'].map(name=>[name,new URL('../../server/src/'+name+'.mjs',import.meta.url).href]));
async function child(f,mode){
 const code=`import {appendFile} from 'node:fs/promises';
import {createDevOperationJournalService} from ${JSON.stringify(urls['mcp-development-journal-tools'])};
import {createPiProductionRouteStore} from ${JSON.stringify(urls['pi-production-execution-route'])};
import {createPiProductionExecutionController} from ${JSON.stringify(urls['pi-production-execution-controller'])};
import {fingerprintMcpMutationRequest} from ${JSON.stringify(urls['mcp-operation-reconciliation-context'])};
const [storageRoot,effects,mode]=process.argv.slice(1),context=${JSON.stringify(context)};
const journal=createDevOperationJournalService({storageRoot}),route=createPiProductionRouteStore({journal});
await journal.initialize();
const host=createPiProductionExecutionController({journal,route,transport:{
 resolveWorkspace:async()=>({...context,state:'active',workspace_type:'isolated_worktree'}),queryOperation:args=>journal.getOperation(args),
 callTool:async p=>{
 const started=await journal.begin({operation_type:'mcp_mutation',tool_name:p.name,workspace_id:context.workspace_id,workstream_id:context.workstream_id,
 reconciliation_key:p._meta.reconciliation_key,request_fingerprint_sha256:fingerprintMcpMutationRequest(p.name,p.arguments)});
 await appendFile(effects,'X');await journal.complete(started.operation_id,{result:{ok:true}});return {ok:true};
 }},executionHook:async stage=>{if(stage===mode)process.exit(73);}});
const pending=await host.discover();for(const r of pending)await host.execute(r.intent);
console.log(JSON.stringify({count:pending.length}));`;
 return exec(process.execPath,['--input-type=module','-e',code,f.storageRoot,path.join(f.root,'physical-once'),mode],{windowsHide:true,timeout:30000,maxBuffer:1024*1024});
}
for(const boundary of ['after_claim','after_dispatch','after_receipt'])test('actual worker exit at '+boundary+' safely resumes in a fresh process',async t=>{
 const f=await fixture(t),h=host(f),i=intent('process-'+boundary,true);const submitted=await h.submit(i);
 await assert.rejects(child(f,boundary),error=>error.code===73);
 await child(f,'finish');assert.equal(await readFile(path.join(f.root,'physical-once'),'utf8'),'X');
 const cold=host({...f,journal:createDevOperationJournalService({storageRoot:f.storageRoot})});
 const done=await cold.inspect({operation_id:submitted.state.operation_id,context});assert.equal(done.state.status,'COMPLETED');
 assert.equal(done.state.tool_results.length,1);assert.equal(done.runtime.owner,null);
 const before=await readFile(path.join(f.root,'physical-once'),'utf8');await child(f,'finish');assert.equal(await readFile(path.join(f.root,'physical-once'),'utf8'),before);
});
test('competing independent processes preserve a single physical effect',async t=>{
 const f=await fixture(t),h=host(f);await h.submit(intent('two-process-workers',true));
 await Promise.all([child(f,'finish'),child(f,'finish')]);
 assert.equal(await readFile(path.join(f.root,'physical-once'),'utf8'),'X');
 assert.equal((await h.discover()).length,0);
});
