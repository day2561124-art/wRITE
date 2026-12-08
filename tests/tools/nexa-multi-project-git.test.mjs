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
          // Probe actual registry semantics with the disposable reftable repo.
          // Only fixture-owned setup commands receive the exact safe.directory
          // override; the production registry's Git invocation is unchanged.
          const registryScratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "nexa-reftable-registry-")));
          try {
            const remote = "https://github.com/example/world.git";
            await run("reftable-remote", [...fixtureTrust, "remote", "add", "origin", remote], alternative);
            // Diagnose the exact registry filesystem and captured Git reads
            // separately; never grant fixture trust to these identity probes.
            const fsProbe = await import("node:fs/promises");
            const {execWithFixedGitFileCapture} = await import("../../server/src/nexa-appcontainer-pipe-drain.mjs");
            console.log("GIT_PREFLIGHT runtime: node=" + process.version + " uv=" + process.versions.uv);
            const registryEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/iu.test(k)));
            Object.assign(registryEnv, {GIT_CONFIG_NOSYSTEM:"1",
              GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
              GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0",GIT_ALLOW_PROTOCOL:""});
            const probe = async (label, fn) => {
              console.log("GIT_PREFLIGHT registry-probe-" + label + ": start");
              try {
                const value = await fn();
                console.log("GIT_PREFLIGHT registry-probe-" + label + ": complete");
                return value;
              } catch (error) {
                console.error("GIT_PREFLIGHT registry-probe-" + label + ": " + (error.code || error.message));
                throw error;
              }
            };
            try {
              await probe("root-lstat", () => fsProbe.lstat(alternative));
              await probe("root-realpath", () => fsProbe.realpath(alternative));
              await probe("git-lstat", () => fsProbe.lstat(path.join(alternative,".git"), {bigint:true}));
              for (const args of [
                ["rev-parse","--show-toplevel"],
                ["rev-parse","--git-common-dir"],
                ["config","--local","--get-all","remote.origin.url"],
                ["remote","get-url","--all","origin"],
                ["remote","get-url","--push","--all","origin"],
                ["check-ref-format","--branch","main"]
              ]) {
                await probe(args.join(" "), () => execWithFixedGitFileCapture(
                  pinned, ["--no-optional-locks",...args],
                  {cwd:alternative,env:registryEnv,timeout:10000,maxBuffer:16384,windowsHide:true}
                ));
              }
            } catch (error) {
              console.error("GIT_PREFLIGHT registry identity probe failed: " + (error.code || error.message));
              // The capture helper preserves bounded stderr; expose the actual
              // Git refusal rather than replacing it with a generic error code.
              if (typeof error.stderr === "string")
                console.error("GIT_PREFLIGHT registry Git stderr: " + error.stderr.slice(0, 4096));
              // Only the disposable, independently created fixture receives
              // its exact safe.directory for this differential read. Neither
              // production registry trust nor the original verdict changes.
              try {
                const trusted = execWithFixedGitFileCapture(pinned,
                  [...fixtureTrust, "--no-optional-locks", "rev-parse", "--show-toplevel"],
                  {cwd:alternative,env:registryEnv,timeout:10000,maxBuffer:16384,windowsHide:true});
                console.log("GIT_PREFLIGHT exact fixture trust read: " + trusted.stdout.trim());
              } catch (fixtureError) {
                console.error("GIT_PREFLIGHT exact fixture trust read: " + (fixtureError.code || fixtureError.message));
                if (typeof fixtureError.stderr === "string")
                  console.error("GIT_PREFLIGHT exact fixture trust stderr: " + fixtureError.stderr.slice(0, 4096));
              }
            }
            // Git files-backend creates leading directories by stat-ing each
            // absolute ancestor. Record the access result for this very job,
            // rather than assuming the scratch directory itself is inaccessible.
            for (let ancestor = alternative, depth = 0;; depth++) {
              try {
                const info = await fsProbe.lstat(ancestor);
                console.log("GIT_PREFLIGHT files ancestor depth=" + depth + " directory=" + info.isDirectory());
              } catch (ancestorError) {
                console.error("GIT_PREFLIGHT files ancestor depth=" + depth + " error=" + (ancestorError.code || ancestorError.message));
              }
              const parent = path.dirname(ancestor);
              if (parent === ancestor) break;
              ancestor = parent;
            }
            const {createNexaProjectRegistry} = await import("../../server/src/nexa-project-registry.mjs");
            const principal = "operator";
            const make = () => createNexaProjectRegistry({
              storageRoot: registryScratch,
              catalog: {world: {root: alternative, remote, branch: "main", profile: "node", legacy: false}},
              authorize: ({principal: caller}) => caller === principal,
              gitExecutable: pinned
            });
            const r = make();
            console.log("GIT_PREFLIGHT reftable-registry-initialize: start");
            await r.initialize({principal});
            console.log("GIT_PREFLIGHT reftable-registry-register: start");
            const project = await r.register({principal, catalog_key: "world", expected_revision: 0});
            console.log("GIT_PREFLIGHT reftable-registry-activate: start");
            await r.activate({principal, project_id: project.project_id, expected_revision: 1});
            const list = await make().list({principal});
            if (list.revision !== 2) throw new Error("REFTABLE_REGISTRY_REVISION_MISMATCH");
            console.log("GIT_PREFLIGHT reftable registry diagnostic: PASS; ordinary files backend still failed");
          } catch (error) {
            console.error("GIT_PREFLIGHT reftable registry diagnostic: " + (error.code || error.message));
          } finally {
            if (childQuiescent) await rm(registryScratch, {recursive:true, force:true});
          }
        } catch (error) {
          console.error("GIT_PREFLIGHT reftable diagnostic: " + error.message);
        }
      }
      // Independent files-backend path diagnostic. Even a successful explicit
      // relative git-dir invocation must not replace the ordinary acceptance.
      if (childQuiescent && original.message === "REVIEWED_GIT_PREFLIGHT_FAILED: init") {
        let relativeScratch;
        try {
          relativeScratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "nexa-git-files-relative-probe-")));
          const explicitDir = ["--git-dir=.git", "--work-tree=."];
          await run("files-relative-init", [...explicitDir, "init", "-b", "main", "--template=", "--ref-format=files"], relativeScratch);
          const fixtureTrust = ["-c", "safe.directory=" + relativeScratch.split(path.sep).join("/")];
          await run("files-relative-commit", [...explicitDir, ...fixtureTrust, "-c", "user.name=Nexa diagnostic", "-c", "user.email=fixture@example.invalid",
            "commit", "--allow-empty", "-m", "isolated relative diagnostic"], relativeScratch);
          await run("files-relative-head", [...explicitDir, ...fixtureTrust, "rev-parse", "--verify", "HEAD"], relativeScratch);
          console.log("GIT_PREFLIGHT files relative diagnostic: PASS; ordinary files init still failed");
        } catch (error) {
          console.error("GIT_PREFLIGHT files relative diagnostic: " + error.message);
        } finally {
          if (relativeScratch && childQuiescent) await rm(relativeScratch, {recursive:true, force:true});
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
