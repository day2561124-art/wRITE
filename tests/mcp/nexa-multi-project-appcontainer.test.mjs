import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {fixedMultiProjectRunnerOptions} from "../../server/src/mcp-powershell-appcontainer.mjs";

const reviewedGit={sourceRoot:path.resolve("reviewed-host-fixture"),manifestBytes:Buffer.from("{}"),approvedManifestSha256:"a".repeat(64)};
const git={fixedMultiProjectGit:true,toolchain:"node+reviewed_git",reviewedGit};
test("old fixed and shell modes keep original runner selection",()=>{
  assert.equal(fixedMultiProjectRunnerOptions().runnerMode,null);
  assert.equal(fixedMultiProjectRunnerOptions({fixedHermeticCore:true,toolchain:"node"}).runnerMode,"fixed-hermetic-core");
  assert.equal(fixedMultiProjectRunnerOptions({fixedVerificationManifest:true,toolchain:"node"}).runnerMode,"fixed-verification-manifest");
});
test("fixed core and reviewed Git select separate native modes",()=>{
  assert.equal(fixedMultiProjectRunnerOptions({fixedMultiProjectCore:true,toolchain:"node"}).runnerMode,"fixed-multi-project-core");
  const plan=fixedMultiProjectRunnerOptions(git);
  assert.equal(plan.runnerMode,"fixed-multi-project-git");assert.equal(plan.executionMode,"fixed_node_git");assert.equal(plan.git,true);
});
test("Git can never be attached to a general shell or ordinary fixed mode",()=>{
  for(const o of [{toolchain:"node+reviewed_git",reviewedGit},{fixedHermeticCore:true,toolchain:"node",reviewedGit},
    {fixedMultiProjectCore:true,toolchain:"node",reviewedGit},{fixedMultiProjectGit:true,toolchain:"node+reviewed_git"},
    {...git,reviewedGit:{...reviewedGit,approvedManifestSha256:"bad"}},{...git,fixedHermeticCore:true},
    {...git,fixedMultiProjectGit:"true"},{toolchain:"arbitrary"}])assert.throws(()=>fixedMultiProjectRunnerOptions(o));
});

test("J-FIX native modes are fixed, mutually exclusive and Git-pinned",()=>{
  assert.equal(fixedMultiProjectRunnerOptions({fixedJfixCore:true,toolchain:"node"}).runnerMode,"fixed-jfix-core");
  const jfix={fixedJfixGit:true,toolchain:"node+reviewed_git",reviewedGit};
  const plan=fixedMultiProjectRunnerOptions(jfix);
  assert.equal(plan.runnerMode,"fixed-jfix-git");assert.equal(plan.git,true);assert.equal(plan.executionMode,"fixed_node_git");
  for(const o of [{...jfix,fixedMultiProjectGit:true},{...jfix,fixedJfixCore:true},{...jfix,reviewedGit:undefined},
    {fixedJfixCore:true,toolchain:"node+reviewed_git",reviewedGit},{fixedJfixGit:"true",toolchain:"node+reviewed_git",reviewedGit}])
    assert.throws(()=>fixedMultiProjectRunnerOptions(o));
});
