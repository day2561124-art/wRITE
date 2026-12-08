import path from "node:path";
import {createHash} from "node:crypto";
import {lstat,realpath,open,mkdir,mkdtemp,writeFile,rm} from "node:fs/promises";

const LIMITS=Object.freeze({manifest:2*1024*1024,files:4096,file:128*1024*1024,total:768*1024*1024});
const digest=b=>createHash("sha256").update(b).digest("hex");
const hex=/^[a-f0-9]{64}$/u;
const fail=code=>{throw Object.assign(new Error(code),{code});};
const absolute=p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p;
const norm=p=>process.platform==="win32"?p.toLowerCase():p;
const same=(a,b)=>norm(a)===norm(b);
function contains(a,b) {
  const relative=path.relative(norm(a),norm(b));
  return relative===""||(!path.isAbsolute(relative)&&relative!==".."&&!relative.startsWith(".."+path.sep));
}
function exact(o,keys) {
  return o!==null&&typeof o==="object"&&!Array.isArray(o)&&
    Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
}
function safeName(name) {
  if(typeof name!=="string"||name.length>240||!name.length)return false;
  return name.split("/").every(part=>part.length<=100&&
    /^[A-Za-z0-9_.+-]+$/u.test(part)&&part!=="."&&part!==".."&&
    !part.endsWith(".")&&!/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part));
}

// Host-owned release manifest. The digest must come from trusted release
// configuration, not from the project, test request, or the bundle itself.
// These are binary toolchain files, never user-controlled workspace inputs.
export function parseReviewedGitManifest(bytes,approvedManifestSha256) {
  if(!Buffer.isBuffer(bytes)||bytes.length>LIMITS.manifest||
    typeof approvedManifestSha256!=="string"||!hex.test(approvedManifestSha256)||
    digest(bytes)!==approvedManifestSha256)fail("GIT_TOOLCHAIN_MANIFEST_UNAPPROVED");
  let m;
  try {m=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}
  catch {fail("GIT_TOOLCHAIN_MANIFEST_INVALID");}
  if(!exact(m,["schema_version","platform","architecture","version","entrypoint","files"])||
    m.schema_version!==1||m.platform!=="win32"||m.architecture!=="x64"||
    typeof m.version!=="string"||!/^git version [0-9]+(?:\.[0-9]+){2}\.windows\.[0-9]+$/u.test(m.version)||
    m.entrypoint!=="cmd/git.exe"||!Array.isArray(m.files)||m.files.length<2||m.files.length>LIMITS.files)
    fail("GIT_TOOLCHAIN_MANIFEST_INVALID");
  const names=new Map(),dirs=new Map(),files=[];
  let total=0;
  for(const f of m.files) {
    if(!exact(f,["path","bytes","sha256"])||!safeName(f.path)||
      !Number.isSafeInteger(f.bytes)||f.bytes<1||f.bytes>LIMITS.file||
      typeof f.sha256!=="string"||!hex.test(f.sha256))fail("GIT_TOOLCHAIN_FILE_INVALID");
    const lower=f.path.toLowerCase();
    if(names.has(lower))fail("GIT_TOOLCHAIN_PATH_COLLISION");
    names.set(lower,f.path);
    const components=f.path.split("/");
    for(let i=1;i<components.length;i++) {
      const dir=components.slice(0,i).join("/"),key=dir.toLowerCase();
      if(dirs.has(key)&&dirs.get(key)!==dir)fail("GIT_TOOLCHAIN_PATH_COLLISION");
      dirs.set(key,dir);
    }
    total+=f.bytes;
    if(total>LIMITS.total)fail("GIT_TOOLCHAIN_SIZE_LIMIT");
    files.push(Object.freeze({...f}));
  }
  for(const name of names.keys())if(dirs.has(name))fail("GIT_TOOLCHAIN_PATH_COLLISION");
  // Git for Windows migrated x64 from MINGW64 to UCRT64. Accept exactly
  // one independently pinned runtime layout; the stable wrapper never changes.
  const mingw=names.get("mingw64/bin/git.exe")==="mingw64/bin/git.exe";
  const ucrt=names.get("ucrt64/bin/git.exe")==="ucrt64/bin/git.exe";
  if(names.get("cmd/git.exe")!=="cmd/git.exe"||(!mingw&&!ucrt))fail("GIT_TOOLCHAIN_ENTRYPOINT_MISSING");
  if(mingw&&ucrt)fail("GIT_TOOLCHAIN_RUNTIME_AMBIGUOUS");
  // Preserve the manifest's exact order, bound by the approved digest.
  return Object.freeze({schema_version:1,platform:m.platform,architecture:m.architecture,
    version:m.version,entrypoint:m.entrypoint,files:Object.freeze(files),
    manifest_sha256:approvedManifestSha256,total_bytes:total});
}
async function directory(p) {
  if(!absolute(p))fail("GIT_TOOLCHAIN_ROOT_INVALID");
  const s=await lstat(p);
  if(!s.isDirectory()||s.isSymbolicLink()||!same(p,await realpath(p)))fail("GIT_TOOLCHAIN_UNSAFE_DIRECTORY");
}
async function sourceFile(root,record) {
  const pieces=record.path.split("/");
  for(let i=1;i<pieces.length;i++)await directory(path.join(root,...pieces.slice(0,i)));
  const filename=path.join(root,...pieces);
  const before=await lstat(filename);
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||
    before.size!==record.bytes||!same(filename,await realpath(filename)))
    fail("GIT_TOOLCHAIN_UNSAFE_FILE");
  const handle=await open(filename,"r");
  try {
    const opened=await handle.stat();
    if(!opened.isFile()||opened.nlink!==1||opened.dev!==before.dev||opened.ino!==before.ino||
      opened.size!==record.bytes)fail("GIT_TOOLCHAIN_SOURCE_CHANGED");
    const buffer=Buffer.alloc(record.bytes+1);
    let used=0;
    while(used<buffer.length) {
      const {bytesRead}=await handle.read(buffer,used,buffer.length-used,used);
      if(!bytesRead)break;
      used+=bytesRead;
    }
    const after=await handle.stat(),current=await lstat(filename);
    if(used!==record.bytes||after.size!==record.bytes||after.mtimeMs!==opened.mtimeMs||
      current.dev!==opened.dev||current.ino!==opened.ino||current.nlink!==1||
      current.isSymbolicLink()||!same(filename,await realpath(filename)))
      fail("GIT_TOOLCHAIN_SOURCE_CHANGED");
    const bytes=buffer.subarray(0,used);
    if(digest(bytes)!==record.sha256)fail("GIT_TOOLCHAIN_FILE_HASH_MISMATCH");
    return bytes;
  } finally {await handle.close();}
}

// No Git execution, download, discovery from PATH, credentials, or project
// data access. The host provisions ACL-protected sourceRoot and stageParent;
// these checks supplement, but cannot replace, that trusted ownership.
// Callers must hold the staging lease until the native job and cleanup end.
// Never expose this host-only factory as an MCP capability.
export async function stageReviewedGitToolchain({sourceRoot,stageParent,manifestBytes,approvedManifestSha256}={}) {
  const manifest=parseReviewedGitManifest(manifestBytes,approvedManifestSha256);
  if(!absolute(sourceRoot)||!absolute(stageParent)||contains(sourceRoot,stageParent)||contains(stageParent,sourceRoot))
    fail("GIT_TOOLCHAIN_ROOT_OVERLAP");
  await directory(sourceRoot);await directory(stageParent);
  const stage=await mkdtemp(path.join(stageParent,"reviewed-git-"));
  try {
    await directory(stage);
    for(const f of manifest.files) {
      const bytes=await sourceFile(sourceRoot,f);
      const destination=path.join(stage,...f.path.split("/"));
      await mkdir(path.dirname(destination),{recursive:true});
      await directory(path.dirname(destination));
      await writeFile(destination,bytes,{flag:"wx",mode:0o600});
      // Verify the exact bytes that will be used inside the isolated job.
      await sourceFile(stage,f);
    }
    await directory(stageParent);await directory(stage);
    const entrypoint=path.join(stage,...manifest.entrypoint.split("/"));
    return Object.freeze({root:stage,entrypoint,version:manifest.version,
      manifest_sha256:manifest.manifest_sha256,file_count:manifest.files.length,total_bytes:manifest.total_bytes});
  } catch(error) {
    // Only a freshly created directory beneath a trusted staging parent.
    // A cleanup failure must be visible, not silently treated as success.
    try {await directory(stageParent);await directory(stage);await rm(stage,{recursive:true,force:false,maxRetries:3});}
    catch(cleanupError) {throw new AggregateError([error,cleanupError],"GIT_TOOLCHAIN_STAGE_CLEANUP_FAILED");}
    throw error;
  }
}
