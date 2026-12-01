import { checkpointWorldPreActionPreparation, bindWorldPreActionDecisionResponse } from "../../server/src/world-simulation-preaction-decision-checkpoint-service.mjs";
import { bindPrivateRetrievalStageResponse } from "../../server/src/world-simulation-private-retrieval-replay-service.mjs";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { projectRoot } from "../../server/src/project-paths.mjs";
import { createWorldSimulationCharacterRuntimeManager, runWorldSimulationTurn } from "../../server/src/world-simulation-loop-service.mjs";
import { beginWorldSimulationSession } from "../../server/src/world-simulation-session-service.mjs";
import { getWorldSimulationHistory, getWorldSimulationState } from "../../server/src/world-simulation-state-service.mjs";

const statement = "男孩已離開房子";
const spoken = "男孩離開了房子。";
const fixtureRoot = path.join(projectRoot, "tests", ".tmp",
  `cb-c4-divergent-social-${process.pid}-${Date.now()}`);
const options = { fixtureRoot };
await rm(fixtureRoot, { recursive: true, force: true });

try {
  const session = await beginWorldSimulationSession({
    simulation_label: "C4 divergent observer relationship readback",
    seed: "cb-c4-divergent-social",
    rules: { event_driven: true, persistent_causality: true,
      communication_action_seconds: 0.25 },
    initial_world_state: {
      simulation_time: "2026-09-22T00:00:00+08:00",
      event_queue: [{
        event_id: "speak", type: "conversation", scene_id: "room",
        participants: ["A", "B"], summary: "A speaks with B while C and D are nearby",
        next_events: [{
          event_id: "hear", type: "continue_conversation", scene_id: "room",
          participants: ["B", "C", "D"], summary: "Listeners form distinct impressions",
          next_events: [{
            event_id: "later", type: "continue_conversation", scene_id: "room",
            participants: ["B", "C", "D"], summary: "Listeners decide with their own histories",
          }],
        }],
      }],
      scenes: { room: {
        scene_id: "room", simulation_time: "2026-09-22T00:00:00+08:00",
        dimensions: { width_m: 8, depth_m: 8 },
        entity_positions: {
          A: { x: 2, y: 2 }, B: { x: 3, y: 2 },
          C: { x: 3, y: 3 }, D: { x: 7, y: 7 },
        },
        audibility_profiles: {
          B: { minimum_audible_db: 35 },
          C: { minimum_audible_db: 35 },
          D: { minimum_audible_db: 1000 },
        },
        observable_by: Object.fromEntries(["A", "B", "C", "D"]
          .map((name) => [name, { visual: [], audible: [] }])),
      } },
      characters: {
        A: {
          known: [statement], current_goal: "告知 B",
          relationships: { B: "熟人", C: "熟人", D: "熟人" },
          speech_acoustics: { sound_level_db_at_1m: 60 },
          communication_goal: {
            character: "A", purpose: "告知", addressee: "B",
            mode: "direct", public_content: statement,
            claim_kind: "sincere_assertion",
            surface_realization: {
              schema_version: "cc5-mandarin-clause-request-v1",
              semantic_anchor: statement,
              clause: { subject: "男孩", predicate: "離開",
                aspect_particle: "了", object: "房子" },
            },
          },
        },
        ...Object.fromEntries(["B", "C", "D"].map((name) => [name, {
          known: [], current_goal: "自行判斷如何回應 A",
          relationships: { A: "熟人" },
          communication_voice_identity_evidence: [{
            observer: name, source_speaker: "A", perceived_speaker: "A",
            evidence_kind: "familiar_voice", identity_status: "identified",
            active: true,
          }],
        }])),
      },
      memories: { A: [], B: [], C: [], D: [] },
      available_actions: {
        A: [], B: [{ action_id: "approach-A", intent: "主動靠近 A" }],
        C: [{ action_id: "distance-A", intent: "與 A 保持距離" }],
        D: [],
      },
    },
  }, options);
  const runtimeManager = createWorldSimulationCharacterRuntimeManager({
    identityResolver: async (name) => ({
      entity_id: `character_${name.toLowerCase()}`,
      canonical_name: name, identity_source: "c4_divergent_test",
      formal: true,
    }),
  });
  const sid = session.world_simulation_session_id;
  const first = await runWorldSimulationTurn({
    world_simulation_session_id: sid, event_id: "speak",
  }, { ...options, characterRuntimeManager: runtimeManager,
    characterBrain: async (packet) => {
      if (packet.character !== "A") return "reject_all";
      const candidate = packet.candidate_action_intents.find(
        (item) => item.communication?.surface_realization_complete === true);
      assert.ok(candidate);
      return { action_id: candidate.action_id };
    },
  });
  assert.equal(first.committed, true);

  // C7: execute actual canonical preparation up to each successive public
  // speech/social stage, with private retrieval interleaved in engine order.
  // The existing Native test below remains an independent end-to-end oracle.
  const committedBefore = await getWorldSimulationState(sid, options);
  const scope = { session_id: sid, committed_revision: committedBefore.revision,
    committed_hash: committedBefore.state_hash };
  const public_transcript = [], private_transcript = [], stages = [];
  const checkpoint = () => checkpointWorldPreActionPreparation({
    scope, event_id: "hear", public_transcript, private_transcript,
  }, options);
  let preparedCheckpoint, privateCount = 0;
  for (let round = 0; round < 32; round++) {
    const result = await checkpoint();
    const now = await getWorldSimulationState(sid, options);
    assert.equal(now.state_hash, committedBefore.state_hash);
    assert.equal(now.revision, committedBefore.revision);
    if (result.status === "complete") { preparedCheckpoint = result.prepared; break; }
    if (result.status === "private_pending") {
      assert.equal(result.request.identity.stage, "initiation");
      assert.equal(Object.hasOwn(result.request, "character_input"), false);
      private_transcript.push(bindPrivateRetrievalStageResponse(result.request.identity, { process_occurred: false }));
      privateCount++;
      continue;
    }
    assert.equal(result.status, "public_pending");
    const request = result.request;
    const packet = request.character_input;
    assert.ok(["B", "C"].includes(packet.character));
    assert.equal(packet.boundaries.world_truth_exposed, false);
    assert.equal(packet.boundaries.action_selection_authority, false);
    assert.equal(Object.hasOwn(request, "trusted_stage_input"), false);
    for (const key of ["engine_context", "source_projection_hash", "source_action_id", "source_speaker", "world_state", "session_id"]) {
      assert.equal(JSON.stringify(packet).includes('"' + key + '"'), false, key);
    }
    const view = packet.decision_view;
    const friendly = packet.character === "B";
    let decision;
    if (packet.decision_kind === "listener_understanding") {
      decision = { speech_candidate_id: view.speech_candidates[0].speech_candidate_id,
        heard_surface: spoken, interpreted_content: statement, interpreted_interaction_function: "informing",
        speech_content_intelligible: true, understanding_attested: true };
    } else if (packet.decision_kind === "listener_social_interpretation") {
      decision = { evidence_ref: view.candidates[0].evidence_ref,
        interpretation_kind: friendly ? "affiliative" : "adverse",
        social_meaning: friendly ? "B 覺得 A 友善" : "C 覺得 A 在挖苦" };
    } else {
      assert.equal(packet.decision_kind, "person_targeted_social_appraisal");
      decision = { evidence_ref: view.candidates[0].evidence_ref, appraisal_kind: friendly ? "affiliative" : "adverse",
        concern: "與 A 後續如何相處", expectedness: "uncertain", significance: "meaningful",
        interpretation: friendly ? "B 覺得這次分享很友善" : "C 覺得這次分享是在挖苦" };
    }
    const response = { context_token: packet.context_token, preaction_decisions: [decision] };
    assert.throws(() => bindWorldPreActionDecisionResponse(request, { ...response, context_token: "forged" }),
      { code: "WORLD_SIMULATION_PREACTION_CHECKPOINT_MISMATCH" });
    const refField = packet.decision_kind === "listener_understanding" ? "speech_candidate_id" : "evidence_ref";
    assert.throws(() => bindWorldPreActionDecisionResponse(request, { ...response,
      preaction_decisions: [{ ...decision, [refField]: "foreign" }] }), { code: "WORLD_SIMULATION_PREACTION_CHECKPOINT_MISMATCH" });
    const bound = bindWorldPreActionDecisionResponse(request, response);
    stages.push([packet.character, packet.decision_kind, request.identity.private_prefix_count]);
    public_transcript.push(bound);
  }
  assert.ok(preparedCheckpoint, "Preparation must finish after all exact decisions.");
  assert.ok(privateCount >= 1, "Real World preparation must exercise the private retrieval stage.");
  for (const name of ["B", "C"]) {
    assert.deepEqual(stages.filter(item => item[0] === name).map(item => item[1]),
      ["listener_understanding", "listener_social_interpretation", "person_targeted_social_appraisal"]);
  }
  assert.equal(stages.length, 6);
  const preparedByCharacter = Object.fromEntries(preparedCheckpoint.decision_packets.map(packet => [
    packet.character, packet.perception.social_appraisals ?? [],
  ]));
  assert.deepEqual(["B", "C", "D"].map(name => preparedByCharacter[name].map(item => item.appraisal_kind)),
    [["affiliative"], ["adverse"], []]);
  const reordered = structuredClone(public_transcript);
  [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  await assert.rejects(() => checkpointWorldPreActionPreparation({
    scope, event_id: "hear", public_transcript: reordered, private_transcript,
  }, options), { code: "WORLD_SIMULATION_PREACTION_CHECKPOINT_MISMATCH" });
  assert.equal((await getWorldSimulationState(sid, options)).state_hash, committedBefore.state_hash);
  console.log("C7 ordered public social/private retrieval preparation: PASS");

  const saw = new Map();
  const second = await runWorldSimulationTurn({
    world_simulation_session_id: sid, event_id: "hear",
  }, {
    ...options, characterRuntimeManager: runtimeManager,
    characterCommunicationListenerInterpretationResolver: async (view) => {
      if (view.observer === "D") {
        assert.equal(view.speech_candidates.length, 0);
        return [];
      }
      assert.equal(view.speech_candidates.length, 1);
      return [{
        speech_candidate_id: view.speech_candidates[0].speech_candidate_id,
        heard_surface: spoken, interpreted_content: statement,
        interpreted_interaction_function: "informing",
        speech_content_intelligible: true, understanding_attested: true,
      }];
    },
    listenerSocialInterpretationResolver: async (view) => {
      if (view.observer === "D") {
        assert.equal(view.candidates.length, 0);
        return [];
      }
      assert.equal(view.candidates.length, 1);
      return [{
        evidence_ref: view.candidates[0].evidence_ref,
        interpretation_kind: view.observer === "B" ? "affiliative" : "adverse",
        social_meaning: view.observer === "B"
          ? "B 覺得 A 友善" : "C 覺得 A 在挖苦",
      }];
    },
    personTargetedSocialAppraisalResolver: async (view) => {
      if (view.observer === "D") {
        assert.equal(view.candidates.length, 0);
        return [];
      }
      assert.equal(view.candidates.length, 1);
      return [{
        evidence_ref: view.candidates[0].evidence_ref,
        appraisal_kind: view.observer === "B" ? "affiliative" : "adverse",
        concern: "與 A 後續如何相處",
        expectedness: "uncertain", significance: "meaningful",
        interpretation: view.observer === "B"
          ? "B 覺得這次分享很友善" : "C 覺得這次分享是在挖苦",
      }];
    },
    characterBrain: async (packet) => {
      saw.set(packet.character, packet.perception.social_appraisals ?? []);
      assert.equal(packet.cognition.relationship_cognition.A, "熟人");
      return "reject_all";
    },
  });
  assert.equal(second.committed, true);
  assert.deepEqual([...saw.keys()].sort(), ["B", "C", "D"]);
  assert.deepEqual(["B", "C", "D"].map((name) => saw.get(name).length),
    [1, 1, 0]);
  const stateAtT1 = (await getWorldSimulationState(sid, options)).state;
  assert.deepEqual(stateAtT1.characters.B.relationships.A.social_evidence
    .map((item) => item.appraisal_kind), ["affiliative"]);
  assert.deepEqual(stateAtT1.characters.C.relationships.A.social_evidence
    .map((item) => item.appraisal_kind), ["adverse"]);
  assert.equal(stateAtT1.characters.D.relationships.A, "熟人");
  assert.equal(stateAtT1.characters.A.relationships.B, "熟人");

  const decisions = new Map();
  const third = await runWorldSimulationTurn({
    world_simulation_session_id: sid, event_id: "later",
  }, { ...options, characterRuntimeManager: runtimeManager,
    characterBrain: async (packet) => {
      const relationship = packet.cognition.relationship_cognition.A;
      if (packet.character === "D") {
        assert.equal(relationship, "熟人");
        decisions.set("D", "reject_all");
        return "reject_all";
      }
      const evidence = relationship.social_evidence;
      assert.equal(evidence.length, 1);
      const expected = packet.character === "B" ? "affiliative" : "adverse";
      assert.equal(evidence[0].appraisal_kind, expected);
      assert.equal(JSON.stringify(relationship).includes("social_appraisal_hash"), false);
      const actionId = packet.character === "B" ? "approach-A" : "distance-A";
      assert.ok(packet.candidate_action_intents.some((item) => item.action_id === actionId));
      decisions.set(packet.character, actionId);
      return { action_id: actionId };
    },
  });
  assert.equal(third.committed, true);
  assert.deepEqual(Object.fromEntries(decisions),
    { B: "approach-A", C: "distance-A", D: "reject_all" });
  const history = await getWorldSimulationHistory(sid, options);
  assert.equal(history.turns.length, 3);
  const final = (await getWorldSimulationState(sid, options)).state;
  assert.equal(final.characters.D.relationships.A, "熟人");
  assert.equal(final.characters.B.relationships.A.social_evidence.length, 1);
  assert.equal(final.characters.C.relationships.A.social_evidence.length, 1);
} finally {
  await rm(fixtureRoot, { recursive: true, force: true });
}
console.log("CB-C4 divergent social observer readback tests passed.");
