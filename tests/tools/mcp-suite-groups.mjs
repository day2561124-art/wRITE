// VA-4 reviewed ownership for every legacy MCP contract script.
// Order mirrors the existing full MCP runner; the full runner is retained until VA-5.
const entries = [
  ["server/src/mcp-smoke-test.mjs", "core"],
  ["tests/affected-test-selector.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-tool-profiles.test.mjs", "core"],
  ["tests/mcp/mcp-powershell-maintenance-tools.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-development-write-tools.test.mjs", "core"],
  ["tests/mcp/mcp-development-test-tools.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-development-journal-tools.test.mjs", "core"],
  ["tests/mcp/mcp-runtime-readiness.test.mjs", "core"],
  ["tests/mcp/mcp-connector-readiness.test.mjs", "core"],
  ["tests/mcp/mcp-launcher-wrapper.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-workspace-change-clock.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-workspace-change-clock-provider.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-windows-lock-owner-diagnostics.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-workspace-snapshot-authority.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-development-checkpoint-tools.test.mjs", "reliability"],
  ["tests/mcp/mcp-development-transaction-tools.test.mjs", "reliability"],
  ["tests/mcp/mcp-http-integration-control.test.mjs", "core"],
  ["tests/mcp/mcp-http-origin-security.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-http-session-lifecycle.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-reliability-certification.test.mjs", "reliability"],
  ["tests/mcp-http-server-lifecycle.test.mjs", "infrastructure"],
  ["tests/mcp/mcp-http-reliability.test.mjs", "reliability"],
  ["tests/mcp/mcp-http-resource-bounds.test.mjs", "reliability"],
  ["tests/mcp/mcp-development-integration-tools.test.mjs", "infrastructure"],
];
// Existing VA-4 layer labels describe functional ownership, not hermeticity.
// The legacy runner creates child processes and may read live host/runtime state.
export const mcpScriptEntries = Object.freeze(entries.map(([path, layer]) =>
  Object.freeze({ path, layer, external_state: true, hermetic: false }),
));
export const mcpFullScripts = Object.freeze(mcpScriptEntries.map(({ path }) => path));
export const mcpCoreScripts = Object.freeze(mcpScriptEntries
  .filter(({ layer }) => layer === "core").map(({ path }) => path));
export const mcpInfrastructureScripts = Object.freeze(mcpScriptEntries
  .filter(({ layer }) => layer === "infrastructure").map(({ path }) => path));
export const mcpReliabilityScripts = Object.freeze(mcpScriptEntries
  .filter(({ layer }) => layer === "reliability").map(({ path }) => path));

// VA-9: manually audited, local-fixture-only, no spawned process/network/port
// unit tests. This ADDITIVE entry does not alter the VA-4 24-script contract.
export const mcpHermeticCoreScripts = Object.freeze([
  "tests/mcp/mcp-verification-failure-classifier.test.mjs",
  "tests/mcp/mcp-verification-controlled-retry.test.mjs",
]);
export const mcpHermeticCoreEntrypoint = "tests/tools/mcp-hermetic-core.test.mjs";
export const mcpPiCoreScripts = Object.freeze([
  "tests/mcp/pi-lifecycle-admission.test.mjs",
]);
export const mcpPiPostSealScripts=Object.freeze([
  "tests/mcp/pi-scoped-admin-runner.test.mjs",
  "tests/mcp/pi-workspace-appcontainer.test.mjs",
  "tests/mcp/mcp-workspace-porcelain-paths.test.mjs",
  "tests/mcp/pi-projection-publication-lock.test.mjs",
  "tests/mcp/mcp-development-transaction-checkpoint-health.test.mjs",
  "tests/mcp/mcp-development-transaction-baseline.test.mjs",
  "tests/mcp/pi-reliable-owner-cleanup.test.mjs",
  "tests/mcp/mcp-http-sse-keepalive.test.mjs",
  "tests/mcp/pi-observational-read-failure.test.mjs",
  "tests/mcp/pi-production-status-snapshot.test.mjs",
  "tests/mcp/pi-production-async-dispatch.test.mjs",
  "tests/mcp/mcp-checkpoint-readiness-contention.test.mjs",
  "tests/mcp/pi-lifecycle-admission.test.mjs",
  "tests/mcp/pi-capability-introspection.test.mjs",
  "tests/mcp/pi-introspection-runtime.test.mjs",
  "tests/mcp/pi-journal-resolution.test.mjs",
  "tests/mcp/mcp-workstream-prewrite-failure.test.mjs",
  "tests/mcp/pi-workstream-stale-resolution.test.mjs",
  "tests/mcp/pi-workspace-isolation-resolution.test.mjs",
  "tests/mcp/pi-isolation-lock-exclusion.test.mjs",
  "tests/mcp/pi-reliable-execution.test.mjs",
  "tests/mcp/nexa-project-registry.test.mjs",
  "tests/mcp/nexa-project-service-factory.test.mjs",
  "tests/mcp/nexa-project-workspace-router.test.mjs",
  "tests/mcp/pi-execution-contract.test.mjs",
  "tests/mcp/pi-project-execution-binding.test.mjs",
  "tests/mcp/pi-project-execution-journal.test.mjs",
  "tests/mcp/pi-project-mcp-adapter.test.mjs",
  "tests/mcp/nexa-project-file-transactions.test.mjs",
  "tests/mcp/pi-project-reliable-execution.test.mjs",
  "tests/mcp/pi-execution-state-store.test.mjs",
  "tests/mcp/pi-execution-publication-recovery.test.mjs",
  "tests/mcp/pi-workstream-metadata-limit-resolution.test.mjs",
  "tests/mcp/pi-workstream-committed-resolution.test.mjs",
  "tests/mcp/pi-powershell-recovery-resolution.test.mjs",
  "tests/mcp/mcp-powershell-predispatch-failure.test.mjs",
  "tests/mcp/pi-bootstrap-binding.test.mjs",
  "tests/mcp/pi-bootstrap-physical.test.mjs",
  "tests/mcp/pi-bootstrap-cold.test.mjs",
  "tests/mcp/journal-append-cas.test.mjs"
]);
export const mcpSuiteScripts = Object.freeze({
  mcp_pi_postseal:mcpPiPostSealScripts,
  mcp_core: Object.freeze([...mcpCoreScripts, ...mcpPiCoreScripts]),
  mcp_infrastructure: mcpInfrastructureScripts,
  mcp_reliability: mcpReliabilityScripts,
});
export const mcpScriptTimeoutOverrides = new Map([
  ["tests/mcp/mcp-development-test-tools.test.mjs", 600_000],
  ["tests/mcp/mcp-development-transaction-tools.test.mjs", 600_000],
]);
