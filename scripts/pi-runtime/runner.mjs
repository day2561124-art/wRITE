import { writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const REQUIRED_EXPORTS = Object.freeze([
  "createAgentSession",
  "DefaultResourceLoader",
  "createCodemodeExtension",
  "createToolSearchExtension",
  "createMcpExtension",
  "SessionManager",
]);

const action = process.argv[2] ?? "status";
const traceNonce = action === "status" && process.argv.length === 5
  && process.argv[3] === "--readiness-trace" && /^[a-f0-9]{32}$/u.test(process.argv[4])
  ? process.argv[4] : null;

function trace(phase, detail = "") {
  if (!traceNonce) return;
  try {
    // Synchronous, bounded markers survive an abrupt stop during the next stage.
    writeSync(2, "NEXA_PI_READINESS_V1 " + traceNonce + " " + phase + " "
      + performance.now().toFixed(3) + detail + "\n");
  } catch {
    // The status payload and exit code remain the runner's compatibility surface.
  }
}

function writeStatus(status) {
  trace("stdout_write_started");
  process.stdout.write(JSON.stringify(status) + "\n");
}

function fail(reason, detail = null, exitCode = 1) {
  writeStatus({
    ok: false,
    reason,
    ...(detail ? { detail } : {}),
  });
  process.exitCode = exitCode;
}

async function readInstalledPackageVersion() {
  const packageUrl = new URL(
    "./node_modules/@earendil-works/pi-coding-agent/package.json",
    import.meta.url,
  );
  const packageJson = JSON.parse(await readFile(packageUrl, "utf8"));
  return typeof packageJson.version === "string" ? packageJson.version : null;
}

export function loadPiSdk() {
  // Pi 1.5.0 ships a bundled build of its public SDK index in this package layout.
  // Release preflight and the SDK integration proof exercise this same entry.
  return import(new URL("./bundle/index.js", import.meta.resolve(PACKAGE_NAME)));
}

async function buildStatus() {
  trace("sdk_import_started");
  const sdk = await loadPiSdk();
  trace("sdk_import_completed");
  trace("exports_check_started");
  const capabilities = Object.fromEntries(
    REQUIRED_EXPORTS.map((name) => [name, typeof sdk[name] === "function"]),
  );
  const availableExports = Object.values(capabilities).filter(Boolean).length;
  trace("exports_check_completed", " " + availableExports);
  trace("package_version_read_started");
  const packageVersion = await readInstalledPackageVersion();
  const traceVersion = packageVersion && packageVersion.length <= 64
    && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/u.test(packageVersion);
  trace("package_version_read_completed", traceVersion ? " " + packageVersion : "");
  return {
    ok: availableExports === REQUIRED_EXPORTS.length,
    package_name: PACKAGE_NAME,
    package_version: packageVersion,
    node_version: process.versions.node,
    capabilities,
  };
}

async function runStatus() {
  if (action !== "status") {
    fail("unsupported_action", action, 2);
    return;
  }
  if (traceNonce) {
    const identity = [process.ppid, process.geteuid?.() ?? "na", process.getegid?.() ?? "na"].join(".");
    trace("runner_started", " " + identity);
  }
  try {
    writeStatus(await buildStatus());
  } catch (error) {
    fail("pi_runtime_probe_failed", error?.code ?? error?.name ?? "unknown_error");
  }
}

if (import.meta.main ?? (process.argv[1] === fileURLToPath(import.meta.url))) {
  await runStatus();
}
