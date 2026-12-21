import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {tmpdir} from "node:os";
import {mkdtemp,mkdir,realpath,rm,readFile,readdir,writeFile} from "node:fs/promises";
import {createProjectFileTransactions,createProjectWorkstreamTransactions,createTransactionId} from "../../server/src/file-transactions.mjs";
import {createProjectDevelopmentWriteTools} from "../../server/src/mcp-development-write-tools.mjs";
import {createDevOperationJournalService} from "../../server/src/mcp-development-journal-tools.mjs";
import {createHash} from "node:crypto";
async function fixture(t) {
  const root=await realpath(await mkdtemp(path.join(tmpdir(),"tx-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  async function project(c) {
    const id="nexa_project_"+c.repeat(32);
    const state=path.join(root,"state",id),worktree=path.join(root,"worktrees",id);
    const workspace=path.join(worktree,"dev_workspace_"+c.repeat(24));
    await mkdir(state,{recursive:true});await mkdir(workspace,{recursive:true});
    const graph={project_id:id,repository_id:"nexa_repository_"+c.repeat(32),project_revision:1,
      layout:{state_root:state,worktree_root:worktree,transaction_root:path.join(state,"transactions")}};
    return {graph,workspace,tx:createProjectFileTransactions({graph,workspaceRoot:workspace})};
  }
  return {a:await project("a"),b:await project("b")};
}
test("different projects use distinct physical locks and manifests",async t=>{
  const {a,b}=await fixture(t);
  const lock=await a.tx.acquireProjectLock(createTransactionId());
  try {
    const m=await b.tx.commitFileTransaction("fixture",[{filePath:"file.txt",content:"B"}]);
    assert.equal(await readFile(path.join(b.workspace,"file.txt"),"utf8"),"B");
    assert.deepEqual(await readdir(a.tx.storageRoot),["file-write.lock"]);
    assert.deepEqual(await readdir(b.tx.storageRoot),[m.transaction_id+".json"]);
    await assert.rejects(b.tx.releaseProjectLock(lock),/PROJECT_TRANSACTION_LOCK_MISMATCH/);
  } finally {await a.tx.releaseProjectLock(lock);}
  const m=await a.tx.commitFileTransaction("fixture",[{filePath:"file.txt",content:"A"}]);
  assert.equal(await readFile(path.join(a.workspace,"file.txt"),"utf8"),"A");
  assert.deepEqual(await readdir(a.tx.storageRoot),[m.transaction_id+".json"]);
});
test("physical transaction observer distinguishes exact held lease from unrelated writers",async t=>{
  const {a,b}=await fixture(t);
  const {createProjectTransactionObserver}=await import("../../server/src/file-transactions.mjs");
  const observer=createProjectTransactionObserver({graph:a.graph});
  const context={project_id:a.graph.project_id,repository_id:a.graph.repository_id,project_revision:1,
    workspace_id:path.basename(a.workspace),workspace_revision:1,workstream_id:"dev_workstream_20261211-000000_"+"a".repeat(12)};
  assert.equal(await observer.assertTransactionAvailable(context),true);
  const handle=await a.tx.acquireProjectLock(createTransactionId());
  assert.equal(await observer.assertTransactionAvailable(context),false);
  await assert.rejects(b.tx.runWithProjectLock(handle,()=>true),/PROJECT_TRANSACTION_LOCK_MISMATCH/);
  let inherited;
  try {
    await a.tx.runWithProjectLock(handle,async()=>{
      assert.equal(await observer.assertTransactionAvailable(context),true);
      assert.equal(await observer.assertTransactionAvailable({...context,workspace_id:"dev_workspace_"+"c".repeat(24)}),false);
      assert.equal(await observer.assertTransactionAvailable({...context,project_revision:2}),false);
      inherited=()=>observer.assertTransactionAvailable(context);
    });
    assert.equal(await observer.assertTransactionAvailable(context),false);
  } finally{await a.tx.releaseProjectLock(handle);}
  assert.equal(await inherited(),true);
  const replacement=await a.tx.acquireProjectLock(createTransactionId());
  try{assert.equal(await observer.assertTransactionAvailable(context),false);}
  finally{await a.tx.releaseProjectLock(replacement);}
  assert.equal(await observer.assertTransactionAvailable(context),true);
});
test("internal scoped transaction callbacks observe only their own live physical lease",async t=>{
  const {a,b}=await fixture(t);
  const {createProjectTransactionObserver}=await import("../../server/src/file-transactions.mjs");
  const observer=createProjectTransactionObserver({graph:a.graph});
  const other=createProjectTransactionObserver({graph:b.graph});
  const context={project_id:a.graph.project_id,repository_id:a.graph.repository_id,project_revision:1,
    workspace_id:path.basename(a.workspace),workspace_revision:1,workstream_id:"dev_workstream_20261211-000000_"+"a".repeat(12)};
  const visited=[];
  async function observe(stage){
    assert.equal(await observer.assertTransactionAvailable(context),true);
    assert.equal(await observer.assertTransactionAvailable({...context,workspace_id:"dev_workspace_"+"c".repeat(24)}),false);
    assert.equal(await other.assertTransactionAvailable(context),false);
    visited.push(stage);
  }
  let enter,proceed,releaseLater,late;
  const entered=new Promise(r=>{enter=r}),resume=new Promise(r=>{proceed=r}),later=new Promise(r=>{releaseLater=r});
  const tx=createProjectFileTransactions({graph:a.graph,workspaceRoot:a.workspace,beforeEffect:()=>observe("effect")});
  const pending=tx.commitFileTransaction("internal-lease",[{filePath:"lease.txt",
    beforeRead:()=>observe("read"),
    async contentFactory(){
      await observe("content");
      late=later.then(()=>observer.assertTransactionAvailable(context));
      enter();await resume;return "owned";
    },
    afterCommit:()=>observe("commit")}]);
  try {
    await Promise.race([entered,pending.then(()=>{throw new Error("callback missing");})]);
    assert.equal(await observer.assertTransactionAvailable(context),false);
  } finally {proceed();}
  await pending;
  releaseLater();
  assert.equal(await late,false);
  assert.deepEqual(visited,["read","content","effect","commit"]);
  assert.equal(await observer.assertTransactionAvailable(context),true);
  assert.equal(await readFile(path.join(a.workspace,"lease.txt"),"utf8"),"owned");
});
test("rollback reports the original cause and keeps a blocking lock when cleanup also fails",async t=>{
  const {a,b}=await fixture(t),id=createTransactionId(),cause=new Error("injected post-commit failure");
  const target=path.join(a.workspace,"first.txt"),temp=path.join(a.workspace,".second.txt."+id+".1.tmp");
  const result=a.tx.commitFileTransaction("rollback-cleanup",[
    {filePath:"first.txt",content:"owned",async afterCommit(){
      for(const file of [target,temp]){
        await rm(file);await mkdir(file);await writeFile(path.join(file,"foreign"),"protected");
      }
      throw cause;
    }},
    {filePath:"second.txt",content:"staged"}
  ],{transaction_id:id});
  await assert.rejects(result,e=>{
    assert.equal(e.code,"transaction_failed_and_rollback_failed");
    assert.equal(e.cause,cause);
    assert.equal(e.rollbackErrors.length,1);
    assert.equal(e.cleanupErrors.length,1);return true;
  });
  for(const file of [target,temp])assert.equal(await readFile(path.join(file,"foreign"),"utf8"),"protected");
  const report=JSON.parse(await readFile(path.join(a.tx.storageRoot,id+".json"),"utf8"));
  assert.equal(report.status,"rollback_failed");
  assert.equal(report.rollback_errors.length,1);
  assert.equal(report.cleanup_errors.length,1);
  assert.equal(JSON.parse(await readFile(path.join(a.tx.storageRoot,"file-write.lock"),"utf8")).transaction_id,id);
  await b.tx.commitFileTransaction("independent",[{filePath:"ok.txt",content:"ok"}]);
});
test("a missing failure manifest quarantines the project even after successful rollback",async t=>{
  const {a}=await fixture(t),id=createTransactionId(),cause=new Error("injected failure");
  const temp=path.join(a.tx.storageRoot,"."+id+".json."+id+".manifest.tmp");
  await assert.rejects(a.tx.commitFileTransaction("audit-failure",[
    {filePath:"new.txt",content:"data",async afterCommit(){
      await writeFile(temp,"foreign",{flag:"wx"});throw cause;
    }}
  ],{transaction_id:id}),e=>{
    assert.equal(e.code,"transaction_failed_and_rollback_failed");
    assert.equal(e.cause,cause);
    assert.equal(e.manifestError.code,"EEXIST");
    assert.deepEqual(e.rollbackErrors,[]);return true;
  });
  await assert.rejects(readFile(path.join(a.workspace,"new.txt")),{code:"ENOENT"});
  assert.equal(await readFile(temp,"utf8"),"foreign");
  assert.equal(JSON.parse(await readFile(path.join(a.tx.storageRoot,"file-write.lock"),"utf8")).transaction_id,id);
});
test("scoped transaction IDs cannot replace prior evidence or commit a second effect",async t=>{
  const {a}=await fixture(t),id=createTransactionId();
  await a.tx.commitFileTransaction("original",[{filePath:"target",content:"first"}],{transaction_id:id});
  const manifest=path.join(a.tx.storageRoot,id+".json"),before=await readFile(manifest);
  let entered=false;
  await assert.rejects(a.tx.commitFileTransaction("replay",[
    {filePath:"target",content:"second",beforeRead(){entered=true;}}
  ],{transaction_id:id}),{code:"PROJECT_TRANSACTION_ALREADY_RECORDED"});
  assert.equal(entered,false);
  assert.equal(await readFile(path.join(a.workspace,"target"),"utf8"),"first");
  assert.deepEqual(await readFile(manifest),before);
});
test("a changed destination is preserved when a prior step yields",async t=>{
  const {a}=await fixture(t),target=path.join(a.workspace,"second");
  await assert.rejects(a.tx.commitFileTransaction("destination",[
    {filePath:"first",content:"one",afterCommit:()=>writeFile(target,"foreign")},
    {filePath:"second",content:"two"}
  ]),/PROJECT_TRANSACTION_TARGET_CHANGED/);
  assert.equal(await readFile(target,"utf8"),"foreign");
  await assert.rejects(readFile(path.join(a.workspace,"first")),{code:"ENOENT"});
});
test("changed staged bytes cannot be published or removed by cleanup",async t=>{
  const {a}=await fixture(t),id=createTransactionId();
  const temp=path.join(a.workspace,".second."+id+".1.tmp");
  await assert.rejects(a.tx.commitFileTransaction("substitution",[
    {filePath:"first",content:"one",afterCommit:()=>writeFile(temp,"foreign")},
    {filePath:"second",content:"two"}
  ],{transaction_id:id}),{code:"transaction_failed_and_rollback_failed"});
  assert.equal(await readFile(temp,"utf8"),"foreign");
  for(const file of ["first","second"])await assert.rejects(readFile(path.join(a.workspace,file)),{code:"ENOENT"});
  assert.ok((await readdir(a.tx.storageRoot)).includes("file-write.lock"));
});
test("project transaction scope rejects foreign roots and manifest overrides",async t=>{
  const {a,b}=await fixture(t);
  assert.throws(()=>createProjectFileTransactions({graph:a.graph,workspaceRoot:b.workspace}),/PROJECT_TRANSACTION_BINDING_REQUIRED/);
  await assert.rejects(a.tx.commitFileTransaction("foreign",[{filePath:path.join(b.workspace,"foreign.txt"),content:"x"}]));
  await assert.rejects(a.tx.commitFileTransaction("foreign",[{filePath:"file.txt",content:"x"}],{}, {repositoryRoot:b.workspace}),/PROJECT_TRANSACTION_SCOPE_MISMATCH/);
  await assert.rejects(a.tx.commitFileTransaction("foreign",[{filePath:"file.txt",content:"x"}],{test_transaction_dir:b.tx.storageRoot}),/PROJECT_TRANSACTION_METADATA_INVALID/);
  assert.deepEqual(await readdir(a.workspace),[]);assert.deepEqual(await readdir(b.workspace),[]);
});
test("existing rollback stays in the selected workspace and manifest root",async t=>{
  const {a,b}=await fixture(t);
  await writeFile(path.join(a.workspace,"file.txt"),"original");
  await writeFile(path.join(b.workspace,"file.txt"),"other");
  await assert.rejects(a.tx.commitFileTransaction("rollback",[{filePath:"file.txt",content:"changed",
    afterCommit(){throw new Error("fixture rollback");}}]),/fixture rollback/);
  assert.equal(await readFile(path.join(a.workspace,"file.txt"),"utf8"),"original");
  assert.equal(await readFile(path.join(b.workspace,"file.txt"),"utf8"),"other");
  const files=await readdir(a.tx.storageRoot);assert.equal(files.length,1);
  assert.equal(JSON.parse(await readFile(path.join(a.tx.storageRoot,files[0]),"utf8")).status,"rolled_back");
  await assert.rejects(readdir(b.tx.storageRoot),{code:"ENOENT"});
});

function writeFixture(p,{authorize=async()=>true}={}) {
  const b={project_id:p.graph.project_id,repository_id:p.graph.repository_id,project_revision:1,
    workspace_revision:1,workspace_id:path.basename(p.workspace),
    workstream_id:"dev_workstream_20261209-120000_"+p.graph.project_id.at(-1).repeat(12),
    root:p.workspace,workspace_type:"isolated_worktree",healthy:true,lifecycle_state:"active",
    workstream_state:"active",mutation_allowed:true,effect_authorized:false,state_namespace:p.graph.project_id,
    branch:"dev-ws/"+path.basename(p.workspace).slice(14),base_head:"a".repeat(40),current_head:"a".repeat(40)};
  const root=path.join(p.graph.layout.state_root,"journal");
  const journal=createDevOperationJournalService({storageRoot:root,resolutionEvidenceRoot:p.workspace,backgroundRecovery:false});
  const graph={...p.graph,layout:{...p.graph.layout,journal_root:root},services:{journal}};
  let live=b;
  const tools=createProjectDevelopmentWriteTools({graph,projectBinding:b,
    projectRouter:{async resolve(){return live;}},
    authentication:{ok:true,local:false,principal:"fixture"},authorizeDispatch:authorize});
  return {b,journal,tools,setLive:value=>{live=value;}};
}
test("existing create, patch and delete tools use their project journal and transaction scope",async t=>{
  const {a,b}=await fixture(t);
  let guards=0;
  const x=writeFixture(a,{authorize:async()=>{guards++;return true;}}),y=writeFixture(b);
  const input={path:"package.json",workspace_id:x.b.workspace_id};
  await x.tools.dev_create_file({...input,content:"original"});
  await y.tools.dev_create_file({...input,workspace_id:y.b.workspace_id,content:"other"});
  const hash=createHash("sha256").update("original").digest("hex");
  const changed=await x.tools.dev_apply_patch({...input,oldText:"original",newText:"updated",expectedSha256:hash});
  assert.equal(changed.ok,true);
  assert.equal(await readFile(path.join(a.workspace,"package.json"),"utf8"),"updated");
  assert.equal(await readFile(path.join(b.workspace,"package.json"),"utf8"),"other");
  await x.tools.dev_delete_file({...input,expectedSha256:changed.after_sha256});
  await assert.rejects(readFile(path.join(a.workspace,"package.json")),{code:"ENOENT"});
  assert.equal(await readFile(path.join(b.workspace,"package.json"),"utf8"),"other");
  assert.equal((await x.journal.verify()).events.filter(e=>e.stage==="operation_started").length,3);
  assert.equal((await y.journal.verify()).events.filter(e=>e.stage==="operation_started").length,1);
  assert.ok(guards>=9);
});
test("project writes reject foreign workspace, stale scope and missing durable authorization",async t=>{
  const {a,b}=await fixture(t);
  let allowed=true;const x=writeFixture(a,{authorize:async()=>allowed}),y=writeFixture(b);
  const input={path:"package.json",content:"candidate",workspace_id:x.b.workspace_id};
  await assert.rejects(x.tools.dev_create_file({...input,workspace_id:y.b.workspace_id}),/PROJECT_WRITE_SCOPE_MISMATCH/);
  x.setLive({...x.b,workspace_revision:2});
  await assert.rejects(x.tools.dev_create_file(input),/PROJECT_WRITE_SCOPE_MISMATCH/);
  x.setLive(x.b);allowed=false;
  await assert.rejects(x.tools.dev_create_file(input),/DISPATCH_AUTHORITY_REQUIRED/);
  assert.deepEqual(await readdir(a.workspace),[]);
  assert.deepEqual(await readdir(b.workspace),[]);
});

function stateGraph(p) {
  return {...p.graph,repository_root:path.join(path.dirname(path.dirname(p.graph.layout.state_root)),"repo-"+p.graph.project_id),
    layout:{...p.graph.layout,workstream_registry:path.join(p.graph.layout.state_root,"workstreams.json")}};
}
test("workstream state publication uses exact project registry and shared transaction lock",async t=>{
  const {a,b}=await fixture(t),ga=stateGraph(a),gb=stateGraph(b);
  const x=createProjectWorkstreamTransactions({graph:ga}),y=createProjectWorkstreamTransactions({graph:gb});
  await writeFile(x.registryPath,"A");await writeFile(y.registryPath,"B");
  let calls=0;
  const m=await x.publish({transform:bytes=>{assert.equal(bytes.toString(),"A");return Buffer.from("next A");},
    beforeEffect:async()=>{calls++;assert.equal(await readFile(x.registryPath,"utf8"),"A");
      assert.ok((await readdir(a.tx.storageRoot)).includes("file-write.lock"));return true;}});
  assert.equal(calls,1);assert.equal(m.status,"committed");
  assert.deepEqual(m.affected_paths,["workstreams.json"]);
  assert.equal((await x.readRegistryBytes()).toString(),"next A");
  assert.equal((await y.readRegistryBytes()).toString(),"B");
  assert.deepEqual(await readdir(a.tx.storageRoot),[m.transaction_id+".json"]);
  assert.throws(()=>createProjectWorkstreamTransactions({graph:{...ga,layout:{...ga.layout,workstream_registry:y.registryPath}}}),/PROJECT_WORKSTREAM_TRANSACTION_BINDING_REQUIRED/);
  await assert.rejects(x.publish({transform:()=>Buffer.from("denied"),beforeEffect:()=>false}),/PROJECT_LIFECYCLE_FENCE_LOST/);
  assert.equal((await x.readRegistryBytes()).toString(),"next A");
});
test("workstream state publication refuses missing registry, stale bytes and invalid content",async t=>{
  const {a}=await fixture(t),x=createProjectWorkstreamTransactions({graph:stateGraph(a)});
  let calls=0;const guard=()=>{calls++;return true;};
  await assert.rejects(x.publish({transform:()=>Buffer.from("new"),beforeEffect:guard}),{code:"ENOENT"});
  await writeFile(x.registryPath,"old");
  await assert.rejects(x.publish({transform:()=>Buffer.alloc(0),beforeEffect:guard}),/PROJECT_WORKSTREAM_TRANSACTION_CONTENT_INVALID/);
  await assert.rejects(x.publish({transform:async()=>{await writeFile(x.registryPath,"external");return Buffer.from("new");},beforeEffect:guard}),/STALE_PROJECT_WORKSTREAM_REGISTRY/);
  assert.equal(calls,0);assert.equal((await x.readRegistryBytes()).toString(),"external");
});
