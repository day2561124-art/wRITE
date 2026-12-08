import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,realpath,writeFile,readFile,readdir,rm,symlink,link,unlink,rmdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {parseReviewedGitManifest,stageReviewedGitToolchain} from "../../server/src/nexa-reviewed-git-toolchain.mjs";

const hash=b=>createHash("sha256").update(b).digest("hex");
const error=code=>({code});
const pin=m=>{const bytes=Buffer.from(JSON.stringify(m));return {manifestBytes:bytes,approvedManifestSha256:hash(bytes)};};
function file(name,bytes){return {path:name,bytes:bytes.length,sha256:hash(bytes)};}
async function fixture(t) {
  const root=await realpath(await mkdtemp(path.join(tmpdir(),"reviewed-git-fixture-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const sourceRoot=path.join(root,"source"),stageParent=path.join(root,"stage");
  const content=new Map([["cmd/git.exe",Buffer.from("fixture wrapper")],["mingw64/bin/git.exe",Buffer.from("fixture executable")],["mingw64/bin/runtime.dll",Buffer.from("fixture runtime")]]);
  await mkdir(stageParent);
  for(const [name,bytes] of content) {
    const target=path.join(sourceRoot,...name.split("/"));
    await mkdir(path.dirname(target),{recursive:true});await writeFile(target,bytes);
  }
  const manifest={schema_version:1,platform:"win32",architecture:"x64",version:"git version 2.47.1.windows.1",
    entrypoint:"cmd/git.exe",files:[...content].map(([name,bytes])=>file(name,bytes))};
  const options={sourceRoot,stageParent,...pin(manifest)};
  return {root,sourceRoot,stageParent,manifest,content,options};
}
test("exact reviewed binary files staged into fresh directory, no extra source files",async t=>{
  const f=await fixture(t);
  await writeFile(path.join(f.sourceRoot,"unreviewed.exe"),"unreviewed");
  const result=await stageReviewedGitToolchain(f.options);
  assert.equal(result.manifest_sha256,f.options.approvedManifestSha256);
  assert.equal(result.file_count,3);assert.equal(result.entrypoint,path.join(result.root,"cmd","git.exe"));
  for(const [name,bytes] of f.content)assert.deepEqual(await readFile(path.join(result.root,...name.split("/"))),bytes);
  await assert.rejects(readFile(path.join(result.root,"unreviewed.exe")),{code:"ENOENT"});
  assert.ok(Object.isFrozen(result));
});
test("UCRT64 layout stages only exact approved files; mixed or absent runtime rejected",async t=>{
  const f=await fixture(t);
  const records=f.manifest.files.map(record=>({...record,path:record.path.replace(/^mingw64\//u,"ucrt64/")}));
  const licensePath="ucrt64/share/licenses/libstdc++/COPYING.RUNTIME";
  const license=Buffer.from("fixture license");
  const licenseTarget=path.join(f.sourceRoot,...licensePath.split("/"));
  await mkdir(path.dirname(licenseTarget),{recursive:true});await writeFile(licenseTarget,license);
  records.push(file(licensePath,license));
  const manifest={...f.manifest,version:"git version 2.56.1.windows.1",files:records};
  const approved=pin(manifest);
  for(const [name,bytes] of f.content){
    if(!name.startsWith("mingw64/"))continue;
    const dest=path.join(f.sourceRoot,...name.replace(/^mingw64\//u,"ucrt64/").split("/"));
    await mkdir(path.dirname(dest),{recursive:true});await writeFile(dest,bytes);
  }
  const staged=await stageReviewedGitToolchain({...f.options,...approved});
  assert.equal(staged.file_count,4);
  assert.deepEqual(await readFile(path.join(staged.root,...licensePath.split("/"))),license);
  assert.equal(staged.entrypoint,path.join(staged.root,"cmd","git.exe"));
  assert.deepEqual(await readFile(path.join(staged.root,"ucrt64","bin","git.exe")),f.content.get("mingw64/bin/git.exe"));
  await assert.rejects(readFile(path.join(staged.root,"mingw64","bin","git.exe")),{code:"ENOENT"});
  const mixed=pin({...manifest,files:[...records,f.manifest.files.find(x=>x.path==="mingw64/bin/git.exe")]});
  assert.throws(()=>parseReviewedGitManifest(mixed.manifestBytes,mixed.approvedManifestSha256),error("GIT_TOOLCHAIN_RUNTIME_AMBIGUOUS"));
  const missing=pin({...manifest,files:records.filter(x=>x.path!=="ucrt64/bin/git.exe")});
  assert.throws(()=>parseReviewedGitManifest(missing.manifestBytes,missing.approvedManifestSha256),error("GIT_TOOLCHAIN_ENTRYPOINT_MISSING"));
  await assert.rejects(stageReviewedGitToolchain({...f.options,manifestBytes:approved.manifestBytes}),error("GIT_TOOLCHAIN_MANIFEST_UNAPPROVED"));
});
test("unapproved manifest rejected before staging",async t=>{
  const f=await fixture(t);
  await assert.rejects(stageReviewedGitToolchain({...f.options,approvedManifestSha256:"0".repeat(64)}),error("GIT_TOOLCHAIN_MANIFEST_UNAPPROVED"));
  assert.deepEqual(await readdir(f.stageParent),[]);
});
test("traversal, Windows aliases, file-directory and case collisions rejected",async t=>{
  const f=await fixture(t);
  for(const name of ["../escape.exe","C:/evil.exe","cmd\\evil.exe","cmd/CON.exe","cmd/git.exe:stream","cmd/trailing.","/absolute","cmd//file.exe","cmd/../file.exe"]) {
    const m={...f.manifest,files:[...f.manifest.files,file(name,Buffer.from("x"))]};
    const p=pin(m);assert.throws(()=>parseReviewedGitManifest(p.manifestBytes,p.approvedManifestSha256),error("GIT_TOOLCHAIN_FILE_INVALID"));
  }
  for(const name of ["CMD/GIT.EXE","CMD/extra.exe","mingw64/bin","mingw64/bin/git.exe/child"]) {
    const p=pin({...f.manifest,files:[...f.manifest.files,file(name,Buffer.from("x"))]});
    assert.throws(()=>parseReviewedGitManifest(p.manifestBytes,p.approvedManifestSha256),error("GIT_TOOLCHAIN_PATH_COLLISION"));
  }
});
test("wrong platform, missing executable, caller-provided entrypoint refused",async t=>{
  const f=await fixture(t);
  for(const m of [{...f.manifest,platform:"linux"},{...f.manifest,entrypoint:"other.exe"}]) {
    const p=pin(m);assert.throws(()=>parseReviewedGitManifest(p.manifestBytes,p.approvedManifestSha256),error("GIT_TOOLCHAIN_MANIFEST_INVALID"));
  }
  const p=pin({...f.manifest,files:f.manifest.files.filter(x=>x.path!=="cmd/git.exe")});
  assert.throws(()=>parseReviewedGitManifest(p.manifestBytes,p.approvedManifestSha256),error("GIT_TOOLCHAIN_ENTRYPOINT_MISSING"));
});
test("same-length modified binary fails hash check and removes partial stage",async t=>{
  const f=await fixture(t);
  await writeFile(path.join(f.sourceRoot,"mingw64","bin","git.exe"),Buffer.alloc(f.content.get("mingw64/bin/git.exe").length,88));
  await assert.rejects(stageReviewedGitToolchain(f.options),error("GIT_TOOLCHAIN_FILE_HASH_MISMATCH"));
  assert.deepEqual(await readdir(f.stageParent),[]);
});
test("hardlinked source file rejected, source bytes untouched",async t=>{
  const f=await fixture(t),target=path.join(f.sourceRoot,"cmd","git.exe");
  await link(target,path.join(f.root,"alias.exe"));
  await assert.rejects(stageReviewedGitToolchain(f.options),error("GIT_TOOLCHAIN_UNSAFE_FILE"));
  assert.deepEqual(await readFile(target),f.content.get("cmd/git.exe"));
  assert.deepEqual(await readdir(f.stageParent),[]);
});
test("redirected source directory and overlapping roots rejected",async t=>{
  const f=await fixture(t);
  await assert.rejects(stageReviewedGitToolchain({...f.options,stageParent:f.sourceRoot}),error("GIT_TOOLCHAIN_ROOT_OVERLAP"));
  const old=path.join(f.sourceRoot,"cmd");
  await rm(old,{recursive:true,force:true});
  await symlink(f.stageParent,old,process.platform==="win32"?"junction":"dir");
  try {
    await assert.rejects(stageReviewedGitToolchain(f.options),error("GIT_TOOLCHAIN_UNSAFE_DIRECTORY"));
    assert.deepEqual(await readdir(f.stageParent),[]);
  } finally {
    if(process.platform==="win32") await rmdir(old);
    else await unlink(old);
  }
});
test("concurrent staging yields disjoint exact copies",async t=>{
  const f=await fixture(t);
  const [a,b]=await Promise.all([stageReviewedGitToolchain(f.options),stageReviewedGitToolchain(f.options)]);
  assert.notEqual(a.root,b.root);
  assert.equal(a.manifest_sha256,b.manifest_sha256);
  assert.equal((await readdir(f.stageParent)).length,2);
  assert.deepEqual(await readFile(a.entrypoint),await readFile(b.entrypoint));
});
