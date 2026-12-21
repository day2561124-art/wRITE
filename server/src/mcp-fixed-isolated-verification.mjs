import path from "node:path";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { assertExistingSafePath, decodeText } from "./mcp-development-readonly-tools.mjs";
import { prepareAppContainerPowerShell } from "./mcp-powershell-appcontainer.mjs";

// A fixed, explicitly named subset of the existing VA-9 hermetic tests.
// No caller-selected command, paths, timeout, toolchain, or output files.
// The host-only suites remain unavailable in the scoped dispatcher.
export const FIXED_ISOLATED_SUITE = "mcp_hermetic_core";
export const FIXED_ISOLATED_SOURCE_PATHS = Object.freeze([
  "tests/tools/mcp-hermetic-core.test.mjs",
  "tests/mcp/mcp-verification-failure-classifier.test.mjs",
  "tests/mcp/mcp-verification-controlled-retry.test.mjs",
  "server/src/mcp-verification-failure-classifier.mjs",
  "server/src/mcp-verification-controlled-retry.mjs",
]);
export const FIXED_MANIFEST_SUITE = "mcp_hermetic_manifest";
export const FIXED_MANIFEST_SOURCE_PATHS = Object.freeze([
  "tests/mcp/mcp-verification-manifest.test.mjs",
  "server/src/mcp-verification-manifest.mjs",
  "server/src/mcp-verification-failure-classifier.mjs",
]);
export const FIXED_ISOLATED_TIMEOUT_MS = 120_000;
export const isMultiProjectIsolatedSuite = suite => ["mcp_multi_project_core","mcp_multi_project_git","mcp_jfix_core","mcp_jfix_git"].includes(suite);
export const isFixedIsolatedSuite = suite => suite === FIXED_ISOLATED_SUITE || suite === FIXED_MANIFEST_SUITE || isMultiProjectIsolatedSuite(suite);

function reject(code) {
  throw Object.assign(new Error(code), { code });
}

export function fixedIsolatedVerificationPlan(suite, context) {
  if (!isFixedIsolatedSuite(suite)) reject("ISOLATED_VERIFICATION_REQUIRED");
  if (isMultiProjectIsolatedSuite(suite)) reject("MULTI_PROJECT_PROFILE_REQUIRED");
  const manifestSuite = suite === FIXED_MANIFEST_SUITE;
  if (context?.workspace_type !== "isolated_worktree" ||
      context.workstream_state !== "active" || context.lifecycle_state !== "active" ||
      context.healthy !== true || context.mutation_allowed !== true ||
      typeof context.root !== "string" || !path.isAbsolute(context.root)) {
    reject("ISOLATED_WORKSPACE_REQUIRED");
  }
  return {
    context,
    cwd: context.root,
    command: manifestSuite
      ? "& (Join-Path $env:NEXA_SANDBOX_TOOLCHAIN 'node.exe') (Join-Path $env:NEXA_SANDBOX_WORK 'tests/mcp/mcp-verification-manifest.test.mjs')"
      : "& (Join-Path $env:NEXA_SANDBOX_TOOLCHAIN 'node.exe') (Join-Path $env:NEXA_SANDBOX_WORK 'tests/tools/mcp-hermetic-core.test.mjs')",
    timeoutMs: FIXED_ISOLATED_TIMEOUT_MS,
    sandbox_paths: [...(manifestSuite ? FIXED_MANIFEST_SOURCE_PATHS : FIXED_ISOLATED_SOURCE_PATHS)],
    sandbox_directories: [],
    output_paths: [],
    toolchain: "node",
    fixedHermeticCore: !manifestSuite,
    fixedVerificationManifest: manifestSuite,
  };
}

// Reproduce the staging manifest from independently observed workspace bytes.
// The sandbox receipt must bind the exact suite sources, not merely a file count.
const sha256 = value => createHash("sha256").update(value).digest("hex");
async function observeInputManifest(root, paths) {
  const entries = [];
  for (const file of paths) {
    const target = path.join(root, file);
    await assertExistingSafePath(target, "Fixed verification source", root);
    const info = await lstat(target);
    if (!info.isFile() || info.size > 256 * 1024) reject("INVALID_FIXED_VERIFICATION_SOURCE");
    const bytes = await readFile(target);
    if (bytes.length > 256 * 1024) reject("INVALID_FIXED_VERIFICATION_SOURCE");
    decodeText(bytes, "Fixed verification source");
    entries.push({ path: file, sha256: sha256(bytes), bytes: bytes.length });
  }
  return sha256(JSON.stringify(entries));
}

// This is a trusted server-side runner, not an additional authorization source.
// The enclosing dev_run_tests handler continues to own Journal admission,
// snapshot provenance and durable completion.
export async function runFixedIsolatedVerification({ suite, context, prepare = prepareAppContainerPowerShell,
  multiProjectRelease, withPrepared, authorizeLaunch, authorizePostRead } = {}) {
  // Multi-project modes remain opt-in by release-owned configuration. No
  // request data, workspace file or inherited PATH can grant this authority.
  if (isMultiProjectIsolatedSuite(suite)) {
    if (multiProjectRelease?.enabled !== true) reject("MULTI_PROJECT_VERIFICATION_DISABLED");
    const {multiProjectVerificationProfile,multiProjectVerificationPlan,verifyMultiProjectIsolationEvidence}=await import("./nexa-multi-project-verification.mjs");
    const p=multiProjectVerificationPlan(suite,context);
    const git=multiProjectVerificationProfile(suite).requires_reviewed_git;
    const jfix=suite==="mcp_jfix_core"||suite==="mcp_jfix_git";
    const reviewedGit=git?multiProjectRelease.reviewedGit:undefined;
    if(git&&(!reviewedGit||!Buffer.isBuffer(reviewedGit.manifestBytes)||
        !/^[a-f0-9]{64}$/u.test(reviewedGit.approvedManifestSha256??"")||
        sha256(reviewedGit.manifestBytes)!==reviewedGit.approvedManifestSha256))
      reject("REVIEWED_GIT_CONFIGURATION_REQUIRED");
    const expectedManifest=await observeInputManifest(context.root,p.sandbox_paths);
    const prepared=await prepare({context,cwd:p.cwd,command:"fixed native multi-project verification",
      timeoutMs:p.timeoutMs,sandbox_paths:[...p.sandbox_paths],sandbox_directories:[],output_paths:[],
      toolchain:p.toolchain,fixedMultiProjectCore:!jfix&&!git,fixedMultiProjectGit:!jfix&&git,
      fixedJfixCore:jfix&&!git,fixedJfixGit:jfix&&git,
      ...(git?{reviewedGit}: {})});
    // The scoped host admits a Journal effect only after all source and
    // preparation checks. Cleanup covers refused admission and lost grants.
    let closing,started=false,active=true;
    const cleanup=()=>closing??=Promise.resolve().then(()=>prepared.cleanup());
    try {
      if(prepared.manifest?.input_manifest_sha256!==expectedManifest||
          prepared.manifest?.input_file_count!==p.sandbox_paths.length||
          (git&&prepared.manifest?.git_toolchain_manifest_sha256!==reviewedGit.approvedManifestSha256))
        reject("ISOLATED_VERIFICATION_INPUT_CHANGED");
      const claim=()=>{
        if(started||!active)reject("ISOLATED_VERIFICATION_ALREADY_CLOSED");
        started=true;
      };
      const prevented=async()=>{
        await cleanup();
        return Object.freeze({suite,launch_prevented:true,passed:false,cleanup_pending:false,
          workspace_writes:false,input_manifest_sha256:expectedManifest});
      };
      const discard=()=>{claim();return prevented();};
      const launch=async()=>{
        claim();
        if(authorizeLaunch&&await authorizeLaunch()!==true)return prevented();
        const observed=await prepared.run();
        await cleanup();
        const evidence=verifyMultiProjectIsolationEvidence({suite,inputManifestSha256:expectedManifest,
          ...(git?{approvedGitManifestSha256:reviewedGit.approvedManifestSha256}:{}),
          receipt:{...observed,suite,cleanup_pending:false}});
        // A revoked job still has a cleanup proof, but must never read
        // the workspace again or turn missing evidence into a pass.
        let verified;
        if(authorizePostRead){
          verified=await authorizePostRead()===true
            &&await observeInputManifest(context.root,p.sandbox_paths).catch(()=>null)===expectedManifest;
        }else if(await observeInputManifest(context.root,p.sandbox_paths)!==expectedManifest)
          reject("ISOLATED_VERIFICATION_INPUT_CHANGED");
        return {suite,execution_ok:observed.execution_ok===true,passed:evidence.process_passed&&verified!==false,
          ...(authorizePostRead?{post_input_verified:verified}:{}),
          exit_code:observed.exit_code,signal:null,timed_out:observed.timed_out===true,duration_ms:observed.duration_ms,
          stdout:observed.stdout,stderr:observed.stderr,stdout_truncated:observed.stdout_truncated===true,
          stderr_truncated:observed.stderr_truncated===true,isolation_mode:"appcontainer",
          execution_mode:observed.execution_mode,runner_mode:p.runner_mode,toolchain:p.toolchain,
          workspace_writes:false,input_manifest_sha256:expectedManifest,input_file_count:evidence.input_file_count,
          ...(git?{git_toolchain_manifest_sha256:evidence.git_toolchain_manifest_sha256,
            approved_git_toolchain_manifest_sha256:reviewedGit.approvedManifestSha256}:{}),
          cleanup_pending:false,job_terminated:true};
      };
      return await (withPrepared?withPrepared(launch,discard):launch());
    } finally {
      active=false;
      await cleanup();
    }
  }
  const plan = fixedIsolatedVerificationPlan(suite, context);
  const expectedManifest = await observeInputManifest(context.root, plan.sandbox_paths);
  const prepared = await prepare(plan);
  let observed;
  try {
    if (prepared.manifest?.input_manifest_sha256 !== expectedManifest ||
        prepared.manifest?.input_file_count !== plan.sandbox_paths.length) {
      reject("ISOLATED_VERIFICATION_INPUT_CHANGED");
    }
    observed = await prepared.run();
  } finally {
    // A cleanup failure must never become a successful verification receipt.
    await prepared.cleanup();
  }
  const valid = observed?.isolation_mode === "appcontainer" &&
    observed.workspace_writes === false && observed.job_terminated === true &&
    observed.input_file_count === plan.sandbox_paths.length &&
    observed.input_manifest_sha256 === expectedManifest &&
    observed.toolchain === "node" &&
    observed.execution_mode === "fixed_node" &&
    Array.isArray(observed.artifacts) && observed.artifacts.length === 0;
  if (!valid) reject("INVALID_ISOLATED_VERIFICATION_RECEIPT");
  if (await observeInputManifest(context.root, plan.sandbox_paths) !== expectedManifest) reject("ISOLATED_VERIFICATION_INPUT_CHANGED");
  const execution_ok = observed.execution_ok === true;
  const passed = execution_ok && observed.ok === true &&
    observed.exit_code === 0 && observed.timed_out === false;
  return {
    suite, execution_ok, passed,
    exit_code: observed.exit_code,
    signal: null,
    timed_out: observed.timed_out === true,
    duration_ms: observed.duration_ms,
    stdout: observed.stdout, stderr: observed.stderr,
    stdout_truncated: observed.stdout_truncated === true,
    stderr_truncated: observed.stderr_truncated === true,
    isolation_mode: "appcontainer",
    execution_mode: "fixed_node",
    workspace_writes: false,
    input_manifest_sha256: observed.input_manifest_sha256,
    input_file_count: observed.input_file_count,
    cleanup_pending: false,
    job_terminated: true,
  };
}
