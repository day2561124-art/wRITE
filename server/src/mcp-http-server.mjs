import http from 'http';
import path from 'node:path';
import { projectRoot } from './project-paths.mjs';
import {readSessionMemoryProfile} from './mcp-session-profile.mjs';
import {createPiDurableWorkerSupervisor} from './pi-durable-worker-supervisor.mjs';
import { attachBoundedSseKeepalive } from './mcp-http-sse-keepalive.mjs';
import { getMcpIdentity } from './mcp-http-identity.mjs';
import { randomUUID } from 'crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createStdioSession, createReadonlyRetryBudget } from './mcp-http-stdio-adapter.mjs';
import { createEphemeralWorldSimulationPreparedTurnBroker } from './world-simulation-prepared-turn-ephemeral-broker.mjs';
import { createWorkspaceSnapshotAuthority } from './mcp-workspace-snapshot-authority.mjs';
import { createWorkspaceChangeClock } from './mcp-workspace-change-clock.mjs';
import { createWorkspaceChangeClockProvider } from './mcp-workspace-change-clock-provider.mjs';
import { createMcpRuntimeDiagnostics } from './mcp-runtime-diagnostics.mjs';
import {performance} from 'node:perf_hooks';
import {createTraceBuffer,publishTrace,requestTraceChannel,traceId,withTraceId} from './mcp-request-tracing.mjs';
const httpRequestTraces=createTraceBuffer();
requestTraceChannel.subscribe(record=>httpRequestTraces.accept(record));
import fs from 'fs';
import { createParentIntegrationControl, INTEGRATE_TOOL_NAME } from './mcp-http-integration-control.mjs';

function safeTransportSend(transport, payload, label = 'transport.send') {
  try {
    const result = transport.send(payload);

    if (result && typeof result.then === 'function') {
      result.catch((err) => {
        const message = err && err.message ? err.message : String(err);

        if (message.includes('No connection established for request ID')) {
          console.warn(
            '[mcp-http] ' +
              label +
              ' skipped: closed request connection: ' +
              message,
          );
          return;
        }

        console.error('[mcp-http] ' + label + ' rejected', err);
      });
    }

    return result;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);

    if (message.includes('No connection established for request ID')) {
      console.warn(
        '[mcp-http] ' +
          label +
          ' skipped: closed request connection: ' +
          message,
      );
      return undefined;
    }

    console.error('[mcp-http] ' + label + ' threw', err);
    return undefined;
  }
}

const DEFAULT_PORT = 8787;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_IDLE_SESSION_COUNT = 16;
const DEFAULT_MAX_TOTAL_SESSION_COUNT = 32;
const DEFAULT_SESSION_REAPER_INTERVAL_MS = 60 * 1000;
const DEFAULT_MAX_POST_BODY_BYTES = 4 * 1024 * 1024;

function boundedIntegerEnvironment(name, fallback, minimum, maximum) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/u.test(raw)) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

function readConfig(configPath) {
  try {
    const txt = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(txt);
  } catch {
    return {
      host: '127.0.0.1',
      port: DEFAULT_PORT,
    };
  }
}

function getSessionId(req) {
  const value = req.headers['mcp-session-id'];
  return Array.isArray(value) ? value[0] : value;
}

const LOOPBACK_ORIGIN_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
]);

function validateMcpOrigin(req) {
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) {
    return { allowed: true, origin: null, hostname: null, reason: 'origin_absent' };
  }
  if (Array.isArray(rawOrigin) || typeof rawOrigin !== 'string') {
    return { allowed: false, origin: null, hostname: null, reason: 'origin_not_single_value' };
  }

  const origin = rawOrigin.trim();
  if (!origin || origin === 'null') {
    return { allowed: false, origin: null, hostname: null, reason: 'origin_invalid' };
  }

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return { allowed: false, origin: null, hostname: null, reason: 'origin_malformed' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const protocolAllowed = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  const shapeAllowed = (
    !parsed.username
    && !parsed.password
    && parsed.pathname === '/'
    && parsed.search === ''
    && parsed.hash === ''
  );
  if (!protocolAllowed || !shapeAllowed || !LOOPBACK_ORIGIN_HOSTNAMES.has(hostname)) {
    return {
      allowed: false,
      origin: null,
      hostname: LOOPBACK_ORIGIN_HOSTNAMES.has(hostname) ? hostname : null,
      reason: 'origin_not_allowed',
    };
  }

  return {
    allowed: true,
    origin: parsed.origin,
    hostname,
    reason: 'origin_allowed',
  };
}

function writeOriginRejected(res) {
  res.writeHead(403, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  });
  res.end('Forbidden: invalid Origin');
}

function writeJsonRpcError(res, statusCode, code, message) {
  if (res.headersSent) {
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }

  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
  });

  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      error: {
        code,
        message,
      },
      id: null,
    }),
  );
}

function readPostBody(req, maxBytes) {
  return new Promise((resolve) => {
    let body = '';
    let receivedBytes = 0;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const declaredLength = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
    if (Number.isSafeInteger(declaredLength) && declaredLength > maxBytes) {
      req.resume();
      finish({ status: 'too_large', received_bytes: 0, declared_bytes: declaredLength });
      return;
    }

    const onData = (chunk) => {
      receivedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      if (receivedBytes > maxBytes) {
        req.off('data', onData);
        req.resume();
        finish({ status: 'too_large', received_bytes: receivedBytes, declared_bytes: declaredLength || null });
        return;
      }
      body += chunk.toString('utf8');
    };
    req.on('data', onData);

    req.on('end', () => {
      if (settled) return;
      try {
        finish({ status: 'ok', value: JSON.parse(body), received_bytes: receivedBytes });
      } catch {
        finish({ status: 'invalid', received_bytes: receivedBytes });
      }
    });
    req.once('aborted', () => finish({ status: 'aborted', received_bytes: receivedBytes }));
    req.once('error', (error) => finish({ status: 'error', received_bytes: receivedBytes, error }));
  });
}

const configPath = process.argv.includes('--config')
  ? process.argv[process.argv.indexOf('--config') + 1]
  : path.join(projectRoot, 'config/mcp-http.example.json');
const portArgumentIndex = process.argv.indexOf('--port');
const portOverride = portArgumentIndex >= 0
  ? Number.parseInt(process.argv[portArgumentIndex + 1], 10)
  : null;
if (portArgumentIndex >= 0 && (!Number.isInteger(portOverride) || portOverride < 1 || portOverride > 65535)) {
  throw new Error('--port must be an integer between 1 and 65535.');
}

const config = {
  ...readConfig(configPath),
  ...(portOverride === null ? {} : { port: portOverride }),
};
// Resolve from this deployment, never the caller's working directory.
// Validate the profile even when both settings have explicit overrides.
Object.assign(process.env, readSessionMemoryProfile(
  path.join(projectRoot, 'config/mcp-session-memory-profile.json'),
  process.env,
));
const maxPostBodyBytes = boundedIntegerEnvironment(
  'MCP_HTTP_MAX_POST_BODY_BYTES',
  DEFAULT_MAX_POST_BODY_BYTES,
  1_024,
  64 * 1024 * 1024,
);
const diagnostics = createMcpRuntimeDiagnostics();
const sessions = new Map();
const bridgeEntries = new Set();
const sessionIdleTimeoutMs = boundedIntegerEnvironment(
  'MCP_HTTP_SESSION_IDLE_TIMEOUT_MS',
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  100,
  24 * 60 * 60 * 1000,
);
const maxIdleSessionCount = boundedIntegerEnvironment(
  'MCP_HTTP_MAX_IDLE_SESSION_COUNT',
  DEFAULT_MAX_IDLE_SESSION_COUNT,
  1,
  10_000,
);
const maxTotalSessionCount = boundedIntegerEnvironment(
  'MCP_HTTP_MAX_TOTAL_SESSION_COUNT',
  DEFAULT_MAX_TOTAL_SESSION_COUNT,
  1,
  10_000,
);
const sessionReaperIntervalMs = boundedIntegerEnvironment(
  'MCP_HTTP_SESSION_REAPER_INTERVAL_MS',
  Math.min(DEFAULT_SESSION_REAPER_INTERVAL_MS, Math.max(100, Math.floor(sessionIdleTimeoutMs / 4))),
  50,
  60 * 60 * 1000,
);
let sessionReaperRunning = false;

function touchBridgeSession(entry) {
  if (!entry || entry.closed) return;
  entry.last_activity_at = Date.now();
}

function beginBridgeRequest(entry) {
  if (!entry || entry.closed) return false;
  entry.active_request_count += 1;
  touchBridgeSession(entry);
  return true;
}

function endBridgeRequest(entry) {
  if (!entry) return;
  entry.active_request_count = Math.max(0, entry.active_request_count - 1);
  touchBridgeSession(entry);
  enforceIdleSessionCap();
}

function isBridgeSessionIdle(entry) {
  return Boolean(
    entry
    && !entry.closed
    && !entry.expiring
    && entry.active_request_count === 0
    && entry.session.pendingCallCount() === 0
  );
}

function expireBridgeSession(entry, reason) {
  if (!isBridgeSessionIdle(entry)) return false;
  entry.expiring = true;
  const sessionId = entry.transport.sessionId ?? null;
  const childPid = entry.session.getStatus().child_pid;
  closeBridgeSession(entry, reason);
  try {
    const closeResult = entry.transport.close();
    if (closeResult && typeof closeResult.then === 'function') {
      closeResult.catch((error) => {
        console.error(
          `[mcp-http] transport close after session eviction failed id=${sessionId ?? 'uninitialized'} reason=${reason}`,
          error,
        );
      });
    }
  } catch (error) {
    console.error(
      `[mcp-http] transport close after session eviction failed id=${sessionId ?? 'uninitialized'} reason=${reason}`,
      error,
    );
  }
  console.error(
    `[mcp-http] session evicted id=${sessionId ?? 'uninitialized'} reason=${reason} child_pid=${childPid ?? 'unknown'}`,
  );
  return true;
}

function sortedIdleBridgeEntries() {
  return [...bridgeEntries]
    .filter((entry) => isBridgeSessionIdle(entry))
    .sort((left, right) => left.last_activity_at - right.last_activity_at);
}

function enforceIdleSessionCap() {
  const idleEntries = sortedIdleBridgeEntries();
  const excess = idleEntries.length - maxIdleSessionCount;
  for (let index = 0; index < excess; index += 1) {
    expireBridgeSession(idleEntries[index], 'max_idle_session_count');
  }
}

function ensureBridgeSessionCapacity() {
  enforceIdleSessionCap();
  while (bridgeEntries.size >= maxTotalSessionCount) {
    const oldestIdle = sortedIdleBridgeEntries()[0];
    if (!oldestIdle || !expireBridgeSession(oldestIdle, 'max_total_session_count')) {
      return false;
    }
  }
  return true;
}

function reapIdleSessions() {
  if (sessionReaperRunning) return;
  sessionReaperRunning = true;
  try {
    const now = Date.now();
    for (const entry of [...bridgeEntries]) {
      if (!isBridgeSessionIdle(entry)) continue;
      if (now - entry.last_activity_at < sessionIdleTimeoutMs) continue;
      expireBridgeSession(entry, 'idle_timeout');
    }
    enforceIdleSessionCap();
  } finally {
    sessionReaperRunning = false;
  }
}

const sessionReaper = setInterval(reapIdleSessions, sessionReaperIntervalMs);
sessionReaper.unref?.();
// The long-lived HTTP parent owns the world-simulation prepared-turn broker
// and the bounded developer reload/integration control routes.
// Legacy raw-story payloads no longer cross MCP child boundaries.
// Keep the unconfigured HTTP parent lightweight. Only an explicit private
// retrieval configuration loads the World cognition execution graph.
const privateRetrievalConfigured = Boolean(process.env.WRITER_PRIVATE_RETRIEVAL_ENDPOINT?.trim()
  || process.env.WRITER_PRIVATE_RETRIEVAL_MODEL?.trim());
const privateRetrievalHost = privateRetrievalConfigured
  ? (await import('./world-simulation-private-retrieval-host-service.mjs')).createConfiguredPrivateWorldRetrievalHost()
  : {};
const preparedTurnBroker = createEphemeralWorldSimulationPreparedTurnBroker({
  ...privateRetrievalHost,
  ownership: 'mcp_http_parent',
  storage_scope: 'mcp_http_parent_process_ephemeral_memory',
});
const workspaceChangeClock = createWorkspaceChangeClock();
const workspaceChangeClockProvider = createWorkspaceChangeClockProvider({
  change_clock: workspaceChangeClock,
});
const workspaceSnapshotAuthority = createWorkspaceSnapshotAuthority({
  change_clock: workspaceChangeClock,
});

const activeToolProfileName = process.env.MCP_TOOL_PROFILE?.trim() || 'chatgpt_public';
// Reuse the existing engineering profile boundary; public hosts never spawn a privileged worker.
const piDurableWorker=createPiDurableWorkerSupervisor({enabled:isDeveloperReloadAllowed()});
const integrationControl = createParentIntegrationControl({ profile: activeToolProfileName });
const DEV_MCP_RELOAD_TOOL_NAME = 'dev_mcp_reload';
const REMOVE_ISOLATED_TOOL_NAME = 'dev_workspace_remove_isolated';
const ISOLATED_WORKSPACE_ID_PATTERN = /^dev_workspace_[a-f0-9]{24}$/u;
const devMcpReloadToolDefinition = Object.freeze({
  name: DEV_MCP_RELOAD_TOOL_NAME,
  description: '[low-risk-write] Reload only the current ChatGPT MCP stdio child inside the long-lived HTTP parent. The HTTP listener, Cloudflare tunnel, and parent-owned world prepared-turn broker remain running; child-local ephemeral session state is intentionally reset. Reload is rejected while another child tool call is active.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
  annotations: Object.freeze({ readOnlyHint: false }),
  _meta: Object.freeze({
    'armed-academy/permission': Object.freeze({
      risk_level: 'low-risk-write',
      permission_level: 'write_low_risk',
      read_or_write: 'write',
      requires_user_confirmation: false,
      log_required: true,
      can_modify_canon: false,
      can_modify_active_engine: false,
      can_modify_story_graph: false,
      can_modify_memory: false,
      allowed_sources: Object.freeze([
        'mcp_http_current_session',
        'mcp_client_reload_request',
      ]),
    }),
  }),
});

function isDeveloperReloadAllowed() {
  return activeToolProfileName === 'chatgpt_developer';
}

function decorateParentOwnedTools(message, reply) {
  if (
    message?.method !== 'tools/list' ||
    !isDeveloperReloadAllowed() ||
    !Array.isArray(reply?.result?.tools)
  ) {
    return reply;
  }

  if (reply.result.tools.some((tool) => tool?.name === DEV_MCP_RELOAD_TOOL_NAME)) {
    return reply;
  }

  return {
    ...reply,
    result: {
      ...reply.result,
      tools: [
        ...reply.result.tools,
        devMcpReloadToolDefinition,
      ],
    },
  };
}

function reloadToolResult(id, payload, isError = false) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [
        {
          type: 'text',
          text: JSON.stringify(payload),
        },
      ],
      ...(isError ? { isError: true } : {}),
    },
  };
}

async function handleDevMcpReload(entry, message, emit = (payload, label) => safeTransportSend(entry.transport, payload, label)) {
  const id = message?.id;
  if (id === undefined) return;

  if (!isDeveloperReloadAllowed()) {
    emit(
      {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: `Tool not allowed by MCP tool profile ${activeToolProfileName}: ${DEV_MCP_RELOAD_TOOL_NAME}`,
        },
      },
      'transport.send(dev_mcp_reload-profile-error)',
    );
    return;
  }

  const args = message?.params?.arguments ?? {};
  if (
    args === null ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).length > 0
  ) {
    emit(
      {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: 'dev_mcp_reload does not accept arguments.',
        },
      },
      'transport.send(dev_mcp_reload-argument-error)',
    );
    return;
  }

  const before = entry.session.getStatus();
  if (before.pending_calls > 0) {
    emit(
      reloadToolResult(id, {
        ok: false,
        reloaded: false,
        reason: 'active_child_tool_calls',
        pending_calls: before.pending_calls,
        child_pid: before.child_pid,
      }, true),
      'transport.send(dev_mcp_reload-busy)',
    );
    return;
  }

  try {
    console.error(
      `[mcp-http] dev_mcp_reload requested profile=${activeToolProfileName} parent_pid=${process.pid} child_pid=${before.child_pid}`,
    );
    // Capture the fixed integration service while bootstrap is still installed.
    // Child replacement and subsequent bootstrap cleanup cannot revoke this route.
    await integrationControl.prepare();
    const reloaded = await entry.session.restart();
    const after = entry.session.getStatus();
    console.error(
      `[mcp-http] dev_mcp_reload completed profile=${activeToolProfileName} parent_pid=${process.pid} previous_child_pid=${reloaded.previous_child_pid} child_pid=${reloaded.child_pid} generation=${reloaded.generation}`,
    );
    emit(
      reloadToolResult(id, {
        ok: true,
        reloaded: true,
        profile: activeToolProfileName,
        http_parent_pid: process.pid,
        previous_child_pid: reloaded.previous_child_pid,
        child_pid: reloaded.child_pid,
        generation: reloaded.generation,
        pending_calls: after.pending_calls,
        http_parent_preserved: true,
        tunnel_preserved: true,
        prepared_turn_broker_preserved: true,
        workspace_snapshot_authority_preserved: true,
        workspace_snapshot_authority_watch_state: workspaceSnapshotAuthority.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).watch_state,
        workspace_change_clock_provider_ready: workspaceChangeClock.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).provider_ready,
        workspace_change_clock_fresh_instance: workspaceChangeClock.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).fresh_instance,
        workspace_change_clock_change_epoch: workspaceChangeClock.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).change_epoch,
        workspace_change_clock_backend: workspaceChangeClockProvider.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).backend,
        workspace_change_clock_helper_ready: workspaceChangeClockProvider.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).helper_ready,
        workspace_change_clock_watch_root_count: workspaceChangeClockProvider.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).watch_root_count,
        workspace_change_clock_fence_count: workspaceChangeClockProvider.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).fence_count,
        workspace_change_clock_overflow_count: workspaceChangeClockProvider.status({
          workspace_id: 'dev_workspace_shared_repository_v1',
        }).overflow_count,
        child_ephemeral_state_reset: true,
      }),
      'transport.send(dev_mcp_reload-success)',
    );
  } catch (error) {
    console.error(
      `[mcp-http] dev_mcp_reload failed profile=${activeToolProfileName} parent_pid=${process.pid} child_pid=${before.child_pid} error=${error?.message ?? String(error)}`,
    );
    emit(
      reloadToolResult(id, {
        ok: false,
        reloaded: false,
        reason: 'reload_failed',
        error: error?.message ?? String(error),
      }, true),
      'transport.send(dev_mcp_reload-failure)',
    );
  }
}

function closeBridgeSession(entry, reason = 'transport_closed') {
  if (!entry || entry.closed) {
    return;
  }

  entry.closed = true;
  entry.close_reason = reason;

  const sessionId = entry.transport.sessionId;
  const childPid = entry.session.getStatus().child_pid;

  if (sessionId && sessions.get(sessionId) === entry) {
    sessions.delete(sessionId);
  }
  bridgeEntries.delete(entry);

  try {
    entry.session.close();
  } catch (error) {
    console.error(
      '[mcp-http] failed to close stdio child',
      error,
    );
  }

  console.error(
    `[mcp-http] session lifecycle closed id=${sessionId ?? 'uninitialized'} reason=${reason} child_pid=${childPid ?? 'unknown'} remaining_sessions=${sessions.size}`,
  );
}

function decorateReconciliationMetadata(reply) {
  if (!Array.isArray(reply?.result?.tools)) return reply;
  return { ...reply, result: { ...reply.result, tools: reply.result.tools.map((tool) =>
    tool.annotations?.readOnlyHint !== false || tool._meta?.['trpg/execution_domain'] === 'TRPG_GM_CONFIDENTIAL' ? tool : { ...tool, _meta: { ...tool._meta,
      'armed-academy/reconciliation': {
        key_location: 'params._meta.reconciliation_key',
        lookup_tool: 'dev_workspace_get_operation', automatic_replay_allowed: false,
      },
    } }) } };
}

async function handleReconciledParentCall(entry, message) {
  const id = message.id;
  if (id === undefined) return;
  try {
    // Bootstrap-only parents may not have the development runtime installed yet.
    // A keyed call requires it and fails closed before any effect if it is unavailable.
    const { executeReconciledMcpMutation } = await import('./mcp-development-journal-tools.mjs');
    const { normalizeMcpReconciliationKey, fingerprintMcpMutationRequest } = await import('./mcp-operation-reconciliation-context.mjs');
    const name = message.params.name;
    const key = normalizeMcpReconciliationKey(message.params._meta.reconciliation_key, { optional: false });
    const args = message.params.arguments ?? {};
    if (!isDeveloperReloadAllowed()) throw new Error('Parent mutation is unavailable in this MCP profile.');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object.');
    if (name === DEV_MCP_RELOAD_TOOL_NAME && Object.keys(args).length) throw new Error('dev_mcp_reload does not accept arguments.');
    if (name === INTEGRATE_TOOL_NAME && (Object.keys(args).some((field) => !['integration_candidate_id', 'expected_revision'].includes(field))
      || !/^dev_integration_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(args.integration_candidate_id)
      || !Number.isSafeInteger(args.expected_revision) || args.expected_revision < 1)) {
      throw new Error('Invalid integration identity or revision.');
    }
    if (name === INTEGRATE_TOOL_NAME) await integrationControl.guard(message.params);
    const outcome = await executeReconciledMcpMutation({
      reconciliation_key: key, request_fingerprint_sha256: fingerprintMcpMutationRequest(name, args), tool_name: name,
    }, async () => {
      if (name === DEV_MCP_RELOAD_TOOL_NAME) {
        let reply;
        await handleDevMcpReload(entry, message, (value) => { reply = value; });
        if (!reply?.result) throw new Error(reply?.error?.message ?? 'Reload did not produce a result.');
        return reply.result;
      }
      workspaceSnapshotAuthority.invalidate({ workspace_id: 'dev_workspace_shared_repository_v1', reason: 'parent_owned_integration_requested' });
      const reply = await integrationControl.call(message);
      if (!reply?.result) throw new Error(reply?.error?.message ?? 'Integration did not produce a result.');
      if (!reply.result.isError) {
        const payload = JSON.parse(reply.result.content?.[0]?.text ?? '{}');
        if (payload.state !== 'integrated') return { ...reply.result, isError: true };
      }
      return reply.result;
    });
    const result = outcome.reconciled
      ? { content: [{ type: 'text', text: JSON.stringify({ reconciled: true, ...outcome.operation }) }],
        isError: outcome.operation.reconciliation_state !== 'completed' }
      : { ...outcome.value, _meta: { ...outcome.value?._meta, reconciliation_key: key, operation_id: outcome.operation.operation_id } };
    safeTransportSend(entry.transport, { jsonrpc: '2.0', id, result }, 'transport.send(parent-reconciliation)');
  } catch (error) {
    safeTransportSend(entry.transport, { jsonrpc: '2.0', id, error: {
      code: -32602, message: error.message, data: { code: error.code ?? 'RECONCILIATION_FAILED' },
    } }, 'transport.send(parent-reconciliation-error)');
  }
}

function bindBridge(entry) {
  const { transport, session } = entry;

  transport.onmessage = (message) => {
    try {
      // GM restriction is monotonic and only removes authority. It must precede
      // parent-owned shortcuts, which do not pass through child authorization.
      const requestedTool = message?.method === 'tools/call' && typeof message.params?.name === 'string' ? message.params.name : null;
      if (message?.params?._meta?.workbench_purpose === 'GM' || requestedTool?.startsWith('trpg.gm.')) entry.gmOnly = true;
      if (entry.gmOnly && message?.method === 'tools/call' && !requestedTool?.startsWith('trpg.gm.')) {
        if (message.id !== undefined) safeTransportSend(transport, {
          jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'GM_CONNECTION_TOOL_DENIED' },
        }, 'transport.send(gm-parent-denied)');
        return;
      }
      if (message?.method === 'tools/call'
        && [DEV_MCP_RELOAD_TOOL_NAME, INTEGRATE_TOOL_NAME].includes(message.params?.name)
        && message.params?._meta?.reconciliation_key != null) {
        void handleReconciledParentCall(entry, message);
        return;
      }
      if (
        message?.method === 'tools/call' &&
        message?.params?.name === DEV_MCP_RELOAD_TOOL_NAME
      ) {
        void handleDevMcpReload(entry, message);
        return;
      }

      if (message?.method === 'tools/call' && message?.params?.name === REMOVE_ISOLATED_TOOL_NAME) {
        const workspaceId = message?.params?.arguments?.workspace_id;
        if (typeof workspaceId === 'string' && ISOLATED_WORKSPACE_ID_PATTERN.test(workspaceId)) {
          workspaceSnapshotAuthority.invalidate({
            workspace_id: workspaceId,
            reason: 'parent_owned_workspace_remove_requested',
          });
          void workspaceChangeClockProvider.release({ workspace_id: workspaceId }).then(() => {
            session.call(message, (err, reply) => {
              if (err) {
                safeTransportSend(
                  transport,
                  {
                    jsonrpc: '2.0',
                    id: message.id,
                    error: { code: -32000, message: String(err) },
                  },
                  'transport.send(dev_workspace_remove_isolated-error)',
                );
                return;
              }
              safeTransportSend(transport, reply, 'transport.send(dev_workspace_remove_isolated)');
            });
          }).catch((error) => {
            safeTransportSend(
              transport,
              {
                jsonrpc: '2.0',
                id: message.id,
                error: {
                  code: -32000,
                  message: `Workspace watcher release failed before removal: ${error?.message ?? String(error)}`,
                },
              },
              'transport.send(dev_workspace_remove_isolated-release-error)',
            );
          });
          return;
        }
      }

      if (message?.method === 'tools/call' && message?.params?.name === INTEGRATE_TOOL_NAME) {
        workspaceSnapshotAuthority.invalidate({
          workspace_id: 'dev_workspace_shared_repository_v1',
          reason: 'parent_owned_integration_requested',
        });
        void integrationControl.call(message).then((reply) => {
          if (reply) safeTransportSend(transport, reply, 'transport.send(dev_workspace_integrate)');
        });
        return;
      }

      if (message.id === undefined) {
        session.send(message);
        return;
      }

      session.call(message, (err, reply) => {
        if (err) {
          console.error(
            '[mcp-http] stdio call error',
            err,
          );

          safeTransportSend(
            transport,
            {
              jsonrpc: '2.0',
              id: message.id,
              error: {
                code: -32000,
                message: String(err),
                data: { code: err.code ?? 'CHILD_CALL_FAILED', ...err.details },
              },
            },
            'transport.send(error)',
          );

          return;
        }

        if (message.method === 'tools/list') {
          // Preserve the child's exact GM projection, including an empty list.
          // Do not load or append engineering controls to a game connection.
          if (entry.gmOnly) {
            safeTransportSend(transport, reply, 'transport.send(gm-tools/list)');
            return;
          }
          void integrationControl.prepare().then(() => {
            safeTransportSend(transport, decorateReconciliationMetadata(integrationControl.decorate(decorateParentOwnedTools(message, reply))), 'transport.send(tools/list)');
          }).catch((error) => {
            safeTransportSend(transport, { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message } }, 'transport.send(integration-control-error)');
          });
          return;
        }
        safeTransportSend(transport, reply, 'transport.send(reply)');
      });
    } catch (error) {
      console.error(
        '[mcp-http] bridge relay threw',
        error,
      );

      if (message.id !== undefined) {
        safeTransportSend(
          transport,
          {
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32000,
              message: String(error),
            },
          },
          'transport.send(relay-error)',
        );
      }
    }
  };

  transport.onerror = (error) => {
    console.error(
      '[mcp-http] transport error',
      error,
    );
  };

  transport.onclose = () => {
    closeBridgeSession(entry);
  };
}

const readonlyRetryBudget = createReadonlyRetryBudget();
const projectHostChildSpawner = (await import('./mcp-http-stdio-adapter.mjs')).takeNexaProjectChildSpawnerForHttp();
if(projectHostChildSpawner&&!isDeveloperReloadAllowed())throw new Error('PROJECT_STARTUP_BINDING_UNVERIFIED');

function createBridgeSession() {
  const session = createStdioSession({
    ...(projectHostChildSpawner?{spawnProcess:projectHostChildSpawner}:{}),
    readonlyRetryBudget,
    preparedTurnBroker,
    workspaceSnapshotAuthority,
    workspaceChangeClockProvider,
    piInspection: isDeveloperReloadAllowed() ? piDurableWorker.inspect : undefined,
    onIncident: (incident) => diagnostics.captureIncident(
      incident?.type ?? 'stdio_incident',
      incident?.details ?? incident ?? {},
      incident?.error,
    ),
  });
  let entry;

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),

    onsessioninitialized: (sessionId) => {
      sessions.set(sessionId, entry);
      touchBridgeSession(entry);

      console.error(
        '[mcp-http] session initialized id=' +
          sessionId +
          ' child_pid=' +
          (entry.session.getStatus().child_pid ?? 'unknown') +
          ' sessions=' +
          sessions.size,
      );
      enforceIdleSessionCap();
    },

    onsessionclosed: (sessionId) => {
      console.error(
        '[mcp-http] session closed id=' +
          sessionId,
      );

      const current = sessions.get(sessionId);

      if (current) {
        closeBridgeSession(current);
      }
    },
  });

  entry = {
    transport,
    session,
    closed: false,
    expiring: false,
    close_reason: null,
    active_request_count: 0,
    last_activity_at: Date.now(),
  };
  bridgeEntries.add(entry);

  bindBridge(entry);

  return entry;
}

function sessionReadiness(entry) {
  if (!entry || entry.closed) {
    return {
      ready: false,
      code: 'SESSION_NOT_FOUND',
      reason: 'session_not_found',
      child: null,
    };
  }

  const child = entry.session.getStatus();
  const runtime = child.runtime_readiness ?? { state: 'idle' };
  let code = null;
  let reason = null;

  if (!child.child_alive) {
    code = 'CHILD_DEAD';
    reason = 'child_not_alive';
  } else if (child.recovering) {
    code = 'CHILD_RECOVERING';
    reason = 'child_recovery_in_progress';
  } else if (child.recovery_blocked_reason) {
    code = runtime.state === 'failed' ? 'RUNTIME_NOT_READY' : 'CHILD_RECOVERY_BLOCKED';
    reason = child.recovery_blocked_reason;
  } else if (!runtime.components && runtime.state !== 'ready') {
    code = 'RUNTIME_NOT_READY';
    reason = runtime.state === 'failed'
      ? 'runtime_recovery_failed'
      : `runtime_recovery_${runtime.state ?? 'unknown'}`;
  }

  return {
    ready: code === null,
    code,
    reason,
    child,
  };
}

function readinessAggregate() {
  const entries = [...bridgeEntries].filter((entry) => !entry.closed);
  const snapshots = entries.map((entry) => sessionReadiness(entry));
  return {
    session_count: entries.length,
    ready_session_count: snapshots.filter((snapshot) => snapshot.ready).length,
    recovering_session_count: snapshots.filter((snapshot) => snapshot.code === 'CHILD_RECOVERING').length,
    failed_session_count: snapshots.filter((snapshot) => (
      snapshot.code === 'CHILD_DEAD'
      || snapshot.code === 'CHILD_RECOVERY_BLOCKED'
      || snapshot.reason === 'runtime_recovery_failed'
    )).length,
  };
}

function writeHealthJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

const instanceIdentity = { pi_execution_protocol: 'writer-workbench/pi-production/v1', ...getMcpIdentity(), pid: process.pid, instanceId: randomUUID(),
  startedAt: new Date().toISOString(), profile: process.env.MCP_TOOL_PROFILE ?? 'chatgpt_public' };
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    writeHealthJson(res, 200, {...instanceIdentity,pi_durable_worker:piDurableWorker.getStatus()});
    return;
  }
  if (req.method === 'GET' && req.url === '/live') {
    writeHealthJson(res, 200, {
      ...instanceIdentity,
      live: true,
      component: 'http_parent',
      uptime_ms: Math.round(process.uptime() * 1000),
      ...readinessAggregate(),
    });
    return;
  }
  if (req.method === 'GET' && req.url === '/ready') {
    const readinessSessionId = getSessionId(req);
    if (!readinessSessionId) {
      writeHealthJson(res, 503, {
        ...instanceIdentity,
        ready: false,
        code: 'SESSION_REQUIRED',
        reason: 'Mcp-Session-Id is required for session-scoped readiness.',
        ...readinessAggregate(),
      });
      return;
    }
    const entry = sessions.get(readinessSessionId);
    if (!entry) {
      writeHealthJson(res, 404, {
        ...instanceIdentity,
        ready: false,
        code: 'SESSION_NOT_FOUND',
        session_id: readinessSessionId,
      });
      return;
    }
    const readiness = sessionReadiness(entry);
    writeHealthJson(res, readiness.ready ? 200 : 503, {
      ...instanceIdentity,
      ...readiness,
      session_id: readinessSessionId,
      http_request_traces: httpRequestTraces.snapshot(),
    });
    return;
  }
  if (req.url !== '/mcp') {
    res.statusCode = 404;
    res.end('Not found');
    return;
  }

  const originValidation = validateMcpOrigin(req);
  if (!originValidation.allowed) {
    diagnostics.captureIncident('http_origin_rejected', {
      method: req.method ?? null,
      reason: originValidation.reason,
      origin_hostname: originValidation.hostname,
    });
    writeOriginRejected(res);
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': originValidation.origin ?? 'http://127.0.0.1',
      'Access-Control-Allow-Methods':
        'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': [
        'Content-Type',
        'Authorization',
        'Accept',
        'Mcp-Session-Id',
        'MCP-Protocol-Version',
        'Last-Event-ID',
      ].join(','),
      'Access-Control-Expose-Headers':
        'Mcp-Session-Id',
    });

    res.end();
    return;
  }

  const sessionId = getSessionId(req);

  if (req.method === 'POST') {
    const correlation=traceId(),receivedAt=performance.now();
    res.setHeader('X-Mcp-Correlation-Id',correlation);
    res.once('finish',()=>publishTrace(correlation,'http.response_finish',performance.now()-receivedAt));
    let entry;
    let requestStarted = false;

    if (sessionId) {
      entry = sessions.get(sessionId);

      if (!entry) {
        writeJsonRpcError(
          res,
          404,
          -32001,
          'Session not found',
        );
        return;
      }
      requestStarted = beginBridgeRequest(entry);
    }

    const bodyResult = await readPostBody(req, maxPostBodyBytes);
    publishTrace(correlation,'http.body_read',performance.now()-receivedAt,bodyResult.status==='ok');
    if (bodyResult.status === 'too_large') {
      diagnostics.captureIncident('http_payload_too_large', {
        max_body_bytes: maxPostBodyBytes,
        received_bytes: bodyResult.received_bytes,
        declared_bytes: bodyResult.declared_bytes,
        session_present: Boolean(sessionId),
      });
      writeJsonRpcError(
        res,
        413,
        -32013,
        `Payload Too Large: maximum request body is ${maxPostBodyBytes} bytes.`,
      );
      if (requestStarted && entry) endBridgeRequest(entry);
      return;
    }
    const parsed = bodyResult.status === 'ok' ? (Array.isArray(bodyResult.value)
      ?bodyResult.value.map(message=>withTraceId(message,traceId())):withTraceId(bodyResult.value,correlation)) : undefined;

    if (!entry) {
      if (
        parsed !== undefined &&
        isInitializeRequest(parsed)
      ) {
        if (!ensureBridgeSessionCapacity()) {
          console.error(
            `[mcp-http] session initialization rejected reason=max_total_session_count total_sessions=${bridgeEntries.size} max_total_sessions=${maxTotalSessionCount}`,
          );
          writeJsonRpcError(
            res,
            503,
            -32002,
            'MCP session capacity reached; retry later.',
          );
          return;
        }
        entry = createBridgeSession();
        requestStarted = beginBridgeRequest(entry);
      } else {
        writeJsonRpcError(
          res,
          400,
          -32000,
          'Bad Request: No valid session ID provided',
        );
        return;
      }
    }

    attachBoundedSseKeepalive(res);
    try {
      await entry.transport.handleRequest(
        req,
        res,
        parsed,
      );
    } catch (error) {
      console.error(
        '[mcp-http] transport.handleRequest (POST) threw',
        error,
      );

      writeJsonRpcError(
        res,
        500,
        -32603,
        'Internal Server Error',
      );

      closeBridgeSession(entry, 'post_request_error');
    } finally {
      if (requestStarted) endBridgeRequest(entry);
    }

    return;
  }

  if (
    req.method === 'GET' ||
    req.method === 'DELETE'
  ) {
    if (!sessionId) {
      writeJsonRpcError(
        res,
        400,
        -32000,
        'Bad Request: Mcp-Session-Id header is required',
      );
      return;
    }

    const entry = sessions.get(sessionId);

    if (!entry) {
      writeJsonRpcError(
        res,
        404,
        -32001,
        'Session not found',
      );
      return;
    }

    // Streamable HTTP GET is a long-lived SSE receive channel. Treating the
    // lifetime of that socket as an active operation prevents an abandoned
    // session from ever becoming idle. GET/SSE also does not refresh session
    // liveness: client-to-server POST activity is what extends the idle TTL.
    if (req.method === 'GET') {
      attachBoundedSseKeepalive(res);
      try {
        await entry.transport.handleRequest(
          req,
          res,
        );
      } catch (error) {
        console.error(
          '[mcp-http] transport.handleRequest (GET) threw',
          error,
        );

        writeJsonRpcError(
          res,
          500,
          -32603,
          'Internal Server Error',
        );
      }
      return;
    }

    const requestStarted = beginBridgeRequest(entry);
    try {
      await entry.transport.handleRequest(
        req,
        res,
      );
    } catch (error) {
      console.error(
        '[mcp-http] transport.handleRequest (DELETE) threw',
        error,
      );

      writeJsonRpcError(
        res,
        500,
        -32603,
        'Internal Server Error',
      );
    } finally {
      if (requestStarted) endBridgeRequest(entry);
    }

    return;
  }

  res.writeHead(405, {
    Allow: 'GET,POST,DELETE,OPTIONS',
  });

  res.end('Method Not Allowed');
});

// Compatibility workaround for @modelcontextprotocol/sdk 1.29.0: an MCP
// session is keyed by Mcp-Session-Id and must outlive any one HTTP/1.1 TCP
// connection. The SDK can currently treat Node's default 5s idle keep-alive
// socket close as a transport/session close, so keep the parent-side socket
// alive until the upstream transport lifecycle no longer couples the two.
server.keepAliveTimeout = 0;

// A socket that has never sent a complete request is neither an active MCP
// transport nor an HTTP keep-alive connection. Node's idle reaper may not
// close it, so retire only these pre-request sockets explicitly on shutdown.
const preRequestSockets = new Set();
let shuttingDown = false;
server.on('connection', (socket) => {
  if (shuttingDown) {
    socket.destroy();
    return;
  }
  preRequestSockets.add(socket);
  socket.once('close', () => preRequestSockets.delete(socket));
});
server.prependListener('request', (request, response) => {
  preRequestSockets.delete(request.socket);
  response.once('finish', () => {
    if (shuttingDown) setImmediate(() => server.closeIdleConnections?.());
  });
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(
    '[mcp-http] received ' +
      signal +
      '; closing sessions',
  );
  clearInterval(sessionReaper);
  piDurableWorker.drain();
  workspaceChangeClockProvider.close();

  const entries = [...bridgeEntries];

  for (const entry of entries) {
    try {
      await entry.transport.close();
    } catch (error) {
      console.error(
        '[mcp-http] transport close failed',
        error,
      );
    } finally {
      closeBridgeSession(entry, 'http_parent_shutdown');
    }
  }

  server.close(() => {
    process.exit(0);
  });
  // keepAliveTimeout=0 is intentionally retained for MCP session compatibility,
  // so explicitly reap idle HTTP/1.1 sockets once the listener has stopped
  // accepting new connections. Active requests/SSE streams are left alone and
  // finish through their normal transport/session shutdown path.
  server.closeIdleConnections?.();
  for (const socket of preRequestSockets) socket.destroy();
}

process.once('SIGINT', () => {
  void shutdown('SIGINT');
});

process.once('SIGTERM', () => {
  void shutdown('SIGTERM');
});

server.listen(
  config.port ?? DEFAULT_PORT,
  config.host ?? '127.0.0.1',
  () => {
    const host =
      config.host ?? '127.0.0.1';

    const port =
      config.port ?? DEFAULT_PORT;

    console.error(
      'MCP Streamable HTTP Server listening on http://' +
        host +
        ':' +
        port +
        '/mcp',
    );
    console.error(
      `[mcp-http] session lifecycle idle_timeout_ms=${sessionIdleTimeoutMs} max_idle_sessions=${maxIdleSessionCount} max_total_sessions=${maxTotalSessionCount} reaper_interval_ms=${sessionReaperIntervalMs}`,
    );
  },
);
