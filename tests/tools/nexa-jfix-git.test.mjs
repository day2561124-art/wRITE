// Fixed release-selected J-FIX service entrypoint.
// Native host must stage and validate the reviewed Git toolchain.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Configure independent fixture storage before evaluating any service imports.
// This also prevents accidental use of a managed project root outside staging.
// Node's JS realpath traverses drive ancestors that AppContainer cannot read.
// Native realpath resolves the granted scratch directory by handle instead.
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
