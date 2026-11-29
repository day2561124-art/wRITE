import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { reviewIndependentVerification } from "../../server/src/mcp-independent-verification-evidence.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const nowMs = 1795755600000;
const candidate = { integration_candidate_id: "dev_integration_20261127-050000_aabbccddeeff",
  revision: 4, integration_commit: "1".repeat(40), source_head: "2".repeat(40), target_head: "3".repeat(40) };
const required = [
  { suite: "all", platform: "linux", workflow_sha256: "a".repeat(64) },
  { suite: "mcp_pi_postseal", platform: "windows", workflow_sha256: "b".repeat(64) },
];
const expected = { repository: "day2561124-art/wRITE", candidate, required,
  issuer: "independent-fixture", max_age_ms: 600000 };
function body() {
  return { schema_version: 1, issuer: expected.issuer, repository: expected.repository,
    candidate: structuredClone(candidate), issued_at_ms: nowMs - 1000, expires_at_ms: nowMs + 1000,
    results: required.map((row, index) => ({ ...row, commit: candidate.integration_commit,
      run_id: 111, job_id: 222 + index, run_attempt: 1, completed_at_ms: nowMs - 2000,
      execution_ok: true, passed: true, timed_out: false, skipped: false, exit_code: 0 })) };
}
function signed(value, key = privateKey) {
  const payload = typeof value === "string" ? value : JSON.stringify(value);
  return { payload, signature: sign(null, Buffer.from(payload), key).toString("base64url") };
}
function review(envelope, overrides = {}) {
  return reviewIndependentVerification({ envelope, expected, pinnedPublicKey: publicKey, nowMs, ...overrides });
}
test("independent evidence binds exact candidate and complete suite/platform plan, not execution permission", () => {
  const r = review(signed(body()));
  assert.equal(r.verified, true);
  assert.equal(r.execution_authorized, false);
  assert.equal(r.integration_commit, candidate.integration_commit);
  assert.equal(r.candidate_revision, candidate.revision);
  assert.equal(r.suite_count, 2);
  assert.match(r.receipt_sha256, /^[a-f0-9]{64}$/u);
});
test("forged, substituted and ambiguous signed evidence cannot satisfy the gate", () => {
  const other = generateKeyPairSync("ed25519");
  assert.equal(review(signed(body(), other.privateKey)).code, "VERIFICATION_SIGNATURE_INVALID");
  const env = signed(body());
  assert.equal(review({ ...env, payload: env.payload.replace('"revision":4', '"revision":5') }).code, "VERIFICATION_SIGNATURE_INVALID");
  const duplicate = JSON.stringify(body()).replace('"schema_version":1', '"schema_version":1,"schema_version":1');
  assert.equal(review(signed(duplicate)).code, "INVALID_VERIFICATION_PAYLOAD");
  assert.equal(review(env, { pinnedPublicKey: undefined }).verified, false);
});
test("stale candidate, stale run, missing full suite, failed, skipped and wrong workflow reject independently", () => {
  const mutations = [
    [b => { b.candidate.revision++; }, "VERIFICATION_CANDIDATE_MISMATCH"],
    [b => { b.results[0].commit = "9".repeat(40); }, "VERIFICATION_CANDIDATE_MISMATCH"],
    [b => { b.results[0].completed_at_ms = nowMs - 600001; }, "INVALID_VERIFICATION_JOB"],
    [b => { b.expires_at_ms = nowMs; }, "VERIFICATION_RECEIPT_EXPIRED"],
    [b => { b.results.shift(); }, "VERIFICATION_COVERAGE_MISMATCH"],
    [b => { b.results[0] = { ...b.results[1] }; }, "VERIFICATION_COVERAGE_MISMATCH"],
    [b => { b.results[0].suite = "mcp_hermetic_core"; }, "VERIFICATION_COVERAGE_MISMATCH"],
    [b => { b.results[0].workflow_sha256 = "c".repeat(64); }, "VERIFICATION_COVERAGE_MISMATCH"],
    [b => { b.results[0].passed = false; }, "VERIFICATION_SUITE_FAILED"],
    [b => { b.results[0].skipped = true; }, "VERIFICATION_SUITE_FAILED"],
    [b => { b.results[0].timed_out = true; }, "VERIFICATION_SUITE_FAILED"],
    [b => { b.results[0].exit_code = 1; }, "VERIFICATION_SUITE_FAILED"],
    [b => { b.repository = "another/repository"; }, "VERIFICATION_CANDIDATE_MISMATCH"],
  ];
  for (const [mutate, code] of mutations) {
    const value = body(); mutate(value);
    const r = review(signed(value));
    assert.equal(r.code, code);
    assert.equal(r.verified, false);
    assert.equal(r.execution_authorized, false);
  }
});
test("unbound or duplicate trusted required plan cannot accept evidence", () => {
  for (const plan of [undefined, { ...expected, required: [] }, { ...expected, required: [required[0], required[0]] }]) {
    assert.equal(review(signed(body()), { expected: plan }).code, "INVALID_TRUSTED_VERIFICATION_PLAN");
  }
});

test("host observer records signed evidence in real Journal without changing candidate readiness", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const { createDevOperationJournalService } = await import("../../server/src/mcp-development-journal-tools.mjs");
  const { createIndependentVerificationObserver } = await import("../../server/src/mcp-independent-verification-observer.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "r16-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = createDevOperationJournalService({ storageRoot: root });
  const state = { ...candidate, workspace_id: "dev_workspace_" + "a".repeat(24),
    workstream_id: "dev_workstream_20261127-050000_aabbccddeeff", state: "preflight_passed" };
  const policy = { repository: expected.repository, issuer: expected.issuer, required, max_age_ms: expected.max_age_ms };
  const request = { integration_candidate_id: candidate.integration_candidate_id, expected_revision: candidate.revision };
  let reads = 0;
  const make = overrides => createIndependentVerificationObserver({
    getCandidate: async () => structuredClone(state), resolvePolicy: async () => policy,
    readEnvelope: async observed => { reads++; assert.deepEqual(observed, candidate); return signed(body()); },
    pinnedPublicKey: publicKey, clock: () => nowMs, journal, ...overrides,
  });
  const observer = make();
  assert.equal((await observer({ ...request, publicKey })).verified, false);
  assert.equal(reads, 0);
  const accepted = await observer(request);
  assert.equal(accepted.verified, true);
  assert.equal(accepted.execution_authorized, false);
  assert.equal(accepted.observation_only, true);
  assert.equal(state.state, "preflight_passed");
  const reopened = createDevOperationJournalService({ storageRoot: root });
  const records = (await reopened.verify()).events;
  const events = records.filter(e => e.operation_id === accepted.operation_id);
  assert.equal(events.length, 2);
  assert.equal(events[1].operation_type, "independent_verification_observation");
  assert.equal(events[1].result.receipt_sha256, accepted.receipt_sha256);
  assert.equal(events[1].result.execution_authorized, false);
  assert.equal(events[1].result.passed, undefined);
  assert.equal(events[1].workspace_id, state.workspace_id);
  assert.equal(events[1].links.some(l => l.integration_candidate_id === candidate.integration_candidate_id), true);
  assert.equal(events[1].links.some(l => l.commit === candidate.integration_commit), true);
  assert.equal((await reopened.status()).chain_verified, true);
  assert.equal((await reopened.status()).active_operation_count, 0);
  const baseline = records.length;
  const raced = make({ readEnvelope: async () => { state.revision++; return signed(body()); } });
  assert.equal((await raced(request)).code, "VERIFICATION_CANDIDATE_STALE");
  state.revision = candidate.revision;
  const forged = make({ readEnvelope: async () => signed(body(), generateKeyPairSync("ed25519").privateKey) });
  assert.equal((await forged(request)).code, "VERIFICATION_SIGNATURE_INVALID");
  let policyReads = 0;
  const changed = make({ resolvePolicy: async () => ({ ...policy, max_age_ms: policy.max_age_ms - (policyReads++ ? 1 : 0) }) });
  assert.equal((await changed(request)).code, "VERIFICATION_POLICY_CHANGED");
  assert.equal((await reopened.verify()).events.length, baseline);
  const journalFailure = make({ journal: { begin: async () => { throw Error("fixture journal unavailable"); },
    complete: async () => assert.fail("must not publish success") } });
  await assert.rejects(journalFailure(request), /fixture journal unavailable/);
});

test("stored immutable receipts are re-verified by a restarted consumer", async t => {
  const { mkdtemp, realpath, readdir, readFile, writeFile, rm, mkdir, link } = await import("node:fs/promises");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const { createIndependentCandidateEvidenceGate } = await import("../../server/src/mcp-independent-verification-candidate.mjs");
  const { createIndependentReceiptPublisher, createIndependentReceiptReader, createIndependentReceiptPublicationRecovery } = await import("../../server/src/mcp-independent-verification-receipt-store.mjs");
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(),"r16-receipt-exchange-")));
  t.after(() => rm(root,{recursive:true,force:true}));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const now = Date.now();
  let time = now;
  let allowed = true;
  const candidate = { integration_candidate_id: "dev_integration_20261127-010000_aabbccddeeff",
    revision:2,integration_commit:"1".repeat(40),source_head:"1".repeat(40),target_head:"2".repeat(40) };
  const row={suite:"all",platform:"linux",workflow_sha256:"3".repeat(64)};
  const policy={repository:"owner/disposable",issuer:"fixture-issuer",max_age_ms:60000,required:[row]};
  const plan={required_suites:["all"]};
  const expiresAt=now+30000;
  const envelope=jobId=>signed({
    schema_version:1,repository:policy.repository,issuer:policy.issuer,candidate,
    issued_at_ms:now,expires_at_ms:expiresAt,
    results:[{...row,commit:candidate.integration_commit,run_id:10,job_id:jobId,run_attempt:1,
      completed_at_ms:now-2000,execution_ok:true,passed:true,timed_out:false,skipped:false,exit_code:0}],
  },privateKey);
  const originalEnvelope=envelope(20);
  const assertProtectedDirectory=async({directory,role})=>allowed&&directory===root&&["issuer","consumer"].includes(role);
  const publish=createIndependentReceiptPublisher({root,assertProtectedDirectory,pinnedPublicKey:publicKey,
    resolveExpected:async c=>({...policy,candidate:c}),clock:()=>time});
  const reader=()=>createIndependentReceiptReader({root,assertProtectedDirectory});
  await assert.rejects(reader()(candidate),{code:"ENOENT"});
  const published=await publish(candidate,originalEnvelope);
  assert.equal(published.created,true);
  assert.equal(published.execution_authorized,false);
  assert.equal((await publish(candidate,originalEnvelope)).created,false);
  assert.equal((await readdir(root)).length,1);
  const name=(await readdir(root))[0];
  const file=path.join(root,name);
  const original=await readFile(file);
  assert.deepEqual(await reader()(candidate),originalEnvelope);
  const makeGate=()=>createIndependentCandidateEvidenceGate({policy:{repository:policy.repository,issuer:policy.issuer,
    max_age_ms:policy.max_age_ms,suite_workflows:policy.required,additional_required:[]},
    pinnedPublicKey:publicKey,readEnvelope:reader(),clock:()=>time});
  const proof=await makeGate().reviewForValidation({...candidate,state:"preflight_passed"},plan);
  assert.equal(proof.verified,true);
  assert.equal(proof.execution_authorized,false);
  assert.equal(proof.receipt_sha256,published.receipt_sha256);
  await assert.rejects(publish(candidate,envelope(21)),{code:"INDEPENDENT_RECEIPT_CONFLICT"});
  assert.deepEqual(await readFile(file),original);
  await assert.rejects(publish(candidate,{...originalEnvelope,signature:"A".repeat(86)}),{code:"INDEPENDENT_RECEIPT_PROOF_INVALID"});
  assert.deepEqual(await readFile(file),original);
  await assert.rejects(reader()({...candidate,revision:3}),{code:"ENOENT"});
  await assert.rejects(reader()({...candidate,integration_candidate_id:"../other"}),{code:"INDEPENDENT_RECEIPT_IDENTITY_INVALID"});
  allowed=false;
  await assert.rejects(reader()(candidate),{code:"INDEPENDENT_RECEIPT_DIRECTORY_UNVERIFIED"});
  allowed=true;
  const alias=path.join(root,"unexpected-hardlink");
  await link(file,alias);
  await assert.rejects(reader()(candidate),{code:"INDEPENDENT_RECEIPT_FILE_UNVERIFIED"});
  await rm(alias);
  // Simulate the exact on-disk state left by a publisher interrupted after
  // atomic link but before unlink. The consumer cannot use it prematurely.
  const temporary = path.join(root, "." + name + ".aabbccdd-1234-4567-8899-aabbccddeeff.tmp");
  await link(file, temporary);
  let leaseAvailable = false;
  const recover = createIndependentReceiptPublicationRecovery({root,assertProtectedDirectory,pinnedPublicKey:publicKey,
    resolveExpected:async c=>({...policy,candidate:c}),clock:()=>time,
    withQuiescentPublisher:async action=>{
      if (!leaseAvailable) throw Error("PUBLISHER_ACTIVE");
      return action();
    }});
  await assert.rejects(reader()(candidate),{code:"INDEPENDENT_RECEIPT_FILE_UNVERIFIED"});
  await assert.rejects(recover(candidate),/PUBLISHER_ACTIVE/);
  leaseAvailable=true;
  allowed=false;
  await assert.rejects(recover(candidate),{code:"INDEPENDENT_RECEIPT_DIRECTORY_UNVERIFIED"});
  allowed=true;
  await link(file,alias);
  await assert.rejects(recover(candidate),{code:"INDEPENDENT_RECEIPT_RECOVERY_UNVERIFIED"});
  await rm(alias);
  time=expiresAt;
  await assert.rejects(recover(candidate),{code:"INDEPENDENT_RECEIPT_PROOF_INVALID"});
  time=now;
  assert.equal((await recover(candidate)).recovered,true);
  assert.deepEqual(await readdir(root),[name]);
  assert.deepEqual(await readFile(file),original);
  assert.deepEqual(await reader()(candidate),originalEnvelope);
  await assert.rejects(recover(candidate),{code:"INDEPENDENT_RECEIPT_RECOVERY_UNVERIFIED"});
  // Actual on-disk tampering is still rejected by the signature consumer.
  await writeFile(file,JSON.stringify({...originalEnvelope,signature:"A".repeat(86)}));
  assert.equal((await makeGate().reviewForValidation({...candidate,state:"preflight_passed"},plan)).verified,false);
  await writeFile(file,original);
  time=expiresAt;
  assert.equal((await makeGate().reviewForValidation({...candidate,state:"preflight_passed"},plan)).code,"VERIFICATION_RECEIPT_EXPIRED");
  await assert.rejects(publish(candidate,originalEnvelope),{code:"INDEPENDENT_RECEIPT_PROOF_INVALID"});
});

test("protected outcome source selects only exact attempt files and rejects aliases and oversized evidence",async t=>{
  const {mkdtemp,realpath,writeFile,link,rm}=await import("node:fs/promises");
  const {default:os}=await import("node:os");
  const {default:path}=await import("node:path");
  const {createIndependentOutcomeAttestationReader,independentOutcomeAttestationFilename}=
    await import("../../server/src/mcp-independent-verification-receipt-store.mjs");
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),"r16-supervisor-source-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const binding={suite:"all",platform:"linux",workflow_sha256:"1".repeat(64),commit:"2".repeat(40),
    run_id:111,job_id:222,run_attempt:2,completed_at_ms:1795755600000};
  const name=independentOutcomeAttestationFilename(binding);
  assert.match(name,/^outcome-[a-f0-9]{64}\.json$/u);
  assert.equal(independentOutcomeAttestationFilename(Object.fromEntries(Object.entries(binding).reverse())),name);
  assert.notEqual(independentOutcomeAttestationFilename({...binding,run_attempt:3}),name);
  assert.throws(()=>independentOutcomeAttestationFilename({...binding,suite:"../escape"}),/INDEPENDENT_OUTCOME_BINDING_INVALID/);
  let allowed=true;
  const read=createIndependentOutcomeAttestationReader({root,assertProtectedDirectory:async({directory,role})=>
    directory===root&&role==="outcome_consumer"&&allowed});
  const file=path.join(root,name);
  const envelope={payload:"untrusted-until-signature-review",signature:"test"};
  await assert.rejects(read(binding),{code:"ENOENT"});
  await writeFile(file,JSON.stringify(envelope),{flag:"wx"});
  assert.deepEqual(await read(binding),envelope);
  await assert.rejects(read({...binding,run_attempt:3}),{code:"ENOENT"});
  allowed=false;
  await assert.rejects(read(binding),{code:"INDEPENDENT_RECEIPT_DIRECTORY_UNVERIFIED"});
  allowed=true;
  const alias=path.join(root,"alias.json");
  await link(file,alias);
  await assert.rejects(read(binding),{code:"INDEPENDENT_RECEIPT_FILE_UNVERIFIED"});
  await rm(alias);
  await writeFile(file,JSON.stringify({payload:"x".repeat(101*1024),signature:"test"}));
  await assert.rejects(read(binding),{code:"INDEPENDENT_RECEIPT_FILE_UNVERIFIED"});
  await writeFile(file,JSON.stringify({...envelope,extra:"unexpected"}));
  await assert.rejects(read(binding),{code:"INDEPENDENT_RECEIPT_FORMAT_INVALID"});
});


test("pinned production consumer uses immutable manifest, enrolled identity and reviewed ACLs; drift never falls back", async t => {
  const { mkdtemp, mkdir, writeFile, readFile, rm, realpath } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const { createPinnedIndependentConsumerBinding, loadProductionIndependentConsumerGate } =
    await import("../../server/src/mcp-independent-verification-consumer-binding.mjs");
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(),"r16-consumer-binding-")));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const receiptRoot=path.join(dir,"receipts"), manifest=path.join(dir,"consumer.json");
  await mkdir(receiptRoot);
  const parents=[];
  for(let p=dir;;p=path.dirname(p)){parents.unshift(p);if(path.dirname(p)===p)break;}
  const paths=[...parents,manifest,receiptRoot];
  const hash=v=>createHash("sha256").update(v).digest("hex");
  const enrolledSid="S-1-5-21-100-200-300-1001";
  const descriptors=paths.map((_,i)=>"fixture-reviewed-descriptor-"+i);
  let actualSid=enrolledSid, admin=false, changed=false;
  const inspect=actualPaths=>{
    assert.deepEqual(actualPaths,paths);
    return {sid:actualSid,administrator:admin,entries:actualPaths.map((p,i)=>({
      path:p,directory:p!==manifest,sddl:descriptors[i]+(changed&&p===receiptRoot?"-drift":"")
    }))};
  };
  const cfg={schema_version:1,consumer_sid:enrolledSid,
    issuer_public_key:publicKey.export({format:"pem",type:"spki"}).toString(),
    policy:{repository:expected.repository,issuer:expected.issuer,max_age_ms:expected.max_age_ms,
      suite_workflows:required,additional_required:[]},acl_sha256:descriptors.map(hash)};
  const raw=Buffer.from(JSON.stringify(cfg),"utf8");
  await writeFile(manifest,raw);
  const receiptFile=path.join(receiptRoot,candidate.integration_candidate_id+".r"+candidate.revision+"."+candidate.integration_commit+".json");
  await writeFile(receiptFile,JSON.stringify(signed(body())));
  const opts={directory:dir,manifestSha256:hash(raw),inspect,clock:()=>nowMs};
  const state={...candidate,state:"preflight_passed"};
  const plan={required_suites:required.map(v=>v.suite)};
  const gate=createPinnedIndependentConsumerBinding(opts);
  const good=await gate.reviewForValidation(state,plan);
  assert.equal(good.verified,true);
  assert.equal(good.execution_authorized,false);
  const ready={...state,state:"ready",revision:state.revision+3};
  assert.equal((await gate.reviewForApply(ready,plan,good.evidence_reference)).verified,true);
  assert.throws(()=>createPinnedIndependentConsumerBinding({...opts,manifestSha256:"0".repeat(64)}),/UNVERIFIED/);
  changed=true;
  assert.equal((await gate.reviewForValidation(state,plan)).verified,false);
  assert.equal((await gate.reviewForApply(ready,plan,good.evidence_reference)).verified,false);
  assert.throws(()=>createPinnedIndependentConsumerBinding(opts),/UNVERIFIED/);
  changed=false; actualSid="S-1-5-21-100-200-300-1002";
  assert.equal((await gate.reviewForValidation(state,plan)).verified,false);
  actualSid=enrolledSid; admin=true;
  assert.equal((await gate.reviewForValidation(state,plan)).verified,false);
  admin=false;
  await writeFile(manifest,JSON.stringify({...cfg,consumer_sid:"S-1-5-21-1-2-3-4"}));
  assert.equal((await gate.reviewForValidation(state,plan)).verified,false);
  await writeFile(manifest,raw);
  assert.deepEqual(await readFile(manifest),raw);
  assert.equal((await gate.reviewForValidation(state,plan)).verified,true);
  assert.equal(loadProductionIndependentConsumerGate({environment:{}}),undefined);
  const invalid=loadProductionIndependentConsumerGate({environment:{NEXA_INDEPENDENT_VERIFICATION_CONSUMER_SHA256:"invalid"}});
  assert.deepEqual(await invalid.reviewForValidation(state,plan),{
    verified:false,execution_authorized:false,code:"INDEPENDENT_CONSUMER_BINDING_UNVERIFIED"});
  assert.equal((await invalid.reviewForApply(ready,plan,good.evidence_reference)).verified,false);
});

test("Windows native consumer probe reads real identity and ACL without writing", {skip:process.platform!=="win32"}, async t => {
  const { mkdtemp, writeFile, rm, realpath } = await import("node:fs/promises");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const { inspectWindowsConsumerAcl } = await import("../../server/src/mcp-independent-verification-consumer-binding.mjs");
  const dir=await realpath(await mkdtemp(path.join(os.tmpdir(),"r16-native-acl-")));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"consumer.json");
  await writeFile(file,"synthetic");
  const result=inspectWindowsConsumerAcl([dir,file],process.env.SystemRoot);
  assert.match(result.sid,/^S-1-/);
  assert.equal(typeof result.administrator,"boolean");
  assert.deepEqual(result.entries.map(v=>[v.path,v.directory]),[[dir,true],[file,false]]);
  assert.ok(result.entries.every(v=>typeof v.sddl==="string"&&v.sddl.includes("D:")));
});
