import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, opendir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertAllowedPathPolicy, assertExistingSafePath, decodeText, isExcludedSearchDirectory, isSecretName,
  isSupportedTextPath } from "./mcp-development-readonly-tools.mjs";
import { controlledProcessEnvironment, redactProcessOutput } from "./process-control.mjs";

import { execWithBoundedPipeDrain } from "./nexa-appcontainer-pipe-drain.mjs";
const execFileAsync = promisify(execFile);
const exec = (file, args, options) => execWithBoundedPipeDrain(file, args, options, { execute: execFileAsync });
const runnerSource = fileURLToPath(new URL("../../scripts/mcp-powershell-appcontainer.cs", import.meta.url));
const fileBytes = 256 * 1024;
const outputBytes = 12 * 1024;
const badWindowsSegment = /[<>:"|?*\u0000-\u001f]|[. ]$|^(?:con(?:in\$|out\$)?|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?:\.|$)/iu;

function hash(value) { return createHash("sha256").update(value).digest("hex"); }
function processText(base64) {
  return redactProcessOutput(Buffer.from(base64, "base64").toString("utf8")).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, "");
}

function relativePath(root, input) {
  const segments = typeof input === "string" ? input.split(/[\\/]/u) : [];
  if (!segments.length || segments.some(segment => !segment || segment === "." || segment === ".."
    || badWindowsSegment.test(segment)) || input.length > 512) throw new Error("INVALID_SANDBOX_PATH");
  const target = path.join(root, ...segments);
  assertAllowedPathPolicy(target, "Sandbox path", root);
  return { target, name: segments.join("/") };
}

function selectedPaths(root, entries, limit, requireText = true) {
  if (!Array.isArray(entries) || entries.length > limit) throw new Error("INVALID_SANDBOX_PATHS");
  const paths = entries.map(entry => relativePath(root, entry));
  if (new Set(paths.map(entry => entry.name.toLowerCase())).size !== paths.length
    || (requireText && paths.some(entry => !isSupportedTextPath(entry.target)))) throw new Error("INVALID_SANDBOX_PATHS");
  return paths;
}

async function selectedSources(root, files, directories) {
  const explicit = selectedPaths(root, files, 64);
  const pending = selectedPaths(root, directories, 8, false);
  const sources = new Map(explicit.map(entry => [entry.name.toLowerCase(), entry]));
  const visited = new Set();
  let entries = 0;
  while (pending.length) {
    const directory = pending.pop();
    if (visited.has(directory.name.toLowerCase())) continue;
    visited.add(directory.name.toLowerCase());
    const info = await assertExistingSafePath(directory.target, "Sandbox directory", root);
    if (!info.isDirectory()) throw new Error("INVALID_SANDBOX_DIRECTORY");
    for await (const item of await opendir(directory.target)) {
      if (++entries > 2048) throw new Error("SANDBOX_DIRECTORY_SCAN_LIMIT");
      if (item.isSymbolicLink() || item.name.toLowerCase() === ".git" || isSecretName(item.name)) continue;
      if (item.isDirectory() && !isExcludedSearchDirectory(item.name)) {
        pending.push(relativePath(root, `${directory.name}/${item.name}`));
      } else if (item.isFile() && isSupportedTextPath(item.name)) {
        const source = relativePath(root, `${directory.name}/${item.name}`);
        const key = source.name.toLowerCase();
        if (sources.has(key) && sources.get(key).name !== source.name) throw new Error("SANDBOX_SOURCE_PATH_COLLISION");
        sources.set(key, source);
        if (sources.size > 512) throw new Error("SANDBOX_SOURCE_LIMIT");
      }
    }
  }
  const additional = [...sources.values()].slice(explicit.length);
  additional.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  return [...explicit, ...additional];
}

async function checkedFile(target, root, limit) {
  await assertExistingSafePath(target, "Sandbox path", root);
  const info = await lstat(target);
  if (!info.isFile() || info.size > limit) throw new Error("INVALID_SANDBOX_FILE");
  const bytes = await readFile(target);
  if (bytes.length > limit) throw new Error("INVALID_SANDBOX_FILE");
  decodeText(bytes, "Sandbox path");
  return bytes;
}

async function stageNodeToolchain(target) {
  const executable = await realpath(process.execPath);
  if (path.basename(executable).toLowerCase() !== "node.exe" || (await lstat(executable)).size > 128 * 1024 * 1024) {
    throw new Error("SANDBOX_NODE_TOOLCHAIN_UNAVAILABLE");
  }
  const npm = path.join(path.dirname(executable), "node_modules", "npm");
  if (path.relative(npm, await realpath(npm)) !== "") throw new Error("SANDBOX_NPM_TOOLCHAIN_UNAVAILABLE");
  const queue = [{ source: npm, destination: path.join(target, "npm") }];
  let count = 0;
  let bytes = 0;
  for (const item of queue) {
    const info = await lstat(item.source);
    if (++count > 4096 || info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error("SANDBOX_NPM_TOOLCHAIN_LIMIT");
    if (info.isDirectory()) {
      await mkdir(item.destination, { recursive: true });
      for (const name of await readdir(item.source)) queue.push({ source: path.join(item.source, name), destination: path.join(item.destination, name) });
    } else {
      bytes += info.size;
      if (bytes > 32 * 1024 * 1024) throw new Error("SANDBOX_NPM_TOOLCHAIN_LIMIT");
      await copyFile(item.source, item.destination);
    }
  }
  await copyFile(executable, path.join(target, "node.exe"));
  await writeFile(path.join(target, "npm.cmd"), '@"%~dp0node.exe" "%~dp0npm\\bin\\npm-cli.js" %*\r\n', { flag: "wx" });
}

// Internal runner selection only. Do not expose reviewedGit or fixed mode
// flags via the PowerShell capability schema. Release configuration owns the
// approved manifest and source directory; workspace content cannot select them.
export function fixedMultiProjectRunnerOptions({fixedMultiProjectCore=false,fixedMultiProjectGit=false,
  fixedHermeticCore=false,fixedVerificationManifest=false,fixedJfixCore=false,fixedJfixGit=false,toolchain,reviewedGit}={}) {
  const flags=[fixedMultiProjectCore,fixedMultiProjectGit,fixedHermeticCore,fixedVerificationManifest,fixedJfixCore,fixedJfixGit];
  const git=fixedMultiProjectGit||fixedJfixGit;
  if(flags.some(x=>typeof x!=="boolean")||flags.filter(Boolean).length>1)
    throw new Error("INVALID_FIXED_APPCONTAINER_PLAN");
  if (git) {
    if(toolchain!=="node+reviewed_git"||!reviewedGit||
      typeof reviewedGit.sourceRoot!=="string"||!path.isAbsolute(reviewedGit.sourceRoot)||
      !Buffer.isBuffer(reviewedGit.manifestBytes)||
      !/^[a-f0-9]{64}$/u.test(reviewedGit.approvedManifestSha256??""))
      throw new Error("REVIEWED_GIT_CONFIGURATION_REQUIRED");
  } else if (reviewedGit!==undefined||toolchain==="node+reviewed_git") {
    throw new Error("INVALID_SANDBOX_TOOLCHAIN");
  }
  if(toolchain!==undefined&&toolchain!=="node"&&toolchain!=="node+reviewed_git")
    throw new Error("INVALID_SANDBOX_TOOLCHAIN");
  if(flags.some(Boolean)&&!git&&toolchain!=="node")throw new Error("INVALID_FIXED_APPCONTAINER_PLAN");
  return Object.freeze({
    fixedNode:flags.some(Boolean),git,
    runnerMode:fixedMultiProjectCore?"fixed-multi-project-core":fixedMultiProjectGit?"fixed-multi-project-git":
      fixedJfixCore?"fixed-jfix-core":fixedJfixGit?"fixed-jfix-git":
      fixedHermeticCore?"fixed-hermetic-core":fixedVerificationManifest?"fixed-verification-manifest":null,
    executionMode:git?"fixed_node_git":"fixed_node",
  });
}

export async function prepareAppContainerPowerShell({ context, cwd, command, timeoutMs,
  sandbox_paths = [], sandbox_directories = [], output_paths = [], toolchain, fixedHermeticCore = false, fixedVerificationManifest = false,
  fixedMultiProjectCore=false,fixedMultiProjectGit=false,fixedJfixCore=false,fixedJfixGit=false,reviewedGit }) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("WINDOWS_APPCONTAINER_UNAVAILABLE");
  const runnerOptions=fixedMultiProjectRunnerOptions({fixedHermeticCore,fixedVerificationManifest,
    fixedMultiProjectCore,fixedMultiProjectGit,fixedJfixCore,fixedJfixGit,toolchain,reviewedGit});
  const fixedNode=runnerOptions.fixedNode;
  if (fixedNode && (cwd !== context.root || output_paths.length !== 0 || sandbox_directories.length !== 0)) {
    throw new Error("INVALID_FIXED_APPCONTAINER_PLAN");
  }
  // The maintenance entrypoint resolves cwd with realpath. Use the same
  // filesystem identity for the trusted workspace root (Windows temp paths
  // can contain short-name aliases). Keep all relative-path policy checks.
  const workspaceRoot = await realpath(context.root);
  const canonicalCwd = await realpath(cwd);
  const sources = await selectedSources(workspaceRoot, sandbox_paths, sandbox_directories);
  const outputs = selectedPaths(workspaceRoot, output_paths, 8);
  if (Buffer.byteLength(JSON.stringify(outputs.map(output => output.name))) > 4096) throw new Error("SANDBOX_OUTPUT_PATH_LIMIT");
  const relativeCwd = path.relative(workspaceRoot, canonicalCwd) || ".";
  if (relativeCwd !== ".") relativePath(workspaceRoot, relativeCwd);
  const tempParent = await realpath(path.resolve(os.tmpdir()));
  const bootstrap = await mkdtemp(path.join(tempParent, "nexa-pi-shell-"));
  const bootstrapIdentity = await lstat(bootstrap, { bigint: true });
  const gitVolume = path.parse(tempParent).root;
  let root = bootstrap, rootIdentity = bootstrapIdentity;
  let stage = path.join(root, "stage");
  let work = path.join(stage, "work");
  let runner = path.join(root, "runner.exe");
  const commandHash = hash(command);
  const before = new Map();
  const inputManifest = [];
  let gitEvidence;
  const env = controlledProcessEnvironment();
  const windows = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR;
  // A native runner failure is not evidence that the same-account profile
  // guardian finished. Keep the exact staging directory until its receipt
  // is available; never claim cleanup on an ambiguous or mismatched marker.
  const guardianMarker = async (name) => {
    const target = path.join(root, name);
    const info = await lstat(target).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return null;
    if (!info.isFile() || info.isSymbolicLink() || info.size > 128) throw new Error("APPCONTAINER_GUARDIAN_MARKER_INVALID");
    return readFile(target, "ascii");
  };
  const awaitGuardianCleanup = async () => {
    const started = await guardianMarker("profile-guardian.started");
    if (started === null) return;
    if (!/^(?:NexaLease|NexaPiShell)[a-f0-9]{32}$/u.test(started)) throw new Error("APPCONTAINER_GUARDIAN_MARKER_INVALID");
    const deadline = Date.now() + 15000;
    do {
      const finished = await guardianMarker("profile-guardian.finished");
      if (finished === "name=" + started + "; cleaned=True" || finished === "name=" + started + "; owned=False") return;
      if (finished !== null && finished.length > 0) throw new Error("APPCONTAINER_GUARDIAN_MARKER_MISMATCH");
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new Error("APPCONTAINER_PROFILE_CLEANUP_UNVERIFIED");
  };
  const { createBoundedCleanup } = await import("./nexa-appcontainer-cleanup-deadline.mjs");
  const checkOwnedRoot = async (target, identity, shortGit) => {
    const info = await lstat(target, { bigint: true }).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return false;
    const parent = shortGit ? gitVolume : tempParent;
    const name = path.basename(target);
    if (path.relative(parent, path.dirname(target)) !== ""
      || !(shortGit ? /^nexa-pi-git-[a-f0-9]{32}$/u.test(name) : name.startsWith("nexa-pi-shell-"))
      || !info.isDirectory() || info.isSymbolicLink()
      || !identity || info.ino === 0n || info.ino !== identity.ino || info.dev !== identity.dev
      || path.relative(target, await realpath(target)) !== "")
      throw new Error("SANDBOX_CLEANUP_PATH_MISMATCH");
    return true;
  };
  const cleanup = createBoundedCleanup({
    checkRoot: async () => {
      const active = await checkOwnedRoot(root, rootIdentity, root !== bootstrap);
      const compile = root === bootstrap ? active : await checkOwnedRoot(bootstrap, bootstrapIdentity, false);
      return active || compile;
    },
    verifyGuardian: awaitGuardianCleanup,
    removeRoot: async () => {
      if (await checkOwnedRoot(root, rootIdentity, root !== bootstrap))
        await rm(root, { recursive: true, force: true, maxRetries: 4 });
      if (root !== bootstrap && await checkOwnedRoot(bootstrap, bootstrapIdentity, false))
        await rm(bootstrap, { recursive: true, force: true, maxRetries: 4 });
    },
  });
  try {
    if (!windows || !path.isAbsolute(windows)) throw new Error("WINDOWS_APPCONTAINER_UNAVAILABLE");
    const compiler = path.join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const compileRunner = () => exec(compiler, ["/nologo", "/target:exe", "/platform:x64", "/out:" + runner, runnerSource],
      { cwd: bootstrap, env, windowsHide: true, timeout: 30_000, maxBuffer: 65_536 });
    // Core also needs a traversable, independently owned job directory
    // for native realpath. Never change ACLs on existing ancestors.
    const shortRoot = runnerOptions.git || fixedMultiProjectCore;
    if (shortRoot) {
      await compileRunner();
      const { randomUUID } = await import("node:crypto");
      const candidate = path.join(gitVolume, "nexa-pi-git-" + randomUUID().replaceAll("-", ""));
      // Only adopt a newly provisioned root after the native helper verifies
      // exclusive creation and its protected owner/DACL. An ambiguous result
      // must not cause the host to delete or populate an unverified path.
      await exec(runner, ["--create-fixed-git-root", candidate],
        { cwd: bootstrap, env, windowsHide: true, timeout: 15_000, maxBuffer: 4096 });
      root = candidate;
      rootIdentity = null;
      rootIdentity = await lstat(root, { bigint: true });
      if (!await checkOwnedRoot(root, rootIdentity, true)) throw new Error("FIXED_GIT_ROOT_UNAVAILABLE");
      const compiled = runner;
      runner = path.join(root, "runner.exe");
      await writeFile(runner, await readFile(compiled), { flag: "wx" });
      stage = path.join(root, "stage");
      work = path.join(stage, "work");
    }
    await mkdir(path.join(work, relativeCwd), { recursive: true });
    await mkdir(path.join(stage, "temp"));
    let total = 0;
    for (const source of sources) {
      const bytes = await checkedFile(source.target, workspaceRoot, fileBytes);
      total += bytes.length;
      if (total > 8 * 1024 * 1024) throw new Error("SANDBOX_SOURCE_LIMIT");
      const target = relativePath(work, source.name).target;
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx" });
      const sha256 = hash(bytes);
      before.set(source.name.toLowerCase(), sha256);
      inputManifest.push({ path: source.name, sha256, bytes: bytes.length });
    }
    for (const entry of outputs) {
      // If an existing host file will be proposed for replacement, capture its
      // exact original bytes even when it wasn't copied into the guest.
      const key = entry.name.toLowerCase();
      if (!before.has(key)) {
        try { before.set(key, hash(await checkedFile(entry.target, workspaceRoot, fileBytes))); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    }
    await writeFile(path.join(stage, "command.txt"), command, { flag: "wx" });
    if (toolchain === "node" || runnerOptions.git) await stageNodeToolchain(path.join(root, "tools"));
    if (runnerOptions.git) {
      // Load only the release-owned module. Do not import from staged work.
      const {stageReviewedGitToolchain}=await import("./nexa-reviewed-git-toolchain.mjs");
      const tools=path.join(root,"tools");
      const staged=await stageReviewedGitToolchain({sourceRoot:reviewedGit.sourceRoot,
        manifestBytes:reviewedGit.manifestBytes,approvedManifestSha256:reviewedGit.approvedManifestSha256,
        stageParent:tools});
      const gitRoot=path.join(tools,"reviewed-git");
      await rename(staged.root,gitRoot);
      gitEvidence=Object.freeze({git_toolchain_manifest_sha256:staged.manifest_sha256,
        git_toolchain_version:staged.version,git_toolchain_file_count:staged.file_count});
    }
    if (!shortRoot) await compileRunner();
  } catch (error) {
    await cleanup();
    throw error;
  }
  const manifest = { input_manifest_sha256: hash(JSON.stringify(inputManifest)), input_file_count: inputManifest.length,
    ...(toolchain ? { toolchain } : {}), ...(fixedNode ? { execution_mode: runnerOptions.executionMode } : {}),
    ...((fixedMultiProjectCore||fixedMultiProjectGit||fixedJfixCore||fixedJfixGit)?{runner_mode:runnerOptions.runnerMode}:{}),
    ...gitEvidence };
  const run = async () => {
    const start = Date.now();
    const base = { elevated: false, command_sha256: commandHash, cwd, timeout_ms: timeoutMs,
      execution_ok: false, ok: false, exit_code: null, timed_out: false, stdout: "", stderr: "",
      stdout_truncated: false, stderr_truncated: false, isolation_mode: "appcontainer", workspace_writes: false, ...manifest };
    let facts;
    try {
      const runnerArgs = [stage, relativeCwd, String(timeoutMs)];
      if (runnerOptions.runnerMode) runnerArgs.push(runnerOptions.runnerMode);
      const { stdout, stderr } = await exec(runner, runnerArgs,
        { cwd: root, env, windowsHide: true, timeout: timeoutMs + 40_000, maxBuffer: 65_536 });
      if (stderr) throw new Error("APPCONTAINER_CLEANUP_UNVERIFIED");
      facts = JSON.parse(stdout);
      if (!["completed", "timeout", "stage_limit"].includes(facts.state)
        || (facts.state === "completed" ? !Number.isSafeInteger(facts.exit_code) : facts.exit_code !== null)) {
        throw new Error("INVALID_APPCONTAINER_RECEIPT");
      }
    } catch (error) {
      return { ...base, duration_ms: Date.now() - start, reason: "APPCONTAINER_RUNNER_FAILED",
        stderr: redactProcessOutput(error.stderr || error.message || "AppContainer runner failed").slice(0, 1024) };
    }
    const artifacts = [];
    let available = outputBytes;
    let artifactFailure = false;
    if (facts.state === "completed") for (const entry of outputs) {
      const source_sha256 = before.get(entry.name.toLowerCase()) ?? null;
      const target = relativePath(work, entry.name).target;
      try {
        const bytes = await checkedFile(target, work, fileBytes);
        const content = decodeText(bytes, "Sandbox output");
        const clean = redactProcessOutput(content) === content;
        const size = Buffer.byteLength(JSON.stringify(JSON.stringify(content)), "utf8");
        const include = clean && size <= available;
        if (include) available -= size;
        artifacts.push({ path: entry.name, source_sha256, sha256: hash(bytes), bytes: bytes.length,
          utf8_bom: bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
          ...(include ? { content } : { content_omitted: clean ? "size_limit" : "sensitive_output" }) });
      } catch (error) {
        const state = error.code === "ENOENT" ? "missing" : "unavailable";
        if (state === "unavailable") artifactFailure = true;
        artifacts.push({ path: entry.name, source_sha256, state });
      }
    }
    return { ...base, duration_ms: Date.now() - start, execution_ok: facts.state === "completed",
      ok: facts.state === "completed" && facts.exit_code === 0 && !artifactFailure,
      exit_code: facts.exit_code, timed_out: facts.state === "timeout",
      stdout: processText(facts.stdout_b64), stderr: processText(facts.stderr_b64),
      stdout_truncated: facts.stdout_truncated, stderr_truncated: facts.stderr_truncated,
      reason: facts.state === "completed" ? (artifactFailure ? "SANDBOX_ARTIFACT_UNAVAILABLE" : null) : facts.state.toUpperCase(),
      artifacts, job_terminated: true };
  };
  return { run, cleanup, manifest };
}
