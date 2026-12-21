import path from "node:path";
import { lstat, realpath, readFile } from "node:fs/promises";

const projectId = /^nexa_project_[a-f0-9]{32}$/u;
const repositoryId = /^nexa_repository_[a-f0-9]{32}$/u;
const workspaceId = /^dev_workspace_[a-f0-9]{24}$/u;
const workstreamId = /^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u;
const revision = n => Number.isSafeInteger(n) && n >= 1;
const valid = (v, re) => typeof v === "string" && re.test(v);
const fail = code => { throw Object.assign(new Error(code), { code }); };
const absolute = p => typeof p === "string" && path.isAbsolute(p) && path.resolve(p) === p;
const canonical = p => process.platform === "win32" ? p.toLowerCase() : p;
const samePath = (a, b) => absolute(a) && absolute(b) && canonical(a) === canonical(b);
const contextKeys = ["project_id", "repository_id", "project_revision",
  "workspace_revision", "workspace_id", "workstream_id"];
const methods = ["readExecutionProjections", "appendExecutionProjection",
  "transitionExecutionProjection", "recoverExecutionPublication"];

// Host-only composition boundary. The graph comes from the existing project
// service factory, which verifies physical roots and disallows reused services.
// The semantic history validator is a trusted constructor dependency, not
// request metadata. This layer does not authorize dispatch or create stores.
// Legacy history remains on its original adapter and is never imported here.
export function createPiProjectExecutionJournal({ graph, validateHistory } = {}) {
  const project = graph?.project_id, repository = graph?.repository_id;
  const projectRevision = graph?.project_revision;
  const journal = graph?.services?.journal;
  const stateRoot = graph?.layout?.state_root, journalRoot = graph?.layout?.journal_root;
  if (!valid(project, projectId) || !valid(repository, repositoryId)
    || !revision(projectRevision) || typeof validateHistory !== "function"
    || !absolute(stateRoot) || path.basename(stateRoot) !== project
    || !samePath(journalRoot, path.join(stateRoot, "journal"))
    || !samePath(journal?.storageRoot, journalRoot)
    || methods.some(name => typeof journal?.[name] !== "function"))
    fail("PROJECT_JOURNAL_BINDING_REQUIRED");

  function assertProjection(record, { publication = false } = {}) {
    const c = record?.intent?.context, state = record?.state;
    // Only the reliable projection format is prepared for new projects.
    // Historical project revisions may be read; new publications cannot use
    // a stale project graph. Workspace revision policy belongs to B2b.
    if (record?.schema_version !== 2 || !c || !state
      || c.project_id !== project || c.repository_id !== repository
      || !revision(c.project_revision) || !revision(c.workspace_revision)
      || !valid(c.workspace_id, workspaceId) || !valid(c.workstream_id, workstreamId)
      || record.intent.bootstrap !== undefined || state.bootstrap !== undefined
      || contextKeys.some(key => state[key] !== c[key]))
      fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
    if (publication && c.project_revision !== projectRevision)
      fail("STALE_PROJECT_BINDING");
  }
  function scopedHistory(events) {
    if (!Array.isArray(events)) fail("CORRUPT_STATE");
    for (const event of events) {
      assertProjection(event?.execution_projection);
      if (event.workspace_id !== event.execution_projection.state.workspace_id
        || event.workstream_id !== event.execution_projection.state.workstream_id)
        fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
    }
    // Never filter foreign records: a contaminated journal is corrupt.
    // Preserve the original hash chain and semantic validator/CAS behavior.
    return validateHistory(events);
  }
  function optionsFor(options, allowed) {
    if (!options || typeof options !== "object" || Array.isArray(options)
      || Object.keys(options).some(key => !allowed.includes(key))
      || (options.validateHistory !== undefined && options.validateHistory !== scopedHistory))
      fail("PROJECT_JOURNAL_OPTIONS_INVALID");
    return { ...options, validateHistory: scopedHistory };
  }
  function checkEvent(event) {
    assertProjection(event?.execution_projection);
    if (event.workspace_id !== event.execution_projection.state.workspace_id
      || event.workstream_id !== event.execution_projection.state.workstream_id)
      fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
    return event;
  }
  async function readExecutionProjections() {
    const events = await journal.readExecutionProjections();
    scopedHistory(events);
    return events;
  }
  async function appendExecutionProjection(value, options = {}) {
    const record = structuredClone(value);
    assertProjection(record, { publication: true });
    const opts = optionsFor(options, ["expected_revision", "validateHistory", "admissionGuard", "recoverOnReadFailure"]);
    return checkEvent(await journal.appendExecutionProjection(record, opts));
  }
  async function transitionExecutionProjection(deriveRecord, options = {}) {
    if (typeof deriveRecord !== "function") fail("PROJECT_JOURNAL_OPTIONS_INVALID");
    const opts = optionsFor(options, ["expected_revision", "validateHistory", "recoverOnReadFailure"]);
    return checkEvent(await journal.transitionExecutionProjection(async snapshot => {
      scopedHistory(snapshot?.events);
      const record = structuredClone(await deriveRecord(snapshot));
      assertProjection(record, { publication: true });
      return record;
    }, opts));
  }
  async function recoverExecutionPublication(options = {}) {
    return journal.recoverExecutionPublication(optionsFor(options, ["validateHistory"]));
  }
  // Earlier unscoped records remain readable as history only. A receipt
  // presented as evidence of a current action must carry the exact scope.
  function validateScopes(events,owners) {
    const starts=new Map();
    for(const event of events){
      const c=event.project_scope??event.execution_projection?.intent?.context;
      if(event.operation_type!=="pi_execution_projection"){
        if(event.stage==="operation_started")starts.set(event.operation_id,c);
        else {
          const start=starts.get(event.operation_id);
          if(Boolean(start)!==Boolean(c)||(c&&contextKeys.some(k=>start[k]!==c[k])))
            fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
        }
      }
      if(c===undefined&&event.project_scope===undefined)continue;
      const owner=owners.get(event.workspace_id);
      if(!c||!owner||Object.keys(c).length!==contextKeys.length||c.project_id!==project
        ||c.repository_id!==repository||!revision(c.project_revision)||c.project_revision>projectRevision
        ||!revision(c.workspace_revision)||!revision(owner.revision)||c.workspace_revision>owner.revision
        ||c.workspace_id!==event.workspace_id||c.workstream_id!==event.workstream_id
        ||c.workstream_id!==owner.workstream_id)
        fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
    }
  }
  // Query the already selected physical Journal, not the global MCP lookup.
  // A missing key is observational evidence only; it never grants replay.
  async function queryOperation(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)
      || Object.keys(request).sort().join(",") !== "context,reconciliation_key,request_fingerprint_sha256,tool_name"
      || typeof journal.getOperation !== "function")
      fail("PROJECT_OPERATION_LOOKUP_REQUIRED");
    const {context, reconciliation_key, request_fingerprint_sha256, tool_name} = structuredClone(request);
    if (!context || Object.keys(context).length !== contextKeys.length
      || context.project_id !== project || context.repository_id !== repository
      || context.project_revision !== projectRevision || !revision(context.workspace_revision)
      || !valid(context.workspace_id, workspaceId) || !valid(context.workstream_id, workstreamId)
      || !valid(reconciliation_key, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u)
      || !valid(request_fingerprint_sha256, /^[a-f0-9]{64}$/u)
      || !valid(tool_name, /^[a-z][a-z0-9_]{1,127}$/u))
      fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
    const result = await journal.getOperation({reconciliation_key, request_fingerprint_sha256});
    if (!result || result.reconciliation_key !== reconciliation_key
      || (result.request_fingerprint_sha256 !== undefined
        && result.request_fingerprint_sha256 !== request_fingerprint_sha256))
      fail("PROJECT_OPERATION_LOOKUP_MISMATCH");
    if (result.reconciliation_state === "not_admitted") {
      if (result.operation_id !== null || result.automatic_replay_allowed !== false
        || result.safe_to_reinitiate !== true || result.reinitiate_requires_same_key !== true)
        fail("PROJECT_OPERATION_LOOKUP_MISMATCH");
    } else if (result.operation_type !== "mcp_mutation" || result.tool_name !== tool_name
      || result.workspace_id !== context.workspace_id || result.workstream_id !== context.workstream_id
      || result.request_fingerprint_sha256 !== request_fingerprint_sha256
      || !valid(result.operation_id, /^dev_operation_[a-f0-9]{32}$/u)
      || !Array.isArray(result.events) || !result.events.length || result.resolution_event_id!=null
      || result.events.some(e=>e.operation_id!==result.operation_id||e.workspace_id!==context.workspace_id
        ||e.workstream_id!==context.workstream_id||!e.project_scope
        ||Object.keys(e.project_scope).length!==contextKeys.length||contextKeys.some(k=>e.project_scope[k]!==context[k])))
      fail("PROJECT_OPERATION_LOOKUP_MISMATCH");
    return result;
  }
  return Object.freeze({
    project_id: project, repository_id: repository, project_revision: projectRevision,
    storageRoot: journalRoot, validateHistory: scopedHistory, validateScopes,
    readExecutionProjections, appendExecutionProjection, transitionExecutionProjection, recoverExecutionPublication, queryOperation,
  });
}


// Host-only observation of a provisioned project's physical journal. This
// never invokes initialize, recover, append or a legacy workspace resolver.
// A healthy result is an observation, not an effect authorization.
export function createProjectJournalHealthObserver({graph,validateHistory}={}) {
  const scoped=createPiProjectExecutionJournal({graph,validateHistory});
  const journal=graph.services.journal,workstream=graph.services.workstream;
  const state=graph.layout.state_root,root=graph.layout.journal_root,trees=graph.layout.worktree_root;
  if(typeof journal.verify!=="function"||typeof journal.status!=="function"
    ||typeof workstream?.readOwnershipSnapshot!=="function"
    ||workstream.project_id!==scoped.project_id||workstream.repository_id!==scoped.repository_id
    ||workstream.project_revision!==scoped.project_revision||!absolute(trees)||path.basename(trees)!==scoped.project_id)
    fail("PROJECT_JOURNAL_HEALTH_HOST_REQUIRED");
  const headPath=path.join(root,"head.json"),eventsRoot=path.join(root,"events");
  async function directory(p) {
    const s=await lstat(p);
    if(!s.isDirectory()||s.isSymbolicLink()||!samePath(await realpath(p),p))
      fail("PROJECT_JOURNAL_STORAGE_UNSAFE");
  }
  async function physicalHead() {
    await directory(state);await directory(root);await directory(eventsRoot);
    const a=await lstat(headPath,{bigint:true});
    if(!a.isFile()||a.isSymbolicLink()||a.nlink!==1n||a.ino===0n||a.size>65536n
      ||!samePath(await realpath(headPath),headPath))fail("PROJECT_JOURNAL_STORAGE_UNSAFE");
    const bytes=await readFile(headPath);
    const b=await lstat(headPath,{bigint:true});
    if(["dev","ino","size","mtimeNs","ctimeNs","nlink"].some(k=>a[k]!==b[k])
      ||!b.isFile()||b.isSymbolicLink()||BigInt(bytes.length)!==b.size)
      fail("PROJECT_JOURNAL_OBSERVATION_UNSTABLE");
    return {bytes,head:JSON.parse(bytes.toString("utf8"))};
  }
  function sameHead(a,b) {
    return a&&b&&["latest_sequence","latest_event_id","latest_event_hash"].every(k=>a[k]===b[k]);
  }
  async function observe(context) {
    if(!context||Object.keys(context).length!==contextKeys.length
      ||context.project_id!==scoped.project_id||context.repository_id!==scoped.repository_id
      ||context.project_revision!==scoped.project_revision||!revision(context.workspace_revision)
      ||!valid(context.workspace_id,workspaceId)||!valid(context.workstream_id,workstreamId))
      fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
    context=Object.freeze({...context});
    const before=await physicalHead();
    const v=await journal.verify();
    if(!Array.isArray(v?.events)||!sameHead(v.head,before.head))
      fail("PROJECT_JOURNAL_OBSERVATION_UNSTABLE");
    if(!Array.isArray(v.dangling_operations)||v.dangling_operations.length!==0
      ||v.ambiguous_terminal_count!==0||!Array.isArray(v.active_operations))
      fail("PROJECT_JOURNAL_RECONCILIATION_REQUIRED");
    const ids=new Map([[context.workspace_id,context.workstream_id]]);
    for(const e of v.events) {
      if(!valid(e.workspace_id,workspaceId)||!valid(e.workstream_id,workstreamId)
        ||(ids.has(e.workspace_id)&&ids.get(e.workspace_id)!==e.workstream_id))
        fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
      ids.set(e.workspace_id,e.workstream_id);
      if(e.operation_type==="pi_execution_projection"&&e.stage==="operation_completed"&&e.execution_projection===undefined)
        fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
    }
    scoped.validateHistory(v.events.filter(e=>e.execution_projection!==undefined));
    const owners=new Map();
    let registryHash;
    for(const [id,stream] of ids) {
      const s=await workstream.readOwnershipSnapshot(id),o=s?.owner;
      if(s?.project_id!==scoped.project_id||s.repository_id!==scoped.repository_id
        ||s.project_revision!==scoped.project_revision||!valid(s.registry_sha256,/^[a-f0-9]{64}$/u)
        ||(registryHash!==undefined&&s.registry_sha256!==registryHash)
        ||o?.project_id!==scoped.project_id||o.repository_id!==scoped.repository_id
        ||o.workspace_id!==id||o.workstream_id!==stream||!revision(o.revision)
        ||!samePath(o.root,path.join(trees,id))
        ||(id===context.workspace_id&&o.revision!==context.workspace_revision))
        fail("PROJECT_JOURNAL_SCOPE_MISMATCH");
      owners.set(id,o);
      registryHash=s.registry_sha256;
    }
    scoped.validateScopes(v.events,owners);
    const status=await journal.status();
    if(status?.health!=="healthy"||status.chain_verified!==true||status.writes_available!==true
      ||status.reconciliation_required!==false||status.dangling_operation_count!==0
      ||status.ambiguous_terminal_count!==0)
      fail("PROJECT_JOURNAL_RECONCILIATION_REQUIRED");
    const finalOwner=await workstream.readOwnershipSnapshot(context.workspace_id);
    const after=await physicalHead();
    if(!sameHead(status,v.head)||!before.bytes.equals(after.bytes)
      ||finalOwner?.registry_sha256!==registryHash||finalOwner.project_id!==scoped.project_id
      ||finalOwner.repository_id!==scoped.repository_id||finalOwner.project_revision!==scoped.project_revision
      ||finalOwner.owner?.workspace_id!==context.workspace_id||finalOwner.owner.workstream_id!==context.workstream_id
      ||finalOwner.owner.revision!==context.workspace_revision)
      fail("PROJECT_JOURNAL_OBSERVATION_UNSTABLE");
    return Object.freeze({healthy:true,effect_authorized:false,latest_sequence:v.head.latest_sequence,
      latest_event_hash:v.head.latest_event_hash,active_operation_count:v.active_operations.length});
  }
  async function assertJournalHealthy(context) {
    try {return (await observe(context)).healthy===true;} catch {return false;}
  }
  return Object.freeze({observe,assertJournalHealthy});
}
