import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { inspectPiRelease, verifyPinnedRuntime } from "../../scripts/pi-runtime/release-preflight.mjs";
import {
  PI_PACKAGE_NAME,
  PI_REQUIRED_NODE_VERSION,
  getPiRuntimeStatus,
  isPiNodeVersionCompatible,
  probePiSidecar,
} from "../../server/src/pi-agent-execution-service.mjs";

test("Pi Node compatibility gate is exact and forward-compatible", () => {
  assert.equal(PI_REQUIRED_NODE_VERSION, "22.19.0");
  assert.equal(isPiNodeVersionCompatible("22.18.9"), false);
  assert.equal(isPiNodeVersionCompatible("22.19.0"), true);
  assert.equal(isPiNodeVersionCompatible("v22.19.1"), true);
  assert.equal(isPiNodeVersionCompatible("23.0.0"), true);
  assert.equal(isPiNodeVersionCompatible("24.18.0"), true);
  assert.equal(isPiNodeVersionCompatible("18.20.8"), false);
  assert.equal(isPiNodeVersionCompatible("not-a-version"), false);
});

test("Pi runtime status fails closed on an incompatible host before probing", async () => {
  let probes = 0;
  const status = await getPiRuntimeStatus({
    hostNodeVersion: "18.20.8",
    nodeExecutable: process.execPath,
    probe: async () => {
      probes += 1;
      return { ok: true };
    },
  });

  assert.equal(probes, 0);
  assert.equal(status.ok, true);
  assert.equal(status.ready, false);
  assert.equal(status.package_name, PI_PACKAGE_NAME);
  assert.equal(status.integration_mode, "isolated_sidecar");
  assert.equal(status.reason, "host_node_version_too_old");
  assert.equal(status.node_executable_source, "host");
  assert.equal(status.probe, null);
});

test("Pi runtime status reports a bounded ready sidecar surface", async () => {
  const status = await getPiRuntimeStatus({
    hostNodeVersion: "24.18.0",
    nodeExecutable: "pi-node",
    probe: async ({ nodeExecutable }) => {
      assert.equal(nodeExecutable, "pi-node");
      return {
        ok: true,
        package_name: PI_PACKAGE_NAME,
        package_version: "1.0.4",
        node_version: "24.18.0",
        capabilities: {
          createAgentSession: true,
          DefaultResourceLoader: true,
          createCodemodeExtension: true,
          createToolSearchExtension: true,
          createMcpExtension: true,
          SessionManager: true,
        },
      };
    },
  });

  assert.equal(status.ok, true);
  assert.equal(status.ready, true);
  assert.equal(status.node_executable_source, "configured");
  assert.equal(status.reason, null);
  assert.equal(status.runner, "scripts/pi-runtime/runner.mjs");
  assert.equal(status.probe.package_version, "1.0.4");
  assert.equal(status.probe.capabilities.createCodemodeExtension, true);
  assert.equal(status.probe.capabilities.createMcpExtension, true);
});

test("Pi runtime status uses host Node for blank executable environment", async () => {
  const previous = process.env.WRITER_WORKBENCH_PI_NODE_EXECUTABLE;
  try {
    for (const value of ["", "   "]) {
      process.env.WRITER_WORKBENCH_PI_NODE_EXECUTABLE = value;
      const status = await getPiRuntimeStatus({
        hostNodeVersion: "24.18.0",
        probe: async ({ nodeExecutable }) => {
          assert.equal(nodeExecutable, process.execPath);
          return { ok: true };
        },
      });
      assert.equal(status.ready, true);
      assert.equal(status.node_executable_source, "host");
    }
  } finally {
    if (previous === undefined) delete process.env.WRITER_WORKBENCH_PI_NODE_EXECUTABLE;
    else process.env.WRITER_WORKBENCH_PI_NODE_EXECUTABLE = previous;
  }
});

test("Pi runtime status preserves bounded probe failure state", async () => {
  const status = await getPiRuntimeStatus({
    hostNodeVersion: "24.18.0",
    nodeExecutable: "pi-node",
    probe: async () => ({
      ok: false,
      reason: "sidecar_probe_failed",
      exit_code: 1,
      timed_out: false,
    }),
  });

  assert.equal(status.ok, true);
  assert.equal(status.ready, false);
  assert.equal(status.reason, "sidecar_probe_failed");
  assert.equal(status.probe.exit_code, 1);
});

test("Installed Pi matches the pinned runtime and executes SDK to MCP with durable session restore", { timeout: 90_000 }, async (t) => {
  const { existsSync, readFileSync } = await import("node:fs");
  const installed = new URL("../../scripts/pi-runtime/node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
  if (!existsSync(installed) || !isPiNodeVersionCompatible(process.versions.node)) {
    t.skip("optional installed Pi sidecar and supported Node required");
    return;
  }
  const manifest = JSON.parse(readFileSync(new URL("../../scripts/pi-runtime/package.json", import.meta.url), "utf8"));
  const actual = await getPiRuntimeStatus();
  assert.equal(actual.ready, true);
  assert.equal(actual.probe.package_version, manifest.dependencies[PI_PACKAGE_NAME]);
  assert.match(actual.probe.diagnostics.release.sidecar_lock_sha256, /^[a-f0-9]{64}$/u);
  assert.match(actual.probe.diagnostics.release.runner_sha256, /^[a-f0-9]{64}$/u);
  assert.match(actual.probe.diagnostics.release.probe_artifact_sha256, /^[a-f0-9]{64}$/u);
  assert.equal(actual.probe.diagnostics.release.identity_kind, "on_disk_probe_artifacts");
  assert.equal(actual.probe.diagnostics.execution_identity.comparison, "matched");
  assert.deepEqual(actual.probe.diagnostics.runner_phases.map(row => row.phase), [
    "runner_started", "sdk_import_started", "sdk_import_completed", "exports_check_started",
    "exports_check_completed", "package_version_read_started", "package_version_read_completed", "stdout_write_started",
  ]);
  const runnerTimes = actual.probe.diagnostics.runner_phases.map(row => row.runner_elapsed_ms);
  assert(runnerTimes.every(Number.isFinite));
  assert.deepEqual(runnerTimes, [...runnerTimes].sort((a, b) => a - b));
  assert.equal(actual.probe.diagnostics.termination.cleanup, "observed");
  assert.equal(actual.probe.diagnostics.release.pinned_package_version, manifest.dependencies[PI_PACKAGE_NAME]);
  assert.equal(actual.probe.diagnostics.runner_phases.find(row => row.phase === "exports_check_completed").available_exports, 6);
  assert.equal(actual.probe.diagnostics.runner_phases.find(row => row.phase === "package_version_read_completed").package_version, actual.probe.package_version);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { fileURLToPath } = await import("node:url");
  const { stdout } = await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../../scripts/pi-runtime/sdk-proof.mjs", import.meta.url))],
    { timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024, encoding: "utf8" });
  const result = JSON.parse(stdout.trim());
  assert.equal(result.ok, true);
  assert.equal(result.model_requests, 0);
  assert(result.checks.includes("real_stdio_mcp"));
  assert(result.checks.includes("session_disk_restore"));
  assert(result.mcp_calls >= 6);
});

test("Sidecar probe preserves allowlisted runner failure codes without exposing stderr", async () => {
  const error = Object.assign(new Error("runner exited"), {
    code: 1,
    killed: false,
    stdout: '{"ok":false,"reason":"pi_runtime_probe_failed","detail":"ERR_MODULE_NOT_FOUND"}\n',
    stderr: "private diagnostic not to expose",
  });
  const probe = await probePiSidecar({ execute: async () => { throw error; } });
  assert.deepEqual(probe, {
    ok: false,
    reason: "pi_runtime_probe_failed",
    detail: "ERR_MODULE_NOT_FOUND",
    exit_code: 1,
    timed_out: false,
  });
  assert.equal(JSON.stringify(probe).includes("private diagnostic"), false);
});

test("Sidecar probe rejects arbitrary runner failure details and malformed output", async () => {
  for (const stdout of [
    '{"ok":false,"reason":"pi_runtime_probe_failed","detail":"PRIVATE_TOKEN"}',
    '{"ok":false,"reason":"invented_reason","detail":"ERR_MODULE_NOT_FOUND"}',
    "not-json",
    "x".repeat(70_000),
  ]) {
    const error = Object.assign(new Error("runner exited"), { code: 1, killed: false, stdout });
    const actual = await probePiSidecar({ execute: async () => { throw error; } });
    assert.equal(actual.ok, false);
    assert.equal(actual.exit_code, 1);
    assert.equal(actual.detail, undefined);
    assert.equal(actual.reason, stdout.includes('"reason":"pi_runtime_probe_failed"') && stdout.length < 70_000
      ? "pi_runtime_probe_failed" : "sidecar_probe_failed");
  }
});

const releasePin = "1.5.0";
const releaseStatus = JSON.stringify({
  ok: true, package_name: PI_PACKAGE_NAME, package_version: releasePin,
  node_version: "24.18.0", capabilities: Object.fromEntries([
    "createAgentSession", "DefaultResourceLoader", "createCodemodeExtension",
    "createToolSearchExtension", "createMcpExtension", "SessionManager",
  ].map(name => [name, true])),
});

async function releaseFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-release-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const node = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  await mkdir(node, { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies: { [PI_PACKAGE_NAME]: releasePin } }));
  await writeFile(path.join(root, "package-lock.json"), JSON.stringify({ packages: {
    "": { dependencies: { [PI_PACKAGE_NAME]: releasePin } },
    ["node_modules/" + PI_PACKAGE_NAME]: { version: releasePin },
  } }));
  await writeFile(path.join(node, "package.json"), JSON.stringify({ name: PI_PACKAGE_NAME, version: releasePin }));
  await writeFile(path.join(root, "runner.mjs"), "// synthetic runner; never executed\n");
  return { root, node };
}
const releaseOptions = root => ({ root, nodeVersion: "24.18.0",
  runProbe: async () => ({ stdout: releaseStatus }) });

test("Pi readiness loads the packaged SDK bundle afresh and exposes its failures", async t => {
  const { root, node } = await releaseFixture(t);
  const runner = path.join(root, "runner.mjs");
  const dist = path.join(node, "dist");
  const bundle = path.join(dist, "bundle", "index.js");
  await copyFile(new URL("../../scripts/pi-runtime/runner.mjs", import.meta.url), runner);
  await mkdir(path.dirname(bundle), { recursive: true });
  await writeFile(path.join(node, "package.json"), JSON.stringify({
    name: PI_PACKAGE_NAME, version: releasePin, type: "module", exports: { ".": { import: "./dist/index.js" } },
  }));
  await writeFile(path.join(dist, "index.js"), "throw new TypeError('unbundled SDK must not be evaluated');\n");
  const exports = Object.keys(JSON.parse(releaseStatus).capabilities);
  const sdk = names => names.map(name => `export function ${name}() {}`).join("\n");
  await writeFile(bundle, sdk(exports));
  const probe = () => probePiSidecar({
    spawn: (executable, [, ...args], options) => spawn(executable, [runner, ...args], { ...options, cwd: root }),
  });

  const ready = await probe();
  assert.equal(ready.ok, true, `${ready.reason}: ${ready.detail}`);
  assert.deepEqual(ready.capabilities, JSON.parse(releaseStatus).capabilities);
  assert.equal(ready.diagnostics.execution_identity.comparison, "matched");

  await writeFile(bundle, sdk(exports.slice(0, -1)));
  const incomplete = await probe();
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.capabilities.SessionManager, false);
  assert.equal(incomplete.diagnostics.runner_phases.find(row => row.phase === "exports_check_completed").available_exports, 5);

  await writeFile(bundle, 'import "./missing-chunk.js";\n');
  const broken = await probe();
  assert.equal(broken.reason, "pi_runtime_probe_failed");
  assert.equal(broken.detail, "ERR_MODULE_NOT_FOUND");
  assert.deepEqual(broken.diagnostics.runner_phases.map(row => row.phase),
    ["runner_started", "sdk_import_started", "stdout_write_started"]);
  assert.equal(broken.diagnostics.termination.cleanup, "observed");
});

test("Release preflight rejects incompatible Node and missing dependency", async t => {
  const { root, node } = await releaseFixture(t);
  assert.equal((await inspectPiRelease({ ...releaseOptions(root), nodeVersion: "22.18.0" })).reason,
    "PI_RELEASE_NODE_INCOMPATIBLE");
  await rm(path.join(node, "package.json"));
  assert.equal((await inspectPiRelease(releaseOptions(root))).reason, "PI_RELEASE_DEPENDENCY_UNAVAILABLE");
});

test("Release preflight pins manifest, lock, and installed package", async t => {
  const { root, node } = await releaseFixture(t);
  assert.equal((await inspectPiRelease(releaseOptions(root))).ok, true);
  const bad = verifyPinnedRuntime({ dependencies: { [PI_PACKAGE_NAME]: "^1.5.0" } }, {}, {});
  assert.equal(bad.reason, "PI_RELEASE_VERSION_NOT_PINNED");
  await writeFile(path.join(node, "package.json"), JSON.stringify({ name: PI_PACKAGE_NAME, version: "1.0.4" }));
  assert.equal((await inspectPiRelease(releaseOptions(root))).reason, "PI_RELEASE_INSTALLED_VERSION_MISMATCH");
});

test("Release preflight bounds structured runner errors and redacts stderr", async t => {
  const { root } = await releaseFixture(t);
  const error = Object.assign(new Error("unpublished"), { code: 1,
    stdout: '{"ok":false,"reason":"pi_runtime_probe_failed","detail":"ERR_MODULE_NOT_FOUND"}\n',
    stderr: "private path and secret" });
  const output = await inspectPiRelease({ ...releaseOptions(root), runProbe: async () => { throw error; } });
  assert.equal(output.reason, "PI_RELEASE_RUNNER_FAILED");
  assert.equal(output.detail, "ERR_MODULE_NOT_FOUND");
  assert.equal(output.exit_code, 1);
  assert.equal(JSON.stringify(output).includes("private"), false);
});

test("Release preflight rejects Pi SDK with missing factory exports", async t => {
  const { root } = await releaseFixture(t);
  const payload = JSON.parse(releaseStatus);
  payload.capabilities.SessionManager = false;
  const output = await inspectPiRelease({ ...releaseOptions(root),
    runProbe: async () => ({ stdout: JSON.stringify(payload) }) });
  assert.equal(output.reason, "PI_RELEASE_RUNNER_UNREADY");
});

function spawnStatusFixture(source) {
  return (_executable, args, options) => {
    assert.equal(args[1], "status");
    assert.equal(args[2], "--readiness-trace");
    assert.match(args[3], /^[a-f0-9]{32}$/u);
    return spawn(process.execPath, ["-e", source, args[3]], options);
  };
}

const fixtureTrace = "const trace = (stage, extra = '') => process.stderr.write('NEXA_PI_READINESS_V1 ' + process.argv[1] + ' ' + stage + ' ' + performance.now().toFixed(3) + extra + '\\n');";

test("Streamed readiness records SDK import timeout and partial evidence before exit", async () => {
  const result = await probePiSidecar({
    nodeExecutable: path.join(os.tmpdir(), "nexa-probe-fixed-fixture-executable"),
    timeoutMs: 1500,
    spawn: spawnStatusFixture(fixtureTrace + [
      "trace('runner_started', ' unavailable');",
      "process.stderr.write('private-user-name and environment-secret\\n');",
      "process.stdout.write('unstructured startup output\\n');",
      "trace('sdk_import_started');",
      "setInterval(() => {}, 15000);",
    ].join(" ")),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "sidecar_probe_failed");
  assert.equal(result.timed_out, true);
  assert.equal(result.diagnostics.timed_out_phase, "sdk_import");
  assert.equal(result.diagnostics.timed_out_phase_basis, "last_observed_event");
  assert.equal(typeof result.diagnostics.process.first_stdout_ms, "number");
  assert.equal(result.diagnostics.termination.scope, "runner_and_parent_pipes");
  assert.deepEqual(result.diagnostics.runner_phases.map(row => row.phase), ["runner_started", "sdk_import_started"]);
  assert.equal(result.diagnostics.execution_identity.comparison, "unavailable");
  assert.equal(result.diagnostics.termination.requested, true);
  assert.equal(result.diagnostics.termination.cleanup, "observed");
  assert.equal(typeof result.diagnostics.process.exit_ms, "number");
  assert.equal(typeof result.diagnostics.process.stdout_close_ms, "number");
  assert.equal(typeof result.diagnostics.process.stderr_close_ms, "number");
  assert.doesNotMatch(JSON.stringify(result), /private-user-name|environment-secret|fixture-executable|unstructured startup output/u);
});

test("Streamed readiness distinguishes stdout followed by a hung process from SDK import", async () => {
  const result = await probePiSidecar({
    timeoutMs: 1500,
    spawn: spawnStatusFixture("console.log('{\"ok\":true}'); setInterval(() => {}, 15000);"),
  });
  assert.equal(result.ok, false);
  assert.equal(result.timed_out, true);
  assert.equal(result.diagnostics.timed_out_phase, "process_exit");
  assert.equal(typeof result.diagnostics.process.first_stdout_ms, "number");
  assert.equal(result.diagnostics.termination.cleanup, "observed");
});

test("Streamed readiness distinguishes buffer exhaustion and failed spawn from timeout", async () => {
  const overflow = await probePiSidecar({
    timeoutMs: 3000,
    spawn: spawnStatusFixture("process.stdout.write('x'.repeat(70_000)); setInterval(() => {}, 15000);"),
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.timed_out, false);
  assert.equal(overflow.diagnostics.termination.reason, "stdout_limit");
  assert.equal(overflow.diagnostics.termination.cleanup, "observed");
  assert.doesNotMatch(JSON.stringify(overflow), /x{30}/u);

  const missing = await probePiSidecar({ nodeExecutable: path.join(os.tmpdir(), "nexa-probe-no-node-8439e31e.exe") });
  assert.equal(missing.reason, "node_executable_unavailable");
  assert.equal(missing.timed_out, false);
  assert.equal(missing.diagnostics.execution_identity.comparison, "not_started");
  assert.equal(missing.diagnostics.termination.cleanup, "not_spawned");
});

test("Streamed readiness filters untrusted frames and preserves structured runner failure", async () => {
  const program = fixtureTrace + [
    "trace('runner_started', ' unavailable');",
    "trace('unknown_sensitive_stage');",
    "trace('sdk_import_started');",
    "trace('runner_started', ' unavailable');",
    "process.stderr.write('NEXA_PI_READINESS_V1 wrong-nonce sdk_import_completed\\n');",
    "console.log('{\"ok\":false,\"reason\":\"pi_runtime_probe_failed\",\"detail\":\"ERR_MODULE_NOT_FOUND\"}');",
    "process.exitCode = 1;",
  ].join(" ");
  const result = await probePiSidecar({ spawn: spawnStatusFixture(program) });
  assert.equal(result.reason, "pi_runtime_probe_failed");
  assert.equal(result.detail, "ERR_MODULE_NOT_FOUND");
  assert.equal(result.exit_code, 1);
  assert.equal(result.timed_out, false);
  assert.deepEqual(result.diagnostics.runner_phases.map(row => row.phase), ["runner_started", "sdk_import_started"]);
  assert.doesNotMatch(JSON.stringify(result), /unknown_sensitive_stage|wrong-nonce/u);
});

test("Streamed readiness bounds inherited pipes after the runner has exited", async () => {
  const spawnProbe = () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      pid: 41024, stdout, stderr, exitCode: null, signalCode: null,
      kill: () => assert.fail("must not signal an already exited process"),
      unref: () => {},
    });
    stderr.once("close", () => child.emit("close", 0, null));
    queueMicrotask(() => {
      child.emit("spawn");
      stdout.end('{"ok":true}\n');
      child.exitCode = 0;
      child.emit("exit", 0, null);
    });
    return child;
  };
  const result = await probePiSidecar({ timeoutMs: 100, spawn: spawnProbe });
  assert.equal(result.ok, false);
  assert.equal(result.timed_out, true);
  assert.equal(result.diagnostics.timed_out_phase, "pipe_close");
  assert.equal(result.diagnostics.termination.requested, false);
  assert.equal(result.diagnostics.termination.cleanup, "parent_pipes_detached");
});
