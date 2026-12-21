import { randomUUID } from "node:crypto";
import { link, lstat, open, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { hashExecutionInput } from "./pi-execution-contract.mjs";
import { reviewEngineeringCapability } from "./pi-standing-policy-review.mjs";

const idPattern = /^pi_standing_[a-f0-9]{32}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const workspacePattern = /^dev_workspace_[a-f0-9]{24}$/u;
const workstreamPattern = /^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u;
const maxBytes = 64 * 1024;
const maxPolicies = 128;
const maxDuration = 30 * 86400000;
// Explicit null is an operator-reviewed, revocable policy without a time limit.
// Omitted or malformed expiry is still invalid; existing finite records are unchanged.
const validExpiry = (expiry, issuedAt) => expiry === null || (Number.isSafeInteger(expiry)
  && expiry > issuedAt && expiry - issuedAt <= maxDuration);
const timeValid = (record, now) => Number.isSafeInteger(now) && now >= record.issued_at_ms
  && (record.plan.expires_at_ms === null || now < record.plan.expires_at_ms);
// Runtime allowlist is deliberately independent of the review inventory.
// A change to the review-only classification cannot grant new authority.
const ordinaryCapabilities = new Set([
  "filesystem.read", "filesystem.list", "filesystem.write", "filesystem.patch",
  "workspace.create_checkpoint", "verification.focused", "verification.affected",
  "git.status", "git.commit",
]);
// Do not issue a project grant for an effect the scoped host cannot admit.
const scopedCapabilities = new Set([
  "filesystem.read", "filesystem.list", "filesystem.write", "filesystem.patch",
  "workspace.create_checkpoint", "git.status", "verification.focused",
]);
const fixedSuite = suite => suite === "mcp_multi_project_core" || suite === "mcp_multi_project_git";
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const principalValid = value => typeof value === "string" && value.trim().length > 0
  && value.length <= 512 && !value.includes("\u0000");
const fail = (code = "PERMISSION_DENIED") => { throw Object.assign(new Error(code), { code }); };
const scopeKey = value => JSON.stringify([value.workspace_id, value.workstream_id]);
const projectPolicy = plan => plan.schema_version === 2;
const approvedName = /^pi_standing_[a-f0-9]{32}\.approved\.json$/u;
function validScope(scope) {
  return exact(scope, ["workspace_id", "workstream_id"])
    && typeof scope.workspace_id === "string" && workspacePattern.test(scope.workspace_id)
    && typeof scope.workstream_id === "string" && workstreamPattern.test(scope.workstream_id);
}
const positive=n=>Number.isSafeInteger(n)&&n>0;
const scopedPolicy=plan=>plan.schema_version===3;
function validScopedPlan(plan,common){
  return plan?.schema_version===3&&exact(plan,[...common,"repository_id","project_revision","scopes"])
    &&typeof plan.project_id==="string"&&/^nexa_project_[a-f0-9]{32}$/u.test(plan.project_id)
    &&typeof plan.repository_id==="string"&&/^nexa_repository_[a-f0-9]{32}$/u.test(plan.repository_id)
    &&positive(plan.project_revision)&&Array.isArray(plan.scopes)&&plan.scopes.length>0&&plan.scopes.length<=64
    &&plan.scopes.every(s=>exact(s,["workspace_id","workstream_id","workspace_revision"])
      &&validScope({workspace_id:s.workspace_id,workstream_id:s.workstream_id})&&positive(s.workspace_revision))
    &&new Set(plan.scopes.map(s=>s.workspace_id)).size===plan.scopes.length;
}
function scopedContext(plan,{workspace_id,workstream_id,workspace_revision}){
  return Object.freeze({project_id:plan.project_id,repository_id:plan.repository_id,
    project_revision:plan.project_revision,workspace_id,workstream_id,workspace_revision});
}
async function resolveApprovedWorkspace(plan,scope,legacy,project){
  if(!scopedPolicy(plan))return legacy({workspace_id:scope.workspace_id},{mutation:true});
  if(typeof project!=="function")fail();
  const context=scopedContext(plan,scope);
  const actual=await project(Object.freeze({principal:plan.principal,context}),{mutation:true});
  if(!actual||Object.keys(context).some(k=>actual[k]!==context[k])
    ||actual.state_namespace!==context.project_id||actual.effect_authorized!==false)fail();
  return actual;
}
function validPlan(plan) {
  const common = ["schema_version", "project_id", "principal", "capabilities", "expires_at_ms"];
  const validScopes = plan?.schema_version === 1 && exact(plan, [...common, "scopes"])
    && Array.isArray(plan.scopes) && plan.scopes.length > 0 && plan.scopes.length <= 64
    && plan.scopes.every(validScope) && new Set(plan.scopes.map(scopeKey)).size === plan.scopes.length;
  const validProject = plan?.schema_version === 2 && exact(plan, [...common, "scope"])
    && plan.scope === "project_bootstrap";
  return (((validScopes || validProject) && plan.project_id === "writer_workbench")
    || validScopedPlan(plan,common)) && principalValid(plan.principal)
    && Array.isArray(plan.capabilities) && plan.capabilities.length > 0 && plan.capabilities.length <= 9
    && new Set(plan.capabilities).size === plan.capabilities.length
    && plan.capabilities.every(capability => typeof capability === "string"
      && ordinaryCapabilities.has(capability)
      && (!scopedPolicy(plan) || scopedCapabilities.has(capability))
      && reviewEngineeringCapability(capability) === "standing_scope_candidate")
    && (plan.expires_at_ms === null || Number.isSafeInteger(plan.expires_at_ms));
}
function validRecord(record) {
  if (!exact(record, ["kind", "policy_id", "issued_at_ms", "plan", "plan_sha256"])
    || record.kind !== "operator_approved_engineering_v1"
    || typeof record.policy_id !== "string" || !idPattern.test(record.policy_id)
    || !Number.isSafeInteger(record.issued_at_ms) || record.issued_at_ms < 0
    || !validPlan(record.plan) || !validExpiry(record.plan.expires_at_ms, record.issued_at_ms)
    || record.plan_sha256 !== hashExecutionInput(record.plan)) return false;
  return true;
}
function matchingContext(actual, scope) {
  return actual?.workspace_id === scope.workspace_id && actual.workstream_id === scope.workstream_id
    && actual.workspace_type === "isolated_worktree" && actual.lifecycle_state === "active"
    && actual.workstream_state === "active" && actual.healthy === true && actual.mutation_allowed === true;
}
async function directory(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) fail();
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) fail();
  return realpath(root);
}
function fileName(dir, id, kind) {
  if (typeof id !== "string" || !idPattern.test(id)) fail();
  return path.join(dir, id + "." + kind + ".json");
}
async function approvedFiles(dir, overflowCode) {
  const files = (await readdir(dir)).filter(name => approvedName.test(name));
  if (files.length > maxPolicies) fail(overflowCode);
  return files;
}
const approvedId = name => name.slice(0, -".approved.json".length);

function policyProof(record) {
  return {
    policy_id: record.policy_id, policy_sha256: hashExecutionInput(record), principal: record.plan.principal,
  };
}
function hasExactScope(plan, context) {
  if(scopedPolicy(plan))return plan.scopes.some(scope=>{
    const expected=scopedContext(plan,scope);
    return exact(context,Object.keys(expected))&&Object.keys(expected).every(k=>context[k]===expected[k]);
  });
  return plan.scopes.some(scope => scopeKey(scope) === scopeKey(context));
}
function hasBootstrapPolicy(record, workspace) {
  return workspace.bootstrap_policy_sha256 === hashExecutionInput(record);
}
function overlappingPolicy(record, plan, workspaceContexts) {
  if(scopedPolicy(plan))return plan.scopes.some(scope=>hasExactScope(record.plan,scopedContext(plan,scope)));
  if (projectPolicy(plan)) return projectPolicy(record.plan);
  if (projectPolicy(record.plan)) return workspaceContexts.some(actual => hasBootstrapPolicy(record, actual));
  return plan.scopes.some(scope => hasExactScope(record.plan, scope));
}

async function revoked(dir, id) {
  try { await lstat(fileName(dir, id, "revocation")); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
async function readRecord(dir, id) {
  const file = fileName(dir, id, "approved");
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) fail();
  const handle = await open(file, "r");
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size > maxBytes) fail();
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    const after = await handle.stat();
    if (total > maxBytes || total !== opened.size || after.size !== total
      || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) fail();
    const record = JSON.parse(buffer.subarray(0, total).toString("utf8"));
    if (!validRecord(record) || record.policy_id !== id) fail();
    return record;
  } finally { await handle.close(); }
}
async function publish(file, record) {
  const bytes = JSON.stringify(record) + "\n";
  if (Buffer.byteLength(bytes) > maxBytes) fail("STANDING_RECORD_TOO_LARGE");
  const temp = path.join(path.dirname(file), "." + randomUUID() + ".standing.tmp");
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(bytes, "utf8"); await handle.sync(); }
    finally { await handle.close(); }
    await link(temp, file);
  } finally { await unlink(temp); }
}

// The root is supplied only by trusted host composition. Its existing
// operator-owned ACL must be independently verified at installation.
// No runtime method writes grants or derives permission from review results.
// Only the separate operator publisher below creates approved records.
export function createPiStandingAuthorizationReader({ root, resolveWorkspace, resolveProjectWorkspace, clock = Date.now } = {}) {
  if (typeof resolveWorkspace !== "function" || typeof clock !== "function") fail();
  async function physicalRoot(dir){
    const info=await lstat(dir,{bigint:true});
    if(!info.isDirectory()||!info.ino||info.isSymbolicLink()||await realpath(root)!==dir)fail();
    return String(info.dev)+":"+String(info.ino);
  }
  async function check(dir, record, intent, observedWorkspace,rootPin) {
    const now = clock();
    const proof = intent.standing_authorization;
    if (!proof || intent.bootstrap || intent.task_authorization_id !== undefined
      || record.policy_id !== proof.policy_id || hashExecutionInput(record) !== proof.policy_sha256
      || record.plan.principal !== proof.principal || intent.context?.project_id !== record.plan.project_id
      || !timeValid(record, now)
      || !Array.isArray(intent.requested_actions) || intent.requested_actions.length === 0
      || intent.requested_actions.some(action => !record.plan.capabilities.includes(action.capability)
        || action.on_failure !== undefined)) fail();
    const context = intent.context;
    const appliesToProject = projectPolicy(record.plan);
    if ((!appliesToProject && !hasExactScope(record.plan, context)) || await revoked(dir, record.policy_id)) fail();
    const actual = observedWorkspace ?? await resolveApprovedWorkspace(record.plan,context,resolveWorkspace,resolveProjectWorkspace);
    if(scopedPolicy(record.plan)){
      if(intent.requested_actions.some(action=>action.capability==="verification.focused"
        &&(!exact(action.input,["suite"])||!fixedSuite(actual?.profile)||action.input.suite!==actual.profile)))fail();
      if(!rootPin||await physicalRoot(dir)!==rootPin||!actual||actual.state_namespace!==context.project_id
        ||actual.effect_authorized!==false||Object.keys(context).some(key=>actual[key]!==context[key])
        ||hashExecutionInput(await readRecord(dir,record.policy_id))!==proof.policy_sha256
        ||await physicalRoot(dir)!==rootPin)fail();
    }
    if (!matchingContext(actual, context) || (appliesToProject && !hasBootstrapPolicy(record, actual))
      || await revoked(dir, record.policy_id) || !timeValid(record, clock())) fail();
  }
  async function verify(intent,observedWorkspace) {
    try {
      hashExecutionInput(intent);
      intent=structuredClone(intent);
      const dir = await directory(root);
      const pin=intent.context?.project_id==="writer_workbench"?null:await physicalRoot(dir);
      const proof = intent.standing_authorization;
      if (!exact(proof, ["policy_id", "policy_sha256", "principal"])
        || typeof proof.policy_id !== "string" || !idPattern.test(proof.policy_id)
        || typeof proof.policy_sha256 !== "string" || !digestPattern.test(proof.policy_sha256)
        || !principalValid(proof.principal)) fail();
      const record = await readRecord(dir, proof.policy_id);
      if(observedWorkspace&&!scopedPolicy(record.plan))fail();
      await check(dir, record, intent,observedWorkspace,pin);
      if(scopedPolicy(record.plan))return true;
    } catch { fail(); }
  }
  const authorize=intent=>verify(intent);
  // The project controller has already revalidated ownership and lifecycle.
  // Do not recurse into Journal health while holding its append lock.
  const checkAdmissionPolicy=async(intent,binding)=>{
    if(!binding||!Object.isFrozen(binding))fail();
    return verify(intent,binding);
  };
  async function selectPolicy(intent, { authenticatedPrincipal } = {}, allowAbsent = false) {
    try {
      if (!principalValid(authenticatedPrincipal) || intent.standing_authorization !== undefined
        || intent.task_authorization_id !== undefined || intent.bootstrap) fail();
      const dir = await directory(root);
      const pin=intent.context?.project_id==="writer_workbench"?null:await physicalRoot(dir);
      const files = await approvedFiles(dir);
      const matches = [];
      let scopePreviouslyApproved = false;
      let observedWorkspace;
      for (const name of files) {
        const id = approvedId(name);
        const record = await readRecord(dir, id);
        if (record.plan.principal !== authenticatedPrincipal || record.plan.project_id !== intent.context?.project_id) continue;
        if (projectPolicy(record.plan)) {
          observedWorkspace ??= await resolveWorkspace({ workspace_id: intent.context.workspace_id }, { mutation: true });
          if (!matchingContext(observedWorkspace, intent.context)) fail();
          if (!hasBootstrapPolicy(record, observedWorkspace)) continue;
        } else if (!hasExactScope(record.plan, intent.context)) continue;
        scopePreviouslyApproved = true;
        if (!timeValid(record, clock()) || await revoked(dir, id)) continue;
        matches.push(record);
      }
      // Ambiguous overlapping policies are an operator error, not a chance
      // to combine capability lists or choose a more permissive policy.
      // Only verified absence of any matching historical policy permits the
      // independent legacy binding route. Denial, expiry, revocation, corrupt
      // storage and insufficient capabilities never trigger that fallback.
      if (allowAbsent && !scopePreviouslyApproved && intent.context?.project_id === "writer_workbench") {
        observedWorkspace ??= await resolveWorkspace({ workspace_id: intent.context.workspace_id }, { mutation: true });
        if (!matchingContext(observedWorkspace, intent.context) || observedWorkspace.bootstrap_policy_sha256 !== undefined) fail();
        return null;
      }
      if (matches.length !== 1) fail();
      const record = matches[0];
      const bound = { ...intent, standing_authorization: policyProof(record) };
      await check(dir, record, bound, observedWorkspace,pin);
      return bound;
    } catch { fail(); }
  }
  async function selectForBootstrap(authenticatedPrincipal) {
    try {
      if (!principalValid(authenticatedPrincipal)) fail();
      const dir = await directory(root);
      let selected;
      for (const name of await approvedFiles(dir)) {
        const record = await readRecord(dir, approvedId(name));
        if (!projectPolicy(record.plan) || record.plan.principal !== authenticatedPrincipal
          || !timeValid(record, clock()) || await revoked(dir, record.policy_id)) continue;
        if (selected) fail();
        selected = record;
      }
      if (!selected) return undefined;
      if (!timeValid(selected, clock()) || await revoked(dir, selected.policy_id)) fail();
      return hashExecutionInput(selected);
    } catch { fail(); }
  }
  const bind = (intent, options) => selectPolicy(intent, options);
  const bindIfApplicable = (intent, options) => selectPolicy(intent, options, true);
  return Object.freeze({ bind, bindIfApplicable, authorize, checkAdmissionPolicy, selectForBootstrap });
}

// Operator-only composition. This is deliberately not an MCP tool or a
// dependency of the execution reader's bind/authorize methods.
export function createPiStandingPolicyPublisher({ root, resolveWorkspace, resolveProjectWorkspace, clock = Date.now } = {}) {
  if (typeof resolveWorkspace !== "function" || typeof clock !== "function") fail();
  async function prepare(input) {
    hashExecutionInput(input);
    const plan = JSON.parse(JSON.stringify(input));
    const now = clock();
    if (!validPlan(plan) || !Number.isSafeInteger(now) || now < 0
      || !validExpiry(plan.expires_at_ms, now)) fail("INVALID_STANDING_POLICY_PLAN");
    const workspaceContexts = [];
    for (const scope of plan.scopes ?? []) {
      const actual = await resolveApprovedWorkspace(plan,scope,resolveWorkspace,resolveProjectWorkspace);
      if(scopedPolicy(plan)&&plan.capabilities.includes("verification.focused")&&!fixedSuite(actual?.profile))
        fail("INVALID_STANDING_POLICY_PLAN");
      if (!matchingContext(actual, scope)) fail("STANDING_WORKSPACE_UNAVAILABLE");
      workspaceContexts.push(actual);
    }
    return { plan, plan_sha256: hashExecutionInput(plan), workspaceContexts };
  }
  async function preview(input) {
    const { plan, plan_sha256 } = await prepare(input);
    return { plan, plan_sha256, publication_performed: false };
  }
  async function issue(input, reviewedDigest) {
    const { plan, plan_sha256 } = await prepare(input);
    if (reviewedDigest !== plan_sha256) fail("STANDING_POLICY_APPROVAL_MISMATCH");
    const dir = await directory(root);
    const lock = path.join(dir, ".standing-policy.publish.lock");
    const handle = await open(lock, "wx", 0o600);
    try {
      const files = await approvedFiles(dir, "STANDING_POLICY_STORE_FULL");
      if (files.length >= maxPolicies) fail("STANDING_POLICY_STORE_FULL");
      const priorPolicies = [];
      for (const name of files) {
        const record = await readRecord(dir, approvedId(name));
        if (record.plan.principal === plan.principal && record.plan.project_id === plan.project_id)
          priorPolicies.push(record);
      }
      // Check the exact registered scopes again under the publication lock.
      const { workspaceContexts } = await prepare(plan);
      for (const record of priorPolicies) {
        if (overlappingPolicy(record, plan, workspaceContexts)
          && (record.plan.expires_at_ms === null || clock() < record.plan.expires_at_ms)
          && !await revoked(dir, record.policy_id)) fail("STANDING_POLICY_SCOPE_ALREADY_APPROVED");
      }
      const record = { kind: "operator_approved_engineering_v1",
        policy_id: "pi_standing_" + randomUUID().replaceAll("-", ""),
        issued_at_ms: clock(), plan, plan_sha256 };
      if (!validRecord(record)) fail("INVALID_STANDING_POLICY_PLAN");
      await publish(fileName(dir, record.policy_id, "approved"), record);
      return { policy_id: record.policy_id, policy_sha256: hashExecutionInput(record), plan_sha256, publication_performed: true };
    } finally {
      try { await handle.close(); } finally { await unlink(lock); }
    }
  }
  async function revoke(id) {
    const dir = await directory(root);
    await readRecord(dir, id);
    const file = fileName(dir, id, "revocation");
    try { await publish(file, { policy_id: id, revoked_at_ms: clock() }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    return { policy_id: id, revoked: true };
  }
  async function list() {
    const dir = await directory(root);
    const files = await approvedFiles(dir, "STANDING_POLICY_STORE_FULL");
    const records = [];
    for (const name of files.sort()) {
      const id = approvedId(name);
      const record = await readRecord(dir, id);
      records.push({ ...record, policy_sha256: hashExecutionInput(record),
        revoked: await revoked(dir, id), expired: record.plan.expires_at_ms !== null && clock() >= record.plan.expires_at_ms });
    }
    return records;
  }
  return Object.freeze({ preview, issue, revoke, list });
}
