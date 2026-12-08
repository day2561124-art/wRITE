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
import {createDevCheckpointService} from "../../server/src/mcp-development-checkpoint-tools.mjs";

const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/iu.test(k)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
  GIT_ALLOW_PROTOCOL:"",GIT_TERMINAL_PROMPT:"0"});
async function fixture(t,hooks={},serviceOptions={}) {
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),"checkpoint-proof-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repositoryRoot=path.join(root,"repo"),storageRoot=path.join(root,"store");
  await mkdir(path.join(repositoryRoot,"tests"),{recursive:true});await mkdir(storageRoot);
  const git=(args)=>execFileSync(process.platform==="win32"?"git.exe":"git",args,
    {cwd:repositoryRoot,env:gitEnv,encoding:"utf8",timeout:10000,windowsHide:true}).trim();
  git(["init","-b","main","--template="]);
  git(["config","user.name","Checkpoint Proof Fixture"]);
  git(["config","user.email","fixture@example.invalid"]);
  await writeFile(path.join(repositoryRoot,"tests","tracked.txt"),"baseline\n");
  git(["add","--all"]);git(["commit","-m","baseline"]);
  const head=git(["rev-parse","HEAD"]);
  await writeFile(path.join(repositoryRoot,"tests","tracked.txt"),"candidate\n");
  const workspace_id="dev_workspace_"+randomUUID().replaceAll("-","").slice(0,24);
  const workstream_id="dev_workstream_20261203-010101_"+randomUUID().replaceAll("-","").slice(0,12);
  const context={workspace_id,workstream_id,workspace_type:"isolated_worktree",root:repositoryRoot,
    branch:"main",base_head:head,current_head:head,git_dir:path.join(repositoryRoot,".git"),
    git_common_dir:path.join(repositoryRoot,".git"),lifecycle_state:"active",workstream_state:"active",
    healthy:true,mutation_allowed:true};
  const events=[];
  const journal={
    async begin(input){const operation_id="dev_operation_"+randomUUID().replaceAll("-","");
      events.push({stage:"started",operation_id,input:structuredClone(input)});return {operation_id};},
    async fail(operation_id,input){events.push({stage:"failed",operation_id,input:structuredClone(input)});},
    async complete(operation_id,input){events.push({stage:"completed",operation_id,input:structuredClone(input)});},
    async markDegraded(reason){events.push({stage:"degraded",reason:String(reason)});},
  };
  const service=createDevCheckpointService({storageRoot,repositoryRoot,workspaceContextResolver:async()=>context,journal,hooks,...serviceOptions});
  const create=()=>service.create({workspace_id,label:"proof fixture"});
  return {storageRoot,repositoryRoot,events,create,workspace_id,service};
}
test("real held maintenance lock emits typed no-effect terminal before publication",async t=>{
  const f=await fixture(t);
  const lock=path.join(f.storageRoot,"maintenance.lock");
  const owner=JSON.stringify({pid:process.pid,hostname:os.hostname(),acquired_at:new Date().toISOString()})+"\n";
  await writeFile(lock,owner,{flag:"wx"});
  await assert.rejects(f.create(),{code:"CHECKPOINT_STORE_BUSY"});
  assert.equal(await readFile(lock,"utf8"),owner);
  assert.deepEqual(await readdir(path.join(f.storageRoot,"manifests","checkpoints")),[]);
  assert.deepEqual(await readdir(path.join(f.storageRoot,"manifests","content")),[]);
  assert.deepEqual(await readdir(path.join(f.storageRoot,"blobs","sha256")),[]);
  await assert.rejects(readFile(path.join(f.storageRoot,"registry.json")),{code:"ENOENT"});
  assert.equal(f.events.length,2);
  const [start,failed]=f.events;
  assert.equal(start.stage,"started");assert.equal(failed.stage,"failed");
  assert.equal(failed.operation_id,start.operation_id);
  const r=failed.input.result;
  assert.equal(r.checkpoint_id,start.input.result.checkpoint_id);
  assert.equal(r.checkpoint_visible,false);assert.equal(r.outcome,"failed_no_effect");
  assert.equal(r.reconciliation_required,false);assert.equal(r.error_code,"CHECKPOINT_STORE_BUSY");
  assert.equal(r.failure_phase,"before_maintenance_callback");assert.equal(r.maintenance_callback_entered,false);
});
test("same error code thrown after acquiring lock cannot emit no-effect proof",async t=>{
  const f=await fixture(t,{afterBlobPublish(){throw Object.assign(new Error("fixture injected contention"),{code:"CHECKPOINT_STORE_BUSY"});}});
  await assert.rejects(f.create(),{code:"CHECKPOINT_STORE_BUSY"});
  const failure=f.events.find(e=>e.stage==="failed");
  assert.ok(failure);
  assert.equal(failure.input.result.checkpoint_visible,false);
  assert.equal(Object.hasOwn(failure.input.result,"outcome"),false);
  assert.equal(Object.hasOwn(failure.input.result,"failure_phase"),false);
  await assert.rejects(readFile(path.join(f.storageRoot,"maintenance.lock")),{code:"ENOENT"});
});
test("identity publication failure never claims no effect",async t=>{
  const f=await fixture(t,{afterIdentityPublishBeforeRegistry(){throw Object.assign(new Error("fixture after identity"),{code:"CHECKPOINT_STORE_BUSY"});}});
  await assert.rejects(f.create(),{code:"CHECKPOINT_STORE_BUSY"});
  const terminal=f.events.find(e=>e.stage==="completed");
  assert.ok(terminal);
  assert.equal(terminal.input.result.checkpoint_visible,true);
  assert.equal(terminal.input.result.registry_reconciliation_required,true);
  assert.equal(Object.hasOwn(terminal.input.result,"outcome"),false);
});

const legacyTarget=f=>({operation_id:"dev_operation_"+"1".repeat(32),child_operation_id:"dev_operation_"+"2".repeat(32),
  checkpoint_id:"dev_checkpoint_"+"3".repeat(32),workspace_id:f.workspace_id,workstream_id:"dev_workstream_20261203-010101_123456789abc",
  terminal_hash:"4".repeat(64),journal_head_hash:"5".repeat(64),journal_head_sequence:42});
const trustedAuthority=async target=>({original_owner_quiescent:true,publishers_quiescent:true,produced_link_absent:true,
  terminal_hash:target.terminal_hash,journal_head_hash:target.journal_head_hash});
const lease={assertExclusive:async()=>true};
test("legacy physical observer requires injected authority and never creates missing store state",async t=>{
  const f=await fixture(t);
  await assert.rejects(f.service.inspectLegacyRecoveryStore(legacyTarget(f),lease),{code:"HOST_RECOVERY_AUTHORITY_REQUIRED"});
  assert.deepEqual(await readdir(f.storageRoot),[]);
});
test("legacy physical observer checks existing fixture store without rewriting registry",async t=>{
  const f=await fixture(t,{}, {verifyLegacyRecoveryAuthority:trustedAuthority});
  await f.create(); // synthetic repository and isolated fixture store only
  const registry=path.join(f.storageRoot,"registry.json"), before=await readFile(registry);
  const target=legacyTarget(f), observation=await f.service.inspectLegacyRecoveryStore(target,lease);
  assert.equal(observation.identity_absent,true);assert.equal(observation.cas_integrity_verified,true);
  assert.match(observation.inventory_sha256,/^[a-f0-9]{64}$/u);
  assert.deepEqual(await readFile(registry),before);
  await assert.rejects(readFile(path.join(f.storageRoot,"maintenance.lock")),{code:"ENOENT"});
  await assert.rejects(f.service.inspectLegacyRecoveryStore({...target,checkpoint_id:JSON.parse(before).checkpoints[0].checkpoint_id},lease),
    {code:"LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE"});
});
test("legacy physical observer refuses existing lock and never deletes it",async t=>{
  const f=await fixture(t,{}, {verifyLegacyRecoveryAuthority:trustedAuthority});
  await f.create();
  const lock=path.join(f.storageRoot,"maintenance.lock"), bytes="existing recovery fence\n";
  await writeFile(lock,bytes,{flag:"wx"});
  await assert.rejects(f.service.inspectLegacyRecoveryStore(legacyTarget(f),lease),{code:"CHECKPOINT_STORE_BUSY"});
  assert.equal(await readFile(lock,"utf8"),bytes);
});
