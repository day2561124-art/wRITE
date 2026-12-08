import test from "node:test";
import assert from "node:assert/strict";
import {legacyCheckpointIncident,validateLegacyCheckpointHistory,inspectLegacyCheckpointResolution} from "../../server/src/nexa-checkpoint-legacy-resolution.mjs";
const ids=["dev_operation_6714ea94cade44b094cf5dbdad95ed20","dev_operation_371c0e4d44644ca8b65ca2488fcef4f1"];
function fixture(operationId=ids[0]){
  const p=legacyCheckpointIncident(operationId),scope={workspace_id:p.workspace,workstream_id:p.workstream,tool_name:"dev_workspace_create_checkpoint"};
  const parent={...scope,operation_id:p.parent,operation_type:"mcp_mutation",parent_operation_id:null,request_fingerprint_sha256:p.fingerprint};
  const child={...scope,operation_id:p.child,operation_type:"checkpoint_create",parent_operation_id:p.parent};
  const events=[{...parent,stage:"operation_started"},{...child,stage:"operation_started",result:{checkpoint_id:p.checkpoint,git_head:"67c5a5c56c2fe4e432d45cb22ccf14ac676506c8",workspace_snapshot_id:p.snapshot}},{...child,stage:"operation_failed",links:[],result:{checkpoint_id:p.checkpoint,checkpoint_visible:false,reason:"CHECKPOINT_STORE_BUSY: Could not acquire checkpoint-store maintenance lock within 2 seconds."}},{...parent,stage:"operation_failed",journal_event_id:"terminal-fixture",result:{outcome:"ambiguous_effect",reconciliation_required:true}}].map((e,i)=>({...e,sequence:p.sequences[i],event_hash:p.hashes[i]}));
  const snapshot={events,head:{latest_event_hash:p.hashes[3],latest_sequence:p.sequences[3]},active_operations:[],dangling_operations:[]};
  const physical={checkpoint_id:p.checkpoint,workspace_id:p.workspace,terminal_hash:p.hashes[3],exclusive_store_lock:true,original_owner_quiescent:true,publishers_quiescent:true,identity_absent:true,registry_entry_absent:true,produced_link_absent:true,cas_integrity_verified:true,unexplained_orphans:0,registry_revision:332,inventory_sha256:"f".repeat(64)};
  const input={operationId,lease:{assertExclusive:async()=>true},verifyJournal:async()=>structuredClone(snapshot),inspectStore:async()=>structuredClone(physical)};
  return {p,snapshot,physical,input};
}
test("both exact historical incidents produce read-only, non-authorizing observations",async()=>{
  for(const id of ids){const f=fixture(id),r=await inspectLegacyCheckpointResolution(f.input);assert.equal(r.observation.history.operation_id,id);assert.equal(r.observation.publication_authorized,false);assert.equal(r.observation.automatic_replay_allowed,false);assert.match(r.observation_sha256,/^[a-f0-9]{64}$/u);assert.ok(Object.isFrozen(r.observation.physical));}
});
test("unknown operation and tampered history rejected",()=>{
  assert.throws(()=>legacyCheckpointIncident("unknown"),{code:"UNREVIEWED_CHECKPOINT_INCIDENT"});
  for(const change of [{event_hash:"a".repeat(64)},{sequence:1},{workspace_id:"other"},{parent_operation_id:"other"},{stage:"operation_completed"}]){const f=fixture();Object.assign(f.snapshot.events[2],change);assert.throws(()=>validateLegacyCheckpointHistory(f.snapshot,f.p.parent),{code:"LEGACY_CHECKPOINT_HISTORY_MISMATCH"});}
});
test("duplicate children, descendants and prior resolutions rejected",()=>{
  for(const extra of [f=>({...f.snapshot.events[1]}),f=>({parent_operation_id:f.p.child,operation_id:"another"}),f=>({parent_operation_id:f.p.parent,operation_id:"another"}),f=>({reconciles_event_id:"terminal-fixture"})]){const f=fixture();f.snapshot.events.push(extra(f));assert.throws(()=>validateLegacyCheckpointHistory(f.snapshot,f.p.parent),{code:"LEGACY_CHECKPOINT_HISTORY_MISMATCH"});}
});
test("active or dangling operation blocks observation",async()=>{for(const k of ["active_operations","dangling_operations"]){const f=fixture();f.snapshot[k].push("other");await assert.rejects(inspectLegacyCheckpointResolution(f.input),{code:"LEGACY_CHECKPOINT_JOURNAL_NOT_QUIESCENT"});}});
test("physical evidence must be complete and exact, not a public list response",async()=>{
  for(const k of ["exclusive_store_lock","original_owner_quiescent","publishers_quiescent","identity_absent","registry_entry_absent","produced_link_absent","cas_integrity_verified"]){const f=fixture();f.physical[k]=false;await assert.rejects(inspectLegacyCheckpointResolution(f.input),{code:"LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE"});}
  for(const change of [{unexplained_orphans:1},{checkpoint_id:"other"},{inventory_sha256:"bad"},{registry_revision:-1}]){const f=fixture();Object.assign(f.physical,change);await assert.rejects(inspectLegacyCheckpointResolution(f.input),{code:"LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE"});}
  const f=fixture();f.input.inspectStore=async()=>({total:0});await assert.rejects(inspectLegacyCheckpointResolution(f.input),{code:"LEGACY_CHECKPOINT_PHYSICAL_EVIDENCE_INCOMPLETE"});
});
test("lease absent, false or revoked after physical inspection fails closed",async()=>{for(const lease of [undefined,{assertExclusive:async()=>false},{assertExclusive:(()=>{let n=0;return async()=>++n===1;})()}]){const f=fixture();f.input.lease=lease;await assert.rejects(inspectLegacyCheckpointResolution(f.input),{code:"HOST_RECOVERY_AUTHORITY_REQUIRED"});}});
test("Journal head drift after inspection invalidates observation",async()=>{const f=fixture();let calls=0;f.input.verifyJournal=async()=>{const s=structuredClone(f.snapshot);if(++calls>1){s.head.latest_sequence++;s.head.latest_event_hash="a".repeat(64);}return s;};await assert.rejects(inspectLegacyCheckpointResolution(f.input),{code:"LEGACY_CHECKPOINT_OBSERVATION_CHANGED"});});
