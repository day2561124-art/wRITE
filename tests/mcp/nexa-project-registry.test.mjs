import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createNexaProjectRegistry } from "../../server/src/nexa-project-registry.mjs";

// The native Git verification runner supplies this exact staged executable.
// Ordinary local tests may use host Git; an isolated run must never fall back.
function fixtureGitExecutable(env=process.env) {
  const tools=env.NEXA_SANDBOX_TOOLCHAIN, pinned=env.NEXA_REVIEWED_GIT_EXECUTABLE;
  if(tools===undefined&&pinned===undefined)return "git";
  if(typeof tools!=="string"||!path.isAbsolute(tools)||path.resolve(tools)!==tools||
      typeof pinned!=="string"||pinned!==path.join(tools,"reviewed-git","cmd","git.exe"))
    throw new Error("REVIEWED_GIT_FIXTURE_BINDING_REQUIRED");
  return pinned;
}
const gitExecutable=fixtureGitExecutable();
const fixtureGitEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/iu.test(k)));
Object.assign(fixtureGitEnv,{GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
  GIT_TERMINAL_PROMPT:"0",GIT_OPTIONAL_LOCKS:"0",GIT_ALLOW_PROTOCOL:""});
const { execWithFixedGitFileCapture, usesFixedGitFileCapture } = await import("../../server/src/nexa-appcontainer-pipe-drain.mjs");
const fixtureGit=(args)=>usesFixedGitFileCapture(gitExecutable)
  ? execWithFixedGitFileCapture(gitExecutable,args,{env:fixtureGitEnv,timeout:10000,windowsHide:true}).stdout
  : execFileSync(gitExecutable,args,{env:fixtureGitEnv,timeout:10000,windowsHide:true});
const makeRegistry=options=>createNexaProjectRegistry({...options,gitExecutable});

async function fixture(t) {
  const root=await realpath(await mkdtemp(path.join(tmpdir(),"nexa-mp-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=path.join(root,"state"); await mkdir(store);
  const catalog={};
  for(const key of ["writer_workbench","world"]) {
    const dir=path.join(root,key); await mkdir(dir);
    fixtureGit(["init","-q","--template=",dir]);
    const remote="https://github.com/example/"+key+".git";
    fixtureGit(["-C",dir,"remote","add","origin",remote]);
    catalog[key]={root:dir,remote,branch:"main",profile:"node",legacy:key==="writer_workbench"};
  }
  const authorize=({principal})=>principal==="operator";
  const make=()=>makeRegistry({storageRoot:store,catalog,authorize});
  return {store,catalog,make,principal:"operator"};
}
const code=c=>({code:c});
test("initialize, register, activate, restart, independent roots and legacy ID",async t=>{
  const f=await fixture(t); const r=f.make(); const principal=f.principal;
  await assert.rejects(r.list({principal}),code("REGISTRY_NOT_INITIALIZED"));
  await r.initialize({principal});
  await assert.rejects(r.initialize({principal}),code("REGISTRY_ALREADY_INITIALIZED"));
  const a=await r.register({principal,catalog_key:"writer_workbench",expected_revision:0});
  assert.equal(a.project_id,"writer_workbench");
  await assert.rejects(r.resolve({principal,project_id:a.project_id,repository_id:a.repository_id}),code("PROJECT_NOT_ACTIVE"));
  const b=await r.register({principal,catalog_key:"world",expected_revision:1});
  assert.notEqual(a.repository_id,b.repository_id);
  await r.activate({principal,project_id:a.project_id,expected_revision:2});
  await r.activate({principal,project_id:b.project_id,expected_revision:3});
  const restarted=f.make();
  const contexts=await Promise.all([a,b].map(x=>restarted.resolve({principal,project_id:x.project_id,repository_id:x.repository_id})));
  assert.notEqual(contexts[0].root,contexts[1].root);
  assert.notEqual(contexts[0].state_namespace,contexts[1].state_namespace);
  assert.equal(contexts[0].registry_revision,4);
  assert.equal(Object.hasOwn((await restarted.list({principal})).projects[0],"root"),false);
  await assert.rejects(restarted.resolve({principal,project_id:a.project_id,repository_id:b.repository_id}),code("REPOSITORY_SCOPE_MISMATCH"));
  await assert.rejects(restarted.resolve({principal,project_id:a.project_id,repository_id:a.repository_id,expected_project_revision:1}),code("STALE_REGISTRY_REVISION"));
});
test("denied registration, duplicate identity, stale revision and unknown entry",async t=>{
  const f=await fixture(t);const r=f.make();const principal=f.principal;
  await assert.rejects(r.initialize({principal:"guest"}),code("PERMISSION_DENIED"));
  await r.initialize({principal});
  await assert.rejects(r.register({principal:"guest",catalog_key:"world",expected_revision:0}),code("PERMISSION_DENIED"));
  await assert.rejects(r.register({principal,catalog_key:"missing",expected_revision:0}),code("UNKNOWN_CATALOG_ENTRY"));
  await r.register({principal,catalog_key:"world",expected_revision:0});
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:0}),code("STALE_REGISTRY_REVISION"));
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:1}),code("PROJECT_ALREADY_REGISTERED"));
  assert.equal((await r.list({principal})).revision,1);
});
test("remote drift and push remote override fail closed",async t=>{
  const f=await fixture(t);const r=f.make();const principal=f.principal;
  await r.initialize({principal});
  const a=await r.register({principal,catalog_key:"world",expected_revision:0});
  await r.activate({principal,project_id:a.project_id,expected_revision:1});
  fixtureGit(["-C",f.catalog.world.root,"remote","set-url","--push","origin","https://github.com/example/other.git"]);
  await assert.rejects(r.resolve({principal,project_id:a.project_id,repository_id:a.repository_id}),code("REPOSITORY_IDENTITY_MISMATCH"));
});
test("corrupt registry and existing lock are never silently reset",async t=>{
  const f=await fixture(t);const r=f.make();const principal=f.principal;
  await r.initialize({principal});
  const p=path.join(f.store,"registry.json");
  const original=await readFile(p,"utf8");
  await writeFile(path.join(f.store,"registry.lock"),"fixture");
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:0}),code("REGISTRY_LOCKED"));
  assert.equal(await readFile(p,"utf8"),original);
  await rm(path.join(f.store,"registry.lock"));
  await writeFile(p,"{}");
  await assert.rejects(r.list({principal}),code("CORRUPT_REGISTRY"));
  await assert.rejects(r.initialize({principal}),code("REGISTRY_ALREADY_INITIALIZED"));
});
test("catalog rejects overlapping roots and state storage",async t=>{
  const f=await fixture(t);const authorize=()=>true;
  assert.throws(()=>makeRegistry({storageRoot:f.store,catalog:{...f.catalog,other:{...f.catalog.world,remote:"https://github.com/example/other.git"}},authorize}),code("CATALOG_COLLISION"));
  assert.throws(()=>makeRegistry({storageRoot:f.catalog.world.root,catalog:f.catalog,authorize}),code("STATE_REPOSITORY_OVERLAP"));
});
test("authorization revoked during observation rejects writes and context resolution",async t=>{
  const f=await fixture(t); const principal=f.principal;
  let actionToRevoke=null, checks=0;
  const r=makeRegistry({storageRoot:f.store,catalog:f.catalog,authorize:({action})=>action!==actionToRevoke || ++checks===1});
  await r.initialize({principal});
  actionToRevoke="register";
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:0}),code("PERMISSION_DENIED"));
  assert.equal((await r.list({principal})).revision,0);
  actionToRevoke=null;
  const a=await r.register({principal,catalog_key:"world",expected_revision:0});
  actionToRevoke="activate"; checks=0;
  await assert.rejects(r.activate({principal,project_id:a.project_id,expected_revision:1}),code("PERMISSION_DENIED"));
  assert.equal((await r.list({principal})).revision,1);
  actionToRevoke=null;
  await r.activate({principal,project_id:a.project_id,expected_revision:1});
  actionToRevoke="resolve"; checks=0;
  await assert.rejects(r.resolve({principal,project_id:a.project_id,repository_id:a.repository_id}),code("PERMISSION_DENIED"));
});
test("retirement requires lifecycle fence, preserves history and rejects new contexts",async t=>{
  const f=await fixture(t); const principal=f.principal;
  const r=f.make(); await r.initialize({principal});
  const a=await r.register({principal,catalog_key:"world",expected_revision:0});
  await r.activate({principal,project_id:a.project_id,expected_revision:1});
  const args={principal,project_id:a.project_id,expected_revision:2};
  await assert.rejects(r.retire(args),code("RETIREMENT_FENCE_REQUIRED"));
  let busy=true, released=0, revoked=false, revokeOnAcquire=false;
  const fenced=makeRegistry({storageRoot:f.store,catalog:f.catalog,authorize:({action})=>action!=="retire" || !revoked,
    acquireRetirementFence:async scope=>{
      assert.equal(scope.project_id,a.project_id); assert.equal(scope.repository_id,a.repository_id);
      if(busy) return null;
      if(revokeOnAcquire) revoked=true;
      return async()=>{released++;};
    }});
  await assert.rejects(fenced.retire(args),code("PROJECT_OPERATIONS_ACTIVE"));
  busy=false; revokeOnAcquire=true;
  await assert.rejects(fenced.retire(args),code("PERMISSION_DENIED"));
  assert.equal(released,1); assert.equal((await r.list({principal})).revision,2);
  revoked=false; revokeOnAcquire=false;
  const retired=await fenced.retire(args);
  assert.equal(retired.state,"retired"); assert.equal(released,2);
  assert.equal((await f.make().list({principal})).projects[0].project_id,a.project_id);
  await assert.rejects(r.resolve({principal,project_id:a.project_id,repository_id:a.repository_id}),code("PROJECT_NOT_ACTIVE"));
  await assert.rejects(r.register({principal,catalog_key:"world",expected_revision:3}),code("PROJECT_ALREADY_REGISTERED"));
});
test("legacy project cannot retire before migration and unknown projects fail closed",async t=>{
  const f=await fixture(t); const principal=f.principal; const r=f.make();
  await r.initialize({principal});
  const a=await r.register({principal,catalog_key:"writer_workbench",expected_revision:0});
  await assert.rejects(r.retire({principal,project_id:a.project_id,expected_revision:1}),code("LEGACY_RETIREMENT_DISABLED"));
  await assert.rejects(r.resolve({principal,project_id:"unknown",repository_id:a.repository_id}),code("PROJECT_NOT_FOUND"));
});
test("interrupted registry writer blocks new contexts without deleting lock or staged bytes",async t=>{
  const f=await fixture(t);const principal=f.principal;const r=f.make();
  await r.initialize({principal});
  const a=await r.register({principal,catalog_key:"world",expected_revision:0});
  await r.activate({principal,project_id:a.project_id,expected_revision:1});
  const args={principal,project_id:a.project_id,repository_id:a.repository_id};
  const lock=path.join(f.store,"registry.lock"), staging=path.join(f.store,"registry-interrupted.tmp");
  const original=await readFile(path.join(f.store,"registry.json"),"utf8");
  await writeFile(lock,"interrupted writer"); await writeFile(staging,"partial write");
  const restarted=f.make();
  await assert.rejects(restarted.resolve(args),code("REGISTRY_LOCKED"));
  await assert.rejects(restarted.register({principal,catalog_key:"writer_workbench",expected_revision:2}),code("REGISTRY_LOCKED"));
  assert.equal(await readFile(lock,"utf8"),"interrupted writer");
  assert.equal(await readFile(staging,"utf8"),"partial write");
  assert.equal(await readFile(path.join(f.store,"registry.json"),"utf8"),original);
  assert.equal((await restarted.list({principal})).revision,2);
});
test("concurrent registry writes admit at most one revision and preserve the other project",async t=>{
  const f=await fixture(t);const principal=f.principal;const r=f.make(); await r.initialize({principal});
  const results=await Promise.allSettled([r,f.make()].map((x,i)=>x.register({principal,catalog_key:i===0?"world":"writer_workbench",expected_revision:0})));
  assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
  const denied=results.find(x=>x.status==="rejected");
  assert.ok(["REGISTRY_LOCKED","STALE_REGISTRY_REVISION"].includes(denied.reason.code));
  assert.equal((await r.list({principal})).revision,1);
  assert.equal((await r.list({principal})).projects.length,1);
});

test("isolated fixture requires exact reviewed Git path and never falls back",()=>{
  const tools=path.resolve("fixture-tools"), expected=path.join(tools,"reviewed-git","cmd","git.exe");
  assert.equal(fixtureGitExecutable({}),"git");
  assert.equal(fixtureGitExecutable({NEXA_SANDBOX_TOOLCHAIN:tools,NEXA_REVIEWED_GIT_EXECUTABLE:expected}),expected);
  for(const env of [{NEXA_SANDBOX_TOOLCHAIN:tools},{NEXA_REVIEWED_GIT_EXECUTABLE:expected},
    {NEXA_SANDBOX_TOOLCHAIN:tools,NEXA_REVIEWED_GIT_EXECUTABLE:"git"},
    {NEXA_SANDBOX_TOOLCHAIN:tools,NEXA_REVIEWED_GIT_EXECUTABLE:path.join(tools,"other","git.exe")},
    {NEXA_SANDBOX_TOOLCHAIN:"relative",NEXA_REVIEWED_GIT_EXECUTABLE:expected}])
    assert.throws(()=>fixtureGitExecutable(env),/REVIEWED_GIT_FIXTURE_BINDING_REQUIRED/);
});
