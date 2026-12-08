import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, realpath, readFile, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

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
export function createNexaProjectRegistry({storageRoot, catalog, authorize, acquireRetirementFence, gitExecutable="git"}={}) {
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
  async function save(payload) {
    validateRegistry(payload);
    const tmp=path.join(store,"registry-"+randomUUID()+".tmp");
    const h=await open(tmp,"wx",0o600);
    try {
      try { await h.writeFile(JSON.stringify({payload,sha256:hash(payload)})+"\n","utf8"); await h.sync(); }
      finally { await h.close(); }
      await rename(tmp,file);
    } finally { await unlink(tmp).catch(e=>{if(e.code!=="ENOENT") throw e;}); }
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
    async register({principal,catalog_key,expected_revision}) {
      await allowed(principal,"register",catalog_key);
      const c=configs.get(catalog_key);
      if(!c) fail("UNKNOWN_CATALOG_ENTRY");
      return locked(async()=>{
        const p=await load(); requireRevision(p.revision,expected_revision);
        const o=await observe(c);
        if(p.projects.some(r=>r.catalog_key===catalog_key || r.remote.toLowerCase()===c.remote.toLowerCase() ||
          r.git_identity===o.git_identity || overlaps(r.root,o.root))) fail("PROJECT_ALREADY_REGISTERED");
        const r={project_id:c.legacy?legacyId:id("nexa_project_"),repository_id:id("nexa_repository_"),
          catalog_key,root:o.root,git_identity:o.git_identity,remote:c.remote,branch:c.branch,profile:c.profile,state:"registered",revision:1};
        await allowed(principal,"register",catalog_key);
        p.revision++; p.projects.push(r); await save(p);
        return {registry_revision:p.revision,...publicRecord(r)};
      });
    },
    async activate({principal,project_id,expected_revision}) {
      await allowed(principal,"activate",project_id);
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
        const release=await acquireRetirementFence(Object.freeze({project_id:r.project_id,repository_id:r.repository_id,revision:r.revision}));
        if(typeof release!=="function") fail("PROJECT_OPERATIONS_ACTIVE");
        try {
          await allowed(principal,"retire",project_id);
          r.state="retired"; r.revision++; p.revision++; await save(p);
          return {registry_revision:p.revision,...publicRecord(r)};
        } finally { await release(); }
      });
    },
    // Internal context only, not a public MCP response. Workspace routing and
    // operation lifecycle fencing are intentionally deferred to MP-2.
    async resolve({principal,project_id,repository_id,expected_project_revision}) {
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
  });
}
