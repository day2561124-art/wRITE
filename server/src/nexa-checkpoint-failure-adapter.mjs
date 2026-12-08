import {checkpointPrepublicationNoEffect,assertCheckpointPrepublicationWitness} from "./nexa-checkpoint-prepublication-proof.mjs";

// Server-internal only. events are from verify(), fail is the existing Journal
// terminal function, and isolationRejected is the existing trusted isolation
// rejection predicate. Never expose any of these as MCP inputs.
export async function recordCheckpointFailure({events,parentOperationId,fail,isolationRejected=false}={}) {
  if(!Array.isArray(events)||typeof fail!=="function"||typeof isolationRejected!=="boolean")
    throw new Error("INVALID_CHECKPOINT_FAILURE_CONTEXT");
  const parent=events.filter(e=>e?.operation_id===parentOperationId);
  if(parent.length!==1||parent[0].stage!=="operation_started"||
      parent[0].operation_type!=="mcp_mutation"||parent[0].tool_name!=="dev_workspace_create_checkpoint")
    throw new Error("INVALID_CHECKPOINT_FAILURE_PARENT");
  const p=parent[0];
  const noChild=snapshot=>{
    const entries=snapshot.events.filter(e=>e?.operation_id===parentOperationId);
    return entries.length===1&&entries[0].stage==="operation_started"&&
      entries[0].journal_event_id===p.journal_event_id&&entries[0].event_hash===p.event_hash&&
      !snapshot.events.some(e=>e?.parent_operation_id===parentOperationId);
  };
  const witness=checkpointPrepublicationNoEffect(events,parentOperationId);
  const predispatch=!witness&&isolationRejected&&noChild({events});
  const ambiguous=()=>fail(parentOperationId,{result:{outcome:"ambiguous_effect",reconciliation_required:true}});
  if(!witness&&!predispatch)return ambiguous();
  const changed=new Error("CHECKPOINT_FAILURE_EVIDENCE_CHANGED");
  try {
    return await fail(parentOperationId,{
      result:{outcome:"failed_no_effect",reconciliation_required:false,
        ...(witness?{checkpoint_prepublication_witness:JSON.stringify(witness)}:{})},
      beforeAppend:snapshot=>{
        if(witness){
          try{assertCheckpointPrepublicationWitness(snapshot.events,parentOperationId,witness);}
          catch{throw changed;}
        }else if(!noChild(snapshot))throw changed;
      },
    });
  }catch(error){
    // Only our own pre-append guard can justify a second terminal attempt.
    // An arbitrary I/O or post-publication failure must never be retried here.
    if(error!==changed)throw error;
    return ambiguous();
  }
}
