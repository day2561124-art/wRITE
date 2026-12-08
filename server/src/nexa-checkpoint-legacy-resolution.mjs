import { createHash } from "node:crypto";

const incidents = Object.freeze([
  ["dev_operation_6714ea94cade44b094cf5dbdad95ed20", "dev_operation_9ddf37b61c44416382e3a900d93496b8", "dev_workspace_17d8a68803054dffa656caa6", "dev_workstream_20261202-155708_e74a65811430", "dev_checkpoint_90b98f45bc284c62bf860e3a2c29cde7", "f85cf2aa4903a8593913c8b9b67cf61e35a23a7d317a099c8b2ed59b530d712c", "aa5757d1869177d0135d9f3a8c82c0fb6ecc5d4b59cc9f8a9ed0a1d3e3777820", [68183,68186,68187,68188], ["48717856db5636d5e2088c7e21cd85f79d35833bed1557808815228836f0f7c3","d9156331336864412cb41b73a10dc627f9723a5db7862c91858e88fa128c3998","de908228ea5c092690efc701d246f583ea03e88bc879f083e34ed400e64aa26b","e156cd28d928a266ba1f9fc3df050cc420aa91714a188362b00ae24f89a44d9d"]],
  ["dev_operation_371c0e4d44644ca8b65ca2488fcef4f1", "dev_operation_7e9e2d418d384c0ca288b3e49bd95832", "dev_workspace_6372c6dae6fc4b1987dcfe9f", "dev_workstream_20261202-233053_da1f1a9872a0", "dev_checkpoint_642e242d1097452fbbffa412ceabf7c3", "f901a3d5b9b86f5db383f1e183d8c70a51a83ee4ccf5618527aabdcfda2dbfcd", "d4173b9d66fba7c54e515bcd0c78cc5139af25b612e5bf1ca2897175a9d5a6c5", [68521,68522,68523,68524], ["bd58a93f2a83127e3c565cae633e79fc7c45782ea8e3fef07cac37f0c2cc61cb","d10485793557adff8eea31663da73a771a1b3de49941d4bdd71d0e1357ddd69d","b8af259a5ac95e95643293196fe2827d7f6366bd53af1db8ffbd4a380bb90746","c2c7b862c73b426add9bc2a4cad67219daee0ed48acd7f6036f4ed7a3e8ad323"]],
].map(([parent,child,workspace,workstream,checkpoint,snapshot,fingerprint,sequences,hashes])=>Object.freeze({parent,child,workspace,workstream,checkpoint,snapshot,fingerprint,sequences:Object.freeze(sequences),hashes:Object.freeze(hashes)})));
const tool="dev_workspace_create_checkpoint";
const baseline="67c5a5c56c2fe4e432d45cb22ccf14ac676506c8";
const reason="CHECKPOINT_STORE_BUSY: Could not acquire checkpoint-store maintenance lock within 2 seconds.";
const sha=/^[a-f0-9]{64}$/u;
const fail=code=>{throw Object.assign(new Error(code),{code});};
const canonical=value=>JSON.stringify(value,(_,x)=>x&&typeof x==="object"&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const digest=value=>createHash("sha256").update(canonical(value)).digest("hex");
export function legacyCheckpointIncident(operationId){
  const p=incidents.find(i=>i.parent===operationId);
  if(!p)fail("UNREVIEWED_CHECKPOINT_INCIDENT");
  return p;
}

// The events and health must come from the host's verified Journal, never from
// request JSON. Exact historical pins are necessary but not physical proof.
export function validateLegacyCheckpointHistory(verified,operationId){
  const p=legacyCheckpointIncident(operationId);
  const {events,head,active_operations,dangling_operations}=verified??{};
  if(!Array.isArray(events)||!sha.test(head?.latest_event_hash??"")||
    !Number.isSafeInteger(head.latest_sequence)||head.latest_sequence<p.sequences[3]||
    !Array.isArray(active_operations)||active_operations.length||
    !Array.isArray(dangling_operations)||dangling_operations.length)fail("LEGACY_CHECKPOINT_JOURNAL_NOT_QUIESCENT");
  const e=events.filter(x=>x.operation_id===p.parent||x.operation_id===p.child).sort((a,b)=>a.sequence-b.sequence);
  if(e.length!==4||e.some((x,i)=>x.sequence!==p.sequences[i]||x.event_hash!==p.hashes[i]||
    x.workspace_id!==p.workspace||x.workstream_id!==p.workstream||x.tool_name!==tool))fail("LEGACY_CHECKPOINT_HISTORY_MISMATCH");
  const [start,child,done,terminal]=e;
  if(start.stage!=="operation_started"||terminal.stage!=="operation_failed"||start.operation_type!=="mcp_mutation"||terminal.operation_type!=="mcp_mutation"||
    start.operation_id!==p.parent||terminal.operation_id!==p.parent||start.parent_operation_id!==null||terminal.parent_operation_id!==null||
    start.request_fingerprint_sha256!==p.fingerprint||terminal.request_fingerprint_sha256!==p.fingerprint||
    terminal.result?.outcome!=="ambiguous_effect"||terminal.result?.reconciliation_required!==true||
    child.stage!=="operation_started"||done.stage!=="operation_failed"||child.operation_type!=="checkpoint_create"||done.operation_type!=="checkpoint_create"||
    child.operation_id!==p.child||done.operation_id!==p.child||child.parent_operation_id!==p.parent||done.parent_operation_id!==p.parent||
    child.result?.checkpoint_id!==p.checkpoint||child.result?.git_head!==baseline||child.result?.workspace_snapshot_id!==p.snapshot||
    done.result?.checkpoint_id!==p.checkpoint||done.result?.checkpoint_visible!==false||done.result?.reason!==reason||
    !Array.isArray(done.links)||done.links.some(l=>l.relation==="produced")||
    events.some(x=>x.parent_operation_id===p.child||x.parent_operation_id===p.parent&&x.operation_id!==p.child||x.reconciles_event_id===terminal.journal_event_id))fail("LEGACY_CHECKPOINT_HISTORY_MISMATCH");
  return Object.freeze({operation_id:p.parent,child_operation_id:p.child,workspace_id:p.workspace,workstream_id:p.workstream,checkpoint_id:p.checkpoint,
    workspace_snapshot_id:p.snapshot,terminal_hash:p.hashes[3],request_fingerprint_sha256:p.fingerprint,journal_head_hash:head.latest_event_hash,journal_head_sequence:head.latest_sequence});
}

// Host-only composition. The lease and physical inspector MUST be provided by
// trusted recovery infrastructure; this module neither obtains authority nor
// publishes a resolution. Public checkpoint list/404 is not physical evidence.
export async function inspectLegacyCheckpointResolution({operationId,lease,verifyJournal,inspectStore}={}){
  legacyCheckpointIncident(operationId);
  if(typeof lease?.assertExclusive!=="function"||typeof verifyJournal!=="function"||typeof inspectStore!=="function")fail("HOST_RECOVERY_AUTHORITY_REQUIRED");
  const exclusive=async()=>{if(await lease.assertExclusive()!==true)fail("HOST_RECOVERY_AUTHORITY_REQUIRED");};
  await exclusive();
  const history=validateLegacyCheckpointHistory(await verifyJournal(),operationId);
  const raw=await inspectStore(history,lease);
  if(raw?.checkpoint_id!==history.checkpoint_id||raw.workspace_id!==history.workspace_id||raw.terminal_hash!==history.terminal_hash||
    raw.exclusive_store_lock!==true||raw.original_owner_quiescent!==true||raw.publishers_quiescent!==true||raw.identity_absent!==true||
    raw.registry_entry_absent!==true||raw.produced_link_absent!==true||raw.cas_integrity_verified!==true||raw.unexplained_orphans!==0||
    !Number.isSafeInteger(raw.registry_revision)||raw.registry_revision<0||!sha.test(raw.inventory_sha256??""))fail("LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE");
  const physical=Object.freeze({checkpoint_id:raw.checkpoint_id,workspace_id:raw.workspace_id,terminal_hash:raw.terminal_hash,
    exclusive_store_lock:true,original_owner_quiescent:true,publishers_quiescent:true,identity_absent:true,registry_entry_absent:true,produced_link_absent:true,
    cas_integrity_verified:true,unexplained_orphans:0,registry_revision:raw.registry_revision,inventory_sha256:raw.inventory_sha256});
  await exclusive();
  const after=validateLegacyCheckpointHistory(await verifyJournal(),operationId);
  if(canonical(history)!==canonical(after))fail("LEGACY_CHECKPOINT_OBSERVATION_CHANGED");
  await exclusive();
  const observation=Object.freeze({history,physical,classification:"no_checkpoint_publication_observed",publication_authorized:false,automatic_replay_allowed:false});
  return Object.freeze({observation,observation_sha256:digest(observation)});
}
