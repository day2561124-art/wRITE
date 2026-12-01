# Verification CI Layering (VA-12)

VA-12 replaces the previous "full suite on every event and every matrix entry" CI policy with layered verification while preserving full-regression evidence.

## Event layers

### Pull request

Pull requests targeting `main` run:

1. an Ubuntu / Node 24 affected gate for the exact GitHub merge candidate;
2. an Ubuntu / Node 18 structural smoke job;
3. a Windows / Node 18 structural smoke job.

The affected gate uses the existing fail-closed affected selector. Unknown, unscoped, or unprovable changes still escalate to `run-all`; CI does not guess a smaller suite.

The workflow does not use top-level `paths` or `paths-ignore` filters. This keeps required PR checks visible even when a change is documentation-heavy.

### Mandatory Pi sidecar integration (pull requests and main pushes)

On Ubuntu and Windows with Node 24, CI installs the pinned dependency lockfile in `scripts/pi-runtime` (separate from root npm), executes the real `runner.mjs status` probe, then runs the SDK/MCP durability test and the Codemode bridge test. The probe is a hard gate: missing packages, unsupported exports, or nonzero status fail CI instead of silently skipping an optional Pi test. This tests CI's installed package, **not** the separate protected Windows production release; that release must still run the same probe before cutover.

### Main push

A push to `main` runs:

- Ubuntu / Node 24 `tests/run-all.mjs` as the post-merge broader regression;
- the same Ubuntu / Windows Node 18 structural smoke matrix.

This retains immediate post-merge regression coverage without multiplying the complete suite across three environments.

### Scheduled full regression

A weekly scheduled run executes the complete `tests/run-all.mjs` suite on the preserved matrix:

- Ubuntu / Node 18;
- Windows / Node 18;
- Ubuntu / Node 24.

This preserves the old cross-platform Full ×3 evidence outside the critical PR path. VA-13 can build telemetry and selector-miss analysis on this lane without changing the PR gate again.

### Manual full / certification

`workflow_dispatch` exposes two explicit purposes:

- `full`: full cross-platform regression;
- `certification`: the same full cross-platform regression plus the explicit Character Memory Core certification audit.

Certification remains an explicit milestone action rather than an ordinary feature-development default. For an acceptance run, select an existing branch or tag and set the optional `expected_commit` input. The job checks that the event and checked-out commit match that SHA before running the complete suite. Full jobs record the checked-out commit and Git tree in the job log.

## Git-range affected detection

`tests/ci-change-detection.mjs` accepts only exact 40-character Git SHA-1 object IDs. It invokes Git without a shell and collects both sides of rename/copy records, so deletions and path moves cannot silently disappear from change evidence.

`tests/run-ci-affected.mjs` then passes the exact changed-path set into the existing affected selector. If `tests/run-all.mjs` changed, it also supplies the exact base-to-candidate zero-context diff so the selector can distinguish reviewed inventory-only edits from runner-semantics changes.

## Safety invariants retained

- Unknown changes still fall back to full regression.
- No certification test is deleted.
- No reliability test is deleted.
- Formal Writer Workbench integration validation is unchanged.
- Journal / transaction / checkpoint / authoritative-remote safety is unchanged.
- `tests/run-all.mjs` itself is not modified by VA-12.
- The active CC-6D declared scope is not touched.
- CI result caching from VA-11 is not enabled in formal CI.
- Full regression remains available on main, schedule, and explicit manual runs.

## GitHub Actions implementation notes

The workflow uses GitHub's native event routing rather than external orchestration. Pull-request change detection checks out full history (`fetch-depth: 0`). It verifies that the checked-out commit matches the GitHub event and that its two parents match the event's PR base and head. It selects tests from the base-to-merge-candidate delta and records the tested commit and tree. A stale candidate, a parent mismatch or tracked worktree changes fail the check. Scheduled workflows run against the latest default-branch commit, making the weekly Full ×3 lane suitable for detecting hidden coupling that focused PR selection missed.

The workflow uses current first-party `actions/checkout@v7` and `actions/setup-node@v7`, with persisted checkout credentials disabled because CI only reads repository history.
