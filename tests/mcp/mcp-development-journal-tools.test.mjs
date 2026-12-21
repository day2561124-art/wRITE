import { fingerprintMcpMutationRequest } from "../../server/src/mcp-operation-reconciliation-context.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  DEV_JOURNAL_STORAGE_ROOT,
  DEV_JOURNAL_VERIFY_CONCURRENCY,
  initializeDevJournalRuntime,
  DEV_WORKSPACE_SNAPSHOT_CAPTURE_CONCURRENCY,
  beginDevJournalOperation,
  canonicalJson,
  completeDevJournalOperation,
  computeWorkspaceSnapshot,
  createDevOperationJournalService,
  dev_workspace_get_operation,
  dev_workspace_get_provenance,
} from "../../server/src/mcp-development-journal-tools.mjs";
import {
  dev_apply_patch,
  dev_create_directory,
  dev_create_file,
  dev_delete_file,
  dev_git_commit,
  dev_move_path,
} from "../../server/src/mcp-development-write-tools.mjs";
import { dev_git_diff_check } from "../../server/src/mcp-development-readonly-tools.mjs";
import { createDevTestRunner } from "../../server/src/mcp-development-test-tools.mjs";
import {createTraceBuffer,requestTraceChannel,runRequestTrace,traceId} from "../../server/src/mcp-request-tracing.mjs";

const __filename = fileURLToPath(import.meta.url);
const execFileAsync = promisify(execFile);
const gitExecutable = process.platform === "win32" ? "git.exe" : "git";
const workspaceId = "dev_workspace_shared_repository_v1";
const zeroHead = "0".repeat(40);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fileState(value) {
  const bytes = Buffer.from(value, "utf8");
  return { exists: true, artifact_type: "file", sha256: sha256(bytes), bytes: bytes.length };
}

const absentState = { exists: false, artifact_type: null, sha256: null, bytes: null };

function eventHash(event) {
  const { event_hash: ignored, ...payload } = event;
  return sha256(Buffer.from(canonicalJson(payload), "utf8"));
}

async function tempFixture(label) {
  const root = await mkdtemp(path.join(os.tmpdir(), `writer-workbench-journal-${label}-`));
  const workspaceRoot = path.join(root, "workspace");
  const storageRoot = path.join(root, "journal");
  await mkdir(workspaceRoot);
  return { root, workspaceRoot, storageRoot };
}

async function clean(fixture) {
  await rm(fixture.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync(gitExecutable, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
  });
  return String(stdout);
}

async function gitHarness(label, identity = 10) {
  const root = await mkdtemp(path.join(os.tmpdir(), `writer-workbench-journal-git-${label}-`));
  const repositoryRoot = path.join(root, "repo");
  await mkdir(repositoryRoot);
  await mkdir(path.join(repositoryRoot, "tests"));
  await git(repositoryRoot, ["init", "-b", "main"]);
  await git(repositoryRoot, ["config", "user.name", "Phase 3A Journal Test"]);
  await git(repositoryRoot, ["config", "user.email", "phase3a@test.invalid"]);
  await writeFile(path.join(repositoryRoot, "base.txt"), "base\n", "utf8");
  await git(repositoryRoot, ["add", "base.txt"]);
  await git(repositoryRoot, ["commit", "-m", "baseline"]);
  const baseHead = (await git(repositoryRoot, ["rev-parse", "HEAD"])).trim();
  const hex = identity.toString(16).padStart(24, "0").slice(-24);
  const suffix = identity.toString(16).padStart(12, "0").slice(-12);
  const contextResolver = async () => ({
    workspace_id: `dev_workspace_${hex}`,
    workstream_id: `dev_workstream_20260903-010000_${suffix}`,
    workspace_type: "isolated_worktree",
    root: repositoryRoot,
    branch: `dev-ws/${hex}`,
    base_head: baseHead,
    current_head: (await git(repositoryRoot, ["rev-parse", "HEAD"])).trim(),
    lifecycle_state: "active",
    workstream_state: "active",
    healthy: true,
    mutation_allowed: true,
  });
  return {
    root,
    repositoryRoot,
    baseHead,
    workspace_id: `dev_workspace_${hex}`,
    workstream_id: `dev_workstream_20260903-010000_${suffix}`,
    contextResolver,
    cleanup: async () => rm(root, { recursive: true, force: true }),
  };
}

async function eventFiles(storageRoot) {
  return (await readdir(path.join(storageRoot, "events"))).filter((name) => name.endsWith(".json")).sort();
}

async function readEvent(storageRoot, index) {
  const files = await eventFiles(storageRoot);
  return { file: files[index], event: JSON.parse(await readFile(path.join(storageRoot, "events", files[index]), "utf8")) };
}

async function writeJournalLock(storageRoot, pid = process.pid) {
  await writeFile(
    path.join(storageRoot, "append.lock"),
    `${JSON.stringify({ pid, hostname: os.hostname(), acquired_at: new Date().toISOString() })}\n`,
    { encoding: "utf8", flag: "wx" },
  );
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWorker(storageRoot, mode, extra = {}) {
  const child = spawn(process.execPath, [__filename, "--worker", mode], {
    env: {
      ...process.env,
      JOURNAL_WORKER_ROOT: storageRoot,
      JOURNAL_WORKER_PATH: extra.path ?? "fixture.txt",
      JOURNAL_WORKER_BEFORE: extra.before ?? "AAA",
      JOURNAL_WORKER_EXPECTED: extra.expected ?? "BBB",
      JOURNAL_WORKER_WORKSPACE: extra.workspaceId ?? workspaceId,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0) throw new Error(`journal worker failed (${mode}): ${stderr || stdout}`);
  return stdout.trim();
}

if (process.argv[2] === "--worker") {
  const mode = process.argv[3];
  const storageRoot = process.env.JOURNAL_WORKER_ROOT;
  const service = createDevOperationJournalService({ storageRoot });
  if (mode === "reconciliation-race") {
    try {
      const operation = await service.begin({ operation_type: "test_mutation", tool_name: "test_mutation",
        reconciliation_key: "cross-session-stable-key", request_fingerprint_sha256: sha256("same-request") });
      await service.complete(operation.operation_id, { result: { mutation_count: 1 } });
      console.log("admitted");
    } catch (error) {
      if (error.code !== "RECONCILIATION_EXISTING_OPERATION") throw error;
      console.log("existing");
    }
    process.exit(0);
  }
  const before = process.env.JOURNAL_WORKER_BEFORE ?? "AAA";
  const expected = process.env.JOURNAL_WORKER_EXPECTED ?? "BBB";
  const targetPath = process.env.JOURNAL_WORKER_PATH ?? "fixture.txt";
  const started = await service.begin(mode === "start-only-targetless" ? {
    operation_type: "diff_check",
    tool_name: "dev_git_diff_check",
    workspace_id: workspaceId,
    targets: [],
  } : {
    operation_type: "filesystem_patch",
    tool_name: "dev_apply_patch",
    workspace_id: process.env.JOURNAL_WORKER_WORKSPACE ?? workspaceId,
    ...(mode === "start-only" ? { reconciliation_key: "worker-stable-recovery-key",
      request_fingerprint_sha256: sha256("worker-request") } : {}),
    targets: [{
      path: targetPath,
      role: "modified_file",
      before: fileState(before),
      expected: fileState(expected),
    }],
  });
  if (mode === "complete") {
    await service.complete(started.operation_id, {
      targets: [{
        path: targetPath,
        role: "modified_file",
        before: fileState(before),
        expected: fileState(expected),
        after: fileState(expected),
      }],
      result: { changed: true },
    });
  }
  process.stdout.write(started.operation_id);
  process.exit(0);
}

async function completedFixture(label = "valid") {
  const fixture = await tempFixture(label);
  const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
  const started = await service.begin({
    operation_type: "fixture",
    tool_name: "dev_fixture",
    workspace_id: workspaceId,
  });
  await service.complete(started.operation_id, { result: { passed: true } });
  return { fixture, service, started };
}

// Valid canonical append/hash-chain/head semantics.
{
  const { fixture, service, started } = await completedFixture();
  try {
    const verified = await service.verify();
    assert.equal(verified.events.length, 2);
    assert.equal(verified.events[0].sequence, 1);
    assert.equal(verified.events[1].sequence, 2);
    assert.equal(verified.events[1].previous_event_hash, verified.events[0].event_hash);
    assert.equal(verified.head.latest_event_hash, verified.events[1].event_hash);
    const operation = await service.getOperation({ operation_id: started.operation_id });
    assert.equal(operation.terminal, true);
    assert.equal(operation.events.length, 2);
  } finally { await clean(fixture); }
}

async function expectCorrupt(label, mutate) {
  const { fixture, service } = await completedFixture(label);
  try {
    await mutate(fixture.storageRoot);
    const status = await service.status();
    assert.equal(status.health, "corrupt", label);
    assert.equal(status.chain_verified, false, label);
    assert.equal(status.reconciliation_required, true, label);
    await assert.rejects(
      service.begin({ operation_type: "must_fail_closed", tool_name: "dev_fixture", workspace_id: workspaceId }),
      undefined,
      `${label} corruption must fail closed for new mutation`,
    );
  } finally { await clean(fixture); }
}

await expectCorrupt("modified-event", async (storageRoot) => {
  const { file, event } = await readEvent(storageRoot, 0);
  event.tool_name = "tampered";
  await writeFile(path.join(storageRoot, "events", file), `${JSON.stringify(event)}\n`, "utf8");
});

await expectCorrupt("missing-event", async (storageRoot) => {
  const files = await eventFiles(storageRoot);
  await rm(path.join(storageRoot, "events", files[0]));
});

await expectCorrupt("wrong-previous-hash", async (storageRoot) => {
  const { file, event } = await readEvent(storageRoot, 1);
  event.previous_event_hash = "f".repeat(64);
  event.event_hash = eventHash(event);
  await writeFile(path.join(storageRoot, "events", file), `${canonicalJson(event)}\n`, "utf8");
});

await expectCorrupt("sequence-gap", async (storageRoot) => {
  const { file, event } = await readEvent(storageRoot, 1);
  event.sequence = 3;
  event.event_hash = eventHash(event);
  await writeFile(path.join(storageRoot, "events", file), `${canonicalJson(event)}\n`, "utf8");
});

await expectCorrupt("duplicate-sequence", async (storageRoot) => {
  const { event } = await readEvent(storageRoot, 1);
  event.sequence = 1;
  event.journal_event_id = `dev_journal_event_${randomUUID().replaceAll("-", "")}`;
  event.event_hash = eventHash(event);
  const file = `000000000001-${event.journal_event_id}.json`;
  await writeFile(path.join(storageRoot, "events", file), `${canonicalJson(event)}\n`, "utf8");
});

await expectCorrupt("malformed-event", async (storageRoot) => {
  const files = await eventFiles(storageRoot);
  await writeFile(path.join(storageRoot, "events", files[0]), "{}\n", "utf8");
});

await expectCorrupt("head-mismatch", async (storageRoot) => {
  const headPath = path.join(storageRoot, "head.json");
  const head = JSON.parse(await readFile(headPath, "utf8"));
  head.latest_sequence += 1;
  await writeFile(headPath, `${canonicalJson(head)}\n`, "utf8");
});

await expectCorrupt("orphan-tail", async (storageRoot) => {
  const second = (await readEvent(storageRoot, 1)).event;
  const tail = {
    ...second,
    sequence: 3,
    journal_event_id: `dev_journal_event_${randomUUID().replaceAll("-", "")}`,
    operation_id: `dev_operation_${randomUUID().replaceAll("-", "")}`,
    stage: "operation_started",
    previous_event_hash: second.event_hash,
    event_hash: null,
  };
  tail.event_hash = eventHash(tail);
  await writeFile(
    path.join(storageRoot, "events", `000000000003-${tail.journal_event_id}.json`),
    `${canonicalJson(tail)}\n`,
    "utf8",
  );
});

await expectCorrupt("unexpected-event-entry", async (storageRoot) => {
  await writeFile(path.join(storageRoot, "events", "unexpected.txt"), "unexpected\n", "utf8");
});

// Issue #122: opt-in observations report cold/warm verification cost without
// weakening prefix validation, exposing event content or controlling outcomes.
{
  const { fixture } = await completedFixture("verification-timing");
  try {
    const timings = [];
    const service = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      verificationTimingObserver: record => {
        timings.push(record);
        throw new Error("diagnostic observer failed");
      },
    });
    const cold = await service.verify();
    assert.equal(cold.events.length, 2);
    assert.equal(timings.length, 1);
    assert.equal(timings[0].warm, false);
    assert.equal(timings[0].completed, true);
    assert.equal(timings[0].suffix_files_loaded, 2);
    assert.equal(timings[0].prefix_files_checked, 0);
    assert.equal(timings[0].capture_count, 2);
    assert.equal(timings[0].enumerated_files, 4);
    assert(Object.isFrozen(timings[0]));
    const [warm, coalesced] = await Promise.all([service.verify(), service.verify()]);
    assert.equal(timings.length, 2, "concurrent reads share one verification");
    assert.equal(timings[1].warm, true);
    assert.equal(timings[1].prefix_files_checked, 2);
    assert.equal(timings[1].suffix_files_loaded, 0);
    assert.deepEqual(warm, cold);
    assert.deepEqual(coalesced, cold);
    for (const record of timings) {
      for (const name of ["total_ms", "lock_wait_ms", "enumeration_ms",
        "prefix_metadata_ms", "suffix_load_ms", "classification_ms"]) {
        assert(Number.isFinite(record[name]) && record[name] >= 0);
      }
      assert(Object.values(record).every(value =>
        typeof value === "number" || typeof value === "boolean"));
    }
    const first = await readEvent(fixture.storageRoot, 0);
    await writeFile(path.join(fixture.storageRoot, "events", first.file),
      JSON.stringify({ ...first.event, unexpected_tampering: true }) + "\n");
    await assert.rejects(service.verify(), /immutable prefix/u);
    assert.equal(timings.at(-1).completed, false);
  } finally { await clean(fixture); }
}

// Exercise the real Journal service rather than only the timing vocabulary.
{
  const {fixture} = await completedFixture("physical-trace-span");
  const buffer=createTraceBuffer(),observe=row=>buffer.accept(row),id=traceId();
  const service=createDevOperationJournalService({storageRoot:fixture.storageRoot});
  requestTraceChannel.subscribe(observe);
  try{
    await runRequestTrace(id,async()=>{
      const [a,b]=await Promise.all([service.verify(),service.verify()]);
      assert.deepEqual(a,b);
      assert.equal(a.events.length,2);
      await service.verify();
      const first=await readEvent(fixture.storageRoot,0);
      await writeFile(path.join(fixture.storageRoot,"events",first.file),"invalid JSON\n");
      await assert.rejects(service.verify(),/immutable prefix/u);
    });
    const rows=buffer.snapshot().records.filter(row=>row.stage==="journal.full_verify");
    assert.equal(rows.length,3,"coalesced callers count one physical scan, later reads reverify");
    assert.deepEqual(rows.map(row=>row.ok),[true,true,false]);
    assert(rows.every(row=>row.correlation_id===id&&row.duration_ms>=0));
    assert(rows.every(row=>Object.keys(row).sort().join(",")==="correlation_id,duration_ms,ok,stage"));
  }finally{requestTraceChannel.unsubscribe(observe);await clean(fixture);}
}

// Exercise the standalone synthetic generator in ordinary regression runs.
{
  const benchmark = fileURLToPath(new URL("../../scripts/benchmark-nexa-journal-verification.mjs", import.meta.url));
  const { stdout } = await execFileAsync(process.execPath, [benchmark, "32", "--pi"], {
    timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.event_count, 32);
  assert.deepEqual(result.measurements.map(row => row.label), ["cold", "warm", "coalesced"]);
  assert.equal(result.measurements[0].verification[0].suffix_files_loaded, 32);
  assert.equal(result.measurements[1].verification[0].prefix_files_checked, 32);
  assert.equal(result.pi_fixture.state, "COMPLETED");
  assert.equal(result.pi_fixture.dispatches, 1);
  assert(result.pi_fixture.added_events > 0);
}

// R6: cold validation spans multiple worker batches; warm validation rechecks file
// versions without reading bodies. Appends from this process and a child remain visible.
{
  const { fixture } = await completedFixture("r6-cache");
  try {
    const writer = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    for (let index = 0; index < DEV_JOURNAL_VERIFY_CONCURRENCY + 2; index += 1) {
      const started = await writer.begin({ operation_type: "fixture", tool_name: "dev_fixture" });
      await writer.complete(started.operation_id);
    }
    const expectedCount = (DEV_JOURNAL_VERIFY_CONCURRENCY + 3) * 2;
    const readNames = [];
    let active = 0;
    let peak = 0;
    const service = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      eventReader: async (...args) => {
        readNames.push(path.basename(args[0]));
        active += 1;
        peak = Math.max(peak, active);
        try {
          // Force reverse completion within batches; chain order must stay canonical.
          const sequence = Number(path.basename(args[0]).slice(0, 12));
          await delay((DEV_JOURNAL_VERIFY_CONCURRENCY - sequence % DEV_JOURNAL_VERIFY_CONCURRENCY) * 2);
          return await readFile(...args);
        } finally { active -= 1; }
      },
    });
    const cold = await service.verify();
    assert.equal(readNames.length, expectedCount);
    assert(peak > 1 && peak <= DEV_JOURNAL_VERIFY_CONCURRENCY);
    assert.equal(active, 0);
    for (let index = 0; index < cold.events.length; index += 1) {
      assert.equal(cold.events[index].sequence, index + 1);
      assert.equal(cold.events[index].previous_event_hash, index ? cold.events[index - 1].event_hash : null);
      assert.equal(cold.events[index].event_hash, eventHash(cold.events[index]));
    }
    assert.equal(cold.head.latest_event_hash, cold.events.at(-1).event_hash);
    // Public event/head objects must not let a caller poison the private verified cache.
    cold.head.latest_event_hash = "0".repeat(64);
    cold.events[0].result.poisoned = true;
    cold.events.pop();
    readNames.length = 0;
    const warm = await service.verify();
    assert.equal(warm.events.length, expectedCount);
    assert.equal(warm.events[0].result.poisoned, undefined);
    assert.equal(warm.head.latest_event_hash, warm.events.at(-1).event_hash);
    assert.equal((await service.status()).chain_verified, true);
    assert.equal(readNames.length, 0, "unchanged prefix must not reread event bodies");

    const local = await service.begin({ operation_type: "fixture", tool_name: "dev_fixture" });
    await service.complete(local.operation_id);
    const localStatus = await service.status();
    assert.equal(localStatus.latest_sequence, expectedCount + 2);
    assert.equal(localStatus.chain_verified, true);
    assert.equal(readNames.length, 2, "local append reads only its new suffix");
    readNames.length = 0;
    await runWorker(fixture.storageRoot, "complete");
    const externalStatus = await service.status();
    assert.equal(externalStatus.latest_sequence, expectedCount + 4);
    assert.equal(externalStatus.chain_verified, true);
    assert.equal(readNames.length, 2, "external append must be discovered and verified");
  } finally { await clean(fixture); }
}

// R6: warm-cache mismatches cannot be accepted, even if cardinality stays the same.
for (const mode of ["filename", "backward", "head-hash", "same-size-restored-mtime", "replacement"]) {
  const { fixture, service } = await completedFixture(`r6-prefix-${mode}`);
  try {
    await service.verify();
    const first = await readEvent(fixture.storageRoot, 0);
    const filePath = path.join(fixture.storageRoot, "events", first.file);
    const headPath = path.join(fixture.storageRoot, "head.json");
    if (mode === "filename") {
      await rename(filePath, path.join(fixture.storageRoot, "events", `000000000001-dev_journal_event_${"e".repeat(32)}.json`));
    } else if (mode === "backward") {
      const files = await eventFiles(fixture.storageRoot);
      await rm(path.join(fixture.storageRoot, "events", files[1]));
      await writeFile(headPath, canonicalJson({ schema_version: 1, latest_sequence: 1,
        latest_event_id: first.event.journal_event_id, latest_event_hash: first.event.event_hash }));
    } else if (mode === "head-hash") {
      const head = JSON.parse(await readFile(headPath, "utf8"));
      head.latest_event_hash = "f".repeat(64);
      await writeFile(headPath, canonicalJson(head));
    } else if (mode === "same-size-restored-mtime") {
      const before = await stat(filePath);
      const raw = await readFile(filePath, "utf8");
      await delay(10);
      await writeFile(filePath, raw.replace('"dev_fixture"', '"bad_fixture"'));
      await utimes(filePath, before.atime, before.mtime);
      assert.equal((await stat(filePath)).size, before.size);
    } else {
      const raw = await readFile(filePath, "utf8");
      await rename(filePath, path.join(fixture.root, "old-event.json"));
      await writeFile(filePath, raw);
    }
    await assert.rejects(service.verify(), /prefix|backwards|tail/u, mode);
  } finally { await clean(fixture); }
}

// R6: cold hash validation and before/after metadata guards still reject changes.
for (const mode of ["hash", "metadata-during-read", "symlink", "oversize"]) {
  const { fixture } = await completedFixture(`r6-cold-${mode}`);
  try {
    const { file, event } = await readEvent(fixture.storageRoot, 0);
    const filePath = path.join(fixture.storageRoot, "events", file);
    if (mode === "hash") {
      event.tool_name = "tampered";
      await writeFile(filePath, canonicalJson(event));
    } else if (mode === "oversize") {
      await writeFile(filePath, " ".repeat(128 * 1024 + 1));
    } else if (mode === "symlink") {
      const target = path.join(fixture.root, "linked-event.json");
      await rename(filePath, target);
      try { await symlink(target, filePath, "file"); }
      catch (error) {
        if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
        console.log("R6 event symlink test skipped: platform cannot create file symlinks.");
        continue;
      }
    }
    const service = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      eventReader: async (...args) => {
        const raw = await readFile(...args);
        if (mode === "metadata-during-read" && args[0] === filePath) {
          const info = await stat(filePath);
          await utimes(filePath, info.atime, new Date(info.mtimeMs + 5000));
        }
        return raw;
      },
    });
    const status = await service.status();
    assert.equal(status.chain_verified, false, mode);
    assert.equal(status.health, "corrupt", mode);
    assert.match(status.last_health_error, mode === "hash" ? /hash mismatch/u
      : mode === "metadata-during-read" ? /changed while/u : /Unsafe|Unexpected/u);
    await assert.rejects(service.begin({ operation_type: "blocked", tool_name: "dev_fixture" }));
  } finally { await clean(fixture); }
}

// R6: exercise lstat type guards even on Windows without symlink privileges.
// Simulate replacement after readdir, for both cold loads and cached-prefix checks.
for (const warm of [false, true]) {
  for (const kind of ["symlink", "directory"]) {
    const { fixture } = await completedFixture(`r6-type-${warm}-${kind}`);
    const originalLstat = fs.promises.lstat;
    try {
      let reads = 0;
      const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot,
        eventReader: async (...args) => { reads += 1; return readFile(...args); } });
      if (warm) await service.verify();
      reads = 0;
      fs.promises.lstat = async (...args) => {
        const info = await originalLstat(...args);
        if (path.dirname(String(args[0])) !== path.join(fixture.storageRoot, "events")) return info;
        return Object.assign(Object.create(info), {
          isSymbolicLink: () => kind === "symlink",
          isFile: () => kind !== "directory",
        });
      };
      syncBuiltinESMExports();
      await assert.rejects(service.verify(), warm ? /immutable prefix/u : /Unsafe journal event file/u);
      assert.equal(reads, 0, "unsafe files must be rejected before reading bodies");
    } finally {
      fs.promises.lstat = originalLstat;
      syncBuiltinESMExports();
      await clean(fixture);
    }
  }
}

// R6: the earlier chain error wins over a later, faster read/hash error. Workers
// are all drained before rejection, so no background reader survives a failed verify.
{
  const { fixture } = await completedFixture("r6-deterministic-errors");
  try {
    const first = await readEvent(fixture.storageRoot, 0);
    first.event.previous_event_hash = "f".repeat(64);
    first.event.event_hash = eventHash(first.event);
    await writeFile(path.join(fixture.storageRoot, "events", first.file), canonicalJson(first.event));
    const second = await readEvent(fixture.storageRoot, 1);
    second.event.tool_name = "tampered";
    await writeFile(path.join(fixture.storageRoot, "events", second.file), canonicalJson(second.event));
    let active = 0;
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot,
      eventReader: async (...args) => {
        active += 1;
        try {
          if (path.basename(args[0]) === first.file) await delay(30);
          return await readFile(...args);
        } finally { active -= 1; }
      } });
    await assert.rejects(service.verify(), /previous hash mismatch at 1/u);
    assert.equal(active, 0);
  } finally { await clean(fixture); }
}

// R6: initialization uses the final reconciliation verification, without a second
// capture/confirm cycle. Count real lock acquisitions, not just cached body reads.
{
  const { fixture } = await completedFixture("r6-initialize-once");
  const originalOpen = fs.promises.open;
  let captures = 0;
  let reads = 0;
  try {
    fs.promises.open = async (...args) => {
      if (path.basename(String(args[0])) === "append.lock") captures += 1;
      return originalOpen(...args);
    };
    syncBuiltinESMExports();
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot,
      eventReader: async (...args) => { reads += 1; return readFile(...args); } });
    const status = await service.initialize();
    assert.equal(status.chain_verified, true);
    assert.equal(status.latest_sequence, 2);
    assert.equal(reads, 2);
    assert.equal(captures, 2, "one capture plus one confirmation, with no second verify");
    captures = 0;
    const runtime = await initializeDevJournalRuntime();
    assert.equal(runtime.chain_verified, true);
    assert.equal(captures, 2, "defaultJournal uses the same single-verification initialization");
  } finally {
    fs.promises.open = originalOpen;
    syncBuiltinESMExports();
    await clean(fixture);
  }
}

// A cold MCP status request can arrive while startup is reading the same Journal.
{
  const { fixture } = await completedFixture("concurrent-cold-status");
  let markFirstRead;
  let releaseReads;
  const firstRead = new Promise(resolve => { markFirstRead = resolve; });
  const readGate = new Promise(resolve => { releaseReads = resolve; });
  let reads = 0;
  const service = createDevOperationJournalService({
    storageRoot: fixture.storageRoot,
    backgroundRecovery: true,
    eventReader: async (...args) => {
      reads += 1;
      markFirstRead();
      await readGate;
      return readFile(...args);
    },
  });
  try {
    const starting = service.initialize();
    await firstRead;
    const querying = service.status();
    await delay(100);
    releaseReads();
    const [startup, query] = await Promise.all([starting, querying]);
    assert.equal(query.latest_sequence, 2);
    assert.equal(query.latest_event_hash, startup.latest_event_hash);
    assert.equal(query.chain_verified, true);
    assert.equal(reads, 2, "startup and status share one cold verification");
  } finally {
    releaseReads();
    await clean(fixture);
  }
}

// R6: startup still reconciles dead owners and returns read-only corruption diagnosis.
{
  const fixture = await tempFixture("r6-initialize-recovery");
  try {
    await runWorker(fixture.storageRoot, "start-only-targetless");
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    const status = await service.initialize();
    assert.equal(status.health, "healthy");
    assert.equal(status.chain_verified, true);
    assert.equal(status.latest_sequence, 2);
    assert.equal(status.dangling_operation_count, 0);
    assert.equal((await service.verify()).events[1].stage, "operation_recovered");
    const { file } = await readEvent(fixture.storageRoot, 0);
    await writeFile(path.join(fixture.storageRoot, "events", file), "{}");
    const corrupt = await service.initialize();
    assert.equal(corrupt.health, "corrupt");
    assert.equal(corrupt.chain_verified, false);
    assert.equal(corrupt.reconciliation_required, true);
    await assert.rejects(service.begin({ operation_type: "blocked", tool_name: "dev_fixture" }));
  } finally { await clean(fixture); }
}

// Crash recovery A: STARTED owner exits and no effect is visible.
{
  const fixture = await tempFixture("recover-before");
  try {
    const targetPath = path.join(fixture.workspaceRoot, "fixture.txt");
    await writeFile(targetPath, "AAA", "utf8");
    const operationId = await runWorker(fixture.storageRoot, "start-only");
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    assert.equal((await service.getOperation({ reconciliation_key: "worker-stable-recovery-key" })).reconciliation_state, "dangling");
    const recovered = await service.reconcileDangling({
      contextResolver: async () => ({ root: fixture.workspaceRoot, current_head: zeroHead }),
    });
    assert.equal(recovered.dangling_operations.length, 0);
    const operation = await service.getOperation({ operation_id: operationId });
    assert.equal(operation.outcome, "operation_recovered");
    assert.equal(operation.events[1].result.outcome, "no_effect_observed");
    assert.equal(operation.recovered, true);
    assert.equal(operation.reconciliation_state, "no_effect");
    assert.equal(operation.events[1].reconciliation_key, "worker-stable-recovery-key");
    assert.equal(operation.events[1].reconciles_event_id, operation.events[0].journal_event_id);
    assert.equal((await service.status()).health, "healthy");
  } finally { await clean(fixture); }
}

// Crash recovery B: intended effect is already durable.
{
  const fixture = await tempFixture("recover-after");
  try {
    const targetPath = path.join(fixture.workspaceRoot, "fixture.txt");
    await writeFile(targetPath, "AAA", "utf8");
    const operationId = await runWorker(fixture.storageRoot, "start-only");
    await writeFile(targetPath, "BBB", "utf8");
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    await service.reconcileDangling({
      contextResolver: async () => ({ root: fixture.workspaceRoot, current_head: zeroHead }),
    });
    const operation = await service.getOperation({ operation_id: operationId });
    assert.equal(operation.events[1].result.outcome, "intended_effect_observed");
    assert.equal((await service.status()).health, "healthy");
  } finally { await clean(fixture); }
}

// Crash recovery C: ambiguous observed state is append-only recorded and mutation stays blocked.
{
  const fixture = await tempFixture("recover-ambiguous");
  try {
    const targetPath = path.join(fixture.workspaceRoot, "fixture.txt");
    await writeFile(targetPath, "AAA", "utf8");
    const operationId = await runWorker(fixture.storageRoot, "start-only");
    await writeFile(targetPath, "CCC", "utf8");
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    await service.reconcileDangling({
      contextResolver: async () => ({ root: fixture.workspaceRoot, current_head: zeroHead }),
    });
    const operation = await service.getOperation({ operation_id: operationId });
    assert.equal(operation.events[1].result.outcome, "ambiguous_effect");
    const status = await service.status();
    assert.equal(status.health, "degraded");
    assert.equal(status.reconciliation_required, true);
    // Status must not clone the full history, nor expose shared nested records.
    const originalClone = globalThis.structuredClone;
    let fullSnapshotCopies = 0;
    globalThis.structuredClone = (value, ...options) => {
      if (value?.head && Array.isArray(value.events)) fullSnapshotCopies += 1;
      return originalClone(value, ...options);
    };
    try {
      const detached = await service.status();
      assert.equal(fullSnapshotCopies, 0);
      assert.deepEqual(detached, status);
      assert.equal(detached.ambiguous_terminal_operations[0].operation_id, operationId);
      detached.ambiguous_terminal_operations[0].operation_id = "caller-modified";
      const incident = detached.isolated_operations.find(item => item.operation_id === operationId);
      assert.ok(incident?.scope);
      incident.scope.level = "caller-modified";
      assert.deepEqual(await service.status(), status);
      assert.equal(fullSnapshotCopies, 0);
    } finally { globalThis.structuredClone = originalClone; }
  } finally { await clean(fixture); }
}

// Crash recovery D: targetless read-only evidence never needs a vanished workspace to reconcile.
{
  const fixture = await tempFixture("recover-targetless-missing-workspace");
  try {
    const operationId = await runWorker(fixture.storageRoot, "start-only-targetless");
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    let resolverCalls = 0;
    const recovered = await service.reconcileDangling({
      contextResolver: async () => {
        resolverCalls += 1;
        throw new Error("Unknown workspace");
      },
    });
    assert.equal(resolverCalls, 0);
    assert.equal(recovered.dangling_operations.length, 0);
    const operation = await service.getOperation({ operation_id: operationId });
    assert.equal(operation.outcome, "operation_recovered");
    assert.equal(operation.events[1].result.outcome, "no_effect_observed");
    assert.equal(operation.events[1].reconciles_event_id, operation.events[0].journal_event_id);
    const status = await service.status();
    assert.equal(status.health, "healthy");
    assert.equal(status.reconciliation_required, false);
  } finally { await clean(fixture); }
}

// A failing workspace observation leaves the other orphan and independent
// live mutations available while its read-only retry is pending.
{
  const fixture = await tempFixture("background-recovery");
  try {
    const missingWorkspace = "dev_workspace_" + "d".repeat(24);
    const recoveredId = await runWorker(fixture.storageRoot, "start-only", { path: "healthy.txt" });
    const delayedId = await runWorker(fixture.storageRoot, "start-only-scoped", { path: "delayed.txt", workspaceId: missingWorkspace });
    await writeFile(path.join(fixture.workspaceRoot, "healthy.txt"), "BBB", "utf8");
    await writeFile(path.join(fixture.workspaceRoot, "delayed.txt"), "AAA", "utf8");
    let misses = 0;
    let resolveDelayed = false;
    const contextResolver = async (id) => {
      if (id === missingWorkspace && !resolveDelayed) {
        misses += 1;
        throw Object.assign(new Error("workspace temporarily unavailable"), { code: "WORKSPACE_OFFLINE" });
      }
      return { root: fixture.workspaceRoot, current_head: zeroHead };
    };
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot, backgroundRecovery: true,
      resolutionContextResolver: contextResolver });
    const peer = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    const before = await service.verify();
    assert.equal((await service.initialize()).isolated_operation_count, 2);
    await peer.reconcileDangling({ contextResolver: async (id) => {
      if (id === missingWorkspace) throw new Error("peer cannot observe delayed workspace");
      return contextResolver(id);
    } });
    const related = await service.getOperation({ operation_id: recoveredId });
    assert.equal(related.events.length, 2);
    assert.equal(related.original_result.outcome, "intended_effect_observed");
    const unrelated = await service.begin({ operation_type: "filesystem_patch", tool_name: "dev_apply_patch",
      workspace_id: missingWorkspace, targets: [{ path: "unrelated.txt" }] });
    await service.complete(unrelated.operation_id);
    const deadline = Date.now() + 5000;
    while (!misses && Date.now() < deadline) await delay(20);
    assert.equal(misses, 1);
    resolveDelayed = true;
    let status = await service.status();
    while (status.isolated_operation_count && Date.now() < deadline) {
      await delay(25);
      status = await service.status();
    }
    assert.equal(status.health, "healthy");
    assert.equal(status.chain_verified, true);
    assert.equal((await service.getOperation({ operation_id: delayedId })).original_result.outcome, "no_effect_observed");
    const after = await service.verify();
    assert.deepEqual(after.events.slice(0, before.events.length).map(event => event.event_hash),
      before.events.map(event => event.event_hash));
    const attempts = after.events.filter(event => event.operation_type === "journal_recovery_observation"
      && event.stage === "operation_started" && event.result.logical_operation_id === delayedId);
    assert.deepEqual(attempts.map(event => event.result.recovery_attempt), [1, 2]);
    assert(after.events.some(event => event.operation_id === attempts[0].operation_id && event.result.recovery_error_code === "WORKSPACE_OFFLINE"));
  } finally { await clean(fixture); }
}

// An ongoing observation in one workspace yields to independent orphans,
// including ones discovered after the first observation has started.
{
  const fixture = await tempFixture("concurrent-background-recovery");
  const heldWorkspace = "dev_workspace_" + "b".repeat(24);
  let releaseHeld;
  const held = new Promise(resolve => { releaseHeld = resolve; });
  let heldStarted = false;
  let service;
  try {
    for (const name of ["independent.txt", "held.txt", "late.txt"]) {
      await writeFile(path.join(fixture.workspaceRoot, name), "BBB", "utf8");
    }
    const independent = await runWorker(fixture.storageRoot, "start-only-scoped", { path: "independent.txt" });
    const blocked = await runWorker(fixture.storageRoot, "start-only-scoped", { path: "held.txt", workspaceId: heldWorkspace });
    service = createDevOperationJournalService({ storageRoot: fixture.storageRoot, backgroundRecovery: true,
      resolutionContextResolver: async id => {
        if (id === heldWorkspace) {
          heldStarted = true;
          await held;
        }
        return { root: fixture.workspaceRoot, current_head: zeroHead };
      } });
    await service.initialize();
    const deadline = Date.now() + 8000;
    const waitFor = async inspect => {
      while (!await inspect()) {
        assert(Date.now() < deadline, "Independent Journal recovery did not advance while the observer was held");
        await delay(25);
      }
    };
    const terminal = async operation_id => (await service.getOperation({ operation_id })).terminal;
    await waitFor(() => heldStarted);
    await waitFor(() => terminal(independent));
    assert.equal(await terminal(blocked), false);

    const late = await runWorker(fixture.storageRoot, "start-only-scoped", { path: "late.txt" });
    const write = await service.begin({ operation_type: "fixture", tool_name: "dev_unrelated" });
    await service.complete(write.operation_id);
    await waitFor(() => terminal(late));
    const pending = await service.status();
    assert.equal(pending.writes_available, true);
    assert.equal(pending.isolated_operations.find(item => item.operation_id === blocked)?.recovery.state, "recovering");
    releaseHeld();
    await waitFor(async () => {
      const status = await service.status();
      return status.health === "healthy" && status.active_operation_count === 0;
    });
    const verified = await service.verify();
    for (const operationId of [independent, blocked, late]) {
      assert.equal(verified.events.filter(event => event.operation_id === operationId && event.stage === "operation_recovered").length, 1);
    }
  } finally {
    releaseHeld();
    await clean(fixture);
  }
}

// A fresh instance observes the same exhausted budget and does not retry a
// failed resource indefinitely or make up a terminal result for its effect.
{
  const fixture = await tempFixture("background-recovery-budget");
  try {
    const operationId = await runWorker(fixture.storageRoot, "start-only");
    let observations = 0;
    const options = { storageRoot: fixture.storageRoot, backgroundRecovery: true,
      resolutionContextResolver: async () => {
        observations += 1;
        throw Object.assign(new Error("persistent fixture error"), { code: "WORKSPACE_OFFLINE" });
      } };
    const service = createDevOperationJournalService(options);
    await service.initialize();
    const end = Date.now() + 10_000;
    let status;
    do {
      await delay(25);
      status = await service.status();
    } while (status.isolated_operations[0].recovery?.state !== "operator_review" && Date.now() < end);
    assert.equal(observations, 3);
    assert.equal(status.isolated_operations[0].recovery.last_error_code, "WORKSPACE_OFFLINE");
    const fresh = createDevOperationJournalService(options);
    assert.deepEqual((await fresh.initialize()).isolated_operations[0].recovery, status.isolated_operations[0].recovery);
    const normal = await fresh.begin({ operation_type: "fixture", tool_name: "dev_unrelated", workspace_id: "dev_workspace_" + "9".repeat(24) });
    await fresh.complete(normal.operation_id);
    await delay(600);
    assert.equal(observations, 3);
    assert.equal((await fresh.getOperation({ operation_id: operationId })).terminal, false);
    assert.equal((await fresh.status()).chain_verified, true);
  } finally { await clean(fixture); }
}

// Cross-process concurrent append: one monotonic chain, no lost events, active STARTED is not mistaken for crash.
{
  const fixture = await tempFixture("concurrent");
  try {
    const workers = 6;
    await Promise.all(Array.from({ length: workers }, () => runWorker(fixture.storageRoot, "complete")));
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    const verified = await service.verify();
    assert.equal(verified.events.length, workers * 2);
    assert.equal(verified.head.latest_sequence, workers * 2);
    assert.equal(new Set(verified.events.map((event) => event.sequence)).size, workers * 2);
    assert.equal(new Set(verified.events.map((event) => event.journal_event_id)).size, workers * 2);
    for (let index = 0; index < verified.events.length; index += 1) {
      assert.equal(verified.events[index].sequence, index + 1);
      assert.equal(verified.events[index].previous_event_hash, index === 0 ? null : verified.events[index - 1].event_hash);
    }
    assert.equal((await service.status()).health, "healthy");
  } finally { await clean(fixture); }
}

// begin() performs one admission verification when no dangling operation exists; it must not
// immediately repeat the same full read-only scan through status().
{
  const { fixture } = await completedFixture("begin-single-verification");
  try {
    let eventReadCount = 0;
    const service = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      eventReader: async (...args) => {
        eventReadCount += 1;
        return readFile(...args);
      },
    });
    const started = await service.begin({
      operation_type: "single_admission_verify",
      tool_name: "dev_fixture",
      workspace_id: workspaceId,
    });
    assert.equal(eventReadCount, 2, "begin admission should scan the existing two-event journal exactly once");
    await service.complete(started.operation_id, { result: { single_verify: true } });
  } finally { await clean(fixture); }
}

// Snapshot verification must not retain append.lock while hashing the captured immutable prefix.
// A legal concurrent append may advance the live head; the verifier catches up to the new suffix
// without classifying that forward progress as corruption.
{
  const { fixture } = await completedFixture("snapshot-catchup");
  let signalFirstRead;
  let releaseFirstRead;
  const firstReadStarted = new Promise((resolve) => { signalFirstRead = resolve; });
  const firstReadGate = new Promise((resolve) => { releaseFirstRead = resolve; });
  let blocked = false;
  try {
    const slowVerifier = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      eventReader: async (...args) => {
        if (!blocked) {
          blocked = true;
          signalFirstRead();
          await firstReadGate;
        }
        return readFile(...args);
      },
    });
    const verificationPromise = slowVerifier.verify();
    await firstReadStarted;

    const concurrentService = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      lockAcquireTimeoutMs: 500,
    });
    let concurrentStarted;
    try {
      concurrentStarted = await concurrentService.begin({
        operation_type: "concurrent_during_verify",
        tool_name: "dev_fixture",
        workspace_id: workspaceId,
      });
      await concurrentService.complete(concurrentStarted.operation_id, { result: { concurrent: true } });
    } finally {
      releaseFirstRead();
    }

    const verified = await verificationPromise;
    assert.equal(verified.events.length, 4);
    assert.equal(verified.head.latest_sequence, 4);
    assert(verified.events.some((event) => event.operation_id === concurrentStarted.operation_id && event.stage === "operation_completed"));
    assert.equal(verified.head.latest_event_hash, verified.events.at(-1).event_hash);
    assert.equal((await slowVerifier.status()).health, "healthy");
  } finally { await clean(fixture); }
}

// A live same-host owner retains append.lock. A contender waits with bounded backoff and succeeds
// after the owner releases the lock, while total ordering and head/hash-chain identity stay intact.
{
  const { fixture } = await completedFixture("live-lock-wait");
  const lockPath = path.join(fixture.storageRoot, "append.lock");
  try {
    await writeJournalLock(fixture.storageRoot);
    const contender = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      lockAcquireTimeoutMs: 1_000,
    });
    let settled = false;
    const waiting = contender.begin({
      operation_type: "wait_for_live_lock",
      tool_name: "dev_fixture",
      workspace_id: workspaceId,
    }).then(
      (value) => { settled = true; return value; },
      (error) => { settled = true; throw error; },
    );
    await delay(80);
    assert.equal(settled, false, "contender must wait while the live-PID lock remains owned");
    await rm(lockPath);
    const started = await waiting;
    await contender.complete(started.operation_id, { result: { waited: true } });
    const verified = await contender.verify();
    assert.equal(verified.head.latest_sequence, 4);
    assert.equal(verified.head.latest_event_hash, verified.events.at(-1).event_hash);
    for (let index = 0; index < verified.events.length; index += 1) {
      assert.equal(verified.events[index].sequence, index + 1);
      assert.equal(verified.events[index].previous_event_hash, index === 0 ? null : verified.events[index - 1].event_hash);
    }
  } finally {
    await rm(lockPath, { force: true });
    await clean(fixture);
  }
}

// A live lock held beyond the configured acquisition deadline is explicit transient contention,
// never fake success and never a sticky corruption classification. Once released, health recovers.
{
  const { fixture } = await completedFixture("lock-timeout");
  const lockPath = path.join(fixture.storageRoot, "append.lock");
  try {
    await writeJournalLock(fixture.storageRoot);
    const shortDeadline = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      lockAcquireTimeoutMs: 120,
    });
    await assert.rejects(
      shortDeadline.verify(),
      (error) => {
        assert.equal(error.code, "JOURNAL_LOCK_CONTENDED");
        return true;
      },
    );
    const transient = await shortDeadline.status();
    assert.equal(transient.health, "recovering");
    assert.equal(transient.chain_verified, false);
    assert.equal(transient.reconciliation_required, false);
    assert.match(transient.last_health_error, /JOURNAL_LOCK_CONTENDED/u);

    await rm(lockPath);
    const recovered = await shortDeadline.status();
    assert.equal(recovered.health, "healthy");
    assert.equal(recovered.chain_verified, true);
    assert.equal(recovered.reconciliation_required, false);
  } finally {
    await rm(lockPath, { force: true });
    await clean(fixture);
  }
}

// A dead same-host PID lock is still formally stale and recoverable; stale recovery must not weaken
// append ordering or the verified chain.
{
  const { fixture } = await completedFixture("stale-lock");
  const lockPath = path.join(fixture.storageRoot, "append.lock");
  try {
    await writeJournalLock(fixture.storageRoot, 2_147_483_647);
    const service = createDevOperationJournalService({
      storageRoot: fixture.storageRoot,
      lockAcquireTimeoutMs: 1_000,
    });
    const started = await service.begin({
      operation_type: "stale_lock_recovery",
      tool_name: "dev_fixture",
      workspace_id: workspaceId,
    });
    await service.complete(started.operation_id, { result: { stale_recovered: true } });
    const status = await service.status();
    assert.equal(status.health, "healthy");
    assert.equal(status.chain_verified, true);
    assert.equal(status.latest_sequence, 4);
  } finally {
    await rm(lockPath, { force: true });
    await clean(fixture);
  }
}

// Explicit in-process degradation (for example terminal append failure) must stay sticky
// across verification and block new mutation until process restart/reconciliation ownership changes.
{
  const fixture = await tempFixture("sticky-degraded");
  try {
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    await service.markDegraded("terminal append failed after durable effect");
    const status = await service.status();
    assert.equal(status.health, "degraded");
    assert.equal(status.reconciliation_required, true);
    assert.match(status.last_health_error, /terminal append failed/u);
    await assert.rejects(
      service.begin({ operation_type: "fixture", tool_name: "dev_fixture", workspace_id: workspaceId }),
      /JOURNAL_DEGRADED/u,
    );
  } finally { await clean(fixture); }
}

// Operation pagination is keyed by STARTED publication order, never by a later terminal event.
{
  const fixture = await tempFixture("pagination");
  try {
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    const operationIds = [];
    for (let index = 0; index < 3; index += 1) {
      const started = await service.begin({ operation_type: "fixture", tool_name: "dev_fixture", workspace_id: workspaceId });
      operationIds.push(started.operation_id);
      await service.complete(started.operation_id, { result: { index } });
    }
    const first = await service.listOperations({ limit: 1 });
    assert.equal(first.operations[0].operation_id, operationIds[0]);
    assert.equal(first.truncated, true);
    const second = await service.listOperations({ limit: 2, after_sequence: first.next_after_sequence });
    assert.deepEqual(second.operations.map((item) => item.operation_id), operationIds.slice(1));
  } finally { await clean(fixture); }
}

// Typed causal traversal links source commit -> validation evidence -> integration apply.
{
  const fixture = await tempFixture("causal-graph");
  try {
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    const sourceCommit = "a".repeat(40);
    const integrationCommit = "b".repeat(40);
    const candidateId = "dev_integration_20260903-010000_000000000001";
    const commit = await service.begin({
      operation_type: "git_commit",
      tool_name: "dev_git_commit",
      workspace_id: workspaceId,
      result: { before_head: "0".repeat(40) },
    });
    await service.complete(commit.operation_id, { result: { commit: sourceCommit, after_head: sourceCommit } });
    const testEvidence = await service.begin({
      operation_type: "test_evidence",
      tool_name: "dev_run_tests",
      workspace_id: workspaceId,
      result: { suite: "mcp", workspace_snapshot_id: "c".repeat(64), head: sourceCommit },
    });
    await service.complete(testEvidence.operation_id, {
      result: { suite: "mcp", workspace_snapshot_id: "c".repeat(64), head: sourceCommit, passed: true, execution_ok: true, timed_out: false },
    });
    const validation = await service.begin({
      operation_type: "integration_validation",
      tool_name: "dev_workspace_validate_integration",
      workspace_id: workspaceId,
      links: [
        { relation: "used", commit: sourceCommit },
        { relation: "related_to", integration_candidate_id: candidateId },
      ],
      result: { integration_candidate_id: candidateId, integration_commit: integrationCommit },
    });
    await service.complete(validation.operation_id, {
      links: [
        { relation: "used", commit: sourceCommit },
        { relation: "used", commit: integrationCommit },
        { relation: "validated_by", operation_id: testEvidence.operation_id },
        { relation: "related_to", integration_candidate_id: candidateId },
      ],
      result: { integration_candidate_id: candidateId, integration_commit: integrationCommit, passed: true },
    });
    const integration = await service.begin({
      operation_type: "integration_apply",
      tool_name: "dev_workspace_integrate",
      workspace_id: workspaceId,
      links: [
        { relation: "used", commit: sourceCommit },
        { relation: "related_to", integration_candidate_id: candidateId },
      ],
      result: { integration_candidate_id: candidateId, integration_commit: integrationCommit },
    });
    await service.complete(integration.operation_id, {
      links: [
        { relation: "used", commit: sourceCommit },
        { relation: "integrated_by", commit: integrationCommit },
        { relation: "related_to", integration_candidate_id: candidateId },
      ],
      result: { integration_candidate_id: candidateId, integration_commit: integrationCommit, integrated: true },
    });
    const provenance = await service.getProvenance({ integration_candidate_id: candidateId, limit: 100 });
    assert.equal(provenance.matched_operation_count, 2);
    assert.equal(provenance.causal_operation_count, 4);
    assert.deepEqual(
      new Set(provenance.events.filter((event) => event.stage === "operation_started").map((event) => event.operation_type)),
      new Set(["git_commit", "test_evidence", "integration_validation", "integration_apply"]),
    );
    assert(provenance.events.some((event) => event.links.some((link) => link.relation === "validated_by" && link.operation_id === testEvidence.operation_id)));
    assert(provenance.events.some((event) => event.links.some((link) => link.relation === "integrated_by" && link.commit === integrationCommit)));
  } finally { await clean(fixture); }
}

// The following acceptance fixtures use the real Phase 3A wrappers and therefore must
// never run against the production journal.
assert.equal(
  process.env.WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL,
  "1",
  "Phase 3A wrapper provenance tests require WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL=1.",
);

// Filesystem mutations record bounded before/expected/after artifact states without content.
{
  const harness = await gitHarness("filesystem", 20);
  try {
    const options = { workspaceContextResolver: harness.contextResolver };
    const fixtureA = "phase3a-journal-fixture-body-A\n";
    const fixtureB = "phase3a-journal-fixture-body-B\n";
    const created = await dev_create_file({
      path: "tests/provenance.txt",
      content: fixtureA,
      workspace_id: harness.workspace_id,
    }, options);
    const patched = await dev_apply_patch({
      path: "tests/provenance.txt",
      oldText: fixtureA,
      newText: fixtureB,
      expectedSha256: created.sha256,
      workspace_id: harness.workspace_id,
    }, options);
    const moved = await dev_move_path({
      sourcePath: "tests/provenance.txt",
      destinationPath: "tests/provenance-moved.txt",
      expectedSha256: patched.after_sha256,
      workspace_id: harness.workspace_id,
    }, options);
    const deleted = await dev_delete_file({
      path: "tests/provenance-moved.txt",
      expectedSha256: moved.sha256,
      workspace_id: harness.workspace_id,
    }, options);
    const directory = await dev_create_directory({
      path: "tests/provenance-directory",
      workspace_id: harness.workspace_id,
    }, options);

    const [createOp, patchOp, moveOp, deleteOp, directoryOp] = await Promise.all([
      created.operation_id,
      patched.operation_id,
      moved.operation_id,
      deleted.operation_id,
      directory.operation_id,
    ].map((operation_id) => dev_workspace_get_operation({ operation_id })));
    for (const operation of [createOp, patchOp, moveOp, deleteOp, directoryOp]) {
      assert.equal(operation.terminal, true);
      assert.equal(operation.events[0].stage, "operation_started");
      assert.equal(operation.events[1].stage, "operation_completed");
      assert.equal(operation.workspace_id, harness.workspace_id);
      assert.equal(operation.workstream_id, harness.workstream_id);
      const encoded = JSON.stringify(operation.events);
      assert.equal(encoded.includes(fixtureA.trim()), false);
      assert.equal(encoded.includes(fixtureB.trim()), false);
    }
    assert.equal(createOp.events[0].targets[0].before.exists, false);
    assert.equal(createOp.events[0].targets[0].expected.sha256, created.sha256);
    assert.equal(createOp.events[1].targets[0].after.sha256, created.sha256);
    assert.equal(patchOp.events[0].targets[0].before.sha256, created.sha256);
    assert.equal(patchOp.events[0].targets[0].expected.sha256, patched.after_sha256);
    assert.equal(patchOp.events[1].targets[0].after.sha256, patched.after_sha256);
    assert.equal(moveOp.events[1].targets[0].after.exists, false);
    assert.equal(moveOp.events[1].targets[1].after.sha256, moved.sha256);
    assert.equal(deleteOp.events[1].targets[0].after.exists, false);
    assert.equal(directoryOp.events[1].targets[0].after.artifact_type, "directory");
    assert.equal(directoryOp.events[1].targets[0].after.sha256, null);
    const pathProvenance = await dev_workspace_get_provenance({
      workspace_id: harness.workspace_id,
      path: "tests/provenance.txt",
      limit: 100,
    });
    assert(pathProvenance.events.some((event) => event.operation_id === created.operation_id));
    assert(pathProvenance.events.some((event) => event.operation_id === patched.operation_id));
    assert(pathProvenance.events.some((event) => event.operation_id === moved.operation_id));
    await assert.rejects(
      dev_workspace_get_provenance({ path: "tests/provenance.txt", limit: 10 }),
      /workspace_id is required/u,
    );
  } finally { await harness.cleanup(); }
}

// Test and diff-check evidence are bound to the exact dirty-workspace snapshot, not HEAD alone.
{
  const harness = await gitHarness("snapshot", 21);
  try {
    const options = { workspaceContextResolver: harness.contextResolver };
    const contextA = await harness.contextResolver();
    const snapshotA = await computeWorkspaceSnapshot(contextA);
    assert.equal(
      snapshotA.workspace_snapshot_id,
      sha256(Buffer.from(canonicalJson({ head: snapshotA.head, manifest: snapshotA.manifest }), "utf8")),
    );
    assert(Number.isFinite(snapshotA.diagnostics.total_ms));
    assert(Number.isFinite(snapshotA.diagnostics.git_status_ms));
    assert(Number.isFinite(snapshotA.diagnostics.artifact_capture_ms));
    assert.equal(snapshotA.diagnostics.root_resolve_ms, 0);
    assert.equal(snapshotA.diagnostics.hashed_artifact_count, 0);
    assert.equal(snapshotA.diagnostics.hashed_bytes, 0);
    const diffA = await dev_git_diff_check({ mode: "working", workspace_id: harness.workspace_id }, options);
    const runner = createDevTestRunner({
      suiteDefinitions: {
        mcp: { executable: process.execPath, argv: ["-e", "process.exit(0)"], timeoutMs: 10_000 },
      },
      lockPath: path.join(harness.root, "snapshot-test.lock"),
      workspaceContextResolver: harness.contextResolver,
      dependencyRoot: process.env.WRITER_WORKBENCH_DEPENDENCY_ROOT?.trim() || process.cwd(),
    });
    const testA = await runner({ suite: "mcp", workspace_id: harness.workspace_id });
    assert.equal(testA.passed, true);
    assert(Number.isFinite(testA.total_wall_clock_ms));
    assert(testA.total_wall_clock_ms >= testA.duration_ms);
    assert.equal(testA.snapshot_diagnostics.hashed_artifact_count, 0);
    assert.equal(diffA.workspace_snapshot_id, snapshotA.workspace_snapshot_id);
    assert.equal(testA.workspace_snapshot_id, snapshotA.workspace_snapshot_id);

    await writeFile(path.join(harness.repositoryRoot, "base.txt"), "base changed without HEAD movement\n", "utf8");
    const contextB = await harness.contextResolver();
    const snapshotB = await computeWorkspaceSnapshot(contextB);
    assert.equal(snapshotB.head, snapshotA.head);
    assert.notEqual(snapshotB.workspace_snapshot_id, snapshotA.workspace_snapshot_id);
    assert.equal(
      snapshotB.workspace_snapshot_id,
      sha256(Buffer.from(canonicalJson({ head: snapshotB.head, manifest: snapshotB.manifest }), "utf8")),
    );
    assert.equal(snapshotB.diagnostics.hashed_artifact_count, 1);
    assert.equal(snapshotB.diagnostics.hashed_bytes, Buffer.byteLength("base changed without HEAD movement\n", "utf8"));
    assert(snapshotB.diagnostics.status_bytes > 0);
    const diffB = await dev_git_diff_check({ mode: "working", workspace_id: harness.workspace_id }, options);
    const testB = await runner({ suite: "mcp", workspace_id: harness.workspace_id });
    assert.equal(testB.passed, true);
    assert.equal(testB.snapshot_diagnostics.hashed_artifact_count, 1);
    assert.equal(testB.snapshot_diagnostics.hashed_bytes, snapshotB.diagnostics.hashed_bytes);
    assert(Number.isFinite(testB.total_wall_clock_ms));
    assert.equal(diffB.workspace_snapshot_id, snapshotB.workspace_snapshot_id);
    assert.equal(testB.workspace_snapshot_id, snapshotB.workspace_snapshot_id);
    assert.notEqual(testB.workspace_snapshot_id, testA.workspace_snapshot_id);

    const [testAOperation, testBOperation, diffAOperation, diffBOperation] = await Promise.all([
      testA.operation_id,
      testB.operation_id,
      diffA.operation_id,
      diffB.operation_id,
    ].map((operation_id) => dev_workspace_get_operation({ operation_id })));
    assert.equal(testAOperation.events[1].result.workspace_snapshot_id, snapshotA.workspace_snapshot_id);
    assert.equal(testAOperation.events[0].result.snapshot_hashed_artifact_count, 0);
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_total_ms));
    assert.equal(testAOperation.events[0].result.snapshot_consistency_attempt_count, 1);
    assert.equal(testAOperation.events[0].result.snapshot_consistency_retry_count, 0);
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_consistency_recheck_ms));
    assert.equal(testAOperation.events[0].result.snapshot_capture_concurrency_limit, DEV_WORKSPACE_SNAPSHOT_CAPTURE_CONCURRENCY);
    assert.equal(testAOperation.events[0].result.snapshot_capture_peak_concurrency, 0);
    assert.equal(testAOperation.events[0].result.snapshot_capture_task_count, 0);
    assert.equal(typeof testAOperation.events[0].result.snapshot_fingerprint_cache_eligible, "boolean");
    assert(["none", "memory", "persistent"].includes(testAOperation.events[0].result.snapshot_fingerprint_cache_source));
    assert.equal(typeof testAOperation.events[0].result.snapshot_fingerprint_cache_persistent_loaded, "boolean");
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_fingerprint_cache_source_entry_count));
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_fingerprint_cache_hit_count));
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_fingerprint_cache_miss_count));
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_fingerprint_cache_racy_miss_count));
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_fingerprint_cache_reused_bytes));
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_fingerprint_versioned_artifact_count));
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_fingerprint_version_recheck_ms));
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_fingerprint_version_recheck_count));
    assert.equal(typeof testAOperation.events[0].result.snapshot_fingerprint_cache_published, "boolean");
    assert.equal(typeof testAOperation.events[0].result.snapshot_fingerprint_cache_persistent_published, "boolean");
    assert.equal(typeof testAOperation.events[0].result.snapshot_authority_available, "boolean");
    assert.equal(typeof testAOperation.events[0].result.snapshot_authority_query_attempted, "boolean");
    assert.equal(typeof testAOperation.events[0].result.snapshot_authority_reused, "boolean");
    assert(["none", "mcp_http_parent"].includes(testAOperation.events[0].result.snapshot_authority_source));
    assert.equal(typeof testAOperation.events[0].result.snapshot_authority_miss_reason, "string");
    assert(["starting", "synchronizing", "healthy", "unknown", "failed", "unhealthy"].includes(testAOperation.events[0].result.snapshot_authority_watch_state));
    assert.equal(typeof testAOperation.events[0].result.snapshot_authority_sync_attempted, "boolean");
    assert.equal(typeof testAOperation.events[0].result.snapshot_authority_sync_started, "boolean");
    assert.equal(typeof testAOperation.events[0].result.snapshot_authority_sync_completed, "boolean");
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_authority_query_ms));
    assert.equal(typeof testAOperation.events[0].result.snapshot_authority_published, "boolean");
    assert(Number.isFinite(testAOperation.events[0].result.snapshot_authority_publish_ms));
    assert.equal(
      testAOperation.events[0].result.snapshot_mutation_generation_start,
      testAOperation.events[0].result.snapshot_mutation_generation_end,
    );
    assert(Number.isFinite(testAOperation.events[1].result.total_wall_clock_ms));
    assert.equal(diffAOperation.events[1].result.workspace_snapshot_id, snapshotA.workspace_snapshot_id);
    assert.equal(testBOperation.events[1].result.workspace_snapshot_id, snapshotB.workspace_snapshot_id);
    assert.equal(testBOperation.events[0].result.snapshot_hashed_artifact_count, 1);
    assert.equal(testBOperation.events[0].result.snapshot_hashed_bytes, snapshotB.diagnostics.hashed_bytes);
    assert(Number.isFinite(testBOperation.events[1].result.snapshot_artifact_capture_ms));
    assert.equal(diffBOperation.events[1].result.workspace_snapshot_id, snapshotB.workspace_snapshot_id);
  } finally { await harness.cleanup(); }
}

// Snapshot generation guard retries when content changes but porcelain status remains unchanged.
{
  const harness = await gitHarness("snapshot-generation", 23);
  try {
    const firstContent = "base dirty generation one\n";
    const secondContent = "base dirty generation two\n";
    await writeFile(path.join(harness.repositoryRoot, "base.txt"), firstContent, "utf8");
    const context = await harness.contextResolver();
    let hookCount = 0;
    const snapshot = await computeWorkspaceSnapshot(context, {
      afterArtifactCapture: async ({ attempt }) => {
        if (attempt !== 1) return;
        hookCount += 1;
        const operation = await beginDevJournalOperation({
          operation_type: "filesystem_patch",
          tool_name: "dev_snapshot_generation_fixture",
          workstream_id: harness.workstream_id,
          workspace_id: harness.workspace_id,
          targets: [{
            path: "base.txt",
            role: "modified_file",
            before: fileState(firstContent),
            expected: fileState(secondContent),
          }],
        });
        await writeFile(path.join(harness.repositoryRoot, "base.txt"), secondContent, "utf8");
        await completeDevJournalOperation(operation.operation_id, {
          targets: [{
            path: "base.txt",
            role: "modified_file",
            before: fileState(firstContent),
            expected: fileState(secondContent),
            after: fileState(secondContent),
          }],
          result: { changed: true },
        });
      },
    });
    assert.equal(hookCount, 1);
    assert.equal(snapshot.diagnostics.consistency_attempt_count, 2);
    assert.equal(snapshot.diagnostics.consistency_retry_count, 1);
    assert(Number.isFinite(snapshot.diagnostics.consistency_recheck_ms));
    assert.equal(snapshot.diagnostics.mutation_generation_start, snapshot.diagnostics.mutation_generation_end);
    const baseEntry = snapshot.manifest.find((entry) => entry.path === "base.txt");
    assert.equal(baseEntry?.sha256, fileState(secondContent).sha256);
    assert.equal(baseEntry?.bytes, Buffer.byteLength(secondContent, "utf8"));
    assert.equal(
      snapshot.workspace_snapshot_id,
      sha256(Buffer.from(canonicalJson({ head: snapshot.head, manifest: snapshot.manifest }), "utf8")),
    );
  } finally { await harness.cleanup(); }
}

// Bounded parallel capture preserves exact snapshot identity across 1/2/4/8 workers.
{
  const harness = await gitHarness("snapshot-parallel-equivalence", 24);
  try {
    await writeFile(path.join(harness.repositoryRoot, "base.txt"), "parallel base dirty\n", "utf8");
    await Promise.all(Array.from({ length: 32 }, (_, index) => (
      writeFile(
        path.join(harness.repositoryRoot, "tests", `parallel-${String(index).padStart(2, "0")}.txt`),
        `parallel artifact ${index}\n`,
        "utf8",
      )
    )));
    const context = await harness.contextResolver();
    const snapshots = [];
    for (const captureConcurrency of [1, 2, 4, 8]) {
      const snapshot = await computeWorkspaceSnapshot(context, { captureConcurrency });
      assert.equal(snapshot.diagnostics.capture_concurrency_limit, captureConcurrency);
      assert(snapshot.diagnostics.capture_peak_concurrency >= 1);
      assert(snapshot.diagnostics.capture_peak_concurrency <= captureConcurrency);
      assert.equal(snapshot.diagnostics.capture_task_count, snapshot.changed_artifact_count);
      snapshots.push(snapshot);
    }
    const reference = snapshots[0];
    for (const snapshot of snapshots.slice(1)) {
      assert.equal(snapshot.head, reference.head);
      assert.deepEqual(snapshot.manifest, reference.manifest);
      assert.equal(snapshot.workspace_snapshot_id, reference.workspace_snapshot_id);
    }
    const productionSnapshot = await computeWorkspaceSnapshot(context);
    assert.equal(
      productionSnapshot.diagnostics.capture_concurrency_limit,
      DEV_WORKSPACE_SNAPSHOT_CAPTURE_CONCURRENCY,
    );
    assert.equal(productionSnapshot.workspace_snapshot_id, reference.workspace_snapshot_id);
    assert.deepEqual(productionSnapshot.manifest, reference.manifest);
  } finally { await harness.cleanup(); }
}

// Parallel capture still discards the whole attempt when a controlled mutation lands mid-capture.
{
  const harness = await gitHarness("snapshot-parallel-mutation", 25);
  try {
    const firstContent = "parallel mutation generation one\n";
    const secondContent = "parallel mutation generation two\n";
    await writeFile(path.join(harness.repositoryRoot, "base.txt"), firstContent, "utf8");
    await Promise.all(Array.from({ length: 24 }, (_, index) => (
      writeFile(
        path.join(harness.repositoryRoot, "tests", `mutation-${String(index).padStart(2, "0")}.txt`),
        `mutation artifact ${index}\n`,
        "utf8",
      )
    )));
    const context = await harness.contextResolver();
    let mutationCount = 0;
    const snapshot = await computeWorkspaceSnapshot(context, {
      captureConcurrency: 4,
      afterArtifactCaptured: async ({ attempt }) => {
        if (attempt !== 1 || mutationCount > 0) return;
        mutationCount += 1;
        const operation = await beginDevJournalOperation({
          operation_type: "filesystem_patch",
          tool_name: "dev_snapshot_parallel_generation_fixture",
          workstream_id: harness.workstream_id,
          workspace_id: harness.workspace_id,
          targets: [{
            path: "base.txt",
            role: "modified_file",
            before: fileState(firstContent),
            expected: fileState(secondContent),
          }],
        });
        await writeFile(path.join(harness.repositoryRoot, "base.txt"), secondContent, "utf8");
        await completeDevJournalOperation(operation.operation_id, {
          targets: [{
            path: "base.txt",
            role: "modified_file",
            before: fileState(firstContent),
            expected: fileState(secondContent),
            after: fileState(secondContent),
          }],
          result: { changed: true },
        });
      },
    });
    assert.equal(mutationCount, 1);
    assert.equal(snapshot.diagnostics.consistency_attempt_count, 2);
    assert.equal(snapshot.diagnostics.consistency_retry_count, 1);
    assert(snapshot.diagnostics.capture_peak_concurrency >= 1);
    assert(snapshot.diagnostics.capture_peak_concurrency <= 4);
    const baseEntry = snapshot.manifest.find((entry) => entry.path === "base.txt");
    assert.equal(baseEntry?.sha256, fileState(secondContent).sha256);
    assert.equal(baseEntry?.bytes, Buffer.byteLength(secondContent, "utf8"));
    assert.equal(
      snapshot.workspace_snapshot_id,
      sha256(Buffer.from(canonicalJson({ head: snapshot.head, manifest: snapshot.manifest }), "utf8")),
    );
  } finally { await harness.cleanup(); }
}

// Incremental fingerprint reuse preserves exact identity and skips warm exact hashing.
{
  const harness = await gitHarness("snapshot-fingerprint-warm", 26);
  try {
    await writeFile(path.join(harness.repositoryRoot, "base.txt"), "fingerprint warm base\n", "utf8");
    await Promise.all(Array.from({ length: 16 }, (_, index) => (
      writeFile(
        path.join(harness.repositoryRoot, "tests", `fingerprint-${String(index).padStart(2, "0")}.txt`),
        `fingerprint artifact ${index}\n`,
        "utf8",
      )
    )));
    const context = await harness.contextResolver();
    const cold = await computeWorkspaceSnapshot(context, { fingerprintRacyWindowMs: 0 });
    assert.equal(cold.diagnostics.fingerprint_cache_eligible, false);
    assert.equal(cold.diagnostics.fingerprint_cache_hit_count, 0);
    assert.equal(cold.diagnostics.fingerprint_cache_miss_count, cold.diagnostics.hashed_artifact_count);
    assert.equal(cold.diagnostics.fingerprint_cache_published, true);
    assert.equal(cold.diagnostics.fingerprint_cache_persistent_published, true);
    assert.equal(cold.diagnostics.fingerprint_version_recheck_count, cold.diagnostics.hashed_artifact_count);

    const warm = await computeWorkspaceSnapshot(context, { fingerprintRacyWindowMs: 0 });
    assert.equal(warm.workspace_snapshot_id, cold.workspace_snapshot_id);
    assert.deepEqual(warm.manifest, cold.manifest);
    assert.equal(warm.diagnostics.fingerprint_cache_eligible, true);
    assert.equal(warm.diagnostics.fingerprint_cache_source, "memory");
    assert.equal(warm.diagnostics.fingerprint_cache_persistent_loaded, false);
    assert.equal(warm.diagnostics.fingerprint_cache_source_entry_count, cold.diagnostics.hashed_artifact_count);
    assert.equal(warm.diagnostics.fingerprint_cache_hit_count, warm.diagnostics.hashed_artifact_count);
    assert.equal(warm.diagnostics.fingerprint_cache_miss_count, 0);
    assert.equal(warm.diagnostics.fingerprint_cache_reused_bytes, warm.diagnostics.hashed_bytes);
    assert.equal(warm.diagnostics.fingerprint_version_recheck_count, warm.diagnostics.hashed_artifact_count);
    assert.equal(warm.diagnostics.fingerprint_cache_published, true);
  } finally { await harness.cleanup(); }
}

// Persistent L2 survives the loss of process-local L1 state and preserves exact identity.
{
  const harness = await gitHarness("snapshot-fingerprint-persistent", 30);
  try {
    await writeFile(path.join(harness.repositoryRoot, "base.txt"), "persistent fingerprint base\n", "utf8");
    await Promise.all(Array.from({ length: 12 }, (_, index) => (
      writeFile(
        path.join(harness.repositoryRoot, "tests", `persistent-${String(index).padStart(2, "0")}.txt`),
        `persistent artifact ${index}\n`,
        "utf8",
      )
    )));
    const context = await harness.contextResolver();
    const cold = await computeWorkspaceSnapshot(context, { fingerprintRacyWindowMs: 0 });
    assert.equal(cold.diagnostics.fingerprint_cache_persistent_published, true);

    const persistentWarm = await computeWorkspaceSnapshot(context, {
      allowMemoryFingerprintCache: false,
      fingerprintRacyWindowMs: 0,
    });
    assert.equal(persistentWarm.workspace_snapshot_id, cold.workspace_snapshot_id);
    assert.deepEqual(persistentWarm.manifest, cold.manifest);
    assert.equal(persistentWarm.diagnostics.fingerprint_cache_eligible, true);
    assert.equal(persistentWarm.diagnostics.fingerprint_cache_source, "persistent");
    assert.equal(persistentWarm.diagnostics.fingerprint_cache_persistent_loaded, true);
    assert.equal(persistentWarm.diagnostics.fingerprint_cache_hit_count, persistentWarm.diagnostics.hashed_artifact_count);
    assert.equal(persistentWarm.diagnostics.fingerprint_cache_miss_count, 0);
    assert.equal(persistentWarm.diagnostics.fingerprint_cache_racy_miss_count, 0);
    assert.equal(persistentWarm.diagnostics.fingerprint_cache_reused_bytes, persistentWarm.diagnostics.hashed_bytes);
  } finally { await harness.cleanup(); }
}

// Cache reuse never bypasses symbolic-link containment checks, including persistent L2 reuse.
{
  const harness = await gitHarness("snapshot-fingerprint-symlink-guard", 32);
  try {
    const basePath = path.join(harness.repositoryRoot, "base.txt");
    const outsidePath = path.join(harness.root, "outside.txt");
    const content = "symlink guard fingerprint\n";
    await writeFile(basePath, content, "utf8");
    await writeFile(outsidePath, content, "utf8");
    const context = await harness.contextResolver();
    await computeWorkspaceSnapshot(context, { fingerprintRacyWindowMs: 0 });
    await rm(basePath, { force: true });
    let symlinkSupported = true;
    try {
      await symlink(outsidePath, basePath, "file");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS"].includes(error?.code)) symlinkSupported = false;
      else throw error;
    }
    if (symlinkSupported) {
      await assert.rejects(
        computeWorkspaceSnapshot(context, {
          allowMemoryFingerprintCache: false,
          fingerprintRacyWindowMs: 0,
        }),
        /symbolic links or junctions/u,
      );
    }
  } finally { await harness.cleanup(); }
}

// A recently published fingerprint remains a hint only and falls back to exact hashing inside the racy window.
{
  const harness = await gitHarness("snapshot-fingerprint-racy-window", 31);
  try {
    await writeFile(path.join(harness.repositoryRoot, "base.txt"), "racy fingerprint base\n", "utf8");
    const context = await harness.contextResolver();
    await computeWorkspaceSnapshot(context, { fingerprintRacyWindowMs: 0 });
    const conservative = await computeWorkspaceSnapshot(context, {
      allowMemoryFingerprintCache: false,
      fingerprintRacyWindowMs: 60_000,
    });
    assert.equal(conservative.diagnostics.fingerprint_cache_source, "persistent");
    assert.equal(conservative.diagnostics.fingerprint_cache_hit_count, 0);
    assert.equal(conservative.diagnostics.fingerprint_cache_miss_count, 1);
    assert.equal(conservative.diagnostics.fingerprint_cache_racy_miss_count, 1);
  } finally { await harness.cleanup(); }
}

// Same-size external mutation with restored mtime cannot reuse a stale fingerprint.
{
  const harness = await gitHarness("snapshot-fingerprint-strong-token", 27);
  try {
    const firstContent = "fingerprint value AAAA\n";
    const secondContent = "fingerprint value BBBB\n";
    assert.equal(Buffer.byteLength(firstContent), Buffer.byteLength(secondContent));
    const basePath = path.join(harness.repositoryRoot, "base.txt");
    await writeFile(basePath, firstContent, "utf8");
    const context = await harness.contextResolver();
    const cold = await computeWorkspaceSnapshot(context);
    const before = await stat(basePath);
    await writeFile(basePath, secondContent, "utf8");
    await utimes(basePath, before.atime, before.mtime);

    const changed = await computeWorkspaceSnapshot(context);
    assert.equal(changed.diagnostics.fingerprint_cache_eligible, true);
    assert.equal(changed.diagnostics.fingerprint_cache_hit_count, 0);
    assert.equal(changed.diagnostics.fingerprint_cache_miss_count, 1);
    assert.notEqual(changed.workspace_snapshot_id, cold.workspace_snapshot_id);
    const baseEntry = changed.manifest.find((entry) => entry.path === "base.txt");
    assert.equal(baseEntry?.sha256, fileState(secondContent).sha256);
    assert.equal(baseEntry?.bytes, Buffer.byteLength(secondContent));
  } finally { await harness.cleanup(); }
}

// Controlled workspace generation changes invalidate the prior cache conservatively.
{
  const harness = await gitHarness("snapshot-fingerprint-generation", 28);
  try {
    const firstContent = "fingerprint generation one\n";
    const secondContent = "fingerprint generation two\n";
    const basePath = path.join(harness.repositoryRoot, "base.txt");
    await writeFile(basePath, firstContent, "utf8");
    const context = await harness.contextResolver();
    await computeWorkspaceSnapshot(context);
    const operation = await beginDevJournalOperation({
      operation_type: "filesystem_patch",
      tool_name: "dev_snapshot_fingerprint_generation_fixture",
      workstream_id: harness.workstream_id,
      workspace_id: harness.workspace_id,
      targets: [{
        path: "base.txt",
        role: "modified_file",
        before: fileState(firstContent),
        expected: fileState(secondContent),
      }],
    });
    await writeFile(basePath, secondContent, "utf8");
    await completeDevJournalOperation(operation.operation_id, {
      targets: [{
        path: "base.txt",
        role: "modified_file",
        before: fileState(firstContent),
        expected: fileState(secondContent),
        after: fileState(secondContent),
      }],
      result: { changed: true },
    });
    const changed = await computeWorkspaceSnapshot(context);
    assert.equal(changed.diagnostics.fingerprint_cache_eligible, false);
    assert.equal(changed.diagnostics.fingerprint_cache_hit_count, 0);
    assert.equal(changed.diagnostics.fingerprint_cache_miss_count, 1);
    const baseEntry = changed.manifest.find((entry) => entry.path === "base.txt");
    assert.equal(baseEntry?.sha256, fileState(secondContent).sha256);
  } finally { await harness.cleanup(); }
}

// A mutation after a warm cache hit is caught by the final version-token recheck and retried.
{
  const harness = await gitHarness("snapshot-fingerprint-recheck", 29);
  try {
    const firstContent = "fingerprint recheck AAAA\n";
    const secondContent = "fingerprint recheck BBBB\n";
    assert.equal(Buffer.byteLength(firstContent), Buffer.byteLength(secondContent));
    const basePath = path.join(harness.repositoryRoot, "base.txt");
    await writeFile(basePath, firstContent, "utf8");
    const context = await harness.contextResolver();
    await computeWorkspaceSnapshot(context, { fingerprintRacyWindowMs: 0 });
    let mutated = false;
    const snapshot = await computeWorkspaceSnapshot(context, {
      fingerprintRacyWindowMs: 0,
      afterArtifactCaptured: async ({ attempt, path: artifactPath, cache_reused: cacheReused }) => {
        if (attempt !== 1 || mutated || artifactPath !== "base.txt" || !cacheReused) return;
        mutated = true;
        const before = await stat(basePath);
        await writeFile(basePath, secondContent, "utf8");
        await utimes(basePath, before.atime, before.mtime);
      },
    });
    assert.equal(mutated, true);
    assert.equal(snapshot.diagnostics.consistency_attempt_count, 2);
    assert.equal(snapshot.diagnostics.consistency_retry_count, 1);
    assert(snapshot.diagnostics.fingerprint_version_recheck_ms >= 0);
    const baseEntry = snapshot.manifest.find((entry) => entry.path === "base.txt");
    assert.equal(baseEntry?.sha256, fileState(secondContent).sha256);
    assert.equal(
      snapshot.workspace_snapshot_id,
      sha256(Buffer.from(canonicalJson({ head: snapshot.head, manifest: snapshot.manifest }), "utf8")),
    );
  } finally { await harness.cleanup(); }
}

// B4A parent authority is a common computeWorkspaceSnapshot shortcut: the first
// miss performs the existing exact pipeline and publishes, while the second call
// reuses the same canonical identity without running a consistency attempt.
{
  const harness = await gitHarness("snapshot-parent-authority", 32);
  try {
    await writeFile(path.join(harness.repositoryRoot, "base.txt"), "authority fixture\n", "utf8");
    const context = await harness.contextResolver();
    let stored = null;
    let authorityEpoch = 1;
    let synchronizationNonce = 0;
    const fakeAuthority = {
      async tryReuse() {
        if (!stored) {
          return {
            hit: false,
            reason: "snapshot_not_published",
            watch_state: "synchronizing",
            authority_epoch: authorityEpoch,
            workspace_epoch: 0,
          };
        }
        return {
          hit: true,
          reason: null,
          watch_state: "healthy",
          authority_epoch: authorityEpoch,
          workspace_epoch: 0,
          snapshot: structuredClone(stored),
        };
      },
      async beginSynchronization(workspaceIdValue) {
        assert.equal(workspaceIdValue, harness.workspace_id);
        synchronizationNonce += 1;
        return {
          started: true,
          reason: null,
          watch_state: "synchronizing",
          authority_epoch: authorityEpoch,
          workspace_epoch: 0,
          token: {
            schema_version: 1,
            workspace_id: harness.workspace_id,
            provider_instance_id: "fake-provider",
            watch_instance_id: "fake-watch",
            root_identity: "fake-root",
            change_epoch: 7,
            sync_nonce: `fake-sync-${synchronizationNonce}`,
          },
        };
      },
      async publishExact(workspaceIdValue, snapshotValue, synchronizationToken) {
        assert.equal(workspaceIdValue, harness.workspace_id);
        stored = structuredClone(snapshotValue);
        authorityEpoch += 1;
        const synchronized = synchronizationToken?.change_epoch === 7;
        return {
          stored: true,
          reusable: synchronized,
          synchronization_completed: synchronized,
          synchronization_reason: synchronized ? null : "synchronization_token_missing",
          watch_state: synchronized ? "healthy" : "synchronizing",
          authority_epoch: authorityEpoch,
          workspace_epoch: 0,
        };
      },
    };

    const cold = await computeWorkspaceSnapshot(context, {
      workspaceSnapshotAuthorityClient: fakeAuthority,
      fingerprintRacyWindowMs: 0,
    });
    assert.equal(cold.diagnostics.authority_available, true);
    assert.equal(cold.diagnostics.authority_query_attempted, true);
    assert.equal(cold.diagnostics.authority_reused, false);
    assert.equal(cold.diagnostics.authority_miss_reason, "snapshot_not_published");
    assert.equal(cold.diagnostics.authority_sync_attempted, true);
    assert.equal(cold.diagnostics.authority_sync_started, true);
    assert.equal(cold.diagnostics.authority_sync_completed, true);
    assert.equal(cold.diagnostics.authority_sync_reason, null);
    assert.equal(cold.diagnostics.authority_sync_change_epoch, 7);
    assert.equal(cold.diagnostics.authority_published, true);
    assert(cold.diagnostics.consistency_attempt_count >= 1);

    const warm = await computeWorkspaceSnapshot(context, {
      workspaceSnapshotAuthorityClient: fakeAuthority,
      fingerprintRacyWindowMs: 0,
    });
    assert.equal(warm.workspace_snapshot_id, cold.workspace_snapshot_id);
    assert.deepEqual(warm.manifest, cold.manifest);
    assert.equal(warm.diagnostics.authority_available, true);
    assert.equal(warm.diagnostics.authority_query_attempted, true);
    assert.equal(warm.diagnostics.authority_reused, true);
    assert.equal(warm.diagnostics.authority_source, "mcp_http_parent");
    assert.equal(warm.diagnostics.authority_watch_state, "healthy");
    assert.equal(warm.diagnostics.authority_miss_reason, null);
    assert.equal(warm.diagnostics.authority_sync_attempted, false);
    assert.equal(warm.diagnostics.authority_sync_started, false);
    assert.equal(warm.diagnostics.authority_sync_completed, false);
    assert.equal(warm.diagnostics.consistency_attempt_count, 0);
    assert.equal(warm.diagnostics.capture_task_count, 0);
    assert.equal(warm.diagnostics.fingerprint_cache_hit_count, 0);
    assert(warm.diagnostics.authority_query_ms >= 0);

    let hookCalls = 0;
    const hooked = await computeWorkspaceSnapshot(context, {
      workspaceSnapshotAuthorityClient: fakeAuthority,
      fingerprintRacyWindowMs: 0,
      afterArtifactCapture: async () => { hookCalls += 1; },
    });
    assert.equal(hookCalls, 1);
    assert.equal(hooked.workspace_snapshot_id, cold.workspace_snapshot_id);
    assert.equal(hooked.diagnostics.authority_reused, false);
    assert.equal(hooked.diagnostics.authority_query_attempted, false);
    assert.equal(hooked.diagnostics.authority_miss_reason, "deterministic_capture_hook_present");
    assert.equal(hooked.diagnostics.authority_sync_attempted, false);
    assert.equal(hooked.diagnostics.authority_sync_started, false);
    assert.equal(hooked.diagnostics.authority_sync_completed, false);
    assert.equal(hooked.diagnostics.authority_sync_reason, "deterministic_capture_hook_present");
    assert.equal(hooked.diagnostics.authority_published, true);
  } finally { await harness.cleanup(); }
}

// Commit provenance links only digest-matching journal producers and reports partial gaps honestly.
{
  const harness = await gitHarness("commit-linking", 22);
  try {
    const options = { workspaceContextResolver: harness.contextResolver };
    const linked = await dev_create_file({
      path: "tests/linked.txt",
      content: "journal-linked-file\n",
      workspace_id: harness.workspace_id,
    }, options);
    const firstHead = (await harness.contextResolver()).current_head;
    const committed = await dev_git_commit({
      paths: ["tests/linked.txt"],
      message: "test: linked provenance",
      expectedHead: firstHead,
      workspace_id: harness.workspace_id,
    }, options);
    assert.equal(committed.committed, true);
    assert.equal(committed.provenance_coverage, "complete");
    assert.deepEqual(committed.linked_paths, ["tests/linked.txt"]);
    assert.deepEqual(committed.unlinked_paths, []);
    const commitOperation = await dev_workspace_get_operation({ operation_id: committed.operation_id });
    assert(commitOperation.events[1].links.some((link) => link.relation === "produced_by" && link.operation_id === linked.operation_id));
    const commitProvenance = await dev_workspace_get_provenance({ commit: committed.commit, limit: 100 });
    assert(commitProvenance.operation_ids.includes(linked.operation_id));
    assert(commitProvenance.operation_ids.includes(committed.operation_id));

    const linkedTwo = await dev_create_file({
      path: "tests/linked-two.txt",
      content: "journal-linked-second-file\n",
      workspace_id: harness.workspace_id,
    }, options);
    await writeFile(path.join(harness.repositoryRoot, "tests", "external.txt"), "external pre-journal mutation\n", "utf8");
    const secondHead = (await harness.contextResolver()).current_head;
    const partial = await dev_git_commit({
      paths: ["tests/linked-two.txt", "tests/external.txt"],
      message: "test: partial provenance",
      expectedHead: secondHead,
      workspace_id: harness.workspace_id,
    }, options);
    assert.equal(partial.committed, true);
    assert.equal(partial.provenance_coverage, "partial");
    assert(partial.linked_paths.includes("tests/linked-two.txt"));
    assert(partial.unlinked_paths.includes("tests/external.txt"));
    const partialOperation = await dev_workspace_get_operation({ operation_id: partial.operation_id });
    assert(partialOperation.events[1].links.some((link) => link.operation_id === linkedTwo.operation_id));
    assert.equal(partialOperation.events[1].links.some((link) => link.operation_id === linked.operation_id), false);
  } finally { await harness.cleanup(); }
}


// R5: durable admission survives response loss and arbitrates independent sessions.
{
  const fixture = await tempFixture("r5-admission");
  try {
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    const context = { reconciliation_key: "r5-stable-request", tool_name: "test_mutation",
      request_fingerprint_sha256: fingerprintMcpMutationRequest("test_mutation", { b: 2, a: 1 }) };
    assert.equal(context.request_fingerprint_sha256, fingerprintMcpMutationRequest("test_mutation", { a: 1, b: 2 }));
    let mutations = 0;
    const mutation = async () => {
      const inner = await service.begin({ operation_type: "filesystem_create", tool_name: "test_mutation" });
      mutations += 1;
      await service.complete(inner.operation_id, { result: { created: true } });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    };
    const first = await service.executeReconciled(context, mutation);
    // Simulate loss of the successful response; the caller resends through a fresh service/session.
    const second = await createDevOperationJournalService({ storageRoot: fixture.storageRoot }).executeReconciled(context, mutation);
    assert.equal(mutations, 1);
    assert.equal(second.reconciled, true);
    assert.equal(second.operation.operation_id, first.operation.operation_id);
    assert.equal(second.operation.reconciliation_state, "completed");
    assert.equal(second.operation.original_result.outcome, "intended_effect_observed");
    assert(second.operation.events.every((e) => e.reconciliation_key === context.reconciliation_key
      && e.request_fingerprint_sha256 === context.request_fingerprint_sha256));
    const verified = await service.verify();
    assert.equal(verified.events.filter((e) => e.parent_operation_id === first.operation.operation_id).length, 2);
    for (const fingerprint of [fingerprintMcpMutationRequest("test_mutation", { a: 2, b: 2 }),
      fingerprintMcpMutationRequest("other_mutation", { a: 1, b: 2 })]) {
      await assert.rejects(service.executeReconciled({ ...context, request_fingerprint_sha256: fingerprint }, mutation),
        (error) => error.code === "RECONCILIATION_KEY_CONFLICT");
    }
    assert.equal(mutations, 1);
    assert.equal((await service.status()).health, "healthy");
  } finally { await clean(fixture); }
}
{
  const fixture = await tempFixture("r5-cross-process");
  try {
    const results = await Promise.all(Array.from({ length: 4 }, () => runWorker(fixture.storageRoot, "reconciliation-race")));
    assert.equal(results.filter((v) => v === "admitted").length, 1);
    assert.equal(results.filter((v) => v === "existing").length, 3);
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    assert.equal((await service.verify()).events.length, 2);
    assert.equal((await service.status()).health, "healthy");
  } finally { await clean(fixture); }
}
{
  const fixture = await tempFixture("r5-states");
  try {
    const service = createDevOperationJournalService({ storageRoot: fixture.storageRoot });
    const input = { operation_type: "test_mutation", tool_name: "test_mutation",
      reconciliation_key: "r5-no-effect-key", request_fingerprint_sha256: sha256("test-request") };
    const absent = await service.getOperation({ reconciliation_key: input.reconciliation_key });
    assert.equal(absent.reconciliation_state, "not_admitted");
    assert.equal(absent.safe_to_reinitiate, true);
    const operation = await service.begin(input);
    const active = await service.getOperation({ reconciliation_key: input.reconciliation_key });
    assert.equal(active.reconciliation_state, "active");
    assert.equal(active.safe_to_reinitiate, false);
    await assert.rejects(service.begin(input), (error) => error.code === "RECONCILIATION_EXISTING_OPERATION");
    await service.fail(operation.operation_id, { result: { outcome: "failed_no_effect" } });
    const noEffect = await service.getOperation({ reconciliation_key: input.reconciliation_key });
    assert.equal(noEffect.reconciliation_state, "no_effect");
    assert.equal(noEffect.safe_to_reinitiate, true);
    assert.equal(noEffect.reinitiate_requires_new_key, true);
    await assert.rejects(service.begin(input), (error) => error.code === "RECONCILIATION_EXISTING_OPERATION");
    const next = await service.begin({ ...input, reconciliation_key: "r5-reinitiated-key" });
    await service.complete(next.operation_id);
    const ambiguous = await service.begin({ ...input, reconciliation_key: "r5-ambiguous-key" });
    await service.fail(ambiguous.operation_id, { result: { outcome: "ambiguous_effect", reconciliation_required: true } });
    const read = await service.getOperation({ reconciliation_key: "r5-ambiguous-key" });
    assert.equal(read.reconciliation_state, "recovery_required");
    assert.equal(read.safe_to_reinitiate, false);
    assert.equal(read.automatic_replay_allowed, false);
  } finally { await clean(fixture); }
}


{
  // A mutation has exactly one fresh physical verification in the uncontended
  // case, including the detached snapshot used for its first head CAS attempt.
  const fixture = await tempFixture("append-single-verification");
  try {
    const observations = [];
    const service = createDevOperationJournalService({storageRoot: fixture.storageRoot,
      verificationTimingObserver: record => observations.push(record)});
    const a = await service.begin({operation_type:"fixture",tool_name:"dev_fixture"});
    assert.equal(observations.length, 1);
    assert.equal(observations[0].completed, true);
    observations.length = 0;
    await service.complete(a.operation_id);
    assert.equal(observations.length, 1);
    assert.equal(observations[0].suffix_files_loaded, 1);
    observations.length = 0;
    const b = await service.begin({operation_type:"fixture",tool_name:"dev_fixture"});
    assert.equal(observations.length, 1);
    assert.equal(observations[0].prefix_files_checked, 1);
    assert.equal(observations[0].suffix_files_loaded, 1);
    await service.fail(b.operation_id, {result:{outcome:"failed_no_effect"}});
    const before = await service.verify();
    assert.equal(before.events.length, 4);
    assert.equal(before.dangling_operations.length, 0);
    const first = await readEvent(fixture.storageRoot, 0);
    await writeFile(path.join(fixture.storageRoot,"events",first.file), "tampered\n");
    await assert.rejects(service.begin({operation_type:"fixture",tool_name:"dev_fixture"}));
    assert.equal((await service.status()).chain_verified, false);
    assert.equal((await eventFiles(fixture.storageRoot)).length, 4);
  } finally { await clean(fixture); }
}
{
  // Both callers can read one head, but only one can publish that CAS. The
  // losing caller must reverify the changed head and may not duplicate a terminal.
  const fixture = await tempFixture("append-terminal-cas");
  try {
    const a = createDevOperationJournalService({storageRoot: fixture.storageRoot});
    const b = createDevOperationJournalService({storageRoot: fixture.storageRoot});
    const started = await a.begin({operation_type:"fixture",tool_name:"dev_fixture"});
    const outcomes = await Promise.allSettled([a.complete(started.operation_id),b.complete(started.operation_id)]);
    assert.equal(outcomes.filter(x=>x.status==="fulfilled").length,1);
    assert.equal(outcomes.filter(x=>x.status==="rejected").length,1);
    const reopened = createDevOperationJournalService({storageRoot:fixture.storageRoot});
    const verified = await reopened.verify();
    assert.equal(verified.events.length,2);
    assert.equal(verified.dangling_operations.length,0);
    assert.equal((await reopened.status()).health,"healthy");
  } finally { await clean(fixture); }
}

if (process.env.WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL === "1") {
  await rm(path.dirname(DEV_JOURNAL_STORAGE_ROOT), { recursive: true, force: true });
}

console.log("MCP development operation journal tests passed.");
