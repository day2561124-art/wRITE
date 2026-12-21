import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  realpath,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertPathInside,
  normalizeProjectPath,
  projectPaths,
  projectRoot,
  resolveProjectPath,
} from "./project-paths.mjs";

const lockDir = path.join(projectPaths.outputLogs, "locks");
const lockPath = path.join(lockDir, "project-write.lock");
const transactionDir = path.join(projectPaths.outputLogs, "transactions");
const lockTimeoutMs = 15_000;
const staleLockMs = 10 * 60 * 1000;
const transientRenameErrors = new Set(["EACCES", "EBUSY", "EPERM"]);

async function renameWithRetry(source, destination) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      if (!transientRenameErrors.has(error.code) || attempt >= 7) throw error;
      await delay(10 * (attempt + 1));
    }
  }
}

async function readOptionalBuffer(filePath) {
  try {
    return { exists: true, content: await readFile(filePath) };
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false, content: Buffer.alloc(0) };
    throw error;
  }
}

export async function acquireProjectLock(transactionId) {
  return acquireWriteLock(transactionId);
}

async function acquireWriteLock(transactionId, scope) {
  const file = scope?.lockFile ?? lockPath;
  if (scope) await scope.ensureDirectory();
  else await mkdir(lockDir, { recursive: true });
  const deadline = Date.now() + lockTimeoutMs;
  while (Date.now() < deadline) {
    try {
      const handle = await open(file, "wx");
      await handle.writeFile(JSON.stringify({
        transaction_id: transactionId,
        pid: process.pid,
        acquired_at: new Date().toISOString(),
      }));
      return handle;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const lockStats = await stat(file);
        if (!scope && Date.now() - lockStats.mtimeMs > staleLockMs) {
          await rm(file, { force: true });
          continue;
        }
      } catch (statError) {
        if (statError.code !== "ENOENT") throw statError;
      }
      await delay(50);
    }
  }
  throw new Error("Could not acquire the project write lock within 15 seconds.");
}

export async function releaseProjectLock(handle) {
  return releaseWriteLock(handle);
}

async function releaseWriteLock(handle, scope) {
  try {
    await handle.close();
  } finally {
    await rm(scope?.lockFile ?? lockPath, { force: true });
  }
}

function operationContent(operation, previous, suppliedContent = operation.content) {
  if (operation.type === "delete") return null;
  const content = Buffer.isBuffer(suppliedContent)
    ? suppliedContent
    : Buffer.from(String(suppliedContent ?? ""), operation.encoding ?? "utf8");
  return operation.type === "append"
    ? Buffer.concat([previous.content, content])
    : content;
}

async function atomicWriteUnlogged(filePath, content, transactionId, suffix) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${transactionId}.${suffix}.tmp`,
  );
  await writeFile(tempPath, content, { flag: "wx" });
  await renameWithRetry(tempPath, filePath);
}

function transactionDirectoryFor(metadata = {}) {
  if (!metadata.test_transaction_dir) return transactionDir;
  return assertPathInside(
    metadata.test_transaction_dir,
    path.join(projectRoot, "tests", ".tmp"),
    "test transaction directory",
  );
}

async function writeManifest(manifest, targetDirectory = transactionDir, exclusive = false) {
  await mkdir(targetDirectory, { recursive: true });
  const manifestPath = path.join(targetDirectory, `${manifest.transaction_id}.json`);
  if (exclusive) {
    const temp=path.join(targetDirectory,`.${manifest.transaction_id}.json.${manifest.transaction_id}.manifest.tmp`);
    const handle=await open(temp,"wx");
    try {
      await handle.writeFile(JSON.stringify(manifest,null,2)+"\n");
      await handle.sync();
      // A link publishes complete bytes atomically and refuses replacement.
      await link(temp,manifestPath);
      await rm(temp);
    } finally {await handle.close();}
    return;
  }
  await atomicWriteUnlogged(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    manifest.transaction_id,
    "manifest",
  );
}

function transactionPathInside(repositoryRoot, filePath, label) {
  const root = path.resolve(repositoryRoot);
  const resolved = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(root, filePath);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`${label} must stay inside the transaction repository root.`);
  }
  return resolved;
}

function normalizeTransactionPath(repositoryRoot, filePath) {
  return path.relative(repositoryRoot, filePath).replaceAll(path.sep, "/");
}

export function createTransactionId() {
  return `TX-${new Date().toISOString().replace(/[-:.]/g, "").replace("T", "-").replace("Z", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

export async function commitFileTransaction(name, operations, metadata = {}, options = {}) {
  return commitTransaction(name, operations, metadata, options);
}

async function commitTransaction(name, operations, metadata, options, scope) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("A file transaction requires at least one operation.");
  }

  const repositoryRoot = scope?.workspaceRoot ?? options.repositoryRoot ?? projectRoot;
  const transactionId = metadata.transaction_id || createTransactionId();
  if (scope && (metadata.test_transaction_dir !== undefined || !/^TX-[A-Za-z0-9-]+$/u.test(transactionId)))
    throw new Error("PROJECT_TRANSACTION_METADATA_INVALID");
  const manifestDirectory = scope?.directory ?? transactionDirectoryFor(metadata);
  const normalizedOperations = operations.map((operation) => ({
    ...operation,
    type: operation.type ?? "write",
    filePath: repositoryRoot === projectRoot
      ? resolveProjectPath(operation.filePath, `${name} target`)
      : transactionPathInside(repositoryRoot, operation.filePath, `${name} target`),
  }));
  const uniquePaths = new Set(normalizedOperations.map((operation) => operation.filePath));
  if (uniquePaths.size !== normalizedOperations.length) {
    throw new Error(`${name} contains duplicate transaction targets.`);
  }
  for (const operation of normalizedOperations) {
    if (!["write", "append", "delete"].includes(operation.type)) {
      throw new Error(`Unsupported transaction operation: ${operation.type}`);
    }
    if (operation.contentFactory !== undefined
      && typeof operation.contentFactory !== "function") {
      throw new Error(`${name} contentFactory must be a function.`);
    }
    if (operation.beforeRead !== undefined
      && typeof operation.beforeRead !== "function") {
      throw new Error(`${name} beforeRead must be a function.`);
    }
    if (operation.afterCommit !== undefined
      && typeof operation.afterCommit !== "function") {
      throw new Error(`${name} afterCommit must be a function.`);
    }
  }

  const lockHandle = await acquireWriteLock(transactionId, scope);
  const execute = async () => {
  const startedAt = new Date();
  const prepared = [];
  const committed = [];
  // A recovery path must not remove another writer's replacement file.
  async function assertTransactionLock() {
    if(!scope)return;
    if(scope.assertHeld)return scope.assertHeld();
    // Lifecycle transactions use this function's lock handle directly.
    const identity=await lockHandle.stat({bigint:true});
    const info=await lstat(scope.lockFile,{bigint:true});
    if(!info.isFile()||!info.ino||info.nlink!==1n||info.dev!==identity.dev||info.ino!==identity.ino
      ||!samePhysicalPath(await realpath(scope.lockFile),scope.lockFile))throw lockUnavailable();
  }
  let retainLock=false;
  async function stage(item,index) {
    const target=path.join(path.dirname(item.filePath),
      `.${path.basename(item.filePath)}.${transactionId}.${index}.tmp`);
    const handle=await open(target,"wx");
    try {
      item.tempPath=target;
      if(scope){item.identity=await handle.stat({bigint:true});item.nextContent=Buffer.from(item.nextContent);}
      await handle.writeFile(item.nextContent);
    } finally {await handle.close();}
  }
  async function assertOwned(item,target) {
    if(!scope)return;
    await assertTransactionLock();
    const info=await lstat(target,{bigint:true});
    if(!info.isFile()||info.nlink!==1n||!info.ino||info.ino!==item.identity?.ino
      ||info.dev!==item.identity.dev||!samePhysicalPath(await realpath(target),target))
      throw new Error("PROJECT_TRANSACTION_FILE_REPLACED");
    if(info.size!==BigInt(item.nextContent.length)||!(await readFile(target)).equals(item.nextContent))
      throw new Error("PROJECT_TRANSACTION_FILE_REPLACED");
  }
  let checkingHistory=!!scope;
  try {
    if (scope) {
      await assertTransactionLock();
      try {
        await lstat(path.join(manifestDirectory,transactionId+".json"));
        throw Object.assign(new Error("Transaction ID already recorded"),{code:"PROJECT_TRANSACTION_ALREADY_RECORDED"});
      } catch(e) {if(e.code!=="ENOENT")throw e;}
      checkingHistory=false;
    }
    for (const [index, operation] of normalizedOperations.entries()) {
      if (operation.beforeRead) {
        await operation.beforeRead({
          transactionId,
          operationIndex: index,
          filePath: operation.filePath,
        });
      }
      const previous = await readOptionalBuffer(operation.filePath);
      const nextContent = operation.contentFactory
        ? undefined
        : operationContent(operation, previous);
      const item={...operation,previous,nextContent,tempPath:"",identity:null};
      prepared.push(item);
      if (nextContent !== null && nextContent !== undefined) {
        await mkdir(path.dirname(operation.filePath), { recursive: true });
        await stage(item,index);
      }
    }

    for (const [index, item] of prepared.entries()) {
      if (item.contentFactory) {
        const suppliedContent = await item.contentFactory({
          transactionId,
          operationIndex: index,
          committedPaths: committed.map((entry) => entry.filePath),
          previousExists: item.previous.exists,
          previousContent: Buffer.from(item.previous.content),
        });
        item.nextContent = operationContent(item, item.previous, suppliedContent);
        if (item.nextContent !== null) {
          await mkdir(path.dirname(item.filePath), { recursive: true });
          item.tempPath = path.join(
            path.dirname(item.filePath),
            `.${path.basename(item.filePath)}.${transactionId}.${index}.tmp`,
          );
          await stage(item,index);
        }
      }
      // A host-owned legacy guard may supplement only the unscoped transaction.
      // Scoped writers retain their independently bound effect guard.
      if (options.beforeEffect !== undefined) {
        if (scope || typeof options.beforeEffect !== "function")
          throw new Error("TRANSACTION_EFFECT_GUARD_INVALID");
        await options.beforeEffect();
      } else if (scope?.beforeEffect) await scope.beforeEffect();
      if (scope) {
        const live=await readOptionalBuffer(item.filePath);
        if(live.exists!==item.previous.exists||!live.content.equals(item.previous.content))
          throw new Error("PROJECT_TRANSACTION_TARGET_CHANGED");
        if(live.exists){
          const info=await lstat(item.filePath);
          if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||!samePhysicalPath(await realpath(item.filePath),item.filePath))
            throw new Error("PROJECT_TRANSACTION_TARGET_UNSAFE");
        }
      }
      if (item.type === "delete") {
        await rm(item.filePath, { force: true });
      } else {
        await assertOwned(item,item.tempPath);
        await renameWithRetry(item.tempPath, item.filePath);
        item.tempPath="";
      }
      committed.push(item);
      if (item.afterCommit) {
        await item.afterCommit({
          transactionId,
          operationIndex: index,
          committedPaths: committed.map((entry) => entry.filePath),
        });
      }
      if (
        process.env.FILE_TRANSACTION_TEST_MODE === "1"
        && Number(metadata.test_fail_after_commits) === committed.length
      ) {
        throw new Error(`Injected transaction failure after ${committed.length} commit(s).`);
      }
    }

    const manifest = {
      transaction_id: transactionId,
      name,
      status: "committed",
      pid: process.pid,
      started_at: startedAt.toISOString(),
      completed_at: new Date().toISOString(),
      affected_paths: prepared.map((item) => normalizeTransactionPath(repositoryRoot, item.filePath)),
      operations: prepared.map((item) => ({
        type: item.type,
        path: normalizeTransactionPath(repositoryRoot, item.filePath),
        previous_exists: item.previous.exists,
        previous_bytes: item.previous.content.length,
        next_bytes: item.nextContent?.length ?? 0,
      })),
      metadata: Object.fromEntries(
        Object.entries(metadata).filter(([key]) => !key.startsWith("test_")),
      ),
      rollback_available: true,
    };
    await writeManifest(manifest, manifestDirectory, !!scope);
    return manifest;
  } catch (error) {
    if(checkingHistory)throw error;
    const rollbackErrors = [];
    for (const item of committed.reverse()) {
      try {
        if (scope) {
          await assertTransactionLock();
          if(item.type==="delete"){
            try {await lstat(item.filePath);throw new Error("PROJECT_TRANSACTION_FILE_REPLACED");}
            catch(e){if(e.code!=="ENOENT")throw e;}
          }else{
            await assertOwned(item,item.filePath);
          }
        }
        if (item.previous.exists) {
          await atomicWriteUnlogged(
            item.filePath,
            item.previous.content,
            transactionId,
            "rollback",
          );
        } else {
          await rm(item.filePath, { force: true });
        }
      } catch (rollbackError) {
        rollbackErrors.push(`${normalizeTransactionPath(repositoryRoot, item.filePath)}: ${rollbackError.message}`);
      }
    }
    const cleanupErrors = [];
    for (const item of prepared) {
      if (!item.tempPath) continue;
      try {
        await assertOwned(item,item.tempPath);
        await rm(item.tempPath, { force: true });
      } catch (cleanupError) {
        cleanupErrors.push(`${normalizeTransactionPath(repositoryRoot,item.tempPath)}: ${cleanupError.message}`);
      }
    }
    const uncertain = rollbackErrors.length > 0 || cleanupErrors.length > 0;
    let manifestError;
    try {
      if(scope)await assertTransactionLock();
      await writeManifest({
        transaction_id: transactionId,
        name,
        status: uncertain ? "rollback_failed" : "rolled_back",
        pid: process.pid,
        started_at: startedAt.toISOString(),
        completed_at: new Date().toISOString(),
        affected_paths: prepared.map((item) => normalizeTransactionPath(repositoryRoot, item.filePath)),
        metadata: Object.fromEntries(
          Object.entries(metadata).filter(([key]) => !key.startsWith("test_")),
        ),
        error: error.message,
        rollback_errors: rollbackErrors,
        cleanup_errors: cleanupErrors,
        rollback_available: !uncertain,
      }, manifestDirectory, !!scope);
    } catch (failure) {
      manifestError=failure;
    }
    if (uncertain || manifestError) {
      retainLock=!!scope;
      const rollbackFailure = new Error(
        `${error.message}; rollback failed: ${rollbackErrors.join("; ")}`,
      );
      rollbackFailure.code = "transaction_failed_and_rollback_failed";
      rollbackFailure.cause = error;
      rollbackFailure.rollbackErrors = rollbackErrors;
      rollbackFailure.transactionId=transactionId;
      rollbackFailure.cleanupErrors=cleanupErrors;
      rollbackFailure.manifestError=manifestError;
      throw rollbackFailure;
    }
    throw error;
  } finally {
    if (!scope?.runInternalTransaction) {
      if(retainLock)await lockHandle.close();
      else {
        try {await assertTransactionLock();}
        catch(error){await lockHandle.close();throw error;}
        await releaseWriteLock(lockHandle, scope);
      }
    }
  }
  };
  return scope?.runInternalTransaction
    ? scope.runInternalTransaction(lockHandle,transactionId,execute)
    : execute();
}

import { AsyncLocalStorage } from "node:async_hooks";

// Internal async ownership context, never accepted as a routing request
// field. A live FileHandle and exact physical lock identity are necessary
// to distinguish a caller's own explicit write lease from another writer.
const projectWriteLeaseContext=new AsyncLocalStorage();
const samePhysicalPath=(a,b)=>typeof a==="string"&&typeof b==="string"&&
  (process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
const lockUnavailable=()=>Object.assign(new Error("PROJECT_TRANSACTION_LOCK_UNAVAILABLE"),{code:"PROJECT_TRANSACTION_LOCK_UNAVAILABLE"});
async function verifyProjectWriteLease(lease) {
  if(!lease?.active)throw lockUnavailable();
  const held=await lease.handle.stat({bigint:true}),observed=await lstat(lease.lockFile,{bigint:true});
  if(!held.isFile()||!observed.isFile()||observed.isSymbolicLink()||held.nlink!==1n||observed.nlink!==1n
    ||held.ino===0n||held.dev!==lease.dev||held.ino!==lease.ino
    ||observed.dev!==lease.dev||observed.ino!==lease.ino
    ||!samePhysicalPath(await realpath(lease.lockFile),lease.lockFile)
    ||await readFile(lease.lockFile,"utf8")!==lease.bytes)throw lockUnavailable();
  if(!lease.active)throw lockUnavailable();
  return true;
}

// Physical lock observation only. This does not certify journal health,
// rollback status, authority, or grant admission to a subsequent write.
export function createProjectTransactionObserver({graph}={}) {
  const project=graph?.project_id,repository=graph?.repository_id,revision=graph?.project_revision;
  const state=graph?.layout?.state_root,trees=graph?.layout?.worktree_root,directory=graph?.layout?.transaction_root;
  const absolute=p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p;
  if(!/^nexa_project_[a-f0-9]{32}$/u.test(project??"")||!/^nexa_repository_[a-f0-9]{32}$/u.test(repository??"")
    ||!Number.isSafeInteger(revision)||revision<1||![state,trees,directory].every(absolute)
    ||path.basename(state)!==project||path.basename(trees)!==project
    ||!samePhysicalPath(directory,path.join(state,"transactions")))
    throw new Error("PROJECT_TRANSACTION_BINDING_REQUIRED");
  const lockFile=path.join(directory,"file-write.lock");
  async function safeDirectory(p) {
    const s=await lstat(p);
    if(!s.isDirectory()||s.isSymbolicLink()||!samePhysicalPath(await realpath(p),p))throw lockUnavailable();
  }
  async function assertTransactionAvailable(context) {
    if(!context||Object.keys(context).sort().join(",")!=="project_id,project_revision,repository_id,workspace_id,workspace_revision,workstream_id"
      ||context.project_id!==project||context.repository_id!==repository||context.project_revision!==revision
      ||!Number.isSafeInteger(context.workspace_revision)||context.workspace_revision<1
      ||!/^dev_workspace_[a-f0-9]{24}$/u.test(context.workspace_id??"")
      ||!/^dev_workstream_[0-9]{8}-[0-9]{6}_[a-f0-9]{12}$/u.test(context.workstream_id??""))
      return false;
    const lease=projectWriteLeaseContext.getStore();
    try {
      await safeDirectory(state);
      try {await safeDirectory(directory);}
      catch(e){if(e.code==="ENOENT"){await safeDirectory(state);return !lease;}throw e;}
      let observed;
      try{observed=await lstat(lockFile);}
      catch(e){if(e.code==="ENOENT"){await safeDirectory(directory);return !lease;}throw e;}
      if(!observed.isFile()||observed.isSymbolicLink()||!lease
        ||lease.project_id!==project||lease.repository_id!==repository||lease.project_revision!==revision
        ||!samePhysicalPath(lease.workspaceRoot,path.join(trees,context.workspace_id))
        ||!samePhysicalPath(lease.lockFile,lockFile))return false;
      return await verifyProjectWriteLease(lease);
    } catch {return false;}
  }
  // Stronger host-only predicate: an absent lock is not a held lease.
  async function assertCaptureFence(context) {
    const lease=projectWriteLeaseContext.getStore();
    if(!lease?.active)return false;
    return await assertTransactionAvailable(context)===true&&lease.active===true;
  }
  return Object.freeze({assertTransactionAvailable,assertCaptureFence});
}

// Host-only composition; scoped writers share one physical project lock.
// Legacy exports retain their existing storage and behavior.
export function createProjectFileTransactions({graph, workspaceRoot, beforeEffect} = {}) {
  if (beforeEffect !== undefined && typeof beforeEffect !== "function") throw new Error("PROJECT_TRANSACTION_BINDING_REQUIRED");
  const projectId=graph?.project_id, stateRoot=graph?.layout?.state_root;
  const directory=graph?.layout?.transaction_root, worktreeRoot=graph?.layout?.worktree_root;
  const absolute=p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p;
  const same=(a,b)=>typeof a==="string"&&typeof b==="string"&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
  const inside=(root,child)=>{
    const relative=path.relative(root,child);
    return relative!==""&&relative!==".."&&!relative.startsWith(".."+path.sep)&&!path.isAbsolute(relative);
  };
  if (!/^nexa_project_[a-f0-9]{32}$/u.test(projectId??"")
    || !/^nexa_repository_[a-f0-9]{32}$/u.test(graph?.repository_id??"")
    || !Number.isSafeInteger(graph?.project_revision)||graph.project_revision<1
    || ![stateRoot,directory,worktreeRoot,workspaceRoot].every(absolute)
    || path.basename(stateRoot)!==projectId||path.basename(worktreeRoot)!==projectId
    || !same(directory,path.join(stateRoot,"transactions"))
    || !inside(worktreeRoot,workspaceRoot))
    throw new Error("PROJECT_TRANSACTION_BINDING_REQUIRED");
  async function safeDirectory(p) {
    const info=await lstat(p);
    if (!info.isDirectory()||info.isSymbolicLink()||!same(await realpath(p),p))
      throw new Error("PROJECT_TRANSACTION_ROOT_UNSAFE");
  }
  async function ensureDirectory() {
    await safeDirectory(stateRoot);
    await safeDirectory(worktreeRoot);
    await safeDirectory(workspaceRoot);
    await mkdir(directory,{recursive:true});
    await safeDirectory(directory);
  }
  const owned=new WeakMap();
  async function assertHeld() {
    const lease=projectWriteLeaseContext.getStore();
    if(!lease||owned.get(lease.handle)!==lease)throw lockUnavailable();
    await verifyProjectWriteLease(lease);
  }
  const scope=Object.freeze({workspaceRoot,directory,lockFile:path.join(directory,"file-write.lock"),ensureDirectory,
    assertHeld,runInternalTransaction,
    async beforeEffect(){await assertHeld();await beforeEffect?.();await assertHeld();}});
  async function acquire(id) {
    if (typeof id!=="string"||!/^TX-[A-Za-z0-9-]+$/u.test(id))
      throw new Error("PROJECT_TRANSACTION_METADATA_INVALID");
    return adopt(await acquireWriteLock(id,scope),id);
  }
  async function adopt(handle,id) {
    try {
      const identity=await handle.stat({bigint:true}),bytes=await readFile(scope.lockFile,"utf8");
      const marker=JSON.parse(bytes);
      if(marker.transaction_id!==id||marker.pid!==process.pid)throw lockUnavailable();
      const lease={active:true,handle,lockFile:scope.lockFile,dev:identity.dev,ino:identity.ino,bytes,
        project_id:projectId,repository_id:graph.repository_id,project_revision:graph.project_revision,workspaceRoot};
      await verifyProjectWriteLease(lease);owned.set(handle,lease);return handle;
    } catch(e){await handle.close();throw e;} // Retain an uncertain lock.
  }
  async function runInternalTransaction(handle,id,operation) {
    await adopt(handle,id);
    let retain=false;
    try {
      return await runWithProjectLock(handle,operation);
    } catch(e) {
      retain=e?.code==="transaction_failed_and_rollback_failed";
      throw e;
    } finally {
      if(retain){
        const lease=owned.get(handle);owned.delete(handle);lease.active=false;
        await handle.close(); // Keep the physical lock for reviewed recovery.
      } else await release(handle);
    }
  }
  async function runWithProjectLock(handle,operation) {
    const lease=owned.get(handle);
    if(!lease||typeof operation!=="function")throw new Error("PROJECT_TRANSACTION_LOCK_MISMATCH");
    await verifyProjectWriteLease(lease);
    return projectWriteLeaseContext.run(lease,operation);
  }
  async function release(handle) {
    const lease=owned.get(handle);
    if(!lease)throw new Error("PROJECT_TRANSACTION_LOCK_MISMATCH");
    owned.delete(handle);
    try{await verifyProjectWriteLease(lease);}
    catch(e){lease.active=false;await handle.close();throw e;}
    lease.active=false;await handle.close();
    const observed=await lstat(lease.lockFile,{bigint:true});
    if(!observed.isFile()||observed.isSymbolicLink()||observed.nlink!==1n
      ||observed.dev!==lease.dev||observed.ino!==lease.ino
      ||!samePhysicalPath(await realpath(lease.lockFile),lease.lockFile)
      ||await readFile(lease.lockFile,"utf8")!==lease.bytes)throw lockUnavailable();
    await rm(lease.lockFile);
  }
  async function commit(name,operations,metadata={},options={}) {
    if (Object.keys(options).some(k=>k!=="repositoryRoot")
      ||(options.repositoryRoot!==undefined&&!same(options.repositoryRoot,workspaceRoot)))
      throw new Error("PROJECT_TRANSACTION_SCOPE_MISMATCH");
    if (!Array.isArray(operations)) throw new Error("PROJECT_TRANSACTION_SCOPE_MISMATCH");
    const guarded=operations.map(operation=>{
      const target=transactionPathInside(workspaceRoot,operation.filePath,"project transaction target");
      if (!inside(workspaceRoot,target)) throw new Error("PROJECT_TRANSACTION_SCOPE_MISMATCH");
      return {...operation,filePath:target,async beforeRead(info){
        await safeDirectory(workspaceRoot);
        const parts=path.relative(workspaceRoot,target).split(path.sep);
        let current=workspaceRoot;
        for (const [index,part] of parts.entries()) {
          current=path.join(current,part);
          let entry;
          try {entry=await lstat(current);} catch(error){if(error.code==="ENOENT")break;throw error;}
          if (entry.isSymbolicLink()||!same(await realpath(current),current)
            ||(index===parts.length-1?!entry.isFile():!entry.isDirectory()))
            throw new Error("PROJECT_TRANSACTION_TARGET_UNSAFE");
        }
        await operation.beforeRead?.(info);
      }};
    });
    return commitTransaction(name,guarded,metadata,{},scope);
  }
  return Object.freeze({project_id:projectId,repository_id:graph.repository_id,
    project_revision:graph.project_revision,workspaceRoot,storageRoot:directory,
    acquireProjectLock:acquire,releaseProjectLock:release,runWithProjectLock,commitFileTransaction:commit});
}

// Host-only state transaction. Never accept a target path, arbitrary
// operation list, metadata override, or legacy storage fallback. Callers
// must already hold the project lifecycle fence and supply its final guard.
export function createProjectWorkstreamTransactions({graph}={}) {
  const project=graph?.project_id, state=graph?.layout?.state_root,
    directory=graph?.layout?.transaction_root, registry=graph?.layout?.workstream_registry,
    trees=graph?.layout?.worktree_root, repository=graph?.repository_root;
  const fail=code=>{throw Object.assign(new Error(code),{code});};
  const absolute=p=>typeof p==="string"&&path.isAbsolute(p)&&path.resolve(p)===p&&path.parse(p).root!==p;
  const canonical=p=>process.platform==="win32"?p.toLowerCase():p;
  const same=(a,b)=>canonical(a)===canonical(b);
  const inside=(a,b)=>{
    const rel=path.relative(canonical(a),canonical(b));
    return rel===""||(!path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep));
  };
  const overlap=(a,b)=>inside(a,b)||inside(b,a);
  if(!/^nexa_project_[a-f0-9]{32}$/u.test(project??"")
    ||!/^nexa_repository_[a-f0-9]{32}$/u.test(graph?.repository_id??"")
    ||!Number.isSafeInteger(graph?.project_revision)||graph.project_revision<1
    ||![state,directory,registry,trees,repository].every(absolute)
    ||path.basename(state)!==project||path.basename(trees)!==project
    ||!same(directory,path.join(state,"transactions"))
    ||!same(registry,path.join(state,"workstreams.json"))
    ||overlap(state,trees)||overlap(state,repository)||overlap(trees,repository))
    fail("PROJECT_WORKSTREAM_TRANSACTION_BINDING_REQUIRED");
  async function safeDirectory(p) {
    const info=await lstat(p);
    if(!info.isDirectory()||info.isSymbolicLink()||!same(await realpath(p),p))
      fail("PROJECT_WORKSTREAM_TRANSACTION_ROOT_UNSAFE");
  }
  async function safeRegistry() {
    await safeDirectory(state);
    const info=await lstat(registry);
    if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1
      ||info.size>4*1024*1024||!same(await realpath(registry),registry))
      fail("PROJECT_WORKSTREAM_TRANSACTION_TARGET_UNSAFE");
  }
  async function ensureDirectory() {
    await safeDirectory(state);
    await mkdir(directory,{recursive:false}).catch(e=>{if(e.code!=="EEXIST")throw e;});
    await safeDirectory(directory);
  }
  async function readRegistryBytes() {
    await safeRegistry();
    const bytes=await readFile(registry);
    if(bytes.length>4*1024*1024) fail("PROJECT_WORKSTREAM_TRANSACTION_TARGET_UNSAFE");
    await safeRegistry();
    return bytes;
  }
  async function publish({transform,beforeEffect}={}) {
    if(typeof transform!=="function"||typeof beforeEffect!=="function")
      fail("PROJECT_WORKSTREAM_TRANSACTION_BINDING_REQUIRED");
    let expected;
    const scope=Object.freeze({workspaceRoot:state,directory,lockFile:path.join(directory,"file-write.lock"),ensureDirectory,
      async beforeEffect(){
        await safeDirectory(directory);
        const live=await readRegistryBytes();
        if(!expected||!live.equals(expected)) fail("STALE_PROJECT_WORKSTREAM_REGISTRY");
        if(await beforeEffect()!==true) fail("PROJECT_LIFECYCLE_FENCE_LOST");
      }});
    return commitTransaction("project-workstream-lifecycle",[{
      type:"write",filePath:registry,beforeRead:safeRegistry,
      async contentFactory({previousExists,previousContent}){
        if(!previousExists) fail("PROJECT_WORKSTREAM_REGISTRY_MISSING");
        expected=Buffer.from(previousContent);
        if(expected.length>4*1024*1024) fail("PROJECT_WORKSTREAM_TRANSACTION_TARGET_UNSAFE");
        const next=await transform(Buffer.from(expected));
        if(!Buffer.isBuffer(next)||next.length===0||next.length>4*1024*1024)
          fail("PROJECT_WORKSTREAM_TRANSACTION_CONTENT_INVALID");
        return Buffer.from(next);
      }
    }],{runtime:"project_workstream_lifecycle",project_id:project}, {},scope);
  }
  return Object.freeze({project_id:project,repository_id:graph.repository_id,
    project_revision:graph.project_revision,storageRoot:directory,registryPath:registry,
    readRegistryBytes,publish});
}

export async function atomicWriteFile(filePath, content, metadata = {}) {
  return commitFileTransaction("atomic-write", [
    { type: "write", filePath, content },
  ], metadata);
}

export async function atomicAppendFile(filePath, content, metadata = {}) {
  return commitFileTransaction("atomic-append", [
    { type: "append", filePath, content },
  ], metadata);
}
