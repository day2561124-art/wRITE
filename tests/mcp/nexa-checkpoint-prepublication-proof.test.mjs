import test from "node:test";
import assert from "node:assert/strict";
import {checkpointPrepublicationNoEffect as proof} from "../../server/src/nexa-checkpoint-prepublication-proof.mjs";
const id=(prefix,n)=>prefix+n.repeat(32);
const parent=id("dev_operation_","a"), child=id("dev_operation_","b"), cp=id("dev_checkpoint_","c");
function events(){
  const scope={workspace_id:"dev_workspace_"+"1".repeat(24),workstream_id:"dev_workstream_20261203-010101_123456789abc",tool_name:"dev_workspace_create_checkpoint"};
  return [
    {...scope,operation_id:parent,operation_type:"mcp_mutation",stage:"operation_started",sequence:1,journal_event_id:id("dev_journal_event_","1")},
    {...scope,operation_id:child,parent_operation_id:parent,operation_type:"checkpoint_create",stage:"operation_started",sequence:2,journal_event_id:id("dev_journal_event_","2"),result:{checkpoint_id:cp,git_head:"a".repeat(40),workspace_snapshot_id:"b".repeat(64)}},
    {...scope,operation_id:child,parent_operation_id:parent,operation_type:"checkpoint_create",stage:"operation_failed",sequence:3,journal_event_id:id("dev_journal_event_","3"),links:[],result:{checkpoint_id:cp,checkpoint_visible:false,outcome:"failed_no_effect",reconciliation_required:false,error_code:"CHECKPOINT_STORE_BUSY",failure_phase:"before_maintenance_callback",maintenance_callback_entered:false}},
  ];
}
test("typed prepublication lock failure has exact scoped witness; never auto replay",()=>{
  const e=events(), r=proof(e,parent);
  assert.equal(r?.outcome,"failed_no_effect");assert.equal(r.checkpoint_id,cp);
  assert.equal(r.child_terminal_event_id,e[2].journal_event_id);assert.equal(r.automatic_replay_allowed,false);
  assert.ok(Object.isFrozen(r));
});
test("legacy ambiguous terminal and exception-text-only proof are insufficient",()=>{
  const e=events();e[2].result={checkpoint_id:cp,checkpoint_visible:false,reason:"CHECKPOINT_STORE_BUSY: Could not acquire checkpoint-store maintenance lock within 2 seconds."};
  assert.equal(proof(e,parent),null);
});
test("published, entered callback, ambiguous, wrong code or missing typed evidence rejected",()=>{
  for(const change of [{checkpoint_visible:true},{maintenance_callback_entered:true},{failure_phase:"after_callback"},
    {outcome:"ambiguous_effect"},{reconciliation_required:true},{error_code:"OTHER"},{maintenance_callback_entered:undefined},{checkpoint_id:id("dev_checkpoint_","d")}]){
    const e=events();Object.assign(e[2].result,change);assert.equal(proof(e,parent),null);
  }
  const e=events();e[2].links=[{relation:"produced",checkpoint_id:cp}];assert.equal(proof(e,parent),null);
});
test("foreign, duplicate, dangling, extra child, descendant, invalid sequence rejected",()=>{
  for(const change of [{workspace_id:"dev_workspace_"+"2".repeat(24)},{workstream_id:"dev_workstream_20261203-020202_123456789abc"},{tool_name:"dev_run_tests"},{operation_type:"mcp_mutation"},{sequence:1},{stage:"operation_completed"},{journal_event_id:id("dev_journal_event_","2")}]){
    const e=events();Object.assign(e[2],change);assert.equal(proof(e,parent),null);
  }
  const e=events();assert.equal(proof(e.slice(0,2),parent),null);assert.equal(proof([...e,e[2]],parent),null);
  assert.equal(proof([...e,{...e[1],operation_id:id("dev_operation_","d")}],parent),null);
  assert.equal(proof([...e,{parent_operation_id:child}],parent),null);
});
test("already terminated parent or missing admission never eligible",()=>{
  const e=events();assert.equal(proof([...e,{...e[0],stage:"operation_failed",sequence:4}],parent),null);
  assert.equal(proof(e.slice(1),parent),null);assert.equal(proof(e,id("dev_operation_","e")),null);
});

test("append guard revalidates fresh Journal snapshot and exact original witness",async()=>{
  const {assertCheckpointPrepublicationWitness:guard}=await import("../../server/src/nexa-checkpoint-prepublication-proof.mjs");
  const e=events(), witness=proof(e,parent);
  assert.deepEqual(guard(structuredClone(e),parent,witness),witness);
  for(const changed of [e.slice(0,2),[...e,{...e[1],operation_id:id("dev_operation_","d")}],
    [...e,{...e[0],stage:"operation_failed",sequence:4}]])
    assert.throws(()=>guard(changed,parent,witness),{code:"CHECKPOINT_PREPUBLICATION_EVIDENCE_CHANGED"});
  const moved=structuredClone(e);moved[2].journal_event_id=id("dev_journal_event_","9");
  assert.throws(()=>guard(moved,parent,witness),{code:"CHECKPOINT_PREPUBLICATION_EVIDENCE_CHANGED"});
  assert.throws(()=>guard(e,parent,null),{code:"CHECKPOINT_PREPUBLICATION_EVIDENCE_CHANGED"});
  assert.throws(()=>guard(e,parent,{...witness,automatic_replay_allowed:true}),{code:"CHECKPOINT_PREPUBLICATION_EVIDENCE_CHANGED"});
});
