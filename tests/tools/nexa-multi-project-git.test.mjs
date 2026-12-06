// Real local Git fixtures, using only the reviewed isolated toolchain.
// The native runner must configure the controlled environment before launch.
import path from "node:path";
import os from "node:os";
import {mkdtemp, realpath, rm} from "node:fs/promises";
import {spawn} from "node:child_process";

// A bounded real Git preflight prevents repeated fixture timeouts from hiding
// the first failing native child. Never select an alternative executable.
const tools = process.env.NEXA_SANDBOX_TOOLCHAIN;
const pinned = process.env.NEXA_REVIEWED_GIT_EXECUTABLE;
if (tools || pinned) {
  if (!tools || !path.isAbsolute(tools) ||
      pinned !== path.join(tools, "reviewed-git", "cmd", "git.exe"))
    throw new Error("REVIEWED_GIT_PREFLIGHT_BINDING_REQUIRED");
  console.log("GIT_PREFLIGHT scratch: start");
  const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "nexa-git-preflight-")));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/iu.test(k)));
  Object.assign(env, {GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
    GIT_ALLOW_PROTOCOL:"", GIT_TERMINAL_PROMPT:"0"});
  let childQuiescent = true;
  const run = (label, args, cwd = scratch) => new Promise((resolve, reject) => {
    console.log("GIT_PREFLIGHT " + label + ": start");
    childQuiescent = false;
    const child = spawn(pinned, args, {cwd, env, windowsHide:true, stdio:["ignore","inherit","inherit"]});
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.error("GIT_PREFLIGHT " + label + ": timeout");
      child.kill();
      child.unref();
      reject(new Error("REVIEWED_GIT_PREFLIGHT_TIMEOUT: " + label));
    }, 10000);
    child.once("error", error => {
      childQuiescent = true;
      if (settled) return;
      settled = true; clearTimeout(timer); reject(error);
    });
    child.once("close", (code, signal) => {
      childQuiescent = true;
      if (settled) return;
      settled = true; clearTimeout(timer);
      console.log("GIT_PREFLIGHT " + label + ": exit=" + code + " signal=" + signal);
      if (code === 0) resolve();
      else reject(new Error("REVIEWED_GIT_PREFLIGHT_FAILED: " + label));
    });
  });
  let alternative;
  try {
    await run("version", ["--version"]);
    try {
      await run("init", ["init", "-b", "main", "--template=", "--ref-format=files"]);
    } catch (original) {
      // This is a differential diagnostic, not a fallback acceptance path.
      // Never start another command if the original child has not exited.
      if (childQuiescent && original.message === "REVIEWED_GIT_PREFLIGHT_FAILED: init") {
        try {
          alternative = await realpath(await mkdtemp(path.join(os.tmpdir(), "nexa-git-reftable-probe-")));
          await run("reftable-init", ["init", "-b", "main", "--template=", "--ref-format=reftable"], alternative);
          // Only the newly created fixture is explicitly trusted, for these two
          // invocations. Do not change global Git configuration or host ownership.
          const fixtureTrust = ["-c", "safe.directory=" + alternative.split(path.sep).join("/")];
          await run("reftable-commit", [...fixtureTrust, "-c", "user.name=Nexa diagnostic", "-c", "user.email=fixture@example.invalid",
            "commit", "--allow-empty", "-m", "isolated diagnostic"], alternative);
          await run("reftable-head", [...fixtureTrust, "rev-parse", "--verify", "HEAD"], alternative);
          console.log("GIT_PREFLIGHT reftable diagnostic: PASS; files backend still failed");
        } catch (error) {
          console.error("GIT_PREFLIGHT reftable diagnostic: " + error.message);
        }
      }
      throw original;
    }
  } finally {
    if (childQuiescent) {
      if (alternative) await rm(alternative, {recursive:true, force:true});
      await rm(scratch, {recursive:true, force:true});
    }
    // On timeout the native job and stage guardian own process-tree cleanup.
  }
  console.log("GIT_PREFLIGHT complete");
}
await import("../mcp/nexa-project-registry.test.mjs");
