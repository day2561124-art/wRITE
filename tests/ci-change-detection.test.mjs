import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  normalizeCiProjectPath,
  parseNameStatusZ,
  requireGitSha,
  collectCiRangeChangeEvidence,
  verifyCiCheckout,
} from "./ci-change-detection.mjs";

assert.equal(normalizeCiProjectPath(".\\server\\src\\x.mjs"), "server/src/x.mjs");
assert.equal(requireGitSha("A".repeat(40), "base"), "a".repeat(40));
assert.throws(() => requireGitSha("HEAD", "head"), /Invalid head SHA/u);

const parsed = parseNameStatusZ([
  "M",
  "server/src/a.mjs",
  "A",
  "tests/a.test.mjs",
  "R100",
  "server/src/old.mjs",
  "server/src/new.mjs",
  "C095",
  "tests/source.test.mjs",
  "tests/copy.test.mjs",
  "",
].join("\0"));

assert.deepEqual(parsed, [
  "server/src/a.mjs",
  "server/src/new.mjs",
  "server/src/old.mjs",
  "tests/a.test.mjs",
  "tests/copy.test.mjs",
  "tests/source.test.mjs",
]);

const root = await mkdtemp(path.join(os.tmpdir(), "ci-checkout-"));
const git = (...args) => execFileSync(process.platform === "win32" ? "git.exe" : "git", [
  "-c", "user.name=Nexa CI fixture", "-c", "user.email=nexa-ci@fixture.invalid",
  "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${path.join(root, "no-hooks")}`, ...args,
], { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
async function commit(file) {
  await writeFile(path.join(root, file), file + "\n", "utf8");
  git("add", "--", file);
  git("commit", "-m", file);
  return git("rev-parse", "HEAD");
}
try {
  git("init", "-b", "main");
  const ancestor = await commit("ancestor.txt");
  assert.deepEqual((await verifyCiCheckout({ projectRoot: root, expectedCommit: ancestor })).parents, []);
  git("switch", "-c", "candidate");
  const head = await commit("candidate.txt");
  git("switch", "main");
  const base = await commit("base-only.txt");
  git("merge", "--no-ff", "--no-edit", "candidate");
  const expectedCommit = git("rev-parse", "HEAD");
  const identity = await verifyCiCheckout({ projectRoot: root, expectedCommit, baseSha: base, headSha: head });
  assert.deepEqual(identity, { commit_sha: expectedCommit, tree_sha: git("rev-parse", "HEAD^{tree}"), parents: [base, head] });

  const comparedHead = await collectCiRangeChangeEvidence({ projectRoot: root, baseSha: base, headSha: head });
  assert.deepEqual(comparedHead.changed_paths, ["base-only.txt", "candidate.txt"]);
  const comparedMerge = await collectCiRangeChangeEvidence({ projectRoot: root, baseSha: base, headSha: identity.commit_sha });
  assert.deepEqual(comparedMerge.changed_paths, ["candidate.txt"]);

  await assert.rejects(verifyCiCheckout({ projectRoot: root, expectedCommit: head }), /expected commit/u);
  await assert.rejects(verifyCiCheckout({ projectRoot: root, expectedCommit, baseSha: head, headSha: base }),
    /expected PR base and head parents/u);
  await writeFile(path.join(root, "ancestor.txt"), "dirty checkout\n", "utf8");
  await assert.rejects(verifyCiCheckout({ projectRoot: root, expectedCommit }), /clean CI checkout/u);
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log("VA-12 CI change detection contract passed.");
