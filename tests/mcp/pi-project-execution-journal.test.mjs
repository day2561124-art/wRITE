import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, mkdir, realpath, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createNexaProjectServiceFactory } from "../../server/src/nexa-project-service-factory.mjs";
import { createPiProjectExecutionJournal, createProjectJournalHealthObserver } from "../../server/src/pi-project-execution-journal.mjs";

// A deterministic journal double exercises the composition boundary. The
// actual durable projection/recovery validator is integrated in MP-3B2b.
function record(graph, patch = {}) {
  const context = { project_id: graph.project_id, repository_id: graph.repository_id,
    project_revision: graph.project_revision, workspace_revision: 1,
    workspace_id: "dev_workspace_" + "a".repeat(24),
    workstream_id: "dev_workstream_20261208-120000_" + "b".repeat(12), ...patch };
  return { schema_version: 2, intent: { context }, state: { ...context } };
}
function event(value) {
  return { execution_projection: structuredClone(value), workspace_id: value.state.workspace_id,
    workstream_id: value.state.workstream_id };
}
async function fixture(t) {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "j-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const stateRoot = path.join(temp, "state"), worktreeRoot = path.join(temp, "worktrees");
  await mkdir(stateRoot); await mkdir(worktreeRoot);
  const project = async c => {
    const root = path.join(temp, "repo-" + c); await mkdir(root);
    const id = "nexa_project_" + c.repeat(32);
    return { project_id: id, repository_id: "nexa_repository_" + c.repeat(32),
      revision: 2, registry_revision: 1, root, state: "active", state_namespace: id,
      remote: "https://github.com/example/repo-" + c + ".git", branch: "main", profile: "node" };
  };
  const stores = new Map();
  const factory = createNexaProjectServiceFactory({ stateRoot, worktreeRoot, buildGraph(spec) {
    const data = { events: [], appends: 0, recoveries: 0 };
    stores.set(spec.binding.project_id, data);
    const journal = { storageRoot: spec.layout.journal_root,
      async readExecutionProjections() { return structuredClone(data.events); },
      async appendExecutionProjection(value, opts) {
        const next = event(value);
        opts.validateHistory([...data.events, next]);
        data.appends++; data.events.push(next); return structuredClone(next);
      },
      async transitionExecutionProjection(derive, opts) {
        const events = structuredClone(data.events);
        const value = await derive({ events, latest: opts.validateHistory(events) });
        return journal.appendExecutionProjection(value, opts);
      },
      async recoverExecutionPublication(opts) { opts.validateHistory(data.events); data.recoveries++; return true; },
    };
    return { binding: spec.binding, layout: spec.layout, policy: spec.policy,
      services: { journal, workstream: { async resolveExecutionContext() {} }, checkpoint: {}, transaction: {}, git: {} } };
  } });
  const [a, b] = await Promise.all([project("a"), project("b")]);
  const [ga, gb] = await Promise.all([factory.getProjectServices(a), factory.getProjectServices(b)]);
  const validator = events => new Map(events.map((e, i) => [i, e]));
  const make = graph => createPiProjectExecutionJournal({ graph, validateHistory: validator });
  return { ga, gb, a: make(ga), b: make(gb), stores, make, validator };
}
test("project factory graph supplies distinct journal roots and independent histories", async t => {
  const f = await fixture(t);
  assert.notEqual(f.a.storageRoot, f.b.storageRoot);
  await f.a.appendExecutionProjection(record(f.ga), { expected_revision: 0 });
  assert.equal((await f.a.readExecutionProjections()).length, 1);
  assert.deepEqual(await f.b.readExecutionProjections(), []);
  await f.b.appendExecutionProjection(record(f.gb), { expected_revision: 0 });
  assert.equal((await f.b.readExecutionProjections())[0].execution_projection.state.project_id, f.gb.project_id);
});
test("foreign projection and stale publication fail before journal mutation", async t => {
  const f = await fixture(t);
  await assert.rejects(f.a.appendExecutionProjection(record(f.gb)), /PROJECT_JOURNAL_SCOPE_MISMATCH/);
  const wrong = record(f.ga); wrong.state.repository_id = f.gb.repository_id;
  await assert.rejects(f.a.appendExecutionProjection(wrong), /PROJECT_JOURNAL_SCOPE_MISMATCH/);
  await assert.rejects(f.a.appendExecutionProjection(record(f.ga, { project_revision: 1 })), /STALE_PROJECT_BINDING/);
  assert.equal(f.stores.get(f.ga.project_id).appends, 0);
});
test("history contamination fails closed rather than filtering or repairing it", async t => {
  const f = await fixture(t), data = f.stores.get(f.ga.project_id);
  data.events.push(event(record(f.gb)));
  await assert.rejects(f.a.readExecutionProjections(), /PROJECT_JOURNAL_SCOPE_MISMATCH/);
  await assert.rejects(f.a.recoverExecutionPublication(), /PROJECT_JOURNAL_SCOPE_MISMATCH/);
  await assert.rejects(f.a.transitionExecutionProjection(() => record(f.ga)), /PROJECT_JOURNAL_SCOPE_MISMATCH/);
  assert.equal(data.recoveries, 0); assert.equal(data.appends, 0);
});
test("transition candidate and validator cannot bypass scoped boundary", async t => {
  const f = await fixture(t);
  await assert.rejects(f.a.transitionExecutionProjection(() => record(f.gb)), /PROJECT_JOURNAL_SCOPE_MISMATCH/);
  await assert.rejects(f.a.appendExecutionProjection(record(f.ga), { validateHistory: f.validator }), /PROJECT_JOURNAL_OPTIONS_INVALID/);
  await assert.rejects(f.a.appendExecutionProjection(record(f.ga), { bootstrapPolicyBinding: {} }), /PROJECT_JOURNAL_OPTIONS_INVALID/);
  const result = await f.a.transitionExecutionProjection(() => record(f.ga), { validateHistory: f.a.validateHistory });
  assert.equal(result.execution_projection.state.project_id, f.ga.project_id);
});
test("missing, legacy and cross-graph journal bindings cannot fall back", async t => {
  const f = await fixture(t);
  assert.throws(() => createPiProjectExecutionJournal(), /PROJECT_JOURNAL_BINDING_REQUIRED/);
  assert.throws(() => f.make({ ...f.ga, project_id: "writer_workbench" }), /PROJECT_JOURNAL_BINDING_REQUIRED/);
  assert.throws(() => f.make({ ...f.ga, services: f.gb.services }), /PROJECT_JOURNAL_BINDING_REQUIRED/);
  assert.throws(() => f.make({ ...f.ga, layout: f.gb.layout }), /PROJECT_JOURNAL_BINDING_REQUIRED/);
});
test("historical revisions are readable without enabling stale publication", async t => {
  const f = await fixture(t), data = f.stores.get(f.ga.project_id);
  data.events.push(event(record(f.ga, { project_revision: 1 })));
  assert.equal((await f.a.readExecutionProjections()).length, 1);
  await assert.rejects(f.a.transitionExecutionProjection(() => record(f.ga, { project_revision: 1 })), /STALE_PROJECT_BINDING/);
});

test("project journal health observes provisioned physical storage and denies foreign or unresolved history", async t => {
  const f=await fixture(t);
  const {createDevOperationJournalService}=await import("../../server/src/mcp-development-journal-tools.mjs");
  const g=f.ga,c=record(g).state,root=g.layout.journal_root;
  const journal=createDevOperationJournalService({storageRoot:root,backgroundRecovery:false});
  const owner={project_id:c.project_id,repository_id:c.repository_id,workspace_id:c.workspace_id,
    workstream_id:c.workstream_id,revision:c.workspace_revision,root:path.join(g.layout.worktree_root,c.workspace_id)};
  const workstream={project_id:c.project_id,repository_id:c.repository_id,project_revision:c.project_revision,
    async readOwnershipSnapshot(id){return {project_id:c.project_id,repository_id:c.repository_id,
      project_revision:c.project_revision,registry_sha256:"a".repeat(64),owner:id===c.workspace_id?owner:null};}};
  const graph={...g,services:{...g.services,journal,workstream}};
  const observer=createProjectJournalHealthObserver({graph,validateHistory:f.validator});
  assert.equal(await observer.assertJournalHealthy(c),false);
  await assert.rejects(readdir(root),{code:"ENOENT"});
  await mkdir(path.join(root,"events"),{recursive:true});
  const headPath=path.join(root,"head.json");
  await writeFile(headPath,JSON.stringify({schema_version:1,latest_sequence:0,latest_event_id:null,latest_event_hash:null}));
  assert.equal((await observer.observe(c)).latest_sequence,0);
  assert.equal(await observer.assertJournalHealthy({...c,workspace_revision:2}),false);
  const input={operation_type:"filesystem_patch",tool_name:"dev_apply_patch",
    workspace_id:c.workspace_id,workstream_id:c.workstream_id,targets:[{path:"src/test.txt"}]};
  const active=await journal.begin(input);
  const live=await observer.observe(c);
  assert.equal(live.active_operation_count,1);
  assert.equal(live.effect_authorized,false);
  await journal.complete(active.operation_id);
  assert.equal(await observer.assertJournalHealthy(c),true);
  const foreign=await journal.begin({...input,workspace_id:"dev_workspace_"+"f".repeat(24)});
  await journal.complete(foreign.operation_id);
  const head=await readFile(headPath);
  await assert.rejects(observer.observe(c),/PROJECT_JOURNAL_SCOPE_MISMATCH/);
  assert.deepEqual(await readFile(headPath),head);
  const other=f.gb,d=record(other,{workspace_id:"dev_workspace_"+"b".repeat(24)}).state;
  const otherRoot=other.layout.journal_root;
  await mkdir(path.join(otherRoot,"events"),{recursive:true});
  await writeFile(path.join(otherRoot,"head.json"),JSON.stringify({schema_version:1,latest_sequence:0,latest_event_id:null,latest_event_hash:null}));
  const otherJournal=createDevOperationJournalService({storageRoot:otherRoot,backgroundRecovery:false});
  const otherWorkstream={project_id:d.project_id,repository_id:d.repository_id,project_revision:d.project_revision,
    async readOwnershipSnapshot(id){return {project_id:d.project_id,repository_id:d.repository_id,
      project_revision:d.project_revision,registry_sha256:"b".repeat(64),owner:id===d.workspace_id?
      {project_id:d.project_id,repository_id:d.repository_id,workspace_id:id,workstream_id:d.workstream_id,
        revision:d.workspace_revision,root:path.join(other.layout.worktree_root,id)}:null};}};
  const otherObserver=createProjectJournalHealthObserver({graph:{...other,services:{...other.services,journal:otherJournal,workstream:otherWorkstream}},validateHistory:f.validator});
  assert.equal(await otherObserver.assertJournalHealthy(d),true);
  const failed=await otherJournal.begin({...input,workspace_id:d.workspace_id,workstream_id:d.workstream_id});
  await otherJournal.fail(failed.operation_id,{result:{outcome:"ambiguous_effect",reconciliation_required:true}});
  await assert.rejects(otherObserver.observe(d),/PROJECT_JOURNAL_RECONCILIATION_REQUIRED/);
});
