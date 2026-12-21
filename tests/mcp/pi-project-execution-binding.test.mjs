import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { createPiProjectExecutionBinding } from "../../server/src/pi-project-execution-binding.mjs";
import { createNexaProjectWorkspaceRouter } from "../../server/src/nexa-project-workspace-router.mjs";
import { REQUIRED_DECISION_BOUNDARIES, hashExecutionInput } from "../../server/src/pi-execution-contract.mjs";

const auth = { ok: true, local: false, principal: "operator" };
const context = {
  project_id: "nexa_project_" + "a".repeat(32), repository_id: "nexa_repository_" + "b".repeat(32),
  workstream_id: "dev_workstream_20261208-120000_" + "c".repeat(12),
  workspace_id: "dev_workspace_" + "d".repeat(24), project_revision: 2, workspace_revision: 3,
};
function request() {
  return { schema_version: 1, intent_id: "mp3b1-fixture", goal: "Inspect selected project",
    context: { ...context }, constraints: ["No effects"], mutation_plan: [],
    requested_actions: [{ step_id: "read", capability: "filesystem.read", input: { path: "package.json" } }],
    verification: { focused: [], affected: [], full: [] }, completion_conditions: ["Read fixture"],
    permissions: { read: true, workspace_create: false, write: false, tests: false, commit: false, integrate: false, push: false },
    decision_boundaries: [...REQUIRED_DECISION_BOUNDARIES] };
}
function fixture() {
  const root = path.resolve("mp3b1-fixture-repo"), work = path.resolve("mp3b1-fixture-work");
  const project = { project_id: context.project_id, repository_id: context.repository_id, revision: 2,
    registry_revision: 4, root, state: "active", state_namespace: context.project_id,
    remote: "https://github.com/example/fixture.git", branch: "main", profile: "node" };
  const owner = { ...context, revision: 3, root: work };
  const calls = [];
  const raw = { workspace_id: context.workspace_id, workstream_id: context.workstream_id,
    workspace_type: "isolated_worktree", root: work, branch: "dev-ws/" + "d".repeat(24),
    git_common_dir: path.join(root, ".git"), git_dir: path.join(root, ".git", "worktrees", "fixture"),
    base_head: "1".repeat(40), current_head: "2".repeat(40), lifecycle_state: "active",
    workstream_state: "active", healthy: true, mutation_allowed: true };
  const router = createNexaProjectWorkspaceRouter({
    registry: { async resolve(q) {
      calls.push(q);
      if (q.principal !== "operator") throw new Error("PERMISSION_DENIED");
      if (q.project_id !== project.project_id || q.repository_id !== project.repository_id)
        throw new Error("REPOSITORY_SCOPE_MISMATCH");
      return { ...project };
    }},
    lookupWorkspace: async id => id === owner.workspace_id ? { ...owner } : null,
    getProjectServices: async () => ({ project_id: project.project_id, repository_id: project.repository_id,
      project_revision: project.revision, repository_root: root,
      workstreamLifecycle: {
        project_id: project.project_id, repository_id: project.repository_id, project_revision: project.revision,
        async readLifecycle(scope) {
          assert.deepEqual(scope, context);
          return { context: { ...context }, workstream_revision: 7,
            workstream_state: raw.workstream_state, lifecycle_state: raw.lifecycle_state };
        },
      },
      resolveExecutionContext: async () => ({ ...raw }) }),
  });
  return { adapter: createPiProjectExecutionBinding({ router }), calls, owner, project, raw };
}
test("project preparation uses real router and returns no effect authority", async () => {
  const f = fixture();
  const result = await f.adapter.prepare(request(), { authentication: auth });
  assert.deepEqual(result.intent.context, context);
  assert.equal(result.projectBinding.state_namespace, context.project_id);
  assert.equal(result.effect_authorized, false);
  assert.equal(result.projectBinding.effect_authorized, false);
  assert.ok(Object.isFrozen(result.intent) && Object.isFrozen(result.projectBinding));
  assert.equal(f.calls[0].principal, "operator");
  assert.equal(f.calls[0].expected_project_revision, 2);
});
test("anonymous, spoofed identity and cross-project input fail closed", async () => {
  const f = fixture();
  for (const authentication of [undefined, { ...auth, local: true }, { ...auth, principal: "guest" }])
    await assert.rejects(f.adapter.prepare(request(), { authentication }), /PERMISSION_DENIED/);
  for (const patch of [{ project_id: "writer_workbench" }, { principal: "operator" },
    { repository_id: "nexa_repository_" + "e".repeat(32) }, { workstream_id: "dev_workstream_20261208-120000_" + "e".repeat(12) },
    { workspace_id: "dev_workspace_shared_repository_v1" }, { project_revision: 1 }, { workspace_revision: 1 }])
    await assert.rejects(f.adapter.prepare({ ...request(), context: { ...context, ...patch } }, { authentication: auth }));
  await assert.rejects(f.adapter.prepare({ ...request(), standing_authorization: {} }, { authentication: auth }));
});
test("mutation scope is derived from capability, not supplied permission or option", async () => {
  const f = fixture();
  const q = request();
  const input = { path: "a.txt", content: "fixture" };
  q.requested_actions = [{ step_id: "write", capability: "filesystem.write", input, idempotency_key: "fixture-write-01" }];
  q.mutation_plan = [{ step_id: "write", target: input.path, expected_change: "fixture", input_sha256: hashExecutionInput(input) }];
  q.permissions.write = true;
  f.raw.workstream_state = "paused";
  await assert.rejects(f.adapter.prepare(q, { authentication: auth }), /WORKSPACE_MUTATION_DENIED/);
  f.raw.workstream_state = "active";
  const r = await f.adapter.prepare(q, { authentication: auth });
  assert.equal(r.effect_authorized, false);
  assert.equal(r.projectBinding.mutation_allowed, true);
  q.requested_actions[0].capability = "host.powershell";
  await assert.rejects(f.adapter.prepare(q, { authentication: auth }), /PROJECT_CAPABILITY_NOT_READY/);
});
test("caller edits during async resolution cannot alter admitted context or actions", async () => {
  const f = fixture();
  const q = request();
  const pending = f.adapter.prepare(q, { authentication: auth });
  q.context.project_revision = 999;
  q.requested_actions[0].input.path = "changed.txt";
  const result = await pending;
  assert.deepEqual(result.intent.context, context);
  assert.equal(result.intent.requested_actions[0].input.path, "package.json");
});
