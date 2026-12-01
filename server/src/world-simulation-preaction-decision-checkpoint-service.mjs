import { hashAgentRunValue } from "./agent-run-service.mjs";
import { getWorldSimulationState } from "./world-simulation-state-service.mjs";
import { prepareWorldSimulationTurn } from "./world-simulation-loop-service.mjs";
import { buildWorldSimulationFormalImpasseResolverReplay } from "./world-simulation-formal-experiential-deliberation-service.mjs";
import { replayPrivateWorldPreparationStages } from "./world-simulation-private-retrieval-replay-service.mjs";

const version = "c7-preaction-decision-checkpoint-v1";
const MAX_PUBLIC = 1024;
const clone = value => JSON.parse(JSON.stringify(value));
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = value => typeof value === "string" && value.trim().length > 0;
function requireReplay(condition) {
  if (!condition) {
    const error = new Error("Pre-action checkpoint does not match its committed frontier or exact stage.");
    error.code = "WORLD_SIMULATION_PREACTION_CHECKPOINT_MISMATCH";
    throw error;
  }
}
const contracts = Object.freeze({
  listener_understanding: { field: "speech_candidates", ref: "speech_candidate_id",
    keys: ["speech_candidate_id", "heard_surface", "interpreted_content", "interpreted_interaction_function", "speech_content_intelligible", "understanding_attested"] },
  listener_social_interpretation: { field: "candidates", ref: "evidence_ref",
    keys: ["evidence_ref", "interpretation_kind", "social_meaning"] },
  person_targeted_social_appraisal: { field: "candidates", ref: "evidence_ref",
    keys: ["evidence_ref", "appraisal_kind", "concern", "expectedness", "significance", "interpretation"] },
});

function publicPacket(identity, view) {
  const task = contracts[identity.stage];
  requireReplay(task && Array.isArray(view[task.field]) && view.observer === identity.observer);
  // Only the existing canonical character-facing view is accepted, never the
  // assembly/engine_context. Keep source projection hash engine-side.
  const bounded = clone(view);
  delete bounded.source_projection_hash;
  requireReplay(!Object.hasOwn(bounded, "engine_context") && !Object.hasOwn(bounded, "world_state"));
  return {
    character: identity.observer, decision_kind: identity.stage,
    context_token: "preaction_" + hashAgentRunValue(identity).slice(0, 32),
    decision_view: bounded,
    response_contract: { output_field: "preaction_decisions", may_return_empty_array: true },
    boundaries: { world_truth_exposed: false, action_selection_authority: false,
      relationship_write_authority: false, durable_write_authority: false },
  };
}

const boundedText = (value, maximum = 600) => typeof value === "string" && value.trim()
  && [...value.trim()].length <= maximum;
function validateDecisionShape(stage, item) {
  if (stage === "listener_understanding") {
    requireReplay(boundedText(item.heard_surface) && boundedText(item.interpreted_content)
      && (item.interpreted_interaction_function == null || boundedText(item.interpreted_interaction_function, 240))
      && typeof item.speech_content_intelligible === "boolean"
      && typeof item.understanding_attested === "boolean");
  } else if (stage === "listener_social_interpretation") {
    requireReplay(["affiliative", "adverse", "ambiguous", "no_interpretation"].includes(item.interpretation_kind)
      && (item.interpretation_kind === "no_interpretation" ? item.social_meaning == null : boundedText(item.social_meaning)));
  } else {
    requireReplay(["affiliative", "adverse", "ambivalent", "uncertain", "no_appraisal"].includes(item.appraisal_kind)
      && (item.appraisal_kind === "no_appraisal" ? Object.keys(item).length === 2
        : boundedText(item.concern, 300) && boundedText(item.interpretation)
          && ["expected", "unexpected", "uncertain"].includes(item.expectedness)
          && ["meaningful", "minor", "uncertain"].includes(item.significance)));
  }
}

export function bindWorldPreActionDecisionResponse(request, reply) {
  requireReplay(object(request?.identity) && request.identity.version === version
    && object(request.character_input) && object(reply)
    && Object.keys(reply).length === 2 && reply.context_token === request.character_input.context_token
    && Array.isArray(reply.preaction_decisions));
  const stage = request.identity.stage;
  const task = contracts[stage];
  requireReplay(task && request.character_input.decision_kind === stage
    && request.character_input.character === request.identity.observer
    && reply.context_token === "preaction_" + hashAgentRunValue(request.identity).slice(0, 32));
  const candidates = request.character_input.decision_view[task.field];
  requireReplay(Array.isArray(candidates) && reply.preaction_decisions.length <= candidates.length);
  const refs = new Set(candidates.map(candidate => candidate[task.ref]));
  const seen = new Set();
  for (const item of reply.preaction_decisions) {
    requireReplay(object(item) && Object.keys(item).every(key => task.keys.includes(key))
      && refs.has(item[task.ref]) && !seen.has(item[task.ref]));
    validateDecisionShape(stage, item);
    seen.add(item[task.ref]);
  }
  const response = clone(reply.preaction_decisions);
  return { identity: clone(request.identity), response, response_hash: hashAgentRunValue(response) };
}

// Engine-only checkpoint. Public requests are distinct from private recovery
// requests and are yielded BEFORE a later retrieval query can be formed.
// Both prefixes must be consumed exactly; no private candidate view enters
// the public packet. This is preparation, never causal resolution/commit.
export async function checkpointWorldPreActionPreparation({
  scope, event_id, public_transcript = [], private_transcript = null,
  prior_deliberation_submissions = [],
} = {}, options = {}) {
  requireReplay(object(scope) && nonempty(scope.session_id) && nonempty(scope.committed_hash)
    && Number.isSafeInteger(scope.committed_revision) && scope.committed_revision >= 0
    && Array.isArray(public_transcript) && public_transcript.length <= MAX_PUBLIC
    && (private_transcript === null || Array.isArray(private_transcript))
    && Array.isArray(prior_deliberation_submissions));
  const expected = clone({ session_id: scope.session_id, committed_revision: scope.committed_revision, committed_hash: scope.committed_hash });
  const prefix = clone(public_transcript);
  const retrievalPrefix = private_transcript === null ? null : clone(private_transcript);
  const settings = options.fixtureRoot ? { fixtureRoot: options.fixtureRoot } : {};
  const replay = buildWorldSimulationFormalImpasseResolverReplay(clone(prior_deliberation_submissions));
  const assertFrontier = async () => {
    const state = await getWorldSimulationState(expected.session_id, settings);
    requireReplay(state.revision === expected.committed_revision && state.state_hash === expected.committed_hash);
  };
  let consumed = 0, privateConsumed = 0, pending = null;
  const suspend = new Error("Public pre-action stage pending.");
  const resolve = stage => async view => {
    const task = contracts[stage];
    requireReplay(object(view) && nonempty(view.observer) && Array.isArray(view[task.field]));
    if (!view[task.field].length) return [];
    requireReplay(consumed < MAX_PUBLIC);
    const identity = { version, ...expected, event_id: event_id ?? null, stage,
      observer: view.observer, sequence: consumed, private_prefix_count: privateConsumed,
      input_hash: hashAgentRunValue(view) };
    const request = { identity, character_input: publicPacket(identity, view) };
    if (consumed === prefix.length) { pending = request; throw suspend; }
    const stored = prefix[consumed++];
    requireReplay(object(stored) && hashAgentRunValue(stored.identity) === hashAgentRunValue(identity)
      && Array.isArray(stored.response) && hashAgentRunValue(stored.response) === stored.response_hash);
    // Revalidate references on replay; the existing canonical projector
    // performs full semantic admission immediately after this callback.
    bindWorldPreActionDecisionResponse(request, {
      context_token: request.character_input.context_token, preaction_decisions: stored.response,
    });
    return clone(stored.response);
  };
  const prepare = async privateResolver => {
    try {
      const prepared = await prepareWorldSimulationTurn({
        world_simulation_session_id: expected.session_id,
        ...(event_id === undefined ? {} : { event_id }),
      }, {
        ...settings, ...replay,
        characterCommunicationListenerInterpretationResolver: resolve("listener_understanding"),
        listenerSocialInterpretationResolver: resolve("listener_social_interpretation"),
        personTargetedSocialAppraisalResolver: resolve("person_targeted_social_appraisal"),
        ...(privateResolver ? {
          memoryRetrievalStageResolver: async view => {
            const answer = await privateResolver(view);
            privateConsumed++;
            return answer;
          },
          ...(options.memoryRetrievalTechnicalStepBudget === undefined ? {} : {
            memoryRetrievalTechnicalStepBudget: options.memoryRetrievalTechnicalStepBudget,
          }),
        } : {}),
      });
      return { prepared };
    } catch (error) {
      if (error !== suspend) throw error;
      return { public_pending: pending };
    }
  };
  await assertFrontier();
  const checkpoint = retrievalPrefix === null
    ? { status: "complete", result: await prepare(null) }
    : await replayPrivateWorldPreparationStages({
      scope: expected, transcript: retrievalPrefix, prepare,
    });
  await assertFrontier();
  requireReplay(consumed === prefix.length);
  if (checkpoint.status === "pending") return { status: "private_pending", request: checkpoint.request };
  if (checkpoint.result.public_pending) return { status: "public_pending", request: checkpoint.result.public_pending };
  requireReplay(object(checkpoint.result.prepared));
  return { status: "complete", prepared: checkpoint.result.prepared };
}
