import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {multiProjectVerificationProfile,multiProjectVerificationPlan,verifyMultiProjectIsolationEvidence,reviewedGitReleaseLayout,loadProductionMultiProjectRelease} from "../../server/src/nexa-multi-project-verification.mjs";

const core="mcp_multi_project_core",git="mcp_multi_project_git",sourcePin="a".repeat(64),gitPin="b".repeat(64);
const err=code=>({code});
const context={workspace_id:"dev_workspace_"+"1".repeat(24),workspace_type:"isolated_worktree",
  lifecycle_state:"active",workstream_state:"active",healthy:true,mutation_allowed:true,root:path.resolve("candidate")};
function receipt(suite) {
  const p=multiProjectVerificationProfile(suite);
  return {suite,isolation_mode:"appcontainer",execution_mode:p.execution_mode,toolchain:p.toolchain,
    runner_mode:p.runner_mode,workspace_writes:false,job_terminated:true,cleanup_pending:false,
    input_manifest_sha256:sourcePin,input_file_count:p.source_paths.length,artifacts:[],
    ...(p.requires_reviewed_git?{git_toolchain_manifest_sha256:gitPin}:{}),
    execution_ok:true,ok:true,exit_code:0,timed_out:false};
}
const evidence=(suite,r,overrides={})=>verifyMultiProjectIsolationEvidence({suite,inputManifestSha256:sourcePin,
  ...(multiProjectVerificationProfile(suite).requires_reviewed_git?{approvedGitManifestSha256:gitPin}:{}),receipt:r,...overrides});
test("two immutable fixed profiles with exact nonoverlapping entrypoints and unique sources",()=>{
  const c=multiProjectVerificationProfile(core),g=multiProjectVerificationProfile(git);
  assert.equal(c.source_paths.length,64);assert.equal(g.source_paths.length,57);
  for(const source of ["server/src/mcp-development-journal-tools.mjs",
    "server/src/mcp-development-checkpoint-tools.mjs","server/src/pi-project-execution-binding.mjs",
    "tests/mcp/nexa-project-file-transactions.test.mjs","tests/mcp/pi-project-execution-journal.test.mjs",
    "tests/mcp/pi-project-reliable-execution.test.mjs"])assert.ok(c.source_paths.includes(source),source);
  const lifecycleSources=["server/src/pi-production-execution-controller.mjs","server/src/mcp-development-journal-tools.mjs","server/src/mcp-development-workstream-tools.mjs","server/src/file-transactions.mjs","server/src/mcp-workstream-prewrite-failure.mjs","server/src/process-control.mjs","server/src/mcp-windows-lock-owner-diagnostics.mjs","server/src/project-paths.mjs","server/src/mcp-operation-reconciliation-context.mjs","server/src/nexa-appcontainer-pipe-drain.mjs"];
  for(const p of [c,g]) for(const source of lifecycleSources) assert.ok(p.source_paths.includes(source),source);
  assert.ok(g.source_paths.includes("server/src/nexa-project-service-factory.mjs"));
  for(const p of [c,g]){
    assert.equal(p.source_paths[0],p.entrypoint);assert.equal(new Set(p.source_paths).size,p.source_paths.length);
    assert.ok(Object.isFrozen(p));assert.ok(Object.isFrozen(p.source_paths));
    assert.ok(p.source_paths.every(x=>!path.isAbsolute(x)&&!x.split("/").includes("..")));
  }
  assert.equal(c.requires_reviewed_git,false);assert.equal(g.requires_reviewed_git,true);
  assert.throws(()=>multiProjectVerificationProfile("toString"),err("UNKNOWN_MULTI_PROJECT_VERIFICATION_SUITE"));
});
test("active isolated workspace required; caller cannot override fixed parameters",()=>{
  const p=multiProjectVerificationPlan(git,{...context,command:"not allowed",timeoutMs:1,toolchain:"arbitrary"});
  assert.equal(p.toolchain,"node+reviewed_git");assert.equal(p.timeoutMs,120000);assert.equal(p.command,undefined);
  assert.deepEqual(p.output_paths,[]);assert.deepEqual(p.sandbox_directories,[]);
  for(const invalid of [{workspace_type:"shared"},{healthy:false},{mutation_allowed:false},{lifecycle_state:"removed"},{workstream_state:"paused"},{workspace_id:"dev_workspace_shared_repository_v1"},{root:"relative"}])
    assert.throws(()=>multiProjectVerificationPlan(core,{...context,...invalid}),err("ISOLATED_WORKSPACE_REQUIRED"));
});
test("source and toolchain pins required and scope-specific",()=>{
  assert.throws(()=>evidence(git,receipt(git),{approvedGitManifestSha256:undefined}),err("MULTI_PROJECT_VERIFICATION_PIN_REQUIRED"));
  assert.throws(()=>evidence(core,receipt(core),{approvedGitManifestSha256:gitPin}),err("MULTI_PROJECT_VERIFICATION_PIN_REQUIRED"));
  assert.throws(()=>evidence(core,receipt(core),{inputManifestSha256:"bad"}),err("MULTI_PROJECT_VERIFICATION_PIN_REQUIRED"));
});
test("receipt must bind suite, runner, sources, reviewed Git, cleanup and isolation",()=>{
  const r=receipt(git);
  for(const change of [{suite:core},{runner_mode:"fixed-hermetic-core"},{execution_mode:"fixed_node"},{toolchain:"node"},
    {input_manifest_sha256:"c".repeat(64)},{input_file_count:3},{git_toolchain_manifest_sha256:"c".repeat(64)},
    {workspace_writes:true},{job_terminated:false},{cleanup_pending:true},{artifacts:[{}]},{isolation_mode:"host"}])
    assert.throws(()=>evidence(git,{...r,...change}),err("INVALID_MULTI_PROJECT_ISOLATION_EVIDENCE"));
  assert.throws(()=>evidence(core,{...receipt(core),git_toolchain_manifest_sha256:gitPin}),err("INVALID_MULTI_PROJECT_ISOLATION_EVIDENCE"));
});
test("successful process evidence is not final gate or authorization",()=>{
  for(const suite of [core,git]){
    const good=evidence(suite,receipt(suite));assert.equal(good.isolation_verified,true);
    assert.equal(good.process_passed,true);assert.equal(good.final_gate_verified,false);
    assert.equal(evidence(suite,{...receipt(suite),exit_code:1}).process_passed,false);
    assert.equal(evidence(suite,{...receipt(suite),timed_out:true}).process_passed,false);
  }
});

test("J-FIX has distinct immutable fixed profiles and exact unique dependencies",()=>{
  const c=multiProjectVerificationProfile("mcp_jfix_core"),g=multiProjectVerificationProfile("mcp_jfix_git");
  assert.equal(c.source_paths.length,7);assert.equal(g.source_paths.length,54);
  assert.ok(g.source_paths.includes("server/src/nexa-appcontainer-pipe-drain.mjs"));
  assert.equal(c.runner_mode,"fixed-jfix-core");assert.equal(g.runner_mode,"fixed-jfix-git");
  for(const p of [c,g]){
    assert.ok(Object.isFrozen(p.source_paths));assert.equal(p.source_paths[0],p.entrypoint);
    assert.equal(new Set(p.source_paths).size,p.source_paths.length);
    assert.equal(evidence(p.suite,receipt(p.suite)).process_passed,true);
    assert.throws(()=>evidence(p.suite,{...receipt(p.suite),runner_mode:p.requires_reviewed_git?"fixed-multi-project-git":"fixed-multi-project-core"}),err("INVALID_MULTI_PROJECT_ISOLATION_EVIDENCE"));
  }
  assert.throws(()=>evidence(g.suite,receipt(g.suite),{approvedGitManifestSha256:undefined}),err("MULTI_PROJECT_VERIFICATION_PIN_REQUIRED"));
});


test("reviewed Git production binding requires protected installed release and independent pin",()=>{
  const pf="C:\\Program Files",maintenance=path.win32.join(pf,"WriterWorkbench-PiMaintenance-v3");
  const releaseRoot=path.win32.join(pf,"NexaRuntimeV3","releases","a".repeat(40));
  const environment={ProgramFiles:pf,NEXA_MANAGED_PROJECT_ROOT:"E:\\managed\\project",
    NEXA_PI_TASK_AUTHORIZATION_ROOT:path.win32.join(maintenance,"grants"),
    NEXA_REVIEWED_GIT_MANIFEST_SHA256:gitPin};
  const input={releaseRoot,environment,platform:"win32",arch:"x64"};
  const layout=reviewedGitReleaseLayout(input);
  assert.equal(layout.sourceRoot,path.win32.join(maintenance,"reviewed-git","bundle"));
  assert.equal(layout.manifestPath,path.win32.join(maintenance,"reviewed-git","manifest.json"));
  assert.equal(layout.approvedManifestSha256,gitPin);assert.ok(Object.isFrozen(layout));
  assert.equal(reviewedGitReleaseLayout({...input,environment:{...environment,NEXA_REVIEWED_GIT_MANIFEST_SHA256:undefined}}),undefined);
  for(const override of [{releaseRoot:environment.NEXA_MANAGED_PROJECT_ROOT},{platform:"linux"},{arch:"arm64"},
    {releaseRoot:path.win32.join(releaseRoot,"sub")},...[
      {NEXA_REVIEWED_GIT_MANIFEST_SHA256:"bad"},{NEXA_PI_TASK_AUTHORIZATION_ROOT:"E:\\grants"},
      {NEXA_MANAGED_PROJECT_ROOT:maintenance},{NEXA_MANAGED_PROJECT_ROOT:pf},
      {NEXA_MANAGED_PROJECT_ROOT:"relative"},{ProgramFiles:"relative"}
    ].map(e=>({environment:{...environment,...e}}))])
    assert.throws(()=>reviewedGitReleaseLayout({...input,...override}),err("REVIEWED_GIT_RELEASE_BINDING_UNVERIFIED"));
  assert.equal(loadProductionMultiProjectRelease({releaseRoot,environment:{}}),undefined);
  const denied=loadProductionMultiProjectRelease({releaseRoot,environment:{NEXA_REVIEWED_GIT_MANIFEST_SHA256:"bad"}});
  assert.equal(denied.enabled,false);assert.equal(denied.code,"REVIEWED_GIT_RELEASE_BINDING_UNVERIFIED");
  assert.equal(denied.reviewedGit,undefined);
});
