import path from "node:path";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { parseReviewedGitManifest } from "./nexa-reviewed-git-toolchain.mjs";

const sha256 = /^[a-f0-9]{64}$/u;
const workspace = /^dev_workspace_[a-f0-9]{24}$/u;
const fail = code => { throw Object.assign(new Error(code), {code}); };
const profile = (suite,entrypoint,files,git=false,family="multi-project") => Object.freeze({
  suite, entrypoint, source_paths:Object.freeze([entrypoint,...files]),
  runner_mode:`fixed-${family}-${git?"git":"core"}`,
  toolchain:git ? "node+reviewed_git" : "node",
  execution_mode:git ? "fixed_node_git" : "fixed_node",
  requires_reviewed_git:git, timeout_ms:120000,
});
// Both isolated suites load the workstream service, including its dynamic
// Pi, journal and checkpoint dependencies. Keep the allowlist explicit.
const scopedRuntime=Object.freeze([
    "server/src/file-transactions.mjs",
    "server/src/git-status-porcelain.mjs",
    "server/src/mcp-development-checkpoint-tools.mjs",
    "server/src/mcp-development-journal-isolation.mjs",
    "server/src/mcp-development-journal-tools.mjs",
    "server/src/mcp-development-readonly-tools.mjs",
    "server/src/mcp-development-transaction-tools.mjs",
    "server/src/mcp-development-workstream-tools.mjs",
    "server/src/mcp-development-write-tools.mjs",
    "server/src/mcp-isolation-lock-exclusion.mjs",
    "server/src/mcp-operation-reconciliation-context.mjs",
    "server/src/mcp-pi-worker-refresh-recovery.mjs",
    "server/src/mcp-powershell-appcontainer.mjs",
    "server/src/mcp-powershell-maintenance-tools.mjs",
    "server/src/mcp-powershell-predispatch-failure.mjs",
    "server/src/mcp-powershell-recovery-resolution.mjs",
    "server/src/mcp-request-tracing.mjs",
    "server/src/mcp-scoped-test-rejection-recovery.mjs",
    "server/src/mcp-startup-index-refresh-recovery.mjs",
    "server/src/mcp-trpg-gateway-restart-resolution.mjs",
    "server/src/mcp-trpg-interrupted-launch-resolution.mjs",
    "server/src/mcp-trpg-supervisor-resume-resolution.mjs",
    "server/src/mcp-windows-lock-owner-diagnostics.mjs",
    "server/src/mcp-workspace-isolation-resolution.mjs",
    "server/src/mcp-workspace-snapshot-authority-ipc.mjs",
    "server/src/mcp-workspace-snapshot-authority.mjs",
    "server/src/mcp-workstream-committed-resolution.mjs",
    "server/src/mcp-workstream-metadata-limit-resolution.mjs",
    "server/src/mcp-workstream-prewrite-failure.mjs",
    "server/src/mcp-workstream-stale-resolution.mjs",
    "server/src/nexa-appcontainer-cleanup-deadline.mjs",
    "server/src/nexa-appcontainer-pipe-drain.mjs",
    "server/src/nexa-checkpoint-failure-adapter.mjs",
    "server/src/nexa-checkpoint-prepublication-proof.mjs",
    "server/src/nexa-project-service-factory.mjs",
    "server/src/nexa-reviewed-git-toolchain.mjs",
    "server/src/pi-execution-contract.mjs",
    "server/src/pi-execution-policy.mjs",
    "server/src/pi-execution-state-store.mjs",
    "server/src/pi-lifecycle-scope.mjs",
    "server/src/pi-mcp-adapter.mjs",
    "server/src/pi-mcp-reliable-adapter.mjs",
    "server/src/pi-production-execution-controller.mjs",
    "server/src/pi-production-execution-route.mjs",
    "server/src/pi-project-execution-binding.mjs",
    "server/src/pi-project-execution-journal.mjs",
    "server/src/pi-reliable-execution-engine.mjs",
    "server/src/pi-reliable-execution-state.mjs",
    "server/src/pi-reliable-execution-store.mjs",
    "server/src/pi-shadow-execution-state.mjs",
    "server/src/pi-task-authorization.mjs",
    "server/src/pi-workstream-bootstrap.mjs",
    "server/src/process-control.mjs",
    "server/src/project-paths.mjs",
]);
const profiles = Object.freeze([
  profile("mcp_multi_project_core","tests/tools/nexa-multi-project-core.test.mjs",[
    "tests/mcp/nexa-project-workspace-router.test.mjs",
    "tests/mcp/nexa-project-service-factory.test.mjs",
    "tests/mcp/nexa-reviewed-git-toolchain.test.mjs",
    "tests/mcp/nexa-multi-project-verification.test.mjs",
    "tests/mcp/nexa-project-file-transactions.test.mjs",
    "tests/mcp/pi-project-execution-journal.test.mjs",
    "tests/mcp/pi-project-reliable-execution.test.mjs",
    "server/src/nexa-project-workspace-router.mjs",
    "server/src/nexa-multi-project-verification.mjs",
    ...scopedRuntime,
  ]),
  profile("mcp_multi_project_git","tests/tools/nexa-multi-project-git.test.mjs",[
    "tests/mcp/nexa-project-registry.test.mjs",
    "server/src/nexa-project-registry.mjs",
    ...scopedRuntime,
  ],true),
  profile("mcp_jfix_core","tests/tools/nexa-jfix-core.test.mjs",[
    "tests/mcp/nexa-checkpoint-prepublication-proof.test.mjs",
    "server/src/nexa-checkpoint-prepublication-proof.mjs",
    "tests/mcp/nexa-checkpoint-failure-adapter.test.mjs",
    "server/src/nexa-checkpoint-failure-adapter.mjs",
    "tests/mcp/nexa-checkpoint-legacy-resolution.test.mjs",
    "server/src/nexa-checkpoint-legacy-resolution.mjs",
  ],false,"jfix"),
  profile("mcp_jfix_git","tests/tools/nexa-jfix-git.test.mjs",[
    "server/src/mcp-development-journal-tools.mjs",
    "server/src/mcp-development-readonly-tools.mjs",
    "server/src/mcp-development-write-tools.mjs",
    "server/src/mcp-development-workstream-tools.mjs",
    "server/src/mcp-operation-reconciliation-context.mjs",
    "server/src/process-control.mjs",
    "server/src/project-paths.mjs",
    "server/src/mcp-request-tracing.mjs",
    "server/src/mcp-development-checkpoint-tools.mjs",
    "server/src/nexa-appcontainer-pipe-drain.mjs",
    "server/src/nexa-checkpoint-failure-adapter.mjs",
    "server/src/nexa-checkpoint-prepublication-proof.mjs",
    "server/src/nexa-checkpoint-legacy-resolution.mjs",
    "server/src/mcp-startup-index-refresh-recovery.mjs",
    "server/src/git-status-porcelain.mjs",
    "server/src/pi-workstream-bootstrap.mjs",
    "server/src/mcp-workspace-isolation-resolution.mjs",
    "server/src/mcp-workstream-prewrite-failure.mjs",
    "server/src/mcp-workstream-stale-resolution.mjs",
    "server/src/mcp-workstream-metadata-limit-resolution.mjs",
    "server/src/mcp-workstream-committed-resolution.mjs",
    "server/src/mcp-powershell-recovery-resolution.mjs",
    "server/src/mcp-pi-worker-refresh-recovery.mjs",
    "server/src/mcp-trpg-interrupted-launch-resolution.mjs",
    "server/src/mcp-trpg-gateway-restart-resolution.mjs",
    "server/src/mcp-trpg-supervisor-resume-resolution.mjs",
    "server/src/mcp-powershell-predispatch-failure.mjs",
    "server/src/mcp-scoped-test-rejection-recovery.mjs",
    "server/src/mcp-development-journal-isolation.mjs",
    "server/src/mcp-workspace-snapshot-authority-ipc.mjs",
    "server/src/mcp-workspace-snapshot-authority.mjs",
    "server/src/mcp-powershell-maintenance-tools.mjs",
    "server/src/mcp-development-transaction-tools.mjs",
    "server/src/file-transactions.mjs",
    "server/src/mcp-windows-lock-owner-diagnostics.mjs",
    "server/src/pi-production-execution-controller.mjs",
    "server/src/pi-lifecycle-scope.mjs",
    "server/src/pi-execution-contract.mjs",
    "server/src/mcp-isolation-lock-exclusion.mjs",
    "server/src/pi-execution-state-store.mjs",
    "server/src/mcp-powershell-appcontainer.mjs",
    "server/src/pi-execution-policy.mjs",
    "server/src/pi-mcp-reliable-adapter.mjs",
    "server/src/pi-production-execution-route.mjs",
    "server/src/pi-reliable-execution-engine.mjs",
    "server/src/pi-reliable-execution-state.mjs",
    "server/src/pi-reliable-execution-store.mjs",
    "server/src/pi-task-authorization.mjs",
    "server/src/pi-shadow-execution-state.mjs",
    "server/src/pi-mcp-adapter.mjs",
    "tests/mcp/nexa-checkpoint-prepublication-producer.test.mjs",
    "tests/mcp/nexa-checkpoint-journal-integration.test.mjs",
    "server/src/nexa-reviewed-git-toolchain.mjs",
  ],true,"jfix"),
]);
export function multiProjectVerificationProfile(suite) {
  const result=profiles.find(p=>p.suite===suite);
  if(!result)fail("UNKNOWN_MULTI_PROJECT_VERIFICATION_SUITE");
  return result;
}

// Internal release-selected profile only. No external command, executable,
// source path, output path, timeout or toolchain override is accepted.
// The dispatcher retains responsibility for grants, snapshots and Journal.
export function multiProjectVerificationPlan(suite,context) {
  const p=multiProjectVerificationProfile(suite);
  if(!context||context.workspace_type!=="isolated_worktree"||
    context.lifecycle_state!=="active"||context.workstream_state!=="active"||
    context.healthy!==true||context.mutation_allowed!==true||
    typeof context.workspace_id!=="string"||!workspace.test(context.workspace_id)||
    typeof context.root!=="string"||!path.isAbsolute(context.root)||path.resolve(context.root)!==context.root)
    fail("ISOLATED_WORKSPACE_REQUIRED");
  return Object.freeze({suite:p.suite,workspace_id:context.workspace_id,cwd:context.root,
    entrypoint:p.entrypoint,sandbox_paths:p.source_paths,sandbox_directories:Object.freeze([]),
    output_paths:Object.freeze([]),timeoutMs:p.timeout_ms,toolchain:p.toolchain,runner_mode:p.runner_mode});
}

// Validate facts only after the trusted host has independently hashed source
// bytes and selected the approved Git manifest. A syntactically valid receipt
// is not authorization. Full workstream acceptance additionally requires a
// durable Journal and independently verified unchanged post-run snapshot.
export function verifyMultiProjectIsolationEvidence({suite,inputManifestSha256,approvedGitManifestSha256,receipt}={}) {
  const p=multiProjectVerificationProfile(suite);
  if(typeof inputManifestSha256!=="string"||!sha256.test(inputManifestSha256)||
    (p.requires_reviewed_git ? typeof approvedGitManifestSha256!=="string"||!sha256.test(approvedGitManifestSha256) : approvedGitManifestSha256!==undefined))
    fail("MULTI_PROJECT_VERIFICATION_PIN_REQUIRED");
  if(!receipt||receipt.suite!==suite||receipt.isolation_mode!=="appcontainer"||
    receipt.execution_mode!==p.execution_mode||receipt.toolchain!==p.toolchain||
    receipt.runner_mode!==p.runner_mode||receipt.workspace_writes!==false||
    receipt.job_terminated!==true||receipt.cleanup_pending!==false||
    receipt.input_manifest_sha256!==inputManifestSha256||receipt.input_file_count!==p.source_paths.length||
    !Array.isArray(receipt.artifacts)||receipt.artifacts.length!==0||
    (p.requires_reviewed_git ? receipt.git_toolchain_manifest_sha256!==approvedGitManifestSha256 : receipt.git_toolchain_manifest_sha256!==undefined))
    fail("INVALID_MULTI_PROJECT_ISOLATION_EVIDENCE");
  return Object.freeze({suite,source_manifest_sha256:inputManifestSha256,
    input_file_count:p.source_paths.length,toolchain:p.toolchain,
    ...(p.requires_reviewed_git?{git_toolchain_manifest_sha256:approvedGitManifestSha256}:{}),
    isolation_verified:true,
    process_passed:receipt.execution_ok===true&&receipt.ok===true&&receipt.exit_code===0&&receipt.timed_out===false,
    final_gate_verified:false});
}


// The protected host launch configuration supplies the independently reviewed
// manifest pin. This module does not enroll Git, grant a capability, or accept
// a bundle/path from the tool request or from an engineering worktree.
const bindingFailure = () => fail("REVIEWED_GIT_RELEASE_BINDING_UNVERIFIED");
const equalWindowsPath = (a,b) => typeof a==="string" && typeof b==="string" &&
  path.win32.resolve(a).toLowerCase()===path.win32.resolve(b).toLowerCase();
function windowsInside(root,target) {
  const rel=path.win32.relative(root.toLowerCase(),target.toLowerCase());
  return rel==="" || (!path.win32.isAbsolute(rel) && rel!==".." && !rel.startsWith(".."+path.win32.sep));
}
const normalizedWindowsPath = p => typeof p==="string" && /^[A-Za-z]:\\/u.test(p) &&
  equalWindowsPath(p,path.win32.normalize(p)) && p===path.win32.resolve(p);

// Pure layout validation. The injected platform/environment parameters exist
// for unit tests; production always uses its own installed process context.
export function reviewedGitReleaseLayout({ releaseRoot, environment=process.env,
  platform=process.platform, arch=process.arch }={}) {
  const pin=environment.NEXA_REVIEWED_GIT_MANIFEST_SHA256;
  if(pin===undefined) return undefined;
  const pf=environment.ProgramW6432??environment.ProgramFiles;
  const managed=environment.NEXA_MANAGED_PROJECT_ROOT;
  if(platform!=="win32"||arch!=="x64"||typeof pin!=="string"||!sha256.test(pin)||
    !normalizedWindowsPath(pf)||!normalizedWindowsPath(releaseRoot)||!normalizedWindowsPath(managed))
    bindingFailure();
  const releases=path.win32.join(pf,"NexaRuntimeV3","releases");
  const rel=path.win32.relative(releases,releaseRoot);
  const maintenance=path.win32.join(pf,"WriterWorkbench-PiMaintenance-v3");
  if(!/^[a-f0-9]{40}$/u.test(rel)||
    !normalizedWindowsPath(environment.NEXA_PI_TASK_AUTHORIZATION_ROOT)||
    !equalWindowsPath(environment.NEXA_PI_TASK_AUTHORIZATION_ROOT,path.win32.join(maintenance,"grants"))||
    windowsInside(releases,managed)||windowsInside(managed,releases)||
    windowsInside(maintenance,managed)||windowsInside(managed,maintenance))
    bindingFailure();
  const directory=path.win32.join(maintenance,"reviewed-git");
  return Object.freeze({releaseRoot,managedRoot:managed,directory,
    manifestPath:path.win32.join(directory,"manifest.json"),
    sourceRoot:path.win32.join(directory,"bundle"),approvedManifestSha256:pin});
}

function readPinnedReleaseManifest(filename) {
  const before=lstatSync(filename);
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||
    before.size<1||before.size>2*1024*1024||
    !equalWindowsPath(realpathSync.native(filename),filename)) bindingFailure();
  const fd=openSync(filename,"r");
  try {
    const first=fstatSync(fd),buffer=Buffer.alloc(before.size+1);
    const sameIdentity=s=>s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&
      s.dev===before.dev&&s.ino===before.ino&&s.size===before.size&&
      s.mtimeMs===before.mtimeMs&&s.ctimeMs===before.ctimeMs;
    if(!sameIdentity(first)) bindingFailure();
    let offset=0;
    while(offset<buffer.length){
      const n=readSync(fd,buffer,offset,buffer.length-offset,offset);
      if(!n)break;
      offset+=n;
    }
    if(offset!==before.size||!sameIdentity(fstatSync(fd))||
      !sameIdentity(lstatSync(filename))||!equalWindowsPath(realpathSync.native(filename),filename))
      bindingFailure();
    return buffer.subarray(0,offset);
  } finally { closeSync(fd); }
}

// Disabled by default. Invalid/absent binding never enables an ordinary host
// test fallback. Actual binary bytes are independently checked again during
// staging against the pinned manifest, before any guest process launches.
export function loadProductionMultiProjectRelease({releaseRoot,environment=process.env}={}) {
  if(environment.NEXA_REVIEWED_GIT_MANIFEST_SHA256===undefined) return undefined;
  try {
    const layout=reviewedGitReleaseLayout({releaseRoot,environment});
    for(const directory of [layout.releaseRoot,layout.managedRoot,layout.directory,layout.sourceRoot]){
      const s=lstatSync(directory);
      if(!s.isDirectory()||s.isSymbolicLink()||
        !equalWindowsPath(realpathSync.native(directory),directory))bindingFailure();
    }
    const manifestBytes=readPinnedReleaseManifest(layout.manifestPath);
    parseReviewedGitManifest(manifestBytes,layout.approvedManifestSha256);
    return Object.freeze({enabled:true,reviewedGit:Object.freeze({
      sourceRoot:layout.sourceRoot,manifestBytes,approvedManifestSha256:layout.approvedManifestSha256
    })});
  } catch {
    return Object.freeze({enabled:false,code:"REVIEWED_GIT_RELEASE_BINDING_UNVERIFIED"});
  }
}
