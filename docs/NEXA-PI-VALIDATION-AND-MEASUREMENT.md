# Nexa Pi validation and baseline measurement

The Nexa Pi validation workflow covers sidecar readiness, bounded read-only Code Mode, and the engineering capability catalogue. Performance comparisons use the same revision, dependency lockfiles, Node version, tool profile, and fixture data. Record the commit and tree before comparing latency or traffic.

## Sidecar readiness

Install the exact dependencies in a disposable release fixture. Run the existing preflight and report the runner's result and process exit separately.

```text
npm ci --prefix scripts/pi-runtime --ignore-scripts --no-audit --no-fund
node scripts/pi-runtime/release-preflight.mjs
node scripts/pi-runtime/runner.mjs status
```

Measure fresh Node startup and the complete status command separately. For runner diagnostics, distinguish process creation, time to first output, process exit, and pipe close. Keep timeouts in the sample count. Repeat with warmed filesystem caches and label which sample is the first in each session. Use P50 and P95 for comparable groups. See [Pi release preflight](PI-RELEASE-PREFLIGHT.md) for the supported release checks.

The sidecar probe and durable engineering route report different states. Verify sidecar product capabilities through readiness and verify engineering routing through the existing Pi status and operation receipts. Measure a representative read-only tool through its usual transport to distinguish session and transport time from the sidecar subprocess. A readiness investigation should reproduce the failure under the same release and execution identity before assigning a root cause or changing timeouts.

## Read-only Code Mode

Use the same two fixture files and registered workspace for the direct reads and the Code Mode batch. Compare returned paths and file contents. Record outer tool calls, internal host calls, response bytes, process resource use, and elapsed time. Include empty results, truncation, and partial errors when those cases are applicable.

The existing [Code Mode tests](../tests/mcp/mcp-pi-codemode-bridge.test.mjs) exercise the allowlist, file policy, workspace boundary, limits, and recovery. Existing file reads and directory listing can be compared without extending the sandbox surface. Any proposed extension needs equivalent results and measurable improvement for the same task.

## Tools and capabilities

An MCP `tools/list` response describes the active tool profile. The Pi capability catalogue describes the separate engineering contracts. For each profile, measure the tool definitions and their schemas from the actual response. Measure capability catalogue size and response bytes independently, including a full query, a page, and an exact-name query. Keep visibility, availability, contract version, and schema hash in the comparison.

The existing catalogue supports exact names and pagination. Measure client discovery or caching before claiming a reduction in transferred definitions or model input. See [capability introspection tests](../tests/mcp/pi-capability-introspection.test.mjs).

## Verification evidence

A repository-side check of the public baseline exercised the existing five targeted test files. All 62 cases passed on baseline commit `67c5a5c56c2fe4e432d45cb22ccf14ac676506c8`. Run these files together from a fixture with the root project and pinned sidecar dependencies installed.

```text
node --test tests/mcp/mcp-pi-agent-execution.test.mjs tests/mcp/mcp-pi-codemode-bridge.test.mjs tests/mcp/pi-autonomous-engineering.test.mjs tests/mcp/pi-capability-introspection.test.mjs tests/mcp/pi-execution-policy.test.mjs
```

Record GitHub workflow run and job conclusions against the exact PR candidate. Record live runtime acceptance against its own release revision and observed gates. The [R16 verification guide](NEXA-R16-INDEPENDENT-VERIFICATION.md) describes the verification paths.
