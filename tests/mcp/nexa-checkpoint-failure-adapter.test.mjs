import test from "node:test";
import assert from "node:assert/strict";
import {recordCheckpointFailure as record} from "../../server/src/nexa-checkpoint-failure-adapter.mjs";
const id=(prefix,c)=>prefix+c.repeat(32), parent=id("dev_operation_","a"), child=id("dev_operation_","b"), cp=id("dev_checkpoint_","c");
function fixture(){
  const scope={workspace_id:"dev_workspace_"+"1".repeat(24),workstream_id:"dev_workstream_20261203-010101_123456789abc",tool_name:"dev_workspace_create_checkpoint"};
  return [
    {...scope,operation_id:parent,operation_type:"mcp_mutation",stage:"operation_started",sequence:1,journal_event_id:id("dev_journal_event_","1"),event_hash:"1".repeat(64)},
    {...scope,operation_id:child,parent_operation_id:parent,operation_type:"checkpoint_create",stage:"operation_started",sequence:2,journal_event_id:id("dev_journal_event_","2"),result:{checkpoint_id:cp,git_head:"a".repeat(40),workspace_snapshot_id:"b".repeat(64)}},
    {...scope,operation_id:child,parent_operation_id:parent,operation_type:"checkpoint_create",stage:"operation_failed",sequence:3,journal_event_id:id("dev_journal_event_","3"),links:[],result:{checkpoint_id:cp,checkpoint_visible:false,outcome:"failed_no_effect",reconciliation_required:false,error_code:"CHECKPOINT_STORE_BUSY",failure_phase:"before_maintenance_callback",maintenance_callback_entered:false}},
  ];
}
function sink(fresh,{failure}={}){
  const attempts=[],committed=[];
  return {attempts,committed,fail:async(operationId,input)=>{
    assert.equal(operationId,parent);attempts.push(input.result.outcome);
    await input.beforeAppend?.({events:fresh});
    if(failure)throw failure;
    committed.push(input.result);return input.result;
  }};
}
test("strict checkpoint witness is bound to the terminal append",async()=>{
  const events=fixture(),s=sink(structuredClone(events));
  const r=await record({events,parentOperationId:parent,fail:s.fail});
  assert.equal(r.outcome,"failed_no_effect");assert.equal(r.reconciliation_required,false);
  const witness=JSON.parse(r.checkpoint_prepublication_witness);
  assert.equal(witness.child_terminal_event_id,events[2].journal_event_id);
  assert.equal(witness.automatic_replay_allowed,false);
  assert.deepEqual(s.attempts,["failed_no_effect"]);
});
test("legacy or malformed child proof never uses generic no-effect fallback",async()=>{
  for(const alteration of [{failure_phase:undefined},{checkpoint_visible:true},{maintenance_callback_entered:true}]){
    const events=fixture();Object.assign(events[2].result,alteration);const s=sink(events);
    assert.equal((await record({events,parentOperationId:parent,fail:s.fail,isolationRejected:true})).outcome,"ambiguous_effect");
    assert.deepEqual(s.attempts,["ambiguous_effect"]);
  }
});
test("fresh snapshot with new child or changed witness falls back once, before publication",async()=>{
  const events=fixture();
  for(const fresh of [[...events,{...events[1],operation_id:id("dev_operation_","d")}],events.slice(0,2)]){
    const s=sink(fresh);assert.equal((await record({events,parentOperationId:parent,fail:s.fail})).outcome,"ambiguous_effect");
    assert.deepEqual(s.attempts,["failed_no_effect","ambiguous_effect"]);assert.equal(s.committed.length,1);
  }
});
test("trusted isolation rejection without child is guarded; unknown predispatch failure stays ambiguous",async()=>{
  const events=fixture().slice(0,1);
  for(const isolationRejected of [true,false]){
    const s=sink(events);assert.equal((await record({events,parentOperationId:parent,fail:s.fail,isolationRejected})).outcome,isolationRejected?"failed_no_effect":"ambiguous_effect");
  }
  const s=sink(fixture());assert.equal((await record({events,parentOperationId:parent,fail:s.fail,isolationRejected:true})).outcome,"ambiguous_effect");assert.equal(s.committed.length,1);
});
test("unrelated Journal failure is not retried or converted",async()=>{
  const events=fixture(),failure=Object.assign(new Error("publication uncertain"),{code:"CHECKPOINT_FAILURE_EVIDENCE_CHANGED"}),s=sink(events,{failure});
  await assert.rejects(record({events,parentOperationId:parent,fail:s.fail}),error=>error===failure);
  assert.deepEqual(s.attempts,["failed_no_effect"]);
});
test("wrong parent tool or already terminal parent rejected before any write",async()=>{
  const events=fixture();for(const wrong of [[{...events[0],tool_name:"dev_run_tests"}], [...events,{...events[0],stage:"operation_failed"}]]){
    await assert.rejects(record({events:wrong,parentOperationId:parent,fail:()=>assert.fail("unexpected write")}),/INVALID_CHECKPOINT_FAILURE_PARENT/);
  }
});
