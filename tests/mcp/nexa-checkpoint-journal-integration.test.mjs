import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync as hostExecFileSync} from "node:child_process";
import {resolveFixedReviewedGit, execWithFixedGitFileCapture} from "../../server/src/nexa-appcontainer-pipe-drain.mjs";
const execFileSync = (file, args, options) => {
  const pinned = resolveFixedReviewedGit();
  return pinned
    ? execWithFixedGitFileCapture(pinned, args, options).stdout
    : hostExecFileSync(file, args, options);
};
import {randomUUID} from "node:crypto";
import {mkdir,mkdtemp,realpath,readFile,readdir,rm,writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createDevOperationJournalService} from "../../server/src/mcp-development-journal-tools.mjs";
import {createDevCheckpointService} from "../../server/src/mcp-development-checkpoint-tools.mjs";
import {fingerprintMcpMutationRequest} from "../../server/src/mcp-operation-reconciliation-context.mjs";
const tool="dev_workspace_create_checkpoint";
const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/iu.test(k)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",GIT_ALLOW_PROTOCOL:"",GIT_TERMINAL_PROMPT:"0"});
const uid=()=>randomUUID().replaceAll("-","");
async function fixture(t,hooks={}){
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),"nexa-jfix-integration-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repositoryRoot=path.join(root,"repo"),storageRoot=path.join(root,"store"),journalRoot=path.join(root,"journal");
  await mkdir(path.join(repositoryRoot,"tests"),{recursive:true});await mkdir(storageRoot);
  const git=args=>execFileSync(process.platform==="win32"?"git.exe":"git",args,{cwd:repositoryRoot,env:gitEnv,encoding:"utf8",timeout:10000,windowsHide:true}).trim();
  git(["init","-b","main","--template="]);git(["config","user.name","J-FIX integration"]);git(["config","user.email","fixture@example.invalid"]);
  await writeFile(path.join(repositoryRoot,"tests","tracked.txt"),"baseline\n");git(["add","--all"]);git(["commit","-m","baseline"]);
  const head=git(["rev-parse","HEAD"]);await writeFile(path.join(repositoryRoot,"tests","tracked.txt"),"candidate\n");
  const workspace_id="dev_workspace_"+uid().slice(0,24),workstream_id="dev_workstream_20261203-010101_"+uid().slice(0,12);
  const scope={workspace_id,workstream_id};
  const context={...scope,workspace_type:"isolated_worktree",root:repositoryRoot,branch:"main",base_head:head,current_head:head,
    git_dir:path.join(repositoryRoot,".git"),git_common_dir:path.join(repositoryRoot,".git"),lifecycle_state:"active",workstream_state:"active",healthy:true,mutation_allowed:true};
  const journal=createDevOperationJournalService({storageRoot:journalRoot});
  const store=createDevCheckpointService({storageRoot,repositoryRoot,workspaceContextResolver:async()=>context,journal,hooks});
  const input={workspace_id,label:"J-FIX integration fixture"};
  const request={reconciliation_key:"jfix-"+uid(),tool_name:tool,request_fingerprint_sha256:fingerprintMcpMutationRequest(tool,input),resolve_workspace_scope:async()=>scope};
  const create=()=>store.create(input);
  const execute=callback=>journal.executeReconciled(request,callback);
  const response=payload=>({content:[{type:"text",text:JSON.stringify(payload)}]});
  const fresh=()=>createDevOperationJournalService({storageRoot:journalRoot});
  const operation=service=>service.getOperation({reconciliation_key:request.reconciliation_key});
  const hold=async()=>{const lock=path.join(storageRoot,"maintenance.lock");const bytes=JSON.stringify({pid:process.pid,hostname:os.hostname()})+"\n";await writeFile(lock,bytes,{flag:"wx"});return {lock,bytes};};
  return {scope,journal,store,storageRoot,create,execute,response,fresh,operation,request,hold};
}
for(const mode of ["exception","returned_failure"]){
  test("real checkpoint lock contention: "+mode,async t=>{
    const f=await fixture(t),{lock,bytes}=await f.hold();
    if(mode==="exception")await assert.rejects(f.execute(async()=>f.response(await f.create())),{code:"CHECKPOINT_STORE_BUSY"});
    else await f.execute(async()=>{try{await f.create();}catch(error){assert.equal(error.code,"CHECKPOINT_STORE_BUSY");return f.response({ok:false});}assert.fail("expected held lock");});
    const restart=f.fresh(),op=await f.operation(restart);
    assert.equal(op.reconciliation_state,"no_effect");assert.equal(op.original_result.outcome,"failed_no_effect");
    assert.equal(op.automatic_replay_allowed,false);assert.equal(op.safe_to_reinitiate,true);
    const witness=JSON.parse(op.original_result.checkpoint_prepublication_witness);
    assert.equal(witness.parent_operation_id,op.operation_id);assert.equal(witness.workspace_id,f.scope.workspace_id);
    assert.equal(witness.automatic_replay_allowed,false);
    assert.equal((await restart.status()).health,"healthy");assert.equal(await readFile(lock,"utf8"),bytes);
    assert.deepEqual(await readdir(path.join(f.storageRoot,"manifests","checkpoints")),[]);
    let replayed=false;const replay=await restart.executeReconciled(f.request,async()=>{replayed=true;});
    assert.equal(replay.reconciled,true);assert.equal(replayed,false);
  });
}
test("same error code after callback entered remains ambiguous",async t=>{
  const f=await fixture(t,{afterBlobPublish(){throw Object.assign(new Error("after blob"),{code:"CHECKPOINT_STORE_BUSY"});}});
  await assert.rejects(f.execute(async()=>f.response(await f.create())),{code:"CHECKPOINT_STORE_BUSY"});
  const op=await f.operation(f.fresh());assert.equal(op.reconciliation_state,"recovery_required");assert.equal(op.safe_to_reinitiate,false);
  assert.equal((await f.fresh().status()).health,"degraded");
});
test("published identity with later registry failure remains ambiguous",async t=>{
  const f=await fixture(t,{afterIdentityPublishBeforeRegistry(){throw new Error("after identity");}});
  await assert.rejects(f.execute(async()=>f.response(await f.create())),/after identity/);
  const op=await f.operation(f.fresh());assert.equal(op.reconciliation_state,"recovery_required");assert.equal(op.safe_to_reinitiate,false);
  assert.equal((await readdir(path.join(f.storageRoot,"manifests","checkpoints"))).length,1);
});
test("successful actual checkpoint retains legacy success semantics",async t=>{
  const f=await fixture(t);const r=await f.execute(async()=>f.response(await f.create()));
  assert.equal(r.operation.reconciliation_state,"completed");assert.equal((await f.fresh().status()).health,"healthy");
  assert.equal((await readdir(path.join(f.storageRoot,"manifests","checkpoints"))).length,1);
});
test("failed inner checkpoint cannot masquerade as success response",async t=>{
  const f=await fixture(t);await f.hold();
  await assert.rejects(f.execute(async()=>{try{await f.create();}catch(error){assert.equal(error.code,"CHECKPOINT_STORE_BUSY");return f.response({ok:true});}assert.fail("expected held lock");}),/RECONCILIATION_RECOVERY_REQUIRED/);
  const op=await f.operation(f.fresh());assert.equal(op.reconciliation_state,"recovery_required");assert.equal(op.safe_to_reinitiate,false);
});
