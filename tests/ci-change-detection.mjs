import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SHA1_PATTERN = /^[a-f0-9]{40}$/iu;

export function normalizeCiProjectPath(value) {
  return String(value ?? "")
    .replaceAll("\\", "/")
    .replace(/^\.\//u, "")
    .replace(/\/{2,}/gu, "/");
}

export function requireGitSha(value, label = "commit") {
  const normalized = String(value ?? "").trim();
  if (!SHA1_PATTERN.test(normalized)) {
    throw new Error(`Invalid ${label} SHA: ${normalized || "<empty>"}`);
  }
  return normalized.toLowerCase();
}

export function parseNameStatusZ(output) {
  const tokens = String(output ?? "").split("\0");
  const changed = new Set();
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    if (!status) continue;
    const kind = status[0];
    if (kind === "R" || kind === "C") {
      const from = normalizeCiProjectPath(tokens[index++] ?? "");
      const to = normalizeCiProjectPath(tokens[index++] ?? "");
      if (from) changed.add(from);
      if (to) changed.add(to);
      continue;
    }
    const filePath = normalizeCiProjectPath(tokens[index++] ?? "");
    if (filePath) changed.add(filePath);
  }
  return [...changed].sort();
}

function runGit(projectRoot, args) {
  return new Promise((resolve, reject) => {
    const executable = process.platform === "win32" ? "git.exe" : "git";
    const child = spawn(executable, args, {
      cwd: path.resolve(projectRoot),
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) {
        reject(new Error(`git ${args[0] ?? "<unknown>"} failed: ${stderr.trim() || `exit ${code}`}`));
        return;
      }
      resolve(stdout);
    });
  });
}

export async function verifyCiCheckout({ projectRoot, expectedCommit, baseSha, headSha } = {}) {
  const expected = requireGitSha(expectedCommit, "expected checkout");
  const output = await runGit(projectRoot, [
    "show", "--no-patch", "--no-notes", "--format=%H%n%T%n%P", "HEAD", "--",
  ]);
  const [actual, tree, parentLine = ""] = output.trimEnd().split(/\r?\n/u);
  const commit = requireGitSha(actual, "checked-out");
  if (commit !== expected) throw new Error("CI checkout does not match the expected commit.");
  const parents = parentLine ? parentLine.split(" ").map(parent => requireGitSha(parent, "parent")) : [];
  if (baseSha !== undefined || headSha !== undefined) {
    const base = requireGitSha(baseSha, "PR base");
    const head = requireGitSha(headSha, "PR head");
    if (parents.length !== 2 || parents[0] !== base || parents[1] !== head) {
      throw new Error("CI merge candidate does not have the expected PR base and head parents.");
    }
  }
  try {
    await runGit(projectRoot, [
      "-c", "core.fsmonitor=false", "diff", "--quiet", "--no-ext-diff", "--no-textconv",
      "--ignore-submodules=none", "HEAD", "--",
    ]);
  } catch (error) {
    throw new Error("Could not verify a clean CI checkout.", { cause: error });
  }
  return Object.freeze({ commit_sha: commit, tree_sha: requireGitSha(tree, "tree"), parents: Object.freeze(parents) });
}

export async function collectCiRangeChangeEvidence({
  projectRoot,
  baseSha,
  headSha,
  runAllPath = "tests/run-all.mjs",
} = {}) {
  const base = requireGitSha(baseSha, "base");
  const head = requireGitSha(headSha, "head");
  const nameStatus = await runGit(projectRoot, [
    "--no-pager",
    "-c",
    "core.fsmonitor=false",
    "diff",
    "--name-status",
    "-z",
    "--find-renames=50%",
    base,
    head,
    "--",
  ]);
  const changedPaths = parseNameStatusZ(nameStatus);
  let runAllDiffText;
  if (changedPaths.includes(runAllPath)) {
    runAllDiffText = await runGit(projectRoot, [
      "--no-pager",
      "-c",
      "core.fsmonitor=false",
      "diff",
      "--no-ext-diff",
      "--no-color",
      "--unified=0",
      base,
      head,
      "--",
      runAllPath,
    ]);
  }
  return Object.freeze({
    base_sha: base,
    head_sha: head,
    changed_paths: Object.freeze(changedPaths),
    run_all_diff_text: runAllDiffText,
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const eventCommit = requireGitSha(process.env.GITHUB_SHA, "GitHub event");
  const requestedCommit = process.env.CI_EXPECTED_COMMIT;
  if (requestedCommit && requireGitSha(requestedCommit, "requested") !== eventCommit) {
    throw new Error("Requested CI commit does not match the GitHub event commit.");
  }
  const identity = await verifyCiCheckout({ projectRoot: process.cwd(), expectedCommit: eventCommit });
  console.log(JSON.stringify(identity));
}
