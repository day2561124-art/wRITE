import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile as execFileCallback} from 'node:child_process';
import {promisify} from 'node:util';
import {createDevOperationJournalService,canonicalJson} from '../../server/src/mcp-development-journal-tools.mjs';
const gitExec=promisify(execFileCallback);
async function gitFixture({extra=false,live=false,many=false,pending=false}={}) {
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-git-resolution-'));
 const git=async args=>(await gitExec('git',args,{cwd:root})).stdout.trim();
 await git(['init']);await git(['config','user.name','Journal fixture']);await git(['config','user.email','fixture@example.invalid']);
 await git(['config','core.autocrlf','false']);await writeFile(path.join(root,'probe.mjs'),'before\n');
 await git(['add','probe.mjs']);await git(['commit','-m','baseline']);const before=await git(['rev-parse','HEAD']);
 const content='GPT-approved content\n';await writeFile(path.join(root,'probe.mjs'),content);
 const manifest=[{path:'probe.mjs',state:'modified',sha256:createHash('sha256').update(content).digest('hex'),bytes:Buffer.byteLength(content),artifact_type:'file'}];
 if(many)for(let i=0;i<12;i++){const name='additional-'+i+'.mjs';await writeFile(path.join(root,name),content);manifest.push({...manifest[0],path:name,state:'untracked'});}
 manifest.sort((a,b)=>a.path.localeCompare(b.path)||a.state.localeCompare(b.state));const requested=manifest.map(e=>e.path);
 const context={root,workspace_id:'dev_workspace_123456789012345678901234',workstream_id:'dev_workstream_20261004-000000_123456789012'};
 // Keep fixture journal outside Git's observed worktree.
 const journalRoot=await mkdtemp(path.join(os.tmpdir(),'pi-git-resolution-events-'));
 const options={storageRoot:journalRoot,resolutionContextResolver:async()=>context};
 const j=createDevOperationJournalService(options);
 const a=await j.begin({operation_type:'git_commit',tool_name:'dev_git_commit',workspace_id:context.workspace_id,workstream_id:context.workstream_id,
  targets:requested.map(p=>({path:p,role:'commit_path'})),result:{before_head:before,requested_paths:requested,workspace_snapshot_id:createHash('sha256').update(canonicalJson({head:before,manifest})).digest('hex')}});
 if(extra){await writeFile(path.join(root,'extra.mjs'),'extra\n');await git(['add','extra.mjs']);}
 await git(['add',...requested]);await git(['commit','-m','requested change']);const commit=await git(['rev-parse','HEAD']);
 if(pending)await j.begin({operation_type:'filesystem_patch',tool_name:'dev_apply_patch'});
 let terminal=await j.recover(a.operation_id,{reconciles_event_id:a.journal_event_id,result:{outcome:'ambiguous_effect',reconciliation_required:true}});
 // Fixture-only simulation of an exited producer; production history is never edited.
 if(!live){let previous=null;for(const file of await readdir(journalRoot+'/events')){
  const event=JSON.parse(await readFile(journalRoot+'/events/'+file,'utf8'));event.diagnostic.owner_pid=2147483647;event.previous_event_hash=previous;
  const {event_hash,...body}=event;event.event_hash=createHash('sha256').update(canonicalJson(body)).digest('hex');previous=event.event_hash;
  await writeFile(journalRoot+'/events/'+file,canonicalJson(event)+'\n');terminal=event;
 }await writeFile(journalRoot+'/head.json',canonicalJson({schema_version:1,latest_sequence:terminal.sequence,latest_event_id:terminal.journal_event_id,latest_event_hash:terminal.event_hash}));}
 const input={resolution_kind:'completed_git_commit',operation_id:a.operation_id,expected_terminal_hash:terminal.event_hash,request_fingerprint_sha256:null,
  observed_commit:commit,precommit_manifest:manifest,decision_owner:'GPT',decision_id:'gpt-git-resolution-fixture',reason:'Exact parent, reflog, requested paths and admitted snapshot prove the effect'};
 return {j:createDevOperationJournalService(options),input,root,git,options,terminal};
}
async function stoppedOwner(callback) {
 return callback();
}
test('Git commit resolution verifies evidence, appends once, preserves history and survives restart',async()=>{
 const f=await gitFixture();const files=await readdir(f.options.storageRoot+'/events');const originals=await Promise.all(files.map(p=>readFile(f.options.storageRoot+'/events/'+p,'utf8')));
 await stoppedOwner(async()=>{
  assert.equal((await f.j.status()).health,'degraded');await f.j.inspectCompletedGitCommitMutation(f.input);assert.equal((await f.j.status()).latest_sequence,2);
  await f.j.resolveCompletedGitCommitMutation(f.input);const status=await f.j.status();
  assert.equal(status.health,'healthy');assert.equal(status.chain_verified,true);assert.equal(status.reconciliation_required,false);assert.equal(status.active_operation_count,0);assert.equal(status.dangling_operation_count,0);
 });
 assert.deepEqual(await Promise.all(files.map(p=>readFile(f.options.storageRoot+'/events/'+p,'utf8'))),originals);
 const reopened=createDevOperationJournalService(f.options);assert.equal((await reopened.status()).health,'healthy');
 const op=await reopened.getOperation({operation_id:f.input.operation_id});assert.equal(op.events.at(-1).result.outcome,'ambiguous_effect');assert.equal(op.reconciliation_state,'completed');assert.equal(op.automatic_replay_allowed,false);
 assert.equal((await reopened.resolveCompletedGitCommitMutation(f.input)).reconciled,true);assert.equal((await reopened.status()).latest_sequence,4);
 await assert.rejects(reopened.resolveCompletedGitCommitMutation({...f.input,decision_id:'gpt-changed-decision'}),/RESOLUTION_DECISION_CONFLICT/);
 assert.equal(await f.git(['rev-parse','HEAD']),f.input.observed_commit);
});
test('Git resolution rejects a live owner and caller-controlled extra fields',async()=>{
 const f=await gitFixture({live:true});await assert.rejects(f.j.resolveCompletedGitCommitMutation(f.input),/RESOLUTION_OWNER_STILL_ACTIVE/);
 await assert.rejects(f.j.resolveCompletedGitCommitMutation({...f.input,force:true}),/INVALID_TERMINAL_RESOLUTION/);assert.equal((await f.j.status()).latest_sequence,2);
});
test('Git resolution rejects false snapshot, terminal hash, fingerprint and Pi decision',async()=>{
 const f=await gitFixture();for(const change of [{expected_terminal_hash:'b'.repeat(64)},{request_fingerprint_sha256:'b'.repeat(64)},{decision_owner:'Pi'},
  {precommit_manifest:[{...f.input.precommit_manifest[0],sha256:'b'.repeat(64)}]}])
  await assert.rejects(f.j.resolveCompletedGitCommitMutation({...f.input,...change}),/UNSAFE_COMPLETED_GIT_COMMIT_RESOLUTION/);
 assert.equal((await f.j.status()).latest_sequence,2);
});
test('Git resolution refuses an extra committed path, dirty state, wrong HEAD and wrong workspace',async()=>{
 const f=await gitFixture({extra:true});await stoppedOwner(()=>assert.rejects(f.j.resolveCompletedGitCommitMutation(f.input),/RESOLUTION_GIT_PATHS_MISMATCH/));
 const clean=await gitFixture();await writeFile(path.join(clean.root,'probe.mjs'),'unexpected');
 await stoppedOwner(()=>assert.rejects(clean.j.resolveCompletedGitCommitMutation(clean.input),/RESOLUTION_PHYSICAL_STATE_CHANGED/));
 await stoppedOwner(()=>assert.rejects(createDevOperationJournalService({...clean.options,resolutionContextResolver:async()=>({root:clean.root,workspace_id:'wrong',workstream_id:'wrong'})}).resolveCompletedGitCommitMutation(clean.input),/RESOLUTION_WORKSPACE_MISMATCH/));
 const wrong=await gitFixture();await stoppedOwner(()=>assert.rejects(wrong.j.resolveCompletedGitCommitMutation({...wrong.input,observed_commit:'b'.repeat(40)}),/RESOLUTION_PHYSICAL_STATE_CHANGED/));
 for(const entry of [f,clean,wrong])assert.equal((await entry.j.status()).latest_sequence,2);
});
test('Concurrent identical Git resolutions append exactly one durable pair',async()=>{
 const f=await gitFixture();const other=createDevOperationJournalService(f.options);
 await stoppedOwner(()=>Promise.all([f.j.resolveCompletedGitCommitMutation(f.input),other.resolveCompletedGitCommitMutation(f.input)]));
 assert.equal((await other.status()).latest_sequence,4);assert.equal((await other.status()).health,'healthy');
});
test('Git resolution keeps a full hash-bound proof exceeding legacy metadata limit',async()=>{
 const f=await gitFixture({many:true});assert.ok(canonicalJson(f.input).length>2048);
 await f.j.resolveCompletedGitCommitMutation(f.input);
 assert.equal((await createDevOperationJournalService(f.options).status()).health,'healthy');
});

test('Git proof metadata exception preserves legacy non-JSON handling and bounds for other proof kinds',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-resolution-metadata-'));
 const j=createDevOperationJournalService({storageRoot:root});
 const a=await j.begin({operation_type:'metadata_probe',tool_name:'metadata_probe',result:{resolution_record:'not JSON'}});
 const done=await j.complete(a.operation_id,{result:{resolution_record:JSON.stringify({resolution_kind:'completed_child_create',reason:'x'.repeat(2100)})}});
 assert.equal((await j.getOperation({operation_id:a.operation_id})).events[0].result.resolution_record,'not JSON');
 assert.equal(done.result.resolution_record,undefined);assert.equal((await j.status()).health,'healthy');
});
test('Interrupted Git resolution resumes its admitted pair without replay or another admission',async()=>{
 const f=await gitFixture();let calls=0;
 const interrupted=createDevOperationJournalService({...f.options,resolutionContextResolver:async()=>{
  if(++calls===2)throw Error('fixture interruption after resolution admission');
  return {root:f.root,workspace_id:'dev_workspace_123456789012345678901234',workstream_id:'dev_workstream_20261004-000000_123456789012'};
 }});
 await assert.rejects(interrupted.resolveCompletedGitCommitMutation(f.input),/fixture interruption/);
 assert.equal((await f.j.status()).latest_sequence,3);await f.j.resolveCompletedGitCommitMutation(f.input);
 assert.equal((await f.j.status()).latest_sequence,4);assert.equal((await f.j.status()).health,'healthy');
});
test('Git resolution refuses unrelated pending work, wrong parent and reset reflog',async()=>{
 const pending=await gitFixture({pending:true});
 await assert.rejects(pending.j.resolveCompletedGitCommitMutation(pending.input),/RESOLUTION_OWNER_STILL_ACTIVE/);
 const parent=await gitFixture();await writeFile(path.join(parent.root,'probe.mjs'),'third\n');await parent.git(['add','probe.mjs']);await parent.git(['commit','-m','third commit']);
 await assert.rejects(parent.j.resolveCompletedGitCommitMutation({...parent.input,observed_commit:await parent.git(['rev-parse','HEAD'])}),/RESOLUTION_GIT_HISTORY_MISMATCH/);
 const reset=await gitFixture();await reset.git(['reset','--soft',reset.input.observed_commit]);
 await assert.rejects(reset.j.resolveCompletedGitCommitMutation(reset.input),/RESOLUTION_GIT_REFLOG_MISMATCH/);
});
async function fixture(child=false){
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-terminal-resolution-'));
 const j=createDevOperationJournalService({storageRoot:path.join(root,'journal')});
 const a=await j.begin({operation_type:'mcp_mutation',tool_name:'dev_create_file',reconciliation_key:'test-create-ambiguous',request_fingerprint_sha256:'a'.repeat(64)});
 if(child){const b=await j.begin({operation_type:'filesystem_create',tool_name:'dev_create_file',parent_operation_id:a.operation_id});await j.complete(b.operation_id);}
 const terminal=await j.fail(a.operation_id,{result:{outcome:'ambiguous_effect',reconciliation_required:true}});
 // Simulate the original process having exited, preserving the hash chain in this fixture only.
 const file=path.join(j.storageRoot,'events',(await readdir(path.join(j.storageRoot,'events'))).at(-1));
 const e=JSON.parse(await readFile(file,'utf8'));e.diagnostic.owner_pid=2147483647;
 const {event_hash,...body}=e;e.event_hash=createHash('sha256').update(canonicalJson(body)).digest('hex');
 await writeFile(file,canonicalJson(e)+'\n');
 await writeFile(path.join(j.storageRoot,'head.json'),JSON.stringify({schema_version:1,latest_sequence:e.sequence,latest_event_id:e.journal_event_id,latest_event_hash:e.event_hash}));
 const reopened=createDevOperationJournalService({storageRoot:j.storageRoot});
 const input={operation_id:a.operation_id,expected_terminal_hash:e.event_hash,request_fingerprint_sha256:'a'.repeat(64),decision_owner:'GPT',decision_id:'gpt-resolution-fixture',reason:'Verified create has no child admission before effects'};
 return {j:reopened,input,file,bytes:await readFile(file,'utf8'),root};
}
test('append-only resolution restores health, preserves original failure and never replays',async()=>{
 const f=await fixture();assert.equal((await f.j.status()).health,'degraded');
 await f.j.resolveNoChildMutation(f.input);assert.equal((await f.j.status()).health,'healthy');
 assert.equal(await readFile(f.file,'utf8'),f.bytes);
 const op=await f.j.getOperation({operation_id:f.input.operation_id});
 assert.equal(op.reconciliation_state,'no_effect');assert.equal(op.automatic_replay_allowed,false);assert.equal(op.reinitiate_requires_new_key,true);
 assert.equal(op.events.at(-1).result.outcome,'ambiguous_effect');
 const j2=createDevOperationJournalService({storageRoot:f.j.storageRoot});const head=(await j2.status()).latest_sequence;
 const duplicate=await j2.resolveNoChildMutation(f.input);assert.equal(duplicate.reconciled,true);assert.equal((await j2.status()).latest_sequence,head);
});
test('any child admission prevents no-effect resolution',async()=>{const f=await fixture(true);await assert.rejects(f.j.resolveNoChildMutation(f.input),/UNSAFE_TERMINAL_RESOLUTION/);assert.equal((await f.j.status()).health,'degraded');});
test('wrong fingerprint, hash or decision owner cannot resolve ambiguity',async()=>{
 const f=await fixture();for(const change of [{request_fingerprint_sha256:'b'.repeat(64)},{expected_terminal_hash:'b'.repeat(64)},{decision_owner:'Pi'}])await assert.rejects(f.j.resolveNoChildMutation({...f.input,...change}),/UNSAFE_TERMINAL_RESOLUTION/);
 assert.equal((await f.j.status()).latest_sequence,2);
});
test('concurrent identical resolutions create exactly one durable pair',async()=>{
 const f=await fixture();const second=createDevOperationJournalService({storageRoot:f.j.storageRoot});
 await Promise.all([f.j.resolveNoChildMutation(f.input),second.resolveNoChildMutation(f.input)]);
 assert.equal((await second.status()).latest_sequence,4);assert.equal((await second.status()).health,'healthy');
});
test('create exception before any child is recorded as no-effect without replay',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-create-no-effect-'));const j=createDevOperationJournalService({storageRoot:path.join(root,'journal')});let calls=0;
 const ctx={reconciliation_key:'create-before-child-error',request_fingerprint_sha256:'c'.repeat(64),tool_name:'dev_create_file'};
 await assert.rejects(j.executeReconciled(ctx,async()=>{calls++;throw Error('validation failure');}),/validation failure/);
 assert.equal((await j.status()).health,'healthy');const replay=await j.executeReconciled(ctx,async()=>{calls++;});
 assert.equal(calls,1);assert.equal(replay.operation.reconciliation_state,'no_effect');
});
test('a live owner cannot be resolved and no event is appended',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-resolution-live-'));const j=createDevOperationJournalService({storageRoot:path.join(root,'journal')});
 const a=await j.begin({operation_type:'mcp_mutation',tool_name:'dev_create_file',reconciliation_key:'live-create-error',request_fingerprint_sha256:'a'.repeat(64)});
 const t=await j.fail(a.operation_id,{result:{outcome:'ambiguous_effect',reconciliation_required:true}});
 await assert.rejects(j.resolveNoChildMutation({operation_id:a.operation_id,expected_terminal_hash:t.event_hash,request_fingerprint_sha256:'a'.repeat(64),decision_owner:'GPT',decision_id:'gpt-live-owner',reason:'Cannot prove owner stopped'}),/RESOLUTION_OWNER_STILL_ACTIVE/);
 assert.equal((await j.status()).latest_sequence,2);
});
test('a changed GPT resolution decision is rejected after successful resolution',async()=>{
 const f=await fixture();await f.j.resolveNoChildMutation(f.input);await assert.rejects(f.j.resolveNoChildMutation({...f.input,decision_id:'gpt-other-resolution'}),/RESOLUTION_DECISION_CONFLICT/);
 assert.equal((await f.j.status()).latest_sequence,4);
});
test('audited pre-child patch error stays healthy and returns stored no-effect on duplicate',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-patch-no-effect-'));const j=createDevOperationJournalService({storageRoot:path.join(root,'journal')});let calls=0;
 const ctx={reconciliation_key:'patch-before-child-error',request_fingerprint_sha256:'d'.repeat(64),tool_name:'dev_apply_patch'};
 await j.executeReconciled(ctx,async()=>{calls++;return {isError:true,content:[{type:'text',text:'oldText was not found'}]};});
 assert.equal((await j.status()).health,'healthy');const result=await j.executeReconciled(ctx,async()=>{calls++;});
 assert.equal(calls,1);assert.equal(result.operation.reconciliation_state,'no_effect');
});
test('other tool errors without child still escalate ambiguity',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-unknown-no-child-'));const j=createDevOperationJournalService({storageRoot:path.join(root,'journal')});
 await j.executeReconciled({reconciliation_key:'unknown-before-child-error',request_fingerprint_sha256:'e'.repeat(64),tool_name:'unknown_mutation'},async()=>({isError:true}));
 assert.equal((await j.status()).health,'degraded');
});

async function completedFixture({changed=false,extra=false}={}) {
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-completed-child-'));
 const context={root,workspace_id:'dev_workspace_123456789012345678901234',workstream_id:'dev_workstream_20261004-000000_123456789012'};
 const j=createDevOperationJournalService({storageRoot:path.join(root,'journal'),resolutionContextResolver:async()=>context});
 const content='GPT approved fixture content\n', digest=createHash('sha256').update(content).digest('hex');
 const target={path:'probe.mjs',role:'created_file',before:{exists:false,artifact_type:null,sha256:null,bytes:null},expected:{exists:true,artifact_type:'file',sha256:digest,bytes:Buffer.byteLength(content)}};
 const a=await j.begin({operation_type:'mcp_mutation',tool_name:'dev_create_file',workspace_id:context.workspace_id,workstream_id:context.workstream_id,reconciliation_key:'completed-child-create',request_fingerprint_sha256:'f'.repeat(64)});
 const b=await j.begin({operation_type:'filesystem_create',tool_name:'dev_create_file',workspace_id:context.workspace_id,workstream_id:context.workstream_id,parent_operation_id:a.operation_id,targets:[target]});
 await writeFile(path.join(root,'probe.mjs'),changed?'unexpected':content);
 const done=await j.complete(b.operation_id,{targets:[{...target,after:target.expected}],result:{created:true,after_sha256:digest}});
 if(extra){const c=await j.begin({operation_type:'filesystem_create',tool_name:'dev_create_file',parent_operation_id:a.operation_id});await j.complete(c.operation_id);}
 await j.fail(a.operation_id,{result:{outcome:'ambiguous_effect',reconciliation_required:true}});
 const file=path.join(j.storageRoot,'events',(await readdir(path.join(j.storageRoot,'events'))).at(-1));
 const e=JSON.parse(await readFile(file,'utf8'));e.diagnostic.owner_pid=2147483647;
 const {event_hash,...body}=e;e.event_hash=createHash('sha256').update(canonicalJson(body)).digest('hex');
 await writeFile(file,canonicalJson(e)+'\n');
 await writeFile(path.join(j.storageRoot,'head.json'),JSON.stringify({schema_version:1,latest_sequence:e.sequence,latest_event_id:e.journal_event_id,latest_event_hash:e.event_hash}));
 const reopened=createDevOperationJournalService({storageRoot:j.storageRoot,resolutionContextResolver:async()=>context});
 return {j:reopened,file,bytes:await readFile(file,'utf8'),root,context,input:{operation_id:a.operation_id,expected_terminal_hash:e.event_hash,request_fingerprint_sha256:'f'.repeat(64),decision_owner:'GPT',decision_id:'gpt-completed-child-fixture',reason:'Exact completed child receipt and physical postcondition prove success; never replay',resolution_kind:'completed_child_create',expected_child_terminal_hash:done.event_hash,observed_sha256:digest}};
}
test('completed child with exact physical postcondition resolves append-only and duplicates never replay',async()=>{
 const f=await completedFixture();const originalHead=(await f.j.status()).latest_sequence;
 await f.j.resolveCompletedChildMutation(f.input);
 assert.equal((await f.j.status()).health,'healthy');assert.equal(await readFile(f.file,'utf8'),f.bytes);
 const op=await f.j.getOperation({operation_id:f.input.operation_id});
 assert.equal(op.reconciliation_state,'completed');assert.equal(op.automatic_replay_allowed,false);assert.equal(op.safe_to_reinitiate,false);
 let calls=0;const duplicate=await f.j.executeReconciled({tool_name:'dev_create_file',reconciliation_key:'completed-child-create',request_fingerprint_sha256:'f'.repeat(64)},async()=>{calls++;});
 assert.equal(calls,0);assert.equal(duplicate.operation.reconciliation_state,'completed');
 await f.j.resolveCompletedChildMutation(f.input);assert.equal((await f.j.status()).latest_sequence,originalHead+2);
});
test('changed physical postcondition never resolves a completed child',async()=>{
 const f=await completedFixture({changed:true});const head=(await f.j.status()).latest_sequence;
 await assert.rejects(f.j.resolveCompletedChildMutation(f.input),/RESOLUTION_PHYSICAL_STATE_CHANGED/);
 assert.equal((await f.j.status()).latest_sequence,head);assert.equal((await f.j.status()).health,'degraded');
});
test('multiple children and incorrect child terminal hash fail safe',async()=>{
 const f=await completedFixture({extra:true});await assert.rejects(f.j.resolveCompletedChildMutation(f.input),/UNSAFE_COMPLETED_CHILD_RESOLUTION/);
 const g=await completedFixture();await assert.rejects(g.j.resolveCompletedChildMutation({...g.input,expected_child_terminal_hash:'0'.repeat(64)}),/UNSAFE_COMPLETED_CHILD_RESOLUTION/);
});
test('completed child proof cannot use no-child repair ingress or a foreign workspace',async()=>{
 const f=await completedFixture();await assert.rejects(f.j.resolveNoChildMutation(f.input),/INVALID_TERMINAL_RESOLUTION/);
 const other=createDevOperationJournalService({storageRoot:f.j.storageRoot,resolutionContextResolver:async()=>({...f.context,workstream_id:null})});
 await assert.rejects(other.resolveCompletedChildMutation(f.input),/RESOLUTION_WORKSPACE_MISMATCH/);
});

test('stored resolution dedupes after PID reuse without a second event',async()=>{
 const f=await fixture();await f.j.resolveNoChildMutation(f.input);
 const before=(await f.j.status()).latest_sequence;
 const {mock}=await import('node:test');const prior=process.kill;
 mock.method(process,'kill',(pid,signal)=>pid===2147483647?undefined:prior.call(process,pid,signal));
 try{const result=await f.j.resolveNoChildMutation(f.input);assert.equal(result.reconciled,true);assert.equal((await f.j.status()).latest_sequence,before);}
 finally{mock.restoreAll();}
});


test('powershell nonzero exit with completed child stays reconciled',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-powershell-nonzero-'));
 const scope={workspace_id:'dev_workspace_123456789012345678901234',workstream_id:'dev_workstream_20261006-000000_123456789012'};
 const j=createDevOperationJournalService({storageRoot:path.join(root,'journal')});
 const commandSha=createHash('sha256').update('node --test tests/mcp/pi-production-execution.test.mjs').digest('hex');
 const result=await j.executeReconciled({tool_name:'powershell_run',reconciliation_key:'powershell-nonzero-exit',request_fingerprint_sha256:'9'.repeat(64),resolve_workspace_scope:async()=>scope},async()=>{
   const child=await j.begin({operation_type:'powershell_maintenance',tool_name:'powershell_run',workspace_id:scope.workspace_id,workstream_id:scope.workstream_id,
     result:{command_sha256:commandSha,cwd:root,elevated:false,timeout_ms:120000}});
   await j.complete(child.operation_id,{result:{command_sha256:commandSha,cwd:root,duration_ms:10,elevated:false,execution_ok:true,exit_code:1,ok:false,reason:null,
     stderr_sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',stderr_truncated:false,stdout_truncated:false,timed_out:false,timeout_ms:120000}});
   return {content:[{type:'text',text:JSON.stringify({execution_ok:true,ok:false,exit_code:1,timed_out:false})}]};
 });
 assert.equal(result.operation.reconciliation_state,'completed');
 assert.equal((await j.status()).health,'healthy');
});

test('completed powershell child ambiguity resolves append-only with exact receipt',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'pi-powershell-resolution-'));
 const scope={workspace_id:'dev_workspace_123456789012345678901234',workstream_id:'dev_workstream_20261006-000000_123456789012'};
 const j=createDevOperationJournalService({storageRoot:path.join(root,'journal')});
 const commandSha=createHash('sha256').update('node --test tests/mcp/pi-production-execution.test.mjs').digest('hex');
 const requestHash='8'.repeat(64);
 const outer=await j.begin({operation_type:'mcp_mutation',tool_name:'powershell_run',workspace_id:scope.workspace_id,workstream_id:scope.workstream_id,
   reconciliation_key:'powershell-resolution-fixture',request_fingerprint_sha256:requestHash});
 const child=await j.begin({operation_type:'powershell_maintenance',tool_name:'powershell_run',workspace_id:scope.workspace_id,workstream_id:scope.workstream_id,
   parent_operation_id:outer.operation_id,result:{command_sha256:commandSha,cwd:root,elevated:false,timeout_ms:120000}});
 const childDone=await j.complete(child.operation_id,{result:{command_sha256:commandSha,cwd:root,duration_ms:10,elevated:false,execution_ok:true,exit_code:1,ok:false,reason:null,
   stderr_sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',stderr_truncated:false,stdout_truncated:false,timed_out:false,timeout_ms:120000}});
 await j.fail(outer.operation_id,{result:{outcome:'ambiguous_effect',reconciliation_required:true}});
 const file=path.join(j.storageRoot,'events',(await readdir(path.join(j.storageRoot,'events'))).at(-1));
 const terminal=JSON.parse(await readFile(file,'utf8'));terminal.diagnostic.owner_pid=2147483647;
 const {event_hash,...body}=terminal;terminal.event_hash=createHash('sha256').update(canonicalJson(body)).digest('hex');
 await writeFile(file,canonicalJson(terminal)+'\n');
 await writeFile(path.join(j.storageRoot,'head.json'),JSON.stringify({schema_version:1,latest_sequence:terminal.sequence,latest_event_id:terminal.journal_event_id,latest_event_hash:terminal.event_hash}));
 const reopened=createDevOperationJournalService({storageRoot:j.storageRoot});
 await reopened.resolveCompletedPowershellMutation({operation_id:outer.operation_id,expected_terminal_hash:terminal.event_hash,request_fingerprint_sha256:requestHash,
   decision_owner:'GPT',decision_id:'gpt-powershell-resolution-fixture',reason:'Exact completed maintenance child proves the command execution reached a durable terminal result; never replay.',
   resolution_kind:'completed_powershell_observation',expected_child_terminal_hash:childDone.event_hash,expected_command_sha256:commandSha,observed_exit_code:1});
 const status=await reopened.status();assert.equal(status.health,'healthy');assert.equal(status.reconciliation_required,false);
 const operation=await reopened.getOperation({operation_id:outer.operation_id});
 assert.equal(operation.reconciliation_state,'completed');assert.equal(operation.automatic_replay_allowed,false);assert.equal(operation.safe_to_reinitiate,false);
});

import './pi-integration-preflight-resolution.test.mjs';

test('interrupted launcher exception requires the exact reviewed immutable receipt',async()=>{
 const {REVIEWED_INTERRUPTED_LAUNCHER:p,isReviewedInterruptedLauncherReceipt:accept}=await import('../../server/src/mcp-development-journal-tools.mjs');
 const start={event_hash:p.start_hash};const done={event_hash:p.child_terminal_hash,result:{command_sha256:p.command_sha256,timed_out:true,execution_ok:true,exit_code:0}};
 const input={operation_id:p.operation_id,expected_terminal_hash:p.terminal_hash,expected_child_terminal_hash:p.child_terminal_hash,expected_command_sha256:p.command_sha256,observed_exit_code:0};
 assert.equal(accept(start,done,input),true);
 for(const field of ['operation_id','expected_terminal_hash','expected_child_terminal_hash','expected_command_sha256'])assert.equal(accept(start,done,{...input,[field]:'different'}),false);
 for(const change of [{exit_code:1},{execution_ok:false},{timed_out:false},{command_sha256:'b'.repeat(64)}])assert.equal(accept(start,{...done,result:{...done.result,...change}},input),false);
 assert.equal(accept({event_hash:'b'.repeat(64)},done,input),false);assert.equal(accept(start,{...done,event_hash:'b'.repeat(64)},input),false);
});


// Synthetic projection fragments exercise the exact-evidence validator.
// The production Journal still independently verifies every event hash.
import { SCOPED_TEST_REJECTION_KIND, REVIEWED_SCOPED_TEST_REJECTION as reviewedTest, validateScopedTestRejectionResolution } from '../../server/src/mcp-scoped-test-rejection-recovery.mjs';
test('reviewed scoped-test rejection accepts only the exact failed pre-dispatch receipt',()=>{
 const p=reviewedTest;
 const workspace_id='dev_workspace_c970190a8f244318a63a83c1',workstream_id='dev_workstream_20261123-123114_fec665e66a94';
 const key='pi-authorized-b3a9e7ca08df78bb50272dc44274c4ef110a994a61c02faaf74ef2620d7c6835';
 const common={workspace_id,workstream_id,operation_id:p.operation_id,operation_type:'mcp_mutation',tool_name:'dev_run_tests',
  request_fingerprint_sha256:p.fingerprint,reconciliation_key:key,targets:[],parent_operation_id:null,diagnostic:{hostname:'fixture',owner_pid:123}};
 const started={...common,sequence:66333,event_hash:p.start_hash,stage:'operation_started'};
 const terminal={...common,sequence:66334,event_hash:p.terminal_hash,stage:'operation_failed',result:{outcome:'ambiguous_effect',reconciliation_required:true}};
 const projection={workspace_id,workstream_id,operation_type:'pi_execution_projection',stage:'operation_completed'};
 const action={capability:'verification.focused',step_id:'focused-test',idempotency_key:key,input:{suite:'mcp_pi_postseal'}};
 const claim={...projection,sequence:66332,event_hash:p.claim_hash,execution_projection:{revision:7,projection_hash:'fixture-projection',
  state:{operation_id:'fixture-operation'},command:{type:'tool_call_started'},intent:{requested_actions:[action]},
  runtime:{owner:{hostname:'fixture',pid:123},active_call:{mutation:true,step_id:'focused-test',idempotency_key:key,input_hash:'fixture-input'}}}};
 const receipt={...projection,sequence:66336,event_hash:p.receipt_hash,execution_projection:{revision:8,previous_projection_hash:'fixture-projection',
  state:{operation_id:'fixture-operation',status:'DECISION_REQUIRED',completed_steps:[]},runtime:{owner:null,active_call:null},
  command:{type:'decision_requested',code:'TOOL_REPORTED_FAILURE',receipt:{step_id:'focused-test',input_hash:'fixture-input',original_response_available:true,
   evidence:{isError:true,_meta:{operation_id:p.operation_id,reconciliation_key:key},content:[{type:'text',text:p.error}]}}}}};
 const events=[claim,started,terminal,receipt],input={resolution_kind:SCOPED_TEST_REJECTION_KIND,operation_id:p.operation_id,
  expected_terminal_hash:p.terminal_hash,request_fingerprint_sha256:p.fingerprint,decision_owner:'GPT',decision_id:'gpt-fixture',reason:'Exact rejected test receipt'};
 assert.equal(validateScopedTestRejectionResolution(events,input).terminal,terminal);
 const invalid=[
  e=>e.pop(),
  e=>e[0].execution_projection.intent.requested_actions[0].input.suite='all',
  e=>e[1].event_hash='0'.repeat(64),
  e=>e[2].result.outcome='intended_effect_observed',
  e=>e[3].execution_projection.command.receipt.evidence.content[0].text='some other error',
  e=>e[3].execution_projection.command.receipt.evidence.isError=false,
  e=>e[3].execution_projection.state.completed_steps.push('focused-test'),
  e=>e[3].execution_projection.runtime.owner={pid:123},
  e=>e.push({parent_operation_id:p.operation_id,stage:'operation_started',operation_type:'test_evidence'}),
  e=>e.push({...e[2]}),
 ];
 for(const mutate of invalid){const copy=structuredClone(events);mutate(copy);assert.throws(()=>validateScopedTestRejectionResolution(copy,input),/UNSAFE_SCOPED_TEST_REJECTION_RESOLUTION/);}
 for(const change of [{operation_id:'different-operation'},{decision_owner:'Pi'},{force:true},{expected_terminal_hash:'0'.repeat(64)}])
  assert.throws(()=>validateScopedTestRejectionResolution(events,{...input,...change}),/UNSAFE_SCOPED_TEST_REJECTION_RESOLUTION/);
});
test('reviewed test rejection never resolves an unrelated or empty Journal',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'scoped-test-rejection-empty-'));
 const j=createDevOperationJournalService({storageRoot:root});const p=reviewedTest;
 const input={resolution_kind:SCOPED_TEST_REJECTION_KIND,operation_id:p.operation_id,expected_terminal_hash:p.terminal_hash,
  request_fingerprint_sha256:p.fingerprint,decision_owner:'GPT',decision_id:'gpt-empty-fixture',reason:'No matching evidence'};
 await assert.rejects(j.inspectScopedTestRejectionMutation(input),/UNSAFE_SCOPED_TEST_REJECTION_RESOLUTION/);
 await assert.rejects(j.resolveScopedTestRejectionMutation(input),/UNSAFE_SCOPED_TEST_REJECTION_RESOLUTION/);
 assert.equal((await j.status()).latest_sequence,0);
});

import {preserveScopedTestPreDispatchFailure} from '../../server/src/mcp-scoped-test-rejection-recovery.mjs';
import {fingerprintMcpMutationRequest as scopedFingerprint} from '../../server/src/mcp-operation-reconciliation-context.mjs';
import {createDevTestRunner as scopedTestRunner} from '../../server/src/mcp-development-test-tools.mjs';
import {rm as scopedRm} from 'node:fs/promises';
import scopedFs from 'node:fs';
import {syncBuiltinESMExports as scopedSync} from 'node:module';
async function scopedRejectionFixture(t) {
 const root=await mkdtemp(path.join(os.tmpdir(),'scoped-test-predispatch-'));
 t.after(()=>scopedRm(root,{recursive:true,force:true}));
 const storageRoot=path.join(root,'journal'),j=createDevOperationJournalService({storageRoot});
 const input={suite:'mcp_multi_project_git'};
 const run=scopedTestRunner({multiProjectRelease:{enabled:false}});
 const context=key=>({tool_name:'dev_run_tests',reconciliation_key:key,
   request_fingerprint_sha256:scopedFingerprint('dev_run_tests',input)});
 const response=error=>preserveScopedTestPreDispatchFailure(error,{isError:true,content:[{type:'text',text:error.message}]});
 return {j,storageRoot,input,run,context,response};
}
test('actual disabled multi-project gate leaves a healthy journal for thrown and wrapped rejection',async t=>{
 const f=await scopedRejectionFixture(t);
 for(const wrapped of [false,true]){
  const c=f.context('scoped-gate-'+wrapped);
  if(wrapped){const r=await f.j.executeReconciled(c,()=>f.run(f.input).catch(f.response));assert.equal(r.value.isError,true);}
  else await assert.rejects(f.j.executeReconciled(c,()=>f.run(f.input)),{code:'MULTI_PROJECT_VERIFICATION_DISABLED'});
  const cold=createDevOperationJournalService({storageRoot:f.storageRoot});
  const r=await cold.executeReconciled(c,()=>assert.fail('must not replay'));
  assert.equal(r.reconciled,true);assert.equal(r.operation.reconciliation_state,'no_effect');
  assert.equal(r.operation.original_result.outcome,'failed_no_effect');assert.equal(r.operation.automatic_replay_allowed,false);
  assert.equal((await cold.status()).health,'healthy');
 }
 assert.equal((await f.j.verify()).events.length,4);
});
test('scoped test error text, serialized witness and cross-operation reuse remain uncertain',async t=>{
 for(const kind of ['text','serialized','reuse']){
  const f=await scopedRejectionFixture(t);let result;
  if(kind==='reuse'){
   let saved;
   await f.j.executeReconciled(f.context('scoped-original'),async()=>saved=await f.run(f.input).catch(f.response));
   result=await f.j.executeReconciled(f.context('scoped-reuse'),()=>saved);
  }else result=await f.j.executeReconciled(f.context('scoped-'+kind),async()=>kind==='text'
   ?{isError:true,content:[{type:'text',text:'MULTI_PROJECT_VERIFICATION_DISABLED'}]}
   :JSON.parse(JSON.stringify(await f.run(f.input).catch(f.response))));
  assert.equal(result.operation.reconciliation_state,'recovery_required');
  assert.equal((await f.j.status()).health,'degraded');
 }
});
test('scoped rejection with a child and a child admitted at terminal CAS cannot prove no effect',async t=>{
 for(const race of [false,true]){
  const f=await scopedRejectionFixture(t);
  const peer=createDevOperationJournalService({storageRoot:f.storageRoot});
  const child=async()=>{const r=await peer.begin({operation_type:'test_run',tool_name:'dev_run_tests'});
   await peer.complete(r.operation_id,{result:{outcome:'intended_effect_observed'}});};
  const original=scopedFs.promises.open;let armed=false,injected=false;
  if(race){scopedFs.promises.open=async function(file,...args){
   if(armed&&String(file)===path.join(f.storageRoot,'append.lock')){
    armed=false;await child();injected=true;
   }return original.call(this,file,...args);
  };scopedSync();}
  let r;
  try{r=await f.j.executeReconciled(f.context('scoped-child-'+race),async()=>{
   const response=await f.run(f.input).catch(f.response);
   if(race)armed=true;else await child();
   return response;
  });}finally{if(race){scopedFs.promises.open=original;scopedSync();}}
  if(race)assert.equal(injected,true);
  assert.equal(r.operation.reconciliation_state,'recovery_required');
  assert.equal(r.operation.original_result.outcome,'ambiguous_effect');
 }
});

import { REVIEWED_MP3_SCOPED_TEST_REJECTION as reviewedMP3Test } from '../../server/src/mcp-scoped-test-rejection-recovery.mjs';
test('reviewed MP3 scoped-test rejection binds only its own claim, receipt and source profile',()=>{
 const p=reviewedMP3Test;
 const workspace_id='dev_workspace_4aad67eb4e724ba593611c6a',workstream_id='dev_workstream_20261208-113039_1925d591e176';
 const key='pi-authorized-c41b9cf7598f32a493645f646a4b7e5c0e57c7aacd41dd621e07820afcea4d5d';
 const common={workspace_id,workstream_id,operation_id:p.operation_id,operation_type:'mcp_mutation',tool_name:'dev_run_tests',
  request_fingerprint_sha256:p.fingerprint,reconciliation_key:key,targets:[],parent_operation_id:null,diagnostic:{hostname:'fixture',owner_pid:123}};
 const started={...common,sequence:74143,event_hash:p.start_hash,stage:'operation_started'};
 const terminal={...common,sequence:74144,event_hash:p.terminal_hash,stage:'operation_failed',result:{outcome:'ambiguous_effect',reconciliation_required:true}};
 const projection={workspace_id,workstream_id,operation_type:'pi_execution_projection',stage:'operation_completed'};
 const action={capability:'verification.focused',step_id:'verify-postseal',idempotency_key:key,input:{suite:'mcp_pi_postseal'}};
 const claim={...projection,sequence:74142,event_hash:p.claim_hash,execution_projection:{revision:7,projection_hash:'fixture-projection',
  state:{operation_id:'fixture-operation'},command:{type:'tool_call_started'},intent:{requested_actions:[action]},
  runtime:{owner:{hostname:'fixture',pid:123},active_call:{mutation:true,step_id:'verify-postseal',idempotency_key:key,input_hash:'fixture-input'}}}};
 const receipt={...projection,sequence:74146,event_hash:p.receipt_hash,execution_projection:{revision:8,previous_projection_hash:'fixture-projection',
  state:{operation_id:'fixture-operation',status:'DECISION_REQUIRED',completed_steps:[]},runtime:{owner:null,active_call:null},
  command:{type:'decision_requested',code:'TOOL_REPORTED_FAILURE',receipt:{step_id:'verify-postseal',input_hash:'fixture-input',original_response_available:true,
   evidence:{isError:true,_meta:{operation_id:p.operation_id,reconciliation_key:key},content:[{type:'text',text:p.error}]}}}}};
 const events=[claim,started,terminal,receipt],input={resolution_kind:SCOPED_TEST_REJECTION_KIND,operation_id:p.operation_id,
  expected_terminal_hash:p.terminal_hash,request_fingerprint_sha256:p.fingerprint,decision_owner:'GPT',decision_id:'gpt-fixture',reason:'Exact rejected test receipt'};
 assert.equal(validateScopedTestRejectionResolution(events,input).terminal,terminal);
 const invalid=[
  e=>e[0].event_hash=reviewedTest.claim_hash,
  e=>e[0].execution_projection.runtime.active_call.step_id='focused-test',
  e=>e[3].event_hash=reviewedTest.receipt_hash,
  e=>e.pop(),
  e=>e[0].execution_projection.intent.requested_actions[0].input.suite='all',
  e=>e[1].event_hash='0'.repeat(64),
  e=>e[2].result.outcome='intended_effect_observed',
  e=>e[3].execution_projection.command.receipt.evidence.content[0].text='some other error',
  e=>e[3].execution_projection.command.receipt.evidence.isError=false,
  e=>e[3].execution_projection.state.completed_steps.push('verify-postseal'),
  e=>e[3].execution_projection.runtime.owner={pid:123},
  e=>e.push({parent_operation_id:p.operation_id,stage:'operation_started',operation_type:'test_evidence'}),
  e=>e.push({...e[2]}),
 ];
 for(const mutate of invalid){const copy=structuredClone(events);mutate(copy);assert.throws(()=>validateScopedTestRejectionResolution(copy,input),/UNSAFE_SCOPED_TEST_REJECTION_RESOLUTION/);}
 for(const change of [{operation_id:'different-operation'},{operation_id:reviewedTest.operation_id},{decision_owner:'Pi'},{force:true},{expected_terminal_hash:'0'.repeat(64)}])
  assert.throws(()=>validateScopedTestRejectionResolution(events,{...input,...change}),/UNSAFE_SCOPED_TEST_REJECTION_RESOLUTION/);
});

// Synthetic fragments only: production reconciliation still verifies the actual chain.
import { REVIEWED_TRPG_SCOPED_TEST_REJECTION as reviewedTRPGTest } from '../../server/src/mcp-scoped-test-rejection-recovery.mjs';
test('reviewed TRPG scoped-test rejection binds only its own claim, receipt, scope and suite',()=>{
 const p=reviewedTRPGTest;
 const workspace_id='dev_workspace_d43f251a989a40c59eaca312',workstream_id='dev_workstream_20261201-020948_ec6a56fc9920';
 const key='pi-authorized-fe62f49b50bb4217cd11d29b73380e2fc0b518f51ebfe992ea9a4d3003309019';
 const common={workspace_id,workstream_id,operation_id:p.operation_id,operation_type:'mcp_mutation',tool_name:'dev_run_tests',
  request_fingerprint_sha256:p.fingerprint,reconciliation_key:key,targets:[],parent_operation_id:null,diagnostic:{hostname:'fixture',owner_pid:123}};
 const started={...common,sequence:68505,event_hash:p.start_hash,stage:'operation_started'};
 const terminal={...common,sequence:68506,event_hash:p.terminal_hash,stage:'operation_failed',result:{outcome:'ambiguous_effect',reconciliation_required:true}};
 const projection={workspace_id,workstream_id,operation_type:'pi_execution_projection',stage:'operation_completed'};
 const action={capability:'verification.focused',step_id:'verify',idempotency_key:key,input:{suite:'mcp_core'}};
 const claim={...projection,sequence:68504,event_hash:p.claim_hash,execution_projection:{revision:7,projection_hash:'fixture-projection',
  state:{operation_id:'fixture-operation'},command:{type:'tool_call_started'},intent:{requested_actions:[action]},
  runtime:{owner:{hostname:'fixture',pid:123},active_call:{mutation:true,step_id:'verify',idempotency_key:key,input_hash:'fixture-input'}}}};
 const receipt={...projection,sequence:68508,event_hash:p.receipt_hash,execution_projection:{revision:8,previous_projection_hash:'fixture-projection',
  state:{operation_id:'fixture-operation',status:'DECISION_REQUIRED',completed_steps:[]},runtime:{owner:null,active_call:null},
  command:{type:'decision_requested',code:'TOOL_REPORTED_FAILURE',receipt:{step_id:'verify',input_hash:'fixture-input',original_response_available:true,
   evidence:{isError:true,_meta:{operation_id:p.operation_id,reconciliation_key:key},content:[{type:'text',text:p.error}]}}}}};
 const events=[claim,started,terminal,receipt],input={resolution_kind:SCOPED_TEST_REJECTION_KIND,operation_id:p.operation_id,
  expected_terminal_hash:p.terminal_hash,request_fingerprint_sha256:p.fingerprint,decision_owner:'GPT',decision_id:'gpt-fixture',reason:'Exact rejected test receipt'};
 assert.equal(validateScopedTestRejectionResolution(events,input).terminal,terminal);
 const invalid=[
  e=>e[0].execution_projection.intent.requested_actions[0].input.suite='mcp_pi_postseal',
  e=>e.forEach(x=>x.workspace_id='dev_workspace_000000000000000000000000'),
  e=>e.forEach(x=>x.workstream_id='dev_workstream_20261201-020948_000000000000'),
  e=>e[0].event_hash=reviewedTest.claim_hash,
  e=>e[0].execution_projection.runtime.active_call.step_id='focused-test',
  e=>e[3].event_hash=reviewedTest.receipt_hash,
  e=>e.pop(),
  e=>e[0].execution_projection.intent.requested_actions[0].input.suite='all',
  e=>e[1].event_hash='0'.repeat(64),
  e=>e[2].result.outcome='intended_effect_observed',
  e=>e[3].execution_projection.command.receipt.evidence.content[0].text='some other error',
  e=>e[3].execution_projection.command.receipt.evidence.isError=false,
  e=>e[3].execution_projection.state.completed_steps.push('verify'),
  e=>e[3].execution_projection.runtime.owner={pid:123},
  e=>e.push({parent_operation_id:p.operation_id,stage:'operation_started',operation_type:'test_evidence'}),
  e=>e.push({...e[2]}),
 ];
 for(const mutate of invalid){const copy=structuredClone(events);mutate(copy);assert.throws(()=>validateScopedTestRejectionResolution(copy,input),/UNSAFE_SCOPED_TEST_REJECTION_RESOLUTION/);}
 for(const change of [{operation_id:'different-operation'},{operation_id:reviewedTest.operation_id},{decision_owner:'Pi'},{force:true},{expected_terminal_hash:'0'.repeat(64)}])
  assert.throws(()=>validateScopedTestRejectionResolution(events,{...input,...change}),/UNSAFE_SCOPED_TEST_REJECTION_RESOLUTION/);
});
