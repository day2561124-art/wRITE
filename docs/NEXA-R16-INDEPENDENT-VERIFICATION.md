# R16 independent full verification

Nexa uses the existing GitHub Actions workflow for remote project checks. The independent verification experiments documented below are retired as release prerequisites.

## Current verification paths

- For remote changes, use the existing project validation workflow. Record the exact tested commit and Git tree, the workflow run, the relevant jobs and their conclusions. Keep the pull request's affected tests and the post-merge regression tied to the commits they checked.
- The protected Windows dispatcher runs the fixed `mcp_hermetic_core` and `mcp_hermetic_manifest` suites in the existing AppContainer. `verification.affected`, `verification.full` and `git.integration_validate` remain unavailable on that dispatcher. GitHub CI results belong to the remote workflow record. Local validation requires successful execution through its applicable isolated runner.

## Compatibility with existing integration records

The optional consumer and its receipt validation, recovery and apply checks still have runtime callers. The consumer loader uses a protected launcher pin. Without a pin, the integration service uses its existing local validation path. An invalid configured pin denies independent validation and apply. A candidate recorded with independent evidence still requires the original evidence and Journal checks during apply. The remaining [evidence regression workflow](../.github/workflows/r16-independent-verification.yml) covers these paths with fixtures.

GitHub provider conclusions are kept as provider results. Independent outcomes and local test results have their own evidence requirements.

## Retired experiments

The hosted Windows pilots, native prototype observer, Azure Batch probe, separate host-enrollment preparation and provider-side verifier and issuer are preserved in Git history. The runtime keeps its read-only path for existing validated receipts. [PR #180](https://github.com/day2561124-art/wRITE/pull/180) recorded an isolated host-directory preparation fixture. [PR #181](https://github.com/day2561124-art/wRITE/pull/181) closed unmerged. The protected consumer compatibility checks do not require continuation of that deployment.

## Verified implementation baseline

- #137: typed managed integration preparation/validation, exact scope and positive Journal evidence, fail-closed capability availability. Full affected/all, Session 0 and Journal scale passed.
- #138: signed Ed25519 verification, trusted read-only GitHub collector and transport, candidate observation without authority. Full affected/all and both platform fixtures passed.
- #139: exact registered candidate and immutable Git delta, original risk-routed suites, receipt and policy recheck. Full affected/all and historical preflight recovery passed.
- #140: opt-in independent adoption, original local Git worktree/clean/diff/cleanup gates, signed remote evidence recorded separately from local test execution. Ready publication follows a durable terminal. Apply rechecks the proof and Journal. Independent interrupted validation retires the candidate without replay or inferred success. Exact tested head e890821e9ae46d59e935aebdc64ffbf408bf8b37: workflow 45955068591 (17 fixture tests per platform), 45955068617 (Session 0), 45955068596 (Journal scale), 45955068637 (full affected/all, six executed jobs). Merged main c7777a44990695e0d021b13a78204d66ad57fd95, identical tree.
