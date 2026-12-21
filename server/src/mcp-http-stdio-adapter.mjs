import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { once } from 'events';
import { attachWorldSimulationPreparedTurnBrokerIpc } from './world-simulation-prepared-turn-broker-ipc.mjs';
import { attachWorkspaceSnapshotAuthorityIpc } from './mcp-workspace-snapshot-authority-ipc.mjs';
import { attachPiInspector } from './pi-durable-worker-protocol.mjs';
import { createMcpRuntimeDiagnostics } from './mcp-runtime-diagnostics.mjs';
import {performance} from 'node:perf_hooks';
import {REQUEST_TRACE_PROTOCOL,REQUEST_TRACE_META_KEY,createTraceBuffer,publishTrace,requestTraceChannel,sanitizeTrace,traceId,withTraceId} from './mcp-request-tracing.mjs';
import { terminateProcessTree } from './process-control.mjs';
import path from 'node:path';
import { projectRoot, releaseRoot } from './project-paths.mjs';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Trusted local composition only. The HTTP request never selects a preload,
// executable, digest, or launch function. Keep all existing child IPC options.
function projectStartupDenied() {
  throw Object.assign(new Error('PROJECT_STARTUP_BINDING_UNVERIFIED'), {code:'PROJECT_STARTUP_BINDING_UNVERIFIED'});
}
const equalStartupPath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
export function createNexaProjectChildSpawner({modulePath,expectedSha256,spawnProcess=spawn}={}) {
  if(typeof modulePath!=='string'||!path.isAbsolute(modulePath)||path.resolve(modulePath)!==modulePath
    ||path.extname(modulePath)!=='.mjs'||typeof expectedSha256!=='string'||!/^[a-f0-9]{64}$/u.test(expectedSha256)
    ||typeof spawnProcess!=='function')projectStartupDenied();
  function verify() {
    try {
      const before=lstatSync(modulePath);
      if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size<1||before.size>256*1024
        ||!equalStartupPath(realpathSync.native(modulePath),modulePath))projectStartupDenied();
      const bytes=readFileSync(modulePath),after=lstatSync(modulePath);
      if(!after.isFile()||after.isSymbolicLink()||after.nlink!==1||before.dev!==after.dev||before.ino!==after.ino
        ||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs
        ||bytes.length!==before.size||!equalStartupPath(realpathSync.native(modulePath),modulePath)
        ||createHash('sha256').update(bytes).digest('hex')!==expectedSha256)projectStartupDenied();
    }catch{projectStartupDenied();}
  }
  verify();
  const preload=pathToFileURL(modulePath).href;
  return Object.freeze((exe,args,options)=>{
    if(exe!==process.execPath||!Array.isArray(args)||typeof args[0]!=='string'
      ||path.basename(args[0])!=='mcp-server.mjs'||args.includes('--trusted-local-owner'))projectStartupDenied();
    verify();
    return spawnProcess(exe,['--import',preload,...args],options);
  });
}

// A protected operator supplies the pin before importing the HTTP server.
// Production has exactly one release-relative preload; no ambient discovery.
let httpProjectChildSpawner=null,httpProjectChildSpawnerTaken=false;
export function installNexaProjectChildSpawnerForHttp({expectedSha256}={}) {
  if(httpProjectChildSpawnerTaken||httpProjectChildSpawner!==null||process.platform!=='win32'
    ||process.env.MCP_TOOL_PROFILE!=='chatgpt_developer'
    ||process.env.NEXA_MANAGED_PROJECT_ROOT===undefined)projectStartupDenied();
  const pf=process.env.ProgramW6432??process.env.ProgramFiles;
  if(typeof pf!=='string'||!path.isAbsolute(pf))projectStartupDenied();
  const releases=path.join(pf,'NexaRuntimeV3','releases');
  const rel=path.relative(releases,releaseRoot);
  if(!/^[a-f0-9]{40}$/u.test(rel)||!equalStartupPath(realpathSync.native(releaseRoot),releaseRoot)
    ||!equalStartupPath(realpathSync.native(releases),releases))projectStartupDenied();
  httpProjectChildSpawner=createNexaProjectChildSpawner({
    modulePath:path.join(releaseRoot,'server','src','nexa-project-host-startup.mjs'),expectedSha256
  });
}
export function takeNexaProjectChildSpawnerForHttp() {
  if(httpProjectChildSpawnerTaken)projectStartupDenied();
  httpProjectChildSpawnerTaken=true;
  const startup=httpProjectChildSpawner;
  httpProjectChildSpawner=null;
  return startup;
}

// Minimal stdio proxy: spawn a per-connection child process running mcp-server.mjs
// and provide helpers to forward JSON-RPC messages via newline framing.

const DEFAULT_CHILD_CALL_TIMEOUT_MS = 120_000;
// Long-running tools own their shorter, capability-specific deadlines internally.
// Keep the outer transport ceiling above bounded verification suites so transport
// recovery cannot terminate a still-valid durable Pi/test operation.
const MAX_LONG_TOOL_CALL_TIMEOUT_MS = 8 * 60 * 60 * 1000;
const DEFAULT_LONG_TOOL_CALL_TIMEOUT_MS = MAX_LONG_TOOL_CALL_TIMEOUT_MS;
const DEFAULT_LONG_RUNNING_TOOL_NAMES = Object.freeze([
  'dev_run_tests',
  'dev_pi_execute_intent',
  'dev_workspace_validate_integration',
]);
const DEFAULT_RECOVERY_MAX_ATTEMPTS = 3;
const DEFAULT_RECOVERY_WINDOW_MS = 60_000;
const DEFAULT_RECOVERY_BASE_DELAY_MS = 100;
const DEFAULT_RECOVERY_MAX_DELAY_MS = 2_000;
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_HEADER_BYTES = 16 * 1024;
const RUNTIME_READINESS_PROTOCOL = 'writer-workbench/runtime-readiness/v1';
const HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii');

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) return fallback;
  return parsed;
}

function reliabilityError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function encodeMessage(message, framing = 'line') {
  const json = JSON.stringify(message);
  if (framing === 'header') {
    return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

// Shared by HTTP sessions; tokens bound total amplification, slots bound queued retries.
export function createReadonlyRetryBudget({ maxRetries = 16, maxConcurrent = 2,
  windowMs = 60_000, now = Date.now } = {}) {
  if (![maxRetries, maxConcurrent, windowMs].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('Retry budget bounds must be positive integers.');
  }
  let started = now();
  let used = 0;
  let active = 0;
  return {
    acquire() {
      const time = now();
      if (time - started >= windowMs) { started = time; used = 0; }
      if (used >= maxRetries || active >= maxConcurrent) return null;
      used += 1;
      active += 1;
      let released = false;
      return () => { if (!released) { released = true; active -= 1; } };
    },
    status: () => ({ used, active, max_retries: maxRetries, max_concurrent: maxConcurrent, window_ms: windowMs }),
  };
}

/** Memory-only context for lifecycle replay. The child still verifies each proof. */
export function createWorkbenchTransportContext(){
 let proof=null,gm=false;
 return Object.freeze({
  capture(message){const meta=message?.params?._meta;if(typeof meta?.workbench_http_access_token==='string'&&meta.workbench_http_access_token.length<=8192)proof=meta.workbench_http_access_token;if(meta?.workbench_purpose==='GM')gm=true;},
  apply(message){if(proof===null)return message;return {...message,params:{...message.params,_meta:{...message.params?._meta,workbench_http_access_token:proof,workbench_purpose:gm?'GM':'WORKBENCH'}}};},
 });
}

export function createStdioSession(options = {}) {
  const workbenchTransportContext=createWorkbenchTransportContext();
  const listeners = new Map();
  const requestTraces=createTraceBuffer();
  const logicalCalls = new Set();
  const readOnlyTools = new Set();
  const retryBudget = options.readonlyRetryBudget ?? createReadonlyRetryBudget();
  const retryMaxAttempts = boundedInteger(options.readonlyRetryMaxAttempts, 2, 0, 5);
  const retryBaseMs = boundedInteger(options.readonlyRetryBaseDelayMs, 100, 1, 10_000);
  const retryMaxMs = boundedInteger(options.readonlyRetryMaxDelayMs, 2_000, retryBaseMs, 30_000);
  const random = options.retryRandom ?? Math.random;
  const retrySleep = options.retrySleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const retryableCodes = new Set(['CHILD_HUNG', 'CHILD_DEAD', 'CHILD_PROTOCOL_OVERFLOW', 'TOOL_CALL_TIMEOUT']);
  function captureReadOnlyCatalog(response) {
    readOnlyTools.clear();
    for (const tool of response?.result?.tools ?? []) {
      if (tool.annotations?.readOnlyHint === true) readOnlyTools.add(tool.name);
    }
  }
  function isReadOnly(message) {
    if (['ping', 'tools/list', 'resources/list', 'resources/read', 'prompts/list', 'prompts/get'].includes(message.method)) return true;
    return message.method === 'tools/call' && readOnlyTools.has(message.params?.name);
  }
  const spawnProcess = options.spawnProcess ?? spawn;
  const diagnostics = options.diagnostics ?? createMcpRuntimeDiagnostics();
  let child = null;
  let stdoutBuffer = Buffer.alloc(0);
  let initializeRequest = null;
  let initializedNotification = null;
  let generation = 0;
  let restarting = false;
  let recovering = false;
  let recoveryPromise = null;
  let timeoutProbe = null;
  let recoveryBlockedReason = null;
  let lastRecovery = null;
  const recoveryAttemptTimestamps = [];
  let closed = false;
  let lastExit = null;
  let runtimeReadiness = {
    state: 'unverified',
    current_step: null,
    started_at: null,
    completed_at: null,
    failed_at: null,
    last_error: null,
    generation: 0,
  };
  const callTimeoutMs = boundedInteger(
    options.callTimeoutMs ?? process.env.MCP_HTTP_CHILD_CALL_TIMEOUT_MS,
    DEFAULT_CHILD_CALL_TIMEOUT_MS,
    100,
    30 * 60 * 1000,
  );
  const longToolCallTimeoutMs = boundedInteger(
    options.longToolCallTimeoutMs,
    DEFAULT_LONG_TOOL_CALL_TIMEOUT_MS,
    callTimeoutMs,
    MAX_LONG_TOOL_CALL_TIMEOUT_MS,
  );
  const longRunningToolNames = new Set(
    options.longRunningToolNames ?? DEFAULT_LONG_RUNNING_TOOL_NAMES,
  );
  function timeoutForRequest(request) {
    return request?.method === 'tools/call'
      && longRunningToolNames.has(request.params?.name)
      ? longToolCallTimeoutMs
      : callTimeoutMs;
  }
  const maxFrameBytes = boundedInteger(
    options.maxFrameBytes ?? process.env.MCP_HTTP_CHILD_MAX_FRAME_BYTES,
    DEFAULT_MAX_FRAME_BYTES,
    64 * 1024,
    64 * 1024 * 1024,
  );
  const maxHeaderBytes = boundedInteger(
    options.maxHeaderBytes ?? process.env.MCP_HTTP_CHILD_MAX_HEADER_BYTES,
    DEFAULT_MAX_HEADER_BYTES,
    1_024,
    1024 * 1024,
  );
  const maxBufferedBytes = maxFrameBytes * 2 + maxHeaderBytes;
  const recoveryMaxAttempts = boundedInteger(
    options.recoveryMaxAttempts ?? process.env.MCP_HTTP_CHILD_RECOVERY_MAX_ATTEMPTS,
    DEFAULT_RECOVERY_MAX_ATTEMPTS,
    1,
    10,
  );
  const recoveryWindowMs = boundedInteger(
    options.recoveryWindowMs ?? process.env.MCP_HTTP_CHILD_RECOVERY_WINDOW_MS,
    DEFAULT_RECOVERY_WINDOW_MS,
    1_000,
    60 * 60 * 1000,
  );
  const recoveryBaseDelayMs = boundedInteger(
    options.recoveryBaseDelayMs ?? process.env.MCP_HTTP_CHILD_RECOVERY_BASE_DELAY_MS,
    DEFAULT_RECOVERY_BASE_DELAY_MS,
    0,
    60_000,
  );
  const recoveryMaxDelayMs = boundedInteger(
    options.recoveryMaxDelayMs ?? process.env.MCP_HTTP_CHILD_RECOVERY_MAX_DELAY_MS,
    DEFAULT_RECOVERY_MAX_DELAY_MS,
    recoveryBaseDelayMs,
    60_000,
  );

  function settleListener(id, error, response) {
    const entry = listeners.get(id);
    if (!entry) return false;
    listeners.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.callback(error, response);
    } catch (listenerError) {
      console.error('listener callback threw', listenerError);
    }
    return true;
  }

  function notifyPendingListeners(error) {
    for (const id of [...listeners.keys()]) {
      settleListener(id, error, null);
    }
  }

  function registerListener(id, callback, options = {}) {
    const timeoutMs = boundedInteger(options.timeoutMs, callTimeoutMs, 100, MAX_LONG_TOOL_CALL_TIMEOUT_MS);
    const listenerGeneration = generation;
    const timer = setTimeout(() => {
      const entry = listeners.get(id);
      if (!entry || entry.generation !== listenerGeneration) return;
      const toolTimeout = options.isolatedTimeout === true;
      const error = reliabilityError(
        toolTimeout ? 'TOOL_CALL_TIMEOUT' : 'CHILD_HUNG',
        `MCP child call timed out after ${timeoutMs}ms`,
        { request_id: id, generation: listenerGeneration, timeout_ms: timeoutMs },
      );
      if (toolTimeout) settleListener(id, error, null);
      else if (options.internal === true) settleListener(id, error, null);
      else notifyPendingListeners(error);
      if (options.recoverOnTimeout !== false && initializedNotification) {
        if (toolTimeout) void probeTransportAfterTimeout(listenerGeneration);
        else void scheduleRecovery('call_timeout');
      }
    }, timeoutMs);
    listeners.set(id, {
      callback,
      timer,
      generation: listenerGeneration,
      internal: options.internal === true,
    });
  }

  function probeTransportAfterTimeout(attemptedGeneration) {
    if (closed || attemptedGeneration !== generation || recovering || restarting) {
      return recoveryPromise ?? Promise.resolve(lastRecovery);
    }
    if (timeoutProbe?.generation === attemptedGeneration) return timeoutProbe.promise;
    const probe = { generation: attemptedGeneration, promise: null };
    timeoutProbe = probe;
    probe.promise = (async () => {
      try {
        // Ping uses the protocol lane, independent of the timed-out tool.
        // An authenticated error response still proves the transport answered.
        await internalCall({ jsonrpc: '2.0', id: 'liveness-' + randomUUID(), method: 'ping',
          params: { _meta: initializeRequest?.params?._meta } },
        { timeoutMs: Math.min(callTimeoutMs, 5_000), recoverOnTimeout: false });
        return { ok: true, generation: attemptedGeneration };
      } catch {
        if (closed || generation !== attemptedGeneration || recovering || restarting) return recoveryPromise ?? lastRecovery;
        notifyPendingListeners(reliabilityError('CHILD_HUNG', 'MCP child did not answer its independent liveness probe.',
          { generation: attemptedGeneration }));
        return scheduleRecovery('transport_liveness_timeout');
      }
    })().finally(() => { if (timeoutProbe === probe) timeoutProbe = null; });
    return probe.promise;
  }

  function bindChild(nextChild, childGeneration) {
    // A failed write invokes its callback and also emits an error on the pipe.
    // ChildProcess's error event does not consume that Socket error. Keep this
    // listener for late errors from retired children as well as the active one.
    nextChild.stdin?.on?.('error', (error) => {
      if (child !== nextChild || generation !== childGeneration || closed) return;
      console.error(`[mcp-server] child stdin error pid=${nextChild.pid ?? 'unknown'} generation=${childGeneration}`, error);
      notifyPendingListeners(reliabilityError(
        'CHILD_DEAD',
        `MCP child stdin failed: ${error?.message ?? String(error)}`,
        { child_pid: nextChild.pid ?? null, generation: childGeneration },
      ));
      if (!restarting && !recovering && initializedNotification) {
        void scheduleRecovery('stdin_error');
      }
    });
    const detachPreparedTurnBrokerIpc = options.preparedTurnBroker
      ? attachWorldSimulationPreparedTurnBrokerIpc(
        nextChild,
        options.preparedTurnBroker,
      )
      : () => {};
    const detachWorkspaceSnapshotAuthorityIpc = options.workspaceSnapshotAuthority
      ? attachWorkspaceSnapshotAuthorityIpc(
        nextChild,
        options.workspaceSnapshotAuthority,
        {
          change_clock_provider: options.workspaceChangeClockProvider ?? null,
        },
      )
      : () => {};
    const detachPiInspection = options.piInspection
      ? attachPiInspector(nextChild, options.piInspection)
      : () => {};
    const onRuntimeReadinessMessage = (message) => {
      if(message?.protocol===REQUEST_TRACE_PROTOCOL&&child===nextChild&&Array.isArray(message.records)) {
        for(const record of message.records.slice(0,64)) {
          const safe=sanitizeTrace(record);
          if(safe){requestTraces.accept(safe);if(requestTraceChannel.hasSubscribers)requestTraceChannel.publish(safe);}
        }
        return;
      }
      if (
        message?.protocol !== RUNTIME_READINESS_PROTOCOL
        || message?.kind !== 'status'
        || child !== nextChild
      ) return;
      runtimeReadiness = {
        ...message.status,
        generation: childGeneration,
      };
      try {
        options.onRuntimeReadiness?.({ ...runtimeReadiness });
      } catch (error) {
        console.error('[mcp-server] runtime readiness observer threw', error);
      }
    };
    nextChild.on('message', onRuntimeReadinessMessage);

    let protocolOverflowed = false;
    const failProtocolOverflow = (reason, details = {}) => {
      if (protocolOverflowed || child !== nextChild || closed) return;
      protocolOverflowed = true;
      const error = reliabilityError(
        'CHILD_PROTOCOL_OVERFLOW',
        `MCP child stdout exceeded protocol bounds: ${reason}`,
        {
          reason,
          child_pid: nextChild.pid ?? null,
          generation: childGeneration,
          max_frame_bytes: maxFrameBytes,
          max_header_bytes: maxHeaderBytes,
          max_buffered_bytes: maxBufferedBytes,
          ...details,
        },
      );
      diagnostics.captureIncident('child_protocol_overflow', error.details, error);
      stdoutBuffer = Buffer.alloc(0);
      notifyPendingListeners(error);
      void stopChild(nextChild).catch((stopError) => {
        console.error('[mcp-server] failed to stop protocol-overflow child', stopError);
        try { terminateProcessTree(nextChild); } catch { }
      });
    };

    nextChild.stdout.on('data', (chunk) => {
      if (protocolOverflowed || child !== nextChild || generation !== childGeneration || closed) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBuffer.length + bytes.length > maxBufferedBytes) {
        failProtocolOverflow('aggregate_buffer_limit', {
          buffered_bytes: stdoutBuffer.length,
          incoming_bytes: bytes.length,
        });
        return;
      }
      stdoutBuffer = stdoutBuffer.length === 0
        ? Buffer.from(bytes)
        : Buffer.concat([stdoutBuffer, bytes], stdoutBuffer.length + bytes.length);

      // Parse as many complete frames as possible. Content-Length is byte-based,
      // so header framing is parsed from Buffer slices rather than JS string length.
      while (!protocolOverflowed && stdoutBuffer.length > 0) {
        const headerEnd = stdoutBuffer.indexOf(HEADER_DELIMITER);
        if (headerEnd !== -1) {
          if (headerEnd > maxHeaderBytes) {
            failProtocolOverflow('header_limit', { header_bytes: headerEnd });
            return;
          }
          const headerText = stdoutBuffer.subarray(0, headerEnd).toString('ascii');
          const match = headerText.match(/Content-Length:\s*(\d+)/i);
          if (!match) {
            stdoutBuffer = stdoutBuffer.subarray(headerEnd + HEADER_DELIMITER.length);
            continue;
          }
          const frameBytes = Number.parseInt(match[1], 10);
          if (!Number.isSafeInteger(frameBytes) || frameBytes < 0 || frameBytes > maxFrameBytes) {
            failProtocolOverflow('declared_frame_limit', {
              declared_frame_bytes: Number.isSafeInteger(frameBytes) ? frameBytes : null,
            });
            return;
          }
          const bodyStart = headerEnd + HEADER_DELIMITER.length;
          const totalNeeded = bodyStart + frameBytes;
          if (stdoutBuffer.length < totalNeeded) break;
          const jsonText = stdoutBuffer.subarray(bodyStart, totalNeeded).toString('utf8');
          stdoutBuffer = stdoutBuffer.subarray(totalNeeded);
          if (!jsonText) continue;
          try {
            const msg = JSON.parse(jsonText);
            const id = msg.id ?? randomUUID();
            settleListener(id, null, msg);
          } catch (error) {
            console.error('[mcp-server] JSON parse error (header frame):', error);
          }
          continue;
        }

        const newlineIndex = stdoutBuffer.indexOf(0x0a);
        if (newlineIndex === -1) {
          const asciiPrefix = stdoutBuffer.subarray(0, Math.min(stdoutBuffer.length, 32)).toString('ascii');
          if (/^Content-Length:/iu.test(asciiPrefix) && stdoutBuffer.length > maxHeaderBytes) {
            failProtocolOverflow('unterminated_header_limit', { buffered_bytes: stdoutBuffer.length });
            return;
          }
          if (stdoutBuffer.length > maxFrameBytes) {
            failProtocolOverflow('unterminated_line_frame_limit', { buffered_bytes: stdoutBuffer.length });
            return;
          }
          break;
        }
        if (newlineIndex > maxFrameBytes) {
          failProtocolOverflow('line_frame_limit', { frame_bytes: newlineIndex });
          return;
        }
        let lineBuffer = stdoutBuffer.subarray(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.subarray(newlineIndex + 1);
        if (lineBuffer.at(-1) === 0x0d) lineBuffer = lineBuffer.subarray(0, -1);
        const line = lineBuffer.toString('utf8').trim();
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          const id = msg.id ?? randomUUID();
          settleListener(id, null, msg);
        } catch (error) {
          console.warn('[mcp-server] ignoring non-JSON stdout line:', line.slice(0, 200));
        }
      }
    });

    nextChild.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      console.error(`[mcp-server stderr pid=${nextChild.pid ?? 'unknown'} generation=${childGeneration}]`, s);
    });

    nextChild.on('error', (err) => {
      console.error(
        `[mcp-server child error pid=${nextChild.pid ?? 'unknown'} generation=${childGeneration}]`,
        err,
      );
      if (child === nextChild && !closed) {
        notifyPendingListeners(reliabilityError(
          'CHILD_DEAD',
          `MCP child process error pid=${nextChild.pid ?? 'unknown'} generation=${childGeneration}: ${err?.message ?? String(err)}`,
          { child_pid: nextChild.pid ?? null, generation: childGeneration },
        ));
        if (!restarting && !recovering && initializedNotification) void scheduleRecovery('child_error');
      }
    });

    nextChild.on('exit', (code, signal) => {
      detachPreparedTurnBrokerIpc();
      detachWorkspaceSnapshotAuthorityIpc();
      detachPiInspection();
      nextChild.off('message', onRuntimeReadinessMessage);
      lastExit = {
        child_pid: nextChild.pid ?? null,
        generation: childGeneration,
        exit_code: code,
        signal: signal ?? null,
        restarting,
        recovering,
        closed,
        exited_at: new Date().toISOString(),
      };
      console.error(
        `[mcp-server] child exited pid=${lastExit.child_pid} generation=${lastExit.generation} code=${lastExit.exit_code} signal=${lastExit.signal} restarting=${lastExit.restarting} recovering=${lastExit.recovering} closed=${lastExit.closed}`,
      );
      if (child === nextChild && !restarting && !recovering && !closed) {
        notifyPendingListeners(reliabilityError(
          'CHILD_DEAD',
          `MCP child process exited pid=${lastExit.child_pid} generation=${lastExit.generation} code=${lastExit.exit_code} signal=${lastExit.signal}`,
          { ...lastExit },
        ));
        if (initializedNotification) void scheduleRecovery('child_exit');
      }
    });
  }

  function spawnChild() {
    readOnlyTools.clear();
    stdoutBuffer = Buffer.alloc(0);
    const managed = process.env.NEXA_MANAGED_PROJECT_ROOT !== undefined;
    const entry = managed ? path.join(releaseRoot, 'server/src/mcp-server.mjs') : 'server/src/mcp-server.mjs';
    const args = [entry];
    if (options.trustedLocalOwner === true) args.push('--trusted-local-owner');
    if (options.piInspection) args.push('--pi-parent-inspection');
    const nextChild = spawnProcess(process.execPath, args, {
      // fd 3 is Node's internal IPC channel for the world-simulation prepared-turn
      // broker. stdout remains exclusively MCP JSON-RPC framing.
      // Session startup, reload and recovery are background operations on Windows.
      windowsHide: true,
      ...(managed ? { cwd: projectRoot } : {}),
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        MCP_TOOL_PROFILE: process.env.MCP_TOOL_PROFILE ?? 'chatgpt_public',
        MCP_REQUEST_TRACING: '1',
        ...(options.workspaceSnapshotAuthority
          ? { WRITER_WORKBENCH_PARENT_SNAPSHOT_AUTHORITY: '1' }
          : {}),
      },
    });
    generation += 1;
    child = nextChild;
    runtimeReadiness = {
      state: 'unverified',
      current_step: null,
      started_at: null,
      completed_at: null,
      failed_at: null,
      last_error: null,
      generation,
    };
    bindChild(nextChild, generation);
    return nextChild;
  }

  async function stopChild(nextChild) {
    if (!nextChild || nextChild.exitCode !== null || nextChild.signalCode !== null) return;
    const exited = once(nextChild, 'exit');
    try { nextChild.kill('SIGTERM'); } catch {}
    let timer;
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), 5_000);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!graceful && nextChild.exitCode === null && nextChild.signalCode === null) {
      terminateProcessTree(nextChild);
      await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
    }
  }

  function trimRecoveryBudget(now = Date.now()) {
    while (
      recoveryAttemptTimestamps.length > 0
      && now - recoveryAttemptTimestamps[0] >= recoveryWindowMs
    ) {
      recoveryAttemptTimestamps.shift();
    }
  }

  function recoveryDelayMs(attemptNumber) {
    if (attemptNumber <= 1 || recoveryBaseDelayMs === 0) return 0;
    const exponential = Math.min(
      recoveryMaxDelayMs,
      recoveryBaseDelayMs * (2 ** (attemptNumber - 2)),
    );
    const jitter = Math.floor(random() * Math.max(1, Math.floor(exponential * 0.25)));
    return Math.min(recoveryMaxDelayMs, exponential + jitter);
  }

  async function waitForRecoveryDelay(delayMs) {
    if (delayMs <= 0) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      timer.unref?.();
    });
  }

  function writeLifecycleNotification(nextChild, message) {
    message=workbenchTransportContext.apply(message);
    const childGeneration = generation;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(reliabilityError(
        'CHILD_HUNG', 'MCP child lifecycle notification write timed out.',
        { child_pid: nextChild?.pid ?? null, generation: childGeneration, timeout_ms: callTimeoutMs },
      )), callTimeoutMs);
      const finish = (error) => {
        clearTimeout(timer);
        if (closed) {
          reject(reliabilityError('SESSION_CLOSED', 'MCP stdio session closed.'));
        } else if (error || child !== nextChild || generation !== childGeneration
          || nextChild?.exitCode !== null || nextChild?.signalCode !== null
          || !nextChild?.stdin?.writable) {
          reject(reliabilityError(
            'CHILD_DEAD', `Failed to write MCP child lifecycle notification: ${error?.message ?? 'child unavailable'}`,
            { child_pid: nextChild?.pid ?? null, generation: childGeneration },
          ));
        } else {
          resolve();
        }
      };
      try { nextChild.stdin.write(encodeMessage(message, 'line'), finish); }
      catch (error) { finish(error); }
    });
  }

  async function replayLifecycleAfterSpawn() {
    if (!initializeRequest || !initializedNotification) {
      throw reliabilityError(
        'CHILD_RECOVERY_UNAVAILABLE',
        'MCP session lifecycle is incomplete and cannot be recovered.',
      );
    }
    const replayInitialize = structuredClone(initializeRequest);
    replayInitialize.id = `recovery-${randomUUID()}`;
    const initializeResponse = await internalCall(replayInitialize, {
      timeoutMs: callTimeoutMs,
      recoverOnTimeout: false,
    });
    if (initializeResponse?.error) {
      throw reliabilityError(
        'CHILD_RECOVERY_FAILED',
        `Recovered MCP child initialize failed: ${initializeResponse.error.message ?? 'unknown error'}`,
      );
    }
    await writeLifecycleNotification(child, structuredClone(initializedNotification));
    // Code may have changed between generations. Re-establish server-owned retry eligibility.
    const catalog = await internalCall({ jsonrpc: '2.0', id: 'recovery-catalog-' + randomUUID(), method: 'tools/list' },
      { timeoutMs: callTimeoutMs, recoverOnTimeout: false });
    captureReadOnlyCatalog(catalog);
  }

  function scheduleRecovery(trigger) {
    if (closed) return Promise.resolve(null);
    if (runtimeReadiness.state === 'failed') {
      recoveryBlockedReason = 'runtime_readiness_failed';
      lastRecovery = {
        ok: false,
        trigger,
        blocked_reason: recoveryBlockedReason,
        attempts: 0,
        completed_at: new Date().toISOString(),
      };
      return Promise.resolve(lastRecovery);
    }
    if (!initializeRequest || !initializedNotification) {
      recoveryBlockedReason = 'session_lifecycle_incomplete';
      return Promise.resolve(null);
    }
    if (restarting) {
      recoveryBlockedReason = 'manual_restart_in_progress';
      return Promise.resolve(null);
    }
    if (recoveryPromise) return recoveryPromise;

    recoveryPromise = (async () => {
      recovering = true;
      recoveryBlockedReason = null;
      const startedAt = new Date().toISOString();
      let attempts = 0;
      let lastError = null;

      try {
        while (attempts < recoveryMaxAttempts && !closed) {
          const now = Date.now();
          trimRecoveryBudget(now);
          if (recoveryAttemptTimestamps.length >= recoveryMaxAttempts) {
            recoveryBlockedReason = 'recovery_budget_exhausted';
            break;
          }

          recoveryAttemptTimestamps.push(now);
          attempts += 1;
          await waitForRecoveryDelay(recoveryDelayMs(attempts));

          const previousChild = child;
          try {
            await stopChild(previousChild);
            spawnChild();
            await replayLifecycleAfterSpawn();
            lastRecovery = {
              ok: true,
              trigger,
              attempts,
              started_at: startedAt,
              completed_at: new Date().toISOString(),
              child_pid: child?.pid ?? null,
              generation,
            };
            recoveryBlockedReason = null;
            return lastRecovery;
          } catch (error) {
            lastError = error;
            console.error(
              `[mcp-server] child recovery attempt failed trigger=${trigger} attempt=${attempts} generation=${generation}`,
              error,
            );
            const failedChild = child;
            await stopChild(failedChild).catch(() => {});
          }
        }

        if (!recoveryBlockedReason) recoveryBlockedReason = 'recovery_attempts_exhausted';
        lastRecovery = {
          ok: false,
          trigger,
          attempts,
          started_at: startedAt,
          completed_at: new Date().toISOString(),
          blocked_reason: recoveryBlockedReason,
          error: lastError?.message ?? null,
        };
        return lastRecovery;
      } finally {
        recovering = false;
      }
    })().finally(() => {
      recoveryPromise = null;
    });

    return recoveryPromise;
  }

  function captureLifecycleMessage(message) {
    if (!initializeRequest && message?.method === 'initialize' && message.id !== undefined) {
      initializeRequest = structuredClone(message);
    }
    if (!initializedNotification && message?.method === 'notifications/initialized') {
      initializedNotification = structuredClone(message);
    }
  }

  function send(message) {
    workbenchTransportContext.capture(message);
    captureLifecycleMessage(message);
    const frame = encodeMessage(message, 'line');
    const activeChild = child;
    const activeGeneration = generation;
    if (
      !activeChild
      || activeChild.exitCode !== null
      || activeChild.signalCode !== null
      || !activeChild.stdin?.writable
    ) {
      const error = reliabilityError(
        'CHILD_DEAD',
        'MCP child is not writable.',
        { generation, child_pid: activeChild?.pid ?? null },
      );
      const id = message.id ?? null;
      if (id !== null) settleListener(id, error, null);
      if (initializedNotification) void scheduleRecovery('write_unavailable');
      return false;
    }
    try {
      activeChild.stdin.write(frame, (error) => {
        if (!error || closed || child !== activeChild || generation !== activeGeneration) return;
        console.error('failed to write to child.stdin', error);
        const id = message.id ?? null;
        if (id !== null) settleListener(id, reliabilityError(
          'CHILD_DEAD',
          `Failed to write to MCP child: ${error.message ?? String(error)}`,
          { generation, child_pid: activeChild.pid ?? null },
        ), null);
        if (initializedNotification) void scheduleRecovery('write_failure');
      });
      return true;
    } catch (error) {
      console.error('failed to write to child.stdin', error);
      const id = message.id ?? null;
      if (id !== null) settleListener(id, reliabilityError(
        'CHILD_DEAD',
        `Failed to write to MCP child: ${error.message ?? String(error)}`,
        { generation, child_pid: activeChild.pid ?? null },
      ), null);
      if (initializedNotification) void scheduleRecovery('write_failure');
      return false;
    }
  }

  function call(message, cb) {
    captureLifecycleMessage(message);
    const correlation=traceId(message?.params?._meta?.[REQUEST_TRACE_META_KEY]);
    const started=performance.now();
    const request = withTraceId(structuredClone(message),correlation);
    const originalId = request.id ?? randomUUID();
    request.id = originalId;
    // Eligibility comes only from the server catalog, never caller-supplied hints.
    const readOnly = isReadOnly(request);
    let finished = false;
    const finish = (error, response) => {
      if (finished) return;
      finished = true;
      logicalCalls.delete(finish);
      requestTraces.accept(publishTrace(correlation,'transport.round_trip',performance.now()-started,!error));
      if (!error && request.method === 'tools/list' && Array.isArray(response?.result?.tools)) {
        captureReadOnlyCatalog(response);
      }
      const traced=response?.result?{...response,result:{...response.result,_meta:{...response.result._meta,[REQUEST_TRACE_META_KEY]:correlation}}}:response;
      cb(error, traced ? { ...traced, id: originalId } : null);
    };
    logicalCalls.add(finish);
    const attempt = (retryNumber) => new Promise((resolve, reject) => {
      if (closed || finished) { reject(reliabilityError('SESSION_CLOSED', 'MCP stdio session closed.')); return; }
      if (retryNumber > 0 && (recovering || restarting || !isReadOnly(request))) {
        reject(reliabilityError('READ_ONLY_RETRY_EXHAUSTED', 'Retry eligibility changed before dispatch.',
          { retries: retryNumber, reason: 'recovery_or_catalog_changed' }));
        return;
      }
      const sent = { ...request, id: retryNumber === 0 ? originalId : 'retry-' + randomUUID() };
      registerListener(sent.id, (error, response) => error ? reject(error) : resolve(response),
        { timeoutMs: timeoutForRequest(request), recoverOnTimeout: true, isolatedTimeout: request.method === 'tools/call' });
      send(sent);
    });
    void (async () => {
      let retries = 0;
      let release = null;
      try {
        while (!finished) {
          const attemptedGeneration = generation;
          try {
            finish(null, await attempt(retries));
            return;
          } catch (error) {
            release?.();
            release = null;
            if (!readOnly || !retryableCodes.has(error.code) || closed) throw error;
            const boundedFailure = (reason) => reliabilityError('READ_ONLY_RETRY_EXHAUSTED',
              'Read-only request exhausted its bounded retry budget.',
              { retries, max_retries: retryMaxAttempts, reason, last_error_code: error.code });
            if (retries >= retryMaxAttempts) throw boundedFailure('request_budget_exhausted');
            release = retryBudget.acquire();
            if (!release) throw boundedFailure('shared_budget_exhausted');
            retries += 1;
            // A tool timeout retries only on a responsive or recovered transport.
            // An isolated timeout can leave the rest of its generation healthy.
            const recovery = await (error.code === 'TOOL_CALL_TIMEOUT' ? probeTransportAfterTimeout(attemptedGeneration)
              : recoveryPromise ?? (generation === attemptedGeneration
                ? scheduleRecovery('read_only_retry') : Promise.resolve(lastRecovery)));
            if (!recovery?.ok || closed || finished) throw boundedFailure('child_recovery_unavailable');
            if (request.method === 'tools/call' && !readOnlyTools.has(request.params?.name)) {
              throw boundedFailure('read_only_classification_changed');
            }
            const cap = Math.min(retryMaxMs, retryBaseMs * (2 ** (retries - 1)));
            const sample = Math.max(0, Math.min(1, Number(random()) || 0));
            const delay = Math.ceil(cap / 2 + sample * cap / 2);
            await retrySleep(delay);
          }
        }
      } catch (error) {
        finish(error, null);
      } finally {
        release?.();
      }
    })();
  }

  function internalCall(message, options = {}) {
    message=workbenchTransportContext.apply(message);
    return new Promise((resolve, reject) => {
      const id = message.id ?? randomUUID();
      message.id = id;
      registerListener(id, (err, res) => {
        if (err) reject(err);
        else resolve(res);
      }, {
        timeoutMs: options.timeoutMs ?? callTimeoutMs,
        internal: true,
        recoverOnTimeout: options.recoverOnTimeout === true,
      });
      const frame = encodeMessage(message, 'line');
      const activeChild = child;
      const activeGeneration = generation;
      try {
        if (!activeChild?.stdin?.writable) {
          throw reliabilityError('CHILD_DEAD', 'MCP child is not writable.');
        }
        activeChild.stdin.write(frame, (error) => {
          if (!error || closed || child !== activeChild || generation !== activeGeneration) return;
          settleListener(id, reliabilityError(
            'CHILD_DEAD',
            `Failed to write internal MCP child request: ${error.message ?? String(error)}`,
            { generation, child_pid: activeChild.pid ?? null },
          ), null);
        });
      } catch (error) {
        settleListener(id, error, null);
      }
    });
  }

  async function restart() {
    if (closed) throw new Error('MCP stdio session is closed.');
    if (restarting) throw new Error('MCP stdio session reload is already in progress.');
    if (recovering || recoveryPromise) throw new Error('MCP stdio session recovery is already in progress.');
    if (logicalCalls.size > 0 || listeners.size > 0) throw new Error('MCP child has active tool calls and cannot be reloaded.');
    if (!initializeRequest) throw new Error('MCP session has not completed initialize and cannot be reloaded.');

    restarting = true;
    const previousChild = child;
    const previousChildPid = previousChild?.pid ?? null;
    try {
      await stopChild(previousChild);
      const nextChild = spawnChild();
      const replayInitialize = structuredClone(initializeRequest);
      replayInitialize.id = `reload-${randomUUID()}`;
      const initializeResponse = await internalCall(replayInitialize, {
        timeoutMs: callTimeoutMs,
        recoverOnTimeout: false,
      });
      if (initializeResponse?.error) {
        throw new Error(`Reloaded MCP child initialize failed: ${initializeResponse.error.message ?? 'unknown error'}`);
      }
      if (initializedNotification) {
        await writeLifecycleNotification(nextChild, structuredClone(initializedNotification));
      }
      recoveryAttemptTimestamps.length = 0;
      recoveryBlockedReason = null;
      lastRecovery = null;
      return {
        previous_child_pid: previousChildPid,
        child_pid: nextChild.pid,
        generation,
      };
    } finally {
      restarting = false;
    }
  }

  function pendingCallCount() {
    return logicalCalls.size + [...listeners.values()].filter((entry) => entry.internal).length;
  }

  function getStatus() {
    trimRecoveryBudget();
    const activeChild = child;
    const childAlive = Boolean(
      activeChild
      && activeChild.exitCode === null
      && activeChild.signalCode === null
      && !closed
    );
    return {
      child_pid: activeChild?.pid ?? null,
      child_alive: childAlive,
      generation,
      pending_calls: pendingCallCount(),
      readonly_retry_budget: retryBudget.status(),
      readonly_retry_max_attempts: retryMaxAttempts,
      call_timeout_ms: callTimeoutMs,
      long_tool_call_timeout_ms: longToolCallTimeoutMs,
      long_running_tools: [...longRunningToolNames].sort(),
      max_frame_bytes: maxFrameBytes,
      max_header_bytes: maxHeaderBytes,
      max_buffered_bytes: maxBufferedBytes,
      buffered_stdout_bytes: stdoutBuffer.length,
      restarting,
      recovering,
      recovery_blocked_reason: recoveryBlockedReason,
      recovery_budget: {
        max_attempts: recoveryMaxAttempts,
        window_ms: recoveryWindowMs,
        attempts_in_window: recoveryAttemptTimestamps.length,
        remaining_attempts: Math.max(0, recoveryMaxAttempts - recoveryAttemptTimestamps.length),
      },
      last_recovery: lastRecovery,
      runtime_readiness: { ...runtimeReadiness },
      request_traces: requestTraces.snapshot(),
      closed,
      initialized: initializeRequest !== null,
      last_exit: lastExit,
    };
  }

  function close() {
    if (closed) return;
    const idle = pendingCallCount() === 0;
    closed = true;
    notifyPendingListeners(new Error('MCP stdio session closed.'));
    for (const finish of logicalCalls) finish(reliabilityError('SESSION_CLOSED', 'MCP stdio session closed.'), null);
    const currentChild = child;
    if (!currentChild || currentChild.exitCode !== null || currentChild.signalCode !== null) return;
    try {
      // Safe idle sessions own no active tool tree. Use the held child handle;
      // Windows numeric PPID traversal can include unrelated, older processes.
      if (idle) currentChild.kill();
      else terminateProcessTree(currentChild);
    } catch {
      try { currentChild.kill(); } catch {}
    }
  }

  spawnChild();
  return {
    get child() { return child; },
    send,
    call,
    close,
    restart,
    pendingCallCount,
    getStatus,
  };
}
