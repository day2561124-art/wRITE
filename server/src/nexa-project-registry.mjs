import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, realpath, readFile, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { fingerprintMcpMutationRequest } from "./mcp-operation-reconciliation-context.mjs";

import { execWithBoundedPipeDrain, execWithFixedGitFileCapture, usesFixedGitFileCapture } from "./nexa-appcontainer-pipe-drain.mjs";
const execFileAsync = promisify(execFile);
const exec = (file, args, options) => usesFixedGitFileCapture(file)
  ? execWithFixedGitFileCapture(file, args, options)
  : execWithBoundedPipeDrain(file, args, options, { execute: execFileAsync });
const legacyId = "writer_workbench";
const projectPattern = /^nexa_project_[a-f0-9]{32}$/u;
const repositoryPattern = /^nexa_repository_[a-f0-9]{32}$/u;
const remotePattern = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+\.git$/u;
const states = new Set(["registered", "active", "retired"]);
const keys = (o, names) => o !== null && typeof o === "object" && !Array.isArray(o) &&
  Object.keys(o).sort().join(",") === [...names].sort().join(",");
const id = prefix => prefix + randomUUID().replaceAll("-", "");
const hash = x => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const fail = code => { throw Object.assign(new Error(code), { code }); };
const comparable = p => process.platform === "win32" ? p.toLowerCase() : p;
const same = (a,b) => comparable(a) === comparable(b);
const within = (a,b) => {
  const rel = path.relative(comparable(a), comparable(b));
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
};
const overlaps = (a,b) => within(a,b) || within(b,a);
const rootKeys = ["schema_version","revision","projects"];
const recordKeys = ["project_id","repository_id","catalog_key","root","git_identity","remote","branch","profile","state","revision"];
function validRemote(v) {
  return typeof v === "string" && remotePattern.test(v) && !v.includes("/../") && !v.includes("/./");
}
function validBranch(v) {
  return typeof v === "string" && v.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(v) &&
    !v.includes("..") && !v.includes("//") && !v.endsWith("/") &&
    v.split("/").every(part => !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}
function requireDirectoryName(v) {
  if (typeof v !== "string" || !path.isAbsolute(v) || path.resolve(v) === path.parse(v).root)
    fail("INVALID_ROOT");
  return path.resolve(v);
}
async function directory(v) {
  const p = requireDirectoryName(v);
  const st = await lstat(p);
  if (!st.isDirectory() || st.isSymbolicLink() || !same(p, await realpath(p))) fail("UNSAFE_ROOT");
  return p;
}
async function gitIdentity(root) {
  const git = await directory(path.join(root, ".git"));
  const st = await lstat(git, {bigint:true});
  if (st.ino === 0n) fail("UNVERIFIABLE_GIT_IDENTITY");
  return String(st.dev) + ":" + String(st.ino);
}
function validateRegistry(payload) {
  if (!keys(payload,rootKeys) || payload.schema_version !== 1 ||
      !Number.isSafeInteger(payload.revision) || payload.revision < 0 || !Array.isArray(payload.projects))
    fail("CORRUPT_REGISTRY");
  const ps = payload.projects;
  for (const r of ps) {
    if (!keys(r,recordKeys) || !(r.project_id === legacyId || projectPattern.test(r.project_id)) ||
        !repositoryPattern.test(r.repository_id) || typeof r.catalog_key !== "string" ||
        typeof r.root !== "string" || !path.isAbsolute(r.root) || path.resolve(r.root) !== r.root ||
        typeof r.git_identity !== "string" || !/^\d+:\d+$/u.test(r.git_identity) ||
        !validRemote(r.remote) || !validBranch(r.branch) || typeof r.profile !== "string" ||
        !states.has(r.state) || !Number.isSafeInteger(r.revision) || r.revision < 1 || r.revision > payload.revision)
      fail("CORRUPT_REGISTRY");
  }
  for (let i=0;i<ps.length;i++) for (let j=i+1;j<ps.length;j++) {
    const a=ps[i],b=ps[j];
    if (a.project_id===b.project_id || a.repository_id===b.repository_id || a.catalog_key===b.catalog_key ||
        a.git_identity===b.git_identity || a.remote.toLowerCase()===b.remote.toLowerCase() || overlaps(a.root,b.root))
      fail("CORRUPT_REGISTRY");
  }
  return payload;
}
function publicRecord(r) {
  const {project_id,repository_id,state,revision,remote,branch,profile}=r;
  return {project_id,repository_id,state,revision,remote,branch,profile};
}
function requireRevision(actual, expected) {
  if (!Number.isSafeInteger(expected) || actual!==expected) fail("STALE_REGISTRY_REVISION");
}

// Host-only composition API. Catalog and authorization callback MUST be supplied
// by trusted configuration; never expose them as caller-controlled MCP arguments.
export function createNexaProjectRegistry({storageRoot, catalog, authorize, acquireRetirementFence, initialProjectStores, gitExecutable="git"}={}) {
  const store = requireDirectoryName(storageRoot);
  if (!catalog || typeof catalog !== "object" || typeof authorize !== "function" ||
      typeof gitExecutable !== "string" || !gitExecutable) fail("HOST_CONFIGURATION_REQUIRED");
  const configs = new Map();
  for (const [key,v] of Object.entries(catalog)) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(key) || !v || !validRemote(v.remote) ||
        !validBranch(v.branch) || typeof v.profile !== "string" || !v.profile ||
        (v.legacy !== undefined && typeof v.legacy !== "boolean")) fail("INVALID_CATALOG");
    const root = requireDirectoryName(v.root);
    if (overlaps(store,root)) fail("STATE_REPOSITORY_OVERLAP");
    if (v.legacy && key !== legacyId) fail("INVALID_LEGACY_BINDING");
    for (const prior of configs.values())
      if (overlaps(root,prior.root) || v.remote.toLowerCase()===prior.remote.toLowerCase()) fail("CATALOG_COLLISION");
    configs.set(key,Object.freeze({root,remote:v.remote,branch:v.branch,profile:v.profile,legacy:v.legacy===true}));
  }
  // Optional trusted host configuration. Never accept roots in activate().
  let bases;
  if(initialProjectStores!==undefined){
    const names=["stateRoot","worktreeRoot","policyRoot"];
    if(!keys(initialProjectStores,names))fail("HOST_CONFIGURATION_REQUIRED");
    bases=names.map(k=>requireDirectoryName(initialProjectStores[k]));
    const all=[store,...configs.values()].map(c=>typeof c==="string"?c:c.root);
    for(const base of bases){
      if(all.some(root=>overlaps(root,base)))fail("STATE_REPOSITORY_OVERLAP");
      all.push(base);
    }
  }
  const file=path.join(store,"registry.json"), lock=path.join(store,"registry.lock");
  async function allowed(principal,action,target=null) {
    if (typeof principal !== "string" || !principal || await authorize({principal,action,target}) !== true)
      fail("PERMISSION_DENIED");
  }
  async function safeFile(p) {
    const st=await lstat(p);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || !same(p,await realpath(p))) fail("UNSAFE_REGISTRY_FILE");
  }
  async function load() {
    await directory(store);
    try {
      await safeFile(file);
      const wrapper=JSON.parse(await readFile(file,"utf8"));
      if (!keys(wrapper,["payload","sha256"]) || wrapper.sha256!==hash(wrapper.payload)) fail("CORRUPT_REGISTRY");
      return validateRegistry(wrapper.payload);
    } catch(e) {
      if (e.code==="ENOENT") fail("REGISTRY_NOT_INITIALIZED");
      if (e instanceof SyntaxError) fail("CORRUPT_REGISTRY");
      throw e;
    }
  }
  async function assertUnlocked() {
    try { await lstat(lock); fail("REGISTRY_LOCKED"); }
    catch (e) { if (e.code!=="ENOENT") throw e; }
  }
  async function locked(fn) {
    await directory(store);
    let handle;
    try { handle=await open(lock,"wx",0o600); }
    catch(e) { if(e.code==="EEXIST") fail("REGISTRY_LOCKED"); throw e; }
    try { return await fn(); }
    finally { await handle.close(); await unlink(lock); }
  }
  // One physical, project-specific exclusion point, shared by every registry
  // instance using this trusted storage root. Interrupted owners are never
  // inferred dead from age or removed automatically.
  async function acquireLifecycle(projectId,{allocation=false,registration}={}) {
    if (!projectPattern.test(projectId)&&!(allocation&&projectId===legacyId)) fail("PROJECT_LIFECYCLE_SCOPE_REQUIRED");
    await directory(store);
    // Allocation shares registry.lock with catalog mutations; lifecycle
    // effects retain their independent per-project exclusion point.
    const lockPath=allocation?lock:registration?path.join(store,"register-"+hash(comparable(registration))+".lock"):
      path.join(store,projectId+".lifecycle.lock");
    const token=randomUUID();
    let handle;
    try { handle=await open(lockPath,"wx",0o600); }
    catch(e) { if(e.code==="EEXIST") return null; throw e; }
    let identity,held=true;
    try {
      identity=await handle.stat({bigint:true});
      if(identity.ino===0n||identity.nlink!==1n) fail("UNVERIFIABLE_LIFECYCLE_LOCK");
      await handle.writeFile(token+"\n","utf8");
      await handle.sync();
    } catch(e) { await handle.close(); throw e; } // Retain uncertain lock.
    async function assertHeld() {
      if(!held) fail("PROJECT_LIFECYCLE_FENCE_LOST");
      await directory(store);
      const observed=await lstat(lockPath,{bigint:true});
      if(!observed.isFile()||observed.isSymbolicLink()||observed.nlink!==1n
        ||observed.dev!==identity.dev||observed.ino!==identity.ino
        ||!same(lockPath,await realpath(lockPath))
        ||await readFile(lockPath,"utf8")!==token+"\n") fail("PROJECT_LIFECYCLE_FENCE_LOST");
      return true;
    }
    async function release() {
      if(!held) fail("PROJECT_LIFECYCLE_FENCE_LOST");
      try { await assertHeld(); }
      catch(e) { held=false;await handle.close();throw e; }
      held=false;await handle.close();
      // Recheck identity after closing for Windows. Do not unlink a replacement.
      const observed=await lstat(lockPath,{bigint:true});
      if(observed.dev!==identity.dev||observed.ino!==identity.ino||observed.nlink!==1n
        ||observed.isSymbolicLink()||await readFile(lockPath,"utf8")!==token+"\n")
        fail("PROJECT_LIFECYCLE_FENCE_LOST");
      await unlink(lockPath);
    }
    // An uncertain physical publication must not reopen the admission fence.
    // Close the handle but leave the exact lock for reviewed host recovery.
    async function retain() {
      if(!held) fail("PROJECT_LIFECYCLE_FENCE_LOST");
      held=false;
      await handle.close();
    }
    return Object.freeze({assertHeld,release,retain});
  }
  async function save(payload,beforePublish) {
    validateRegistry(payload);
    const tmp=path.join(store,"registry-"+randomUUID()+".tmp");
    const bytes=Buffer.from(JSON.stringify({payload,sha256:hash(payload)})+"\n","utf8");
    const h=await open(tmp,"wx",0o600);
    let identity;
    try{
      await h.writeFile(bytes);await h.sync();
      identity=await h.stat({bigint:true});
    }finally{await h.close();}
    async function confirm(target){
      const observed=await lstat(target,{bigint:true});
      if(identity.ino===0n||!observed.isFile()||observed.nlink!==1n||observed.dev!==identity.dev
        ||observed.ino!==identity.ino||observed.size!==BigInt(bytes.length)
        ||!same(await realpath(target),target)||!(await readFile(target)).equals(bytes))
        fail("REGISTRY_STAGE_CHANGED");
    }
    // Preserve uncertain staging for review. Never unlink a replacement.
    if(beforePublish)await beforePublish();
    await confirm(tmp);
    await rename(tmp,file);
    await confirm(file);
  }
  async function newRegistration(payload,catalog_key,c,project) {
    const o=await observe(c);
    if(payload.projects.some(r=>r.catalog_key===catalog_key||r.remote.toLowerCase()===c.remote.toLowerCase()
      ||r.git_identity===o.git_identity||overlaps(r.root,o.root)))fail("PROJECT_ALREADY_REGISTERED");
    return {project_id:project,repository_id:id("nexa_repository_"),catalog_key,root:o.root,
      git_identity:o.git_identity,remote:c.remote,branch:c.branch,profile:c.profile,state:"registered",revision:1};
  }
  // A new identity must not enter global scans before it has an ownership
  // source. An uncertain write retains the lease keyed by the catalog root.
  async function registerAndActivate({principal,catalog_key,expected_revision}){
    if(!bases)fail("HOST_CONFIGURATION_REQUIRED");
    await allowed(principal,"register",catalog_key);
    const c=configs.get(catalog_key);
    if(!c||c.legacy)fail("UNKNOWN_CATALOG_ENTRY");
    const project=id("nexa_project_");
    const global=await acquireLifecycle(project,{allocation:true});
    if(!global)fail("REGISTRY_LOCKED");
    let lease,uncertain=false;
    try{
      lease=await acquireLifecycle(project,{registration:c.root});
      if(!lease)fail("PROJECT_OPERATIONS_ACTIVE");
      const payload=await load(),original=hash(payload);
      requireRevision(payload.revision,expected_revision);
      const r=await newRegistration(payload,catalog_key,c,project);
      await allowed(principal,"activate",project);
      await allowed(principal,"provision",project);
      const roots=bases.map(dir=>path.join(dir,project));
      const [state,trees]=roots,journal=path.join(state,"journal");
      const events=path.join(journal,"events"),registry=path.join(state,"workstreams.json");
      const head=path.join(journal,"head.json");
      const pins=new Map();
      async function pin(dir){
        await directory(dir);
        const info=await lstat(dir,{bigint:true});
        if(!info.isDirectory()||info.ino===0n)fail("UNSAFE_ROOT");
        const previous=pins.get(dir);
        if(previous&&(previous.dev!==info.dev||previous.ino!==info.ino))fail("UNSAFE_ROOT");
        pins.set(dir,info);
      }
      for(const base of bases)await pin(base);
      for(const root of roots){
        try{await lstat(root);fail("PROJECT_STORE_EXISTS");}
        catch(e){if(e.code!=="ENOENT")throw e;}
      }
      async function check(){
        await allowed(principal,"register",catalog_key);
        await allowed(principal,"activate",project);
        await allowed(principal,"provision",project);
        await global.assertHeld();await lease.assertHeld();
        for(const dir of pins.keys())await pin(dir);
      }
      const {mkdir,readdir}=await import("node:fs/promises");
      const {createProjectWorkstreamRegistryCodec}=await import("./mcp-development-workstream-tools.mjs");
      const {DEV_JOURNAL_SCHEMA_VERSION}=await import("./mcp-development-journal-tools.mjs");
      const codec=createProjectWorkstreamRegistryCodec({
        binding:{project_id:project,repository_id:r.repository_id,project_revision:r.revision+1,repository_root:r.root},
        layout:{state_root:state,worktree_root:trees,workstream_registry:registry,transaction_root:path.join(state,"transactions")}});
      const files=new Map([
        [registry,codec.encode({schema_version:1,revision:0,updated_at:new Date().toISOString(),workstreams:[]})],
        [head,JSON.stringify({schema_version:DEV_JOURNAL_SCHEMA_VERSION,latest_sequence:0,
          latest_event_id:null,latest_event_hash:null})]
      ]);
      for(const dir of [...roots,journal,events]){
        await check();
        uncertain=true;
        await mkdir(dir,{mode:0o700});
        await pin(dir);
      }
      for(const [name,bytes] of files){
        await check();
        const handle=await open(name,"wx",0o600);
        try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
      }
      // Registration and activation retain their two revisions in a single publication.
      r.state="active";r.revision++;payload.projects.push(r);payload.revision+=2;
      await save(payload,async()=>{
        await check();
        // No external approval callback after the final source verification.
        await verify(r);
        if(hash(await load())!==original)fail("STALE_REGISTRY_REVISION");
        for(const dir of pins.keys())await pin(dir);
        for(const [name,bytes] of files){
          await safeFile(name);
          if(await readFile(name,"utf8")!==bytes)fail("PROJECT_STORE_CHANGED");
        }
        for(const dir of [...roots,journal,events]){
          const expected=dir===state?["journal","workstreams.json"]:dir===journal?["events","head.json"]:[];
          if(JSON.stringify((await readdir(dir)).sort())!==JSON.stringify(expected))fail("PROJECT_STORE_CHANGED");
        }
        await global.assertHeld();await lease.assertHeld();
      });
      uncertain=false;
      return {registry_revision:payload.revision,...publicRecord(r)};
    }finally{
      try{if(lease){if(uncertain)await lease.retain();else await lease.release();}}
      finally{await global.release();}
    }
  }
  async function observe(config) {
    const root=await directory(config.root);
    if (overlaps(await directory(store),root)) fail("STATE_REPOSITORY_OVERLAP");
    const git_identity=await gitIdentity(root);
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/iu.test(k)));
    env.GIT_CONFIG_NOSYSTEM="1"; env.GIT_CONFIG_GLOBAL=process.platform==="win32"?"NUL":"/dev/null";
    env.GIT_OPTIONAL_LOCKS="0"; env.GIT_TERMINAL_PROMPT="0";
    // Repository identity observation never requires a transport.
    env.GIT_ALLOW_PROTOCOL="";
    const run=async args=>(await exec(gitExecutable,["--no-optional-locks",...args],{cwd:root,env,timeout:10000,maxBuffer:16384,windowsHide:true})).stdout.trim();
    try {
      if (!same(path.resolve(await run(["rev-parse","--show-toplevel"])),root) ||
          !same(path.resolve(root,await run(["rev-parse","--git-common-dir"])),path.join(root,".git")) ||
          await run(["config","--local","--get-all","remote.origin.url"])!==config.remote ||
          await run(["remote","get-url","--all","origin"])!==config.remote ||
          await run(["remote","get-url","--push","--all","origin"])!==config.remote)
        fail("REPOSITORY_IDENTITY_MISMATCH");
      await run(["check-ref-format","--branch",config.branch]);
    } catch(e) { if(e.code==="REPOSITORY_IDENTITY_MISMATCH") throw e; fail("REPOSITORY_IDENTITY_UNVERIFIED"); }
    if (await gitIdentity(root)!==git_identity) fail("REPOSITORY_IDENTITY_MISMATCH");
    return {root,git_identity};
  }
  const find=(p,projectId)=>{
    const r=p.projects.find(x=>x.project_id===projectId);
    if(!r) fail("PROJECT_NOT_FOUND");
    return r;
  };
  async function verify(r) {
    const c=configs.get(r.catalog_key);
    if(!c || c.remote!==r.remote || c.branch!==r.branch || c.profile!==r.profile ||
       c.legacy!==(r.project_id===legacyId) || !same(c.root,r.root)) fail("PROJECT_CONFIGURATION_CHANGED");
    const o=await observe(c);
    if(!same(o.root,r.root) || o.git_identity!==r.git_identity) fail("REPOSITORY_IDENTITY_MISMATCH");
    return r;
  }
  async function resolveProject({principal,project_id,repository_id,expected_project_revision}) {
      await allowed(principal,"resolve",project_id);
      await assertUnlocked();
      const p=await load(); const r=find(p,project_id);
      if(r.state!=="active") fail("PROJECT_NOT_ACTIVE");
      if(repository_id!==r.repository_id) fail("REPOSITORY_SCOPE_MISMATCH");
      if(expected_project_revision!==undefined) requireRevision(r.revision,expected_project_revision);
      await verify(r);
      await allowed(principal,"resolve",project_id);
      const latest=await load();
      if(latest.revision!==p.revision) fail("STALE_REGISTRY_REVISION");
      await assertUnlocked();
      return Object.freeze({...publicRecord(r),registry_revision:p.revision,root:r.root,state_namespace:r.project_id});
  }
  // A composed nonlegacy service graph must use its own durable lifecycle
  // store. Bare host adapters remain supported for the existing synthetic
  // contract tests; no caller-selected store or callback is exposed.
  function graphLifecycleStore(graph) {
    if(!Object.hasOwn(graph,"layout")&&!Object.hasOwn(graph,"workstreamLifecycle")) return null;
    const store=graph.workstreamLifecycle;
    if(!store||store.project_id!==graph.project_id||store.repository_id!==graph.repository_id
      ||store.project_revision!==graph.project_revision||typeof store.readLifecycle!=="function"
      ||typeof store.applyLifecycle!=="function") fail("PROJECT_DURABLE_LIFECYCLE_REQUIRED");
    return store;
  }
  // Host-only composition. Registry access alone is not mutation authority.
  // The independent authorizer must approve the exact principal, context,
  // action and fingerprint on each physical boundary. No default grant.
  function createProjectMutationHost({graph,authorizeMutation}={}) {
    const project=graph?.project_id,repository=graph?.repository_id,revision=graph?.project_revision,root=graph?.repository_root;
    if(!projectPattern.test(project??"")||!repositoryPattern.test(repository??"")
      ||!Number.isSafeInteger(revision)||revision<1||typeof root!=="string"||!path.isAbsolute(root)
      ||path.resolve(root)!==root||typeof authorizeMutation!=="function")
      fail("PROJECT_MUTATION_HOST_REQUIRED");
    const durable=graphLifecycleStore(graph);
    function freeze(value) {
      if(value&&typeof value==="object"){Object.values(value).forEach(freeze);Object.freeze(value);}
      return value;
    }
    async function withMutationFence(source,run) {
      const request=freeze(structuredClone(source)),c=request?.context,a=request?.action;
      const tool=a?.capability==="filesystem.write"?"dev_create_file":a?.capability==="filesystem.patch"?"dev_apply_patch":
        a?.capability==="verification.focused"?"dev_run_tests":
        a?.capability==="workspace.create_checkpoint"?"dev_workspace_create_checkpoint":null;
      if(typeof run!=="function"||!keys(request,["context","principal","action","tool_name","reconciliation_key","request_fingerprint_sha256"])
        ||!keys(c,["project_id","repository_id","project_revision","workspace_revision","workspace_id","workstream_id"])
        ||c.project_id!==project||c.repository_id!==repository||c.project_revision!==revision
        ||!Number.isSafeInteger(c.workspace_revision)||c.workspace_revision<1
        ||!/^dev_workspace_[a-f0-9]{24}$/u.test(c.workspace_id??"")
        ||!/^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(c.workstream_id??"")
        ||typeof request.principal!=="string"||!request.principal.trim()||!tool||request.tool_name!==tool
        ||!a?.input||Object.hasOwn(a.input,"workspace_id")
        ||! /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u.test(request.reconciliation_key??"")
        ||a.idempotency_key!==request.reconciliation_key
        ||request.request_fingerprint_sha256!==fingerprintMcpMutationRequest(tool,{...a.input,workspace_id:c.workspace_id}))
        fail("PROJECT_LIFECYCLE_SCOPE_REQUIRED");
      const verifyAuthority=async()=>{
        if(await authorizeMutation(request)!==true) fail("PERMISSION_DENIED");
        const current=await resolveProject({principal:request.principal,project_id:project,
          repository_id:repository,expected_project_revision:revision});
        if(tool==="dev_run_tests"&&(!keys(a.input,["suite"])||a.input.suite!==current.profile
          ||!["mcp_multi_project_core","mcp_multi_project_git"].includes(current.profile)))fail("PERMISSION_DENIED");
        if(!same(current.root,root)) fail("REPOSITORY_SCOPE_MISMATCH");
        if(durable) {
          const observed=await durable.readLifecycle(c);
          const fields=["project_id","repository_id","project_revision","workspace_revision","workspace_id","workstream_id"];
          if(!keys(observed,["context","workstream_revision","workstream_state","lifecycle_state"])
            ||!keys(observed.context,fields)||!fields.every(k=>observed.context[k]===c[k])
            ||!Number.isSafeInteger(observed.workstream_revision)||observed.workstream_revision<1)
            fail("STALE_PROJECT_LIFECYCLE_BINDING");
          if(observed.lifecycle_state!=="active"||observed.workstream_state!=="active")
            fail("WORKSPACE_MUTATION_DENIED");
        }
      };
      await verifyAuthority();
      const lease=await acquireLifecycle(project);
      if(!lease) fail("PROJECT_OPERATIONS_ACTIVE");
      try {
        async function assertFence() {
          await lease.assertHeld();
          await verifyAuthority();
          return lease.assertHeld();
        }
        await assertFence();
        return await run(assertFence);
      } finally { await lease.release(); }
    }
    return Object.freeze({graph,withMutationFence});
  }
  return Object.freeze({
    async initialize({principal}) {
      await allowed(principal,"initialize");
      return locked(async()=>{
        try { await lstat(file); fail("REGISTRY_ALREADY_INITIALIZED"); }
        catch(e){if(e.code!=="ENOENT") throw e;}
        await allowed(principal,"initialize");
        await save({schema_version:1,revision:0,projects:[]});
        return {revision:0};
      });
    },
    async list({principal}) {
      await allowed(principal,"list");
      const p=await load();
      const projects=[];
      for(const r of p.projects) if(await authorize({principal,action:"inspect",target:r.project_id})===true) projects.push(publicRecord(r));
      return {revision:p.revision,projects};
    },
    ...(bases?{registerAndActivate}:{}),
    async register({principal,catalog_key,expected_revision}) {
      await allowed(principal,"register",catalog_key);
      const c=configs.get(catalog_key);
      if(!c) fail("UNKNOWN_CATALOG_ENTRY");
      if(bases&&!c.legacy)fail("PROJECT_PROVISIONING_REQUIRED");
      return locked(async()=>{
        const p=await load(); requireRevision(p.revision,expected_revision);
        const r=await newRegistration(p,catalog_key,c,c.legacy?legacyId:id("nexa_project_"));
        await allowed(principal,"register",catalog_key);
        p.revision++; p.projects.push(r); await save(p);
        return {registry_revision:p.revision,...publicRecord(r)};
      });
    },
    async activate({principal,project_id,expected_revision}) {
      await allowed(principal,"activate",project_id);
      if(bases&&project_id!==legacyId)fail("PROJECT_PROVISIONING_REQUIRED");
      return locked(async()=>{
        const p=await load(); requireRevision(p.revision,expected_revision);
        const r=find(p,project_id);
        if(r.state!=="registered") fail("INVALID_PROJECT_TRANSITION");
        await verify(r);
        await allowed(principal,"activate",project_id);
        r.state="active"; r.revision++; p.revision++; await save(p);
        return {registry_revision:p.revision,...publicRecord(r)};
      });
    },
    // The trusted host must hold a lifecycle fence that excludes new and
    // active operations until release. No fence means retirement is disabled.
    async retire({principal,project_id,expected_revision}) {
      await allowed(principal,"retire",project_id);
      return locked(async()=>{
        const p=await load(); requireRevision(p.revision,expected_revision);
        const r=find(p,project_id);
        if(r.project_id===legacyId) fail("LEGACY_RETIREMENT_DISABLED");
        if(r.state==="retired") fail("INVALID_PROJECT_TRANSITION");
        if(typeof acquireRetirementFence!=="function") fail("RETIREMENT_FENCE_REQUIRED");
        const lease=await acquireLifecycle(r.project_id);
        if(!lease) fail("PROJECT_OPERATIONS_ACTIVE");
        try {
          // Keep the pre-existing independent quiescence requirement for
          // other operation families. This lock only fences opted-in effects.
          const release=await acquireRetirementFence(Object.freeze({project_id:r.project_id,repository_id:r.repository_id,revision:r.revision}));
          if(typeof release!=="function") fail("PROJECT_OPERATIONS_ACTIVE");
          try {
            await allowed(principal,"retire",project_id);
            await lease.assertHeld();
            r.state="retired"; r.revision++; p.revision++; await save(p);
            return {registry_revision:p.revision,...publicRecord(r)};
          } finally { await release(); }
        } finally { await lease.release(); }
      });
    },
    // Internal context only, not a public MCP response. Workspace routing and
    // operation lifecycle fencing are intentionally deferred to MP-2.
    resolve:resolveProject,
    // Host-only ownership observation, never a public list or an authority.
    // Scan every registered identity (including legacy and retired records).
    // Missing, corrupt or unavailable sources fail closed. No cache, implicit
    // empty registry, or caller-selected roots. Allocation needs a separate
    // global exclusion protocol; this read is not an allocation reservation.
    createWorkspaceOwnershipLookup({readProjectOwnership,authorizeAllocation,publishWorkspace}={}) {
      if(typeof readProjectOwnership!=="function") fail("WORKSPACE_OWNERSHIP_HOST_REQUIRED");
      const allocationEnabled=authorizeAllocation!==undefined||publishWorkspace!==undefined;
      if(allocationEnabled&&(typeof authorizeAllocation!=="function"||typeof publishWorkspace!=="function"))
        fail("WORKSPACE_ALLOCATION_HOST_REQUIRED");
      const fields=["project_id","repository_id","project_revision","registry_sha256","owner"];
      const ownerFields=["project_id","repository_id","workspace_id","workstream_id","revision","root"];
      async function scan(snapshot,workspaceId) {
        const observations=[];
        for(const r of snapshot.projects) {
          const project=Object.freeze({...publicRecord(r),root:r.root,registry_revision:snapshot.revision,state_namespace:r.project_id});
          const observation=await readProjectOwnership(project,workspaceId);
          if(!keys(observation,fields)||observation.project_id!==r.project_id||observation.repository_id!==r.repository_id
            ||observation.project_revision!==r.revision||!/^[a-f0-9]{64}$/u.test(observation.registry_sha256??""))
            fail("WORKSPACE_OWNERSHIP_SOURCE_UNVERIFIED");
          const o=observation.owner;
          let owner=null;
          if(o!==null) {
            if(!keys(o,ownerFields)||o.project_id!==r.project_id||o.repository_id!==r.repository_id||o.workspace_id!==workspaceId
              ||!/^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(o.workstream_id??"")
              ||!Number.isSafeInteger(o.revision)||o.revision<1||typeof o.root!=="string"||!path.isAbsolute(o.root)
              ||path.resolve(o.root)!==o.root||path.basename(o.root)!==workspaceId||overlaps(r.root,o.root))
              fail("WORKSPACE_OWNERSHIP_SOURCE_UNVERIFIED");
            owner=Object.freeze(Object.fromEntries(ownerFields.map(k=>[k,o[k]])));
          }
          observations.push(Object.freeze({project_id:r.project_id,registry_sha256:observation.registry_sha256,owner}));
        }
        if(observations.filter(o=>o.owner!==null).length>1)fail("DUPLICATE_GLOBAL_WORKSPACE_ID");
        return observations;
      }
      async function lookupWorkspace(workspaceId) {
        if(typeof workspaceId!=="string"||!/^dev_workspace_[a-f0-9]{24}$/u.test(workspaceId))
          fail("WORKSPACE_OWNERSHIP_SCOPE_REQUIRED");
        await assertUnlocked();
        const initial=await load(),first=await scan(initial,workspaceId);
        await assertUnlocked();
        const middle=await load();
        if(hash(initial)!==hash(middle))fail("STALE_WORKSPACE_OWNERSHIP_OBSERVATION");
        const second=await scan(middle,workspaceId);
        await assertUnlocked();
        if(hash(middle)!==hash(await load())||hash(first)!==hash(second))
          fail("STALE_WORKSPACE_OWNERSHIP_OBSERVATION");
        await assertUnlocked();
        return second.find(o=>o.owner!==null)?.owner??null;
      }
      // Host-only candidate admission; publication is a separately configured
      // trusted callback, not caller code or authority conferred by lookup.
      // All workspace creators must use this fence before enabling allocation.
      async function allocateWorkspace(source) {
        const q=Object.freeze(structuredClone(source));
        if(!allocationEnabled||!keys(q,["principal","project_id","repository_id","project_revision","workstream_id","workspace_id"])
          ||typeof q.principal!=="string"||!q.principal.trim()||!projectPattern.test(q.project_id??"")
          ||!repositoryPattern.test(q.repository_id??"")||!Number.isSafeInteger(q.project_revision)||q.project_revision<1
          ||!/^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(q.workstream_id??"")
          ||!/^dev_workspace_[a-f0-9]{24}$/u.test(q.workspace_id??""))
          fail("WORKSPACE_ALLOCATION_SCOPE_REQUIRED");
        if(await authorizeAllocation(q)!==true)fail("PERMISSION_DENIED");
        const global=await acquireLifecycle(q.project_id,{allocation:true});
        if(!global)fail("REGISTRY_LOCKED");
        let projectLease=null,effectAdmitted=false,uncertain=false;
        try {
          const initial=await load();
          const project=find(initial,q.project_id);
          async function verifyAuthority() {
            await global.assertHeld();
            if(projectLease)await projectLease.assertHeld();
            if(hash(initial)!==hash(await load()))fail("STALE_REGISTRY_REVISION");
            if(project.state!=="active")fail("PROJECT_NOT_ACTIVE");
            if(project.repository_id!==q.repository_id)fail("REPOSITORY_SCOPE_MISMATCH");
            requireRevision(project.revision,q.project_revision);
            await allowed(q.principal,"resolve",q.project_id);
            if(await authorizeAllocation(q)!==true)fail("PERMISSION_DENIED");
            await verify(project);
            await allowed(q.principal,"resolve",q.project_id);
            if(await authorizeAllocation(q)!==true)fail("PERMISSION_DENIED");
            await global.assertHeld();
            if(projectLease)await projectLease.assertHeld();
          }
          async function stableOwner() {
            await global.assertHeld();
            const first=await scan(initial,q.workspace_id),second=await scan(initial,q.workspace_id);
            if(hash(initial)!==hash(await load())||hash(first)!==hash(second))
              fail("STALE_WORKSPACE_OWNERSHIP_OBSERVATION");
            await global.assertHeld();
            return second.find(o=>o.owner!==null)?.owner??null;
          }
          await verifyAuthority();
          projectLease=await acquireLifecycle(q.project_id);
          if(!projectLease)fail("PROJECT_OPERATIONS_ACTIVE");
          await verifyAuthority();
          if(await stableOwner()!==null)fail("WORKSPACE_ID_ALREADY_ALLOCATED");
          async function beforeEffect() {
            if(effectAdmitted)fail("WORKSPACE_ALLOCATION_EFFECT_ALREADY_ADMITTED");
            await verifyAuthority();
            if(await stableOwner()!==null)fail("WORKSPACE_ID_ALREADY_ALLOCATED");
            await global.assertHeld();await projectLease.assertHeld();
            if(effectAdmitted)fail("WORKSPACE_ALLOCATION_EFFECT_ALREADY_ADMITTED");
            effectAdmitted=true;
            return true;
          }
          // The first physical effect is admitted once. Later effects in
          // the same publication must revalidate without admitting a second
          // allocation, while the candidate is still absent from the registry.
          async function assertAdmittedFence() {
            if(!effectAdmitted)fail("WORKSPACE_ALLOCATION_EFFECT_NOT_ADMITTED");
            await verifyAuthority();
            if(await stableOwner()!==null)fail("WORKSPACE_ID_ALREADY_ALLOCATED");
            await global.assertHeld();await projectLease.assertHeld();
            return true;
          }
          const snapshot=Object.freeze({...publicRecord(project),root:project.root,
            registry_revision:initial.revision,state_namespace:project.project_id});
          await publishWorkspace(q,beforeEffect,assertAdmittedFence,snapshot);
          // A returned receipt alone is insufficient. Retain the shared
          // admission lock on unknown publication, including a missing guard.
          uncertain=true;
          if(!effectAdmitted)fail("WORKSPACE_ALLOCATION_PUBLICATION_UNVERIFIED");
          await verifyAuthority();
          const owner=await stableOwner();
          if(!owner||owner.project_id!==q.project_id||owner.repository_id!==q.repository_id
            ||owner.workspace_id!==q.workspace_id||owner.workstream_id!==q.workstream_id||owner.revision!==1)
            fail("WORKSPACE_ALLOCATION_PUBLICATION_UNVERIFIED");
          await projectLease.assertHeld();await global.assertHeld();
          uncertain=false;effectAdmitted=false;
          return owner;
        } finally {
          try {if(projectLease)await projectLease.release();}
          catch(e){uncertain=true;throw e;}
          finally {
            if(uncertain||effectAdmitted)await global.retain();
            else await global.release();
          }
        }
      }
      // Host-only adapter for the historical creator, which selects its ID
      // inside the existing registry transaction and publishes revision 2.
      // This shares the same global lock as the nonlegacy allocator, without
      // changing historical registry bytes, worktree paths or Pi receipts.
      function createLegacyAllocationGate({legacyBinding,getPrincipal,authorizeLegacyAllocation}={}) {
        if(!keys(legacyBinding,["repository_id","repository_root","registry_path","worktree_root"])
          ||!repositoryPattern.test(legacyBinding.repository_id??"")
          ||![legacyBinding.repository_root,legacyBinding.registry_path,legacyBinding.worktree_root].every(p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p)
          ||!same(legacyBinding.worktree_root,path.join(path.dirname(legacyBinding.repository_root),".writer-workbench-worktrees"))
          ||path.basename(legacyBinding.registry_path)!=="workstream_registry.json"
          ||typeof getPrincipal!=="function"||typeof authorizeLegacyAllocation!=="function")
          fail("LEGACY_ALLOCATION_HOST_REQUIRED");
        const binding=Object.freeze({...legacyBinding});
        async function withAllocation(source,run) {
          const scope=Object.freeze(structuredClone(source));
          if(typeof run!=="function"||!keys(scope,["workstream_id","recovery","repository_root","registry_path","worktree_root"])
            ||!/^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(scope.workstream_id??"")
            ||typeof scope.recovery!=="boolean"
            ||!["repository_root","registry_path","worktree_root"].every(k=>typeof scope[k]==="string"&&same(scope[k],binding[k])))
            fail("LEGACY_ALLOCATION_SCOPE_REQUIRED");
          const principal=await getPrincipal();
          if(typeof principal!=="string"||!principal.trim())fail("PERMISSION_DENIED");
          const q=Object.freeze({...scope,principal,project_id:legacyId,repository_id:binding.repository_id});
          if(await authorizeLegacyAllocation(q)!==true)fail("PERMISSION_DENIED");
          const lease=await acquireLifecycle(legacyId,{allocation:true});
          if(!lease)fail("REGISTRY_LOCKED");
          let candidate=null,existing=null,admitted=false,uncertain=false,finished=false;
          try {
            const initial=await load(),project=find(initial,legacyId);
            async function authority() {
              if(finished)fail("LEGACY_ALLOCATION_SCOPE_REQUIRED");
              await lease.assertHeld();
              if(hash(initial)!==hash(await load()))fail("STALE_REGISTRY_REVISION");
              if(project.state!=="active")fail("PROJECT_NOT_ACTIVE");
              if(project.repository_id!==binding.repository_id||!same(project.root,binding.repository_root))
                fail("REPOSITORY_SCOPE_MISMATCH");
              if(await getPrincipal()!==principal||await authorizeLegacyAllocation(q)!==true)fail("PERMISSION_DENIED");
              await allowed(principal,"resolve",legacyId);
              await verify(project);
              await allowed(principal,"resolve",legacyId);
              if(await getPrincipal()!==principal||await authorizeLegacyAllocation(q)!==true)fail("PERMISSION_DENIED");
              await lease.assertHeld();
            }
            async function observeOwner(id) {
              if(typeof id!=="string"||!/^dev_workspace_[a-f0-9]{24}$/u.test(id))fail("WORKSPACE_OWNERSHIP_SCOPE_REQUIRED");
              await lease.assertHeld();
              const first=await scan(initial,id),second=await scan(initial,id);
              if(hash(initial)!==hash(await load())||hash(first)!==hash(second))fail("STALE_WORKSPACE_OWNERSHIP_OBSERVATION");
              await lease.assertHeld();
              return second.find(x=>x.owner!==null)?.owner??null;
            }
            function matches(owner,id,revision) {
              return owner&&owner.project_id===legacyId&&owner.repository_id===binding.repository_id
                &&owner.workspace_id===id&&owner.workstream_id===scope.workstream_id
                &&owner.revision===revision&&same(owner.root,path.join(binding.worktree_root,id));
            }
            await authority();
            const guard=Object.freeze({
              async beforeEffect(id) {
                if(admitted||existing)fail("WORKSPACE_ALLOCATION_EFFECT_ALREADY_ADMITTED");
                await authority();
                if(await observeOwner(id)!==null)fail("WORKSPACE_ID_ALREADY_ALLOCATED");
                await lease.assertHeld();
                if(admitted||existing)fail("WORKSPACE_ALLOCATION_EFFECT_ALREADY_ADMITTED");
                candidate=id;admitted=true;return true;
              },
              async assertAdmittedFence(id) {
                if(!admitted||candidate!==id)fail("WORKSPACE_ALLOCATION_EFFECT_NOT_ADMITTED");
                await authority();
                if(await observeOwner(id)!==null)fail("WORKSPACE_ID_ALREADY_ALLOCATED");
                await lease.assertHeld();return true;
              },
              async verifyExisting(id,revision) {
                if(admitted||existing||!Number.isSafeInteger(revision)||revision<2)fail("LEGACY_ALLOCATION_SCOPE_REQUIRED");
                await authority();
                if(!matches(await observeOwner(id),id,revision))fail("WORKSPACE_ALLOCATION_PUBLICATION_UNVERIFIED");
                existing=Object.freeze({id,revision});return true;
              }
            });
            const result=await run(guard);
            uncertain=true;
            await authority();
            if(!result||result.workstream_id!==scope.workstream_id||!Number.isSafeInteger(result.revision)
              ||(admitted?(result.workspace_id!==candidate||result.revision!==2||result.workspace_reconciled===true)
                :(!existing||result.workspace_id!==existing.id||result.revision!==existing.revision||result.workspace_reconciled!==true))
              ||!matches(await observeOwner(result.workspace_id),result.workspace_id,result.revision))
              fail("WORKSPACE_ALLOCATION_PUBLICATION_UNVERIFIED");
            await lease.assertHeld();
            uncertain=false;admitted=false;return result;
          } finally {
            finished=true;
            if(uncertain||admitted)await lease.retain();
            else await lease.release();
          }
        }
        return Object.freeze({withAllocation});
      }
      return Object.freeze(allocationEnabled?{lookupWorkspace,allocateWorkspace,createLegacyAllocationGate}:{lookupWorkspace,createLegacyAllocationGate});
    },
    createProjectMutationHost,
    createProjectLifecycleHost({graph,authorizeLifecycle,readLifecycle,applyLifecycle}={}) {
      const project=graph?.project_id,repository=graph?.repository_id,
        revision=graph?.project_revision,root=graph?.repository_root;
      if(!projectPattern.test(project??"")||!repositoryPattern.test(repository??"")
        ||!Number.isSafeInteger(revision)||revision<1||typeof root!=="string"
        ||!path.isAbsolute(root)||path.resolve(root)!==root
        ||typeof authorizeLifecycle!=="function") fail("PROJECT_LIFECYCLE_HOST_REQUIRED");
      const durable=graphLifecycleStore(graph);
      if(durable) {
        if(readLifecycle!==undefined||applyLifecycle!==undefined) fail("PROJECT_DURABLE_LIFECYCLE_OVERRIDE_DENIED");
        readLifecycle=durable.readLifecycle;
        applyLifecycle=durable.applyLifecycle;
      }
      if(typeof readLifecycle!=="function"||typeof applyLifecycle!=="function")
        fail("PROJECT_LIFECYCLE_HOST_REQUIRED");

      // Host-only adapter for explicit workstream transitions. The observer
      // must join the authoritative ownership and workstream stores. The
      // writer must CAS and increment both revisions atomically, invoke
      // beforeEffect once at the final physical boundary, and await publication.
      // The authoritative observer must accept the resulting context as well.
      // Neither callback is MCP input. Other families remain disabled.
      const contextFields=["project_id","repository_id","project_revision","workspace_revision","workspace_id","workstream_id"];
      const operations=Object.freeze({
        pause:Object.freeze({from:Object.freeze(["active"]),to:"paused"}),
        resume:Object.freeze({from:Object.freeze(["paused"]),to:"active"}),
        complete:Object.freeze({from:Object.freeze(["active","paused","blocked"]),to:"completed"}),
        abandon:Object.freeze({from:Object.freeze(["active","paused","blocked"]),to:"abandoned"})
      });
      async function transition(source) {
        const request=structuredClone(source);
        if(!keys(request,["principal","context","workstream_revision","operation"])
          ||!keys(request.context,contextFields)
          ||typeof request.principal!=="string"||!request.principal.trim()
          ||typeof request.operation!=="string"||!Object.hasOwn(operations,request.operation)
          ||!Number.isSafeInteger(request.workstream_revision)||request.workstream_revision<1
          ||request.workstream_revision>=Number.MAX_SAFE_INTEGER)
          fail("PROJECT_LIFECYCLE_SCOPE_REQUIRED");
        const c=Object.freeze(request.context);
        Object.freeze(request);
        if(c.project_id!==project||c.repository_id!==repository||c.project_revision!==revision
          ||!Number.isSafeInteger(c.workspace_revision)||c.workspace_revision<1
          ||c.workspace_revision>=Number.MAX_SAFE_INTEGER
          ||!/^dev_workspace_[a-f0-9]{24}$/u.test(c.workspace_id??"")
          ||!/^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(c.workstream_id??""))
          fail("PROJECT_LIFECYCLE_SCOPE_REQUIRED");
        const rule=operations[request.operation];
        const nextContext=Object.freeze({...c,workspace_revision:c.workspace_revision+1});
        const nextRevision=request.workstream_revision+1;
        const publication=Object.freeze({request,next_state:rule.to,next_context:nextContext,
          next_workstream_revision:nextRevision});
        async function verifyAuthority() {
          if(await authorizeLifecycle(request)!==true) fail("PERMISSION_DENIED");
          const p=await resolveProject({principal:request.principal,project_id:project,
            repository_id:repository,expected_project_revision:revision});
          if(!same(p.root,root)) fail("REPOSITORY_SCOPE_MISMATCH");
          const observed=await readLifecycle(c);
          if(!keys(observed,["context","workstream_revision","workstream_state","lifecycle_state"])
            ||!keys(observed.context,contextFields)
            ||!contextFields.every(k=>observed.context[k]===c[k])
            ||observed.workstream_revision!==request.workstream_revision)
            fail("STALE_PROJECT_LIFECYCLE_BINDING");
          if(observed.lifecycle_state!=="active"||!rule.from.includes(observed.workstream_state))
            fail("INVALID_PROJECT_LIFECYCLE_TRANSITION");
        }
        await verifyAuthority();
        const lease=await acquireLifecycle(project);
        if(!lease) fail("PROJECT_OPERATIONS_ACTIVE");
        let effectAdmitted=false,uncertain=false;
        try {
          await lease.assertHeld();
          await verifyAuthority();
          await lease.assertHeld();
          async function beforeEffect() {
            await lease.assertHeld();
            if(effectAdmitted) fail("PROJECT_LIFECYCLE_EFFECT_ALREADY_ADMITTED");
            await verifyAuthority();
            await lease.assertHeld();
            if(effectAdmitted) fail("PROJECT_LIFECYCLE_EFFECT_ALREADY_ADMITTED");
            effectAdmitted=true;
            return true;
          }
          const result=await applyLifecycle(publication,beforeEffect);
          // A returned writer receipt is not proof of physical publication.
          // Retain the lock if the writer returned without the guard, or if
          // the authoritative post-state cannot prove the exact transition.
          uncertain=true;
          if(!effectAdmitted) fail("PROJECT_LIFECYCLE_PUBLICATION_UNVERIFIED");
          await lease.assertHeld();
          const observed=await readLifecycle(nextContext);
          if(!keys(observed,["context","workstream_revision","workstream_state","lifecycle_state"])
            ||!keys(observed.context,contextFields)
            ||!contextFields.every(k=>observed.context[k]===nextContext[k])
            ||observed.workstream_revision!==nextRevision
            ||observed.workstream_state!==rule.to||observed.lifecycle_state!=="active")
            fail("PROJECT_LIFECYCLE_PUBLICATION_UNVERIFIED");
          await lease.assertHeld();
          uncertain=false;
          effectAdmitted=false;
          return result;
        } finally {
          if(uncertain||effectAdmitted) await lease.retain();
          else await lease.release();
        }
      }
      return Object.freeze({transition});
    }
  });
}
