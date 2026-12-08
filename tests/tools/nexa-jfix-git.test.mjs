// Fixed release-selected J-FIX service entrypoint.
// Native host must stage and validate the reviewed Git toolchain.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Configure independent fixture storage before evaluating any service imports.
// This also prevents accidental use of a managed project root outside staging.
// Node's JS realpath traverses drive ancestors that AppContainer cannot read.
// Native realpath resolves the granted scratch directory by handle instead.
// Diagnose the same reviewed Git files-backend prerequisite before importing
// the expensive checkpoint and Journal fixtures. Do not change ref format
// or fall back to an unreviewed executable after a failed probe.
const tools = process.env.NEXA_SANDBOX_TOOLCHAIN;
const pinned = process.env.NEXA_REVIEWED_GIT_EXECUTABLE;
if (tools || pinned) {
  if (!tools || !path.isAbsolute(tools) ||
      pinned !== path.join(tools, "reviewed-git", "cmd", "git.exe"))
    throw new Error("REVIEWED_GIT_PREFLIGHT_BINDING_REQUIRED");
  const { spawn } = await import("node:child_process");
  const scratch = mkdtempSync(path.join(realpathSync.native(tmpdir()), "nexa-jfix-git-preflight-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/iu.test(k)));
  Object.assign(env, {GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
    GIT_ALLOW_PROTOCOL:"", GIT_TERMINAL_PROMPT:"0"});
  let quiescent = true;
  const run = (label, args) => new Promise((resolve, reject) => {
    console.log("JFIX_GIT_PREFLIGHT " + label + ": start");
    quiescent = false;
    const child = spawn(pinned, args, {cwd:scratch, env, windowsHide:true, stdio:["ignore","inherit","inherit"]});
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.error("JFIX_GIT_PREFLIGHT " + label + ": timeout");
      child.kill();
      child.unref();
      reject(new Error("REVIEWED_GIT_PREFLIGHT_TIMEOUT: " + label));
    }, 10000);
    child.once("error", error => {
      quiescent = true;
      if (settled) return;
      settled = true; clearTimeout(timer); reject(error);
    });
    child.once("close", (code, signal) => {
      quiescent = true;
      if (settled) return;
      settled = true; clearTimeout(timer);
      console.log("JFIX_GIT_PREFLIGHT " + label + ": exit=" + code + " signal=" + signal);
      if (code === 0) resolve();
      else reject(new Error("REVIEWED_GIT_PREFLIGHT_FAILED: " + label));
    });
  });
  try {
    await run("version", ["--version"]);
    await run("init", ["init", "-b", "main", "--template=", "--ref-format=files"]);
  } finally {
    if (quiescent) rmSync(scratch, {recursive:true, force:true});
    // A timed-out native child is cleaned by the enclosing job guardian.
  }
  console.log("JFIX_GIT_PREFLIGHT complete");
}

const dataRoot = mkdtempSync(path.join(realpathSync.native(tmpdir()), "nexa-jfix-data-"));
process.once("exit", () => {
  try { rmSync(dataRoot, { recursive: true, force: true }); }
  catch (error) { console.error("J-FIX fixture cleanup failed:", error.message); process.exitCode = 1; }
});
delete process.env.NEXA_MANAGED_PROJECT_ROOT;
delete process.env.WRITER_WORKBENCH_TEST_JOURNAL_GROUP;
delete process.env.WRITER_WORKBENCH_SNAPSHOT_FINGERPRINT_CACHE_ROOT;
process.env.WRITE_DATA_ROOT = dataRoot;
process.env.WRITER_WORKBENCH_ISOLATED_TEST_JOURNAL = "1";
process.env.WRITER_WORKBENCH_ISOLATED_TEST_CHECKPOINT = "1";

await import("../mcp/nexa-checkpoint-prepublication-producer.test.mjs");
await import("../mcp/nexa-checkpoint-journal-integration.test.mjs");
