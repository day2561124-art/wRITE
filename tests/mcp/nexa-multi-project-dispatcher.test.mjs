import test from "node:test";
import assert from "node:assert/strict";
import {buildDevelopmentVerificationManifest} from "../../server/src/mcp-verification-manifest.mjs";
import {isFixedIsolatedSuite,runFixedIsolatedVerification,fixedIsolatedVerificationPlan} from "../../server/src/mcp-fixed-isolated-verification.mjs";
const core="mcp_multi_project_core",git="mcp_multi_project_git",pin="a".repeat(64);
const snapshot={workspace_snapshot_id:"b".repeat(64),head:"c".repeat(40),manifest:[],changed_artifact_count:0};
const ctx={workspace_id:"dev_workspace_"+"1".repeat(24),workstream_id:"dev_workstream_20261202-000000_123456789abc"};
const facts=suite=>({suite,execution_ok:true,passed:true,exit_code:0,timed_out:false,
  isolation_mode:"appcontainer",execution_mode:suite===git?"fixed_node_git":"fixed_node",
  runner_mode:suite===git?"fixed-multi-project-git":"fixed-multi-project-core",
  toolchain:suite===git?"node+reviewed_git":"node",input_manifest_sha256:pin,input_file_count:suite===git?57:64,
  job_terminated:true,cleanup_pending:false,workspace_writes:false,post_snapshot_verified:true,
  ...(suite===git?{git_toolchain_manifest_sha256:pin,approved_git_toolchain_manifest_sha256:pin}:{})});
const build=(suiteResult,verificationRoute="fixed_appcontainer")=>buildDevelopmentVerificationManifest({
  workspaceSnapshot:snapshot,workspaceContext:ctx,suiteResult,operationId:"dev_operation_"+"1".repeat(32),
  completedAt:"2026-12-03T00:00:00.000Z",...(verificationRoute?{verificationRoute}:{})});
test("new suites are recognized but default disabled before any preparation",async()=>{
  for(const suite of [core,git]){
    assert.equal(isFixedIsolatedSuite(suite),true);
    assert.throws(()=>fixedIsolatedVerificationPlan(suite,ctx),{code:"MULTI_PROJECT_PROFILE_REQUIRED"});
    await assert.rejects(runFixedIsolatedVerification({suite,context:ctx,prepare:()=>assert.fail("must not prepare")}),
      {code:"MULTI_PROJECT_VERIFICATION_DISABLED"});
  }
});
test("both fixed suites require actual isolated verification route",()=>{
  for(const suite of [core,git]){
    assert.equal(build(facts(suite)).passed,true);
    assert.equal(build(facts(suite),null).passed,false);
  }
});
test("new manifest rejects wrong mode, source count, toolchain, cleanup or snapshot",()=>{
  assert.equal(build({...facts(git),input_file_count:12}).passed,false);
  assert.equal(build({...facts(core),input_file_count:17}).passed,false);
  for(const suite of [core,git])for(const bad of [{input_file_count:0},{runner_mode:"wrong"},
    {toolchain:"wrong"},{execution_mode:"wrong"},{post_snapshot_verified:false},
    {workspace_writes:true},{cleanup_pending:true},{job_terminated:false},{input_manifest_sha256:"bad"}]){
    assert.equal(build({...facts(suite),...bad}).passed,false);
  }
});
test("Git manifest requires exact approved toolchain evidence; core forbids Git evidence",()=>{
  for(const bad of [{git_toolchain_manifest_sha256:undefined},{approved_git_toolchain_manifest_sha256:undefined},
    {git_toolchain_manifest_sha256:"d".repeat(64)}])assert.equal(build({...facts(git),...bad}).passed,false);
  assert.equal(build({...facts(core),git_toolchain_manifest_sha256:pin}).passed,false);
});
test("legacy isolation facts and field shape remain compatible",()=>{
  const old={...facts(core),suite:"mcp_hermetic_core",input_file_count:5};
  delete old.runner_mode;delete old.toolchain;
  const m=build(old);
  assert.equal(m.passed,true);assert.equal(Object.hasOwn(m.isolation_evidence,"runner_mode"),false);
  assert.equal(Object.hasOwn(m.isolation_evidence,"git_toolchain_manifest_sha256"),false);
});

test("J-FIX suites use their own exact file count and runner evidence and remain disabled by default",async()=>{
  for(const isGit of [false,true]){
    const suite=isGit?"mcp_jfix_git":"mcp_jfix_core";
    const r={...facts(isGit?git:core),suite,input_file_count:isGit?54:7,runner_mode:isGit?"fixed-jfix-git":"fixed-jfix-core"};
    assert.equal(isFixedIsolatedSuite(suite),true);
    await assert.rejects(runFixedIsolatedVerification({suite,context:ctx,prepare:()=>assert.fail("must not prepare")}),{code:"MULTI_PROJECT_VERIFICATION_DISABLED"});
    assert.equal(build(r).passed,true);assert.equal(build(r,null).passed,false);
    for(const bad of [{input_file_count:isGit?4:9},{runner_mode:isGit?"fixed-multi-project-git":"fixed-multi-project-core"},
      {post_snapshot_verified:false},{cleanup_pending:true},{workspace_writes:true},{job_terminated:false}])
      assert.equal(build({...r,...bad}).passed,false);
    if(isGit)assert.equal(build({...r,git_toolchain_manifest_sha256:undefined}).passed,false);
    else assert.equal(build({...r,git_toolchain_manifest_sha256:pin}).passed,false);
  }
});
