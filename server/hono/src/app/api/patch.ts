import { Hono } from "hono";
import { decodeRisuSave, encodeRisuSaveLegacy, isHex, normalizeJSON, calculateHash } from "../../utils/util";
import { kvGet, kvSet } from "../../utils/db";
import { applyPatch } from "fast-json-patch";
import { dbCache, saveTimers, SAVE_INTERVAL, queueStorageOperation, ensureDatabaseCache, persistDbCacheWithChats, createBackupAndRotate, computeBufferEtag, setDbetag, getDbetag, findChatInternalFieldOps, clearPersistFailure, recordPersistFailure, currentPersistWarning } from "../../utils/asset.util";
import { checkActiveSession } from "../session";
import { createPatchHashCache, decodePointerSegment } from "../../utils/patch-hash-cache.js";
import { clonePatchSnapshot } from "../../utils/patch-selective-clone.js";
import { findAssetManifestLossOwners } from "../../utils/asset-manifest-migration.js";
import { pluginStorage } from "../../utils/plugin-storage-store.js";

export const patchApp = new Hono();

// Configuration flags for patch-based sync
const enablePatchSync = true;
export const databasePatchHashCache = createPatchHashCache(calculateHash);
const PLUGIN_STORAGE_POINTER = "/pluginCustomStorage";
const PLUGIN_STORAGE_KV_OPS = new Set(["add", "replace", "remove"]);
function partitionPluginStorageOps(input: unknown) {
  const kvOps: any[] = [], rejected: any[] = [], rest: any[] = [];
  for (const op of Array.isArray(input) ? input : []) {
    const path = typeof op?.path === "string" ? op.path : "";
    const from = typeof op?.from === "string" ? op.from : "";
    const inSubtree = (pointer: string) => pointer === PLUGIN_STORAGE_POINTER || pointer.startsWith(`${PLUGIN_STORAGE_POINTER}/`);
    if (!inSubtree(path) && !inSubtree(from)) { rest.push(op); continue; }
    const tail = path.slice(PLUGIN_STORAGE_POINTER.length + 1);
    if (path.startsWith(`${PLUGIN_STORAGE_POINTER}/`) && !tail.includes("/") && PLUGIN_STORAGE_KV_OPS.has(op.op) && !from) {
      kvOps.push({ op: op.op, key: decodePointerSegment(tail), value: op.value });
    } else rejected.push(op);
  }
  return { kvOps, rejected, rest };
}


// TODO: Add authentication and session checks as needed
// TODO: make dbCache to getter, setter
patchApp.post("", async(c) => {
  if (!enablePatchSync) {
    return c.json({error: 'Patch sync is disabled'}, 503);
  }

  if (!checkActiveSession(c)) return c.json({ error: 'Session deactivated' }, 423);
  const filePath = c.req.header("file-path");
  const body = await c.req.json();
  let patch = body.patch;
  const expectedHash = body.expectedHash;

  if (!filePath || !patch || !expectedHash) 
    return c.json({error: 'Missing required fields'}, 400);
  if (!isHex(filePath))
    return c.json({error: 'Invalid file path'}, 400);

  try {
    return await queueStorageOperation(async () => {
      const decodedKey = Buffer.from(filePath, "hex").toString("utf-8");
      
      if (!dbCache[filePath]) {
        if (decodedKey === "database/database.bin") {
          dbCache[filePath] = (await ensureDatabaseCache()) ?? {};
        } else {
          const fileContent = kvGet(decodedKey);
          dbCache[filePath] = fileContent
            ? normalizeJSON(await decodeRisuSave(fileContent))
            : {};
        }
      } else {
        dbCache[filePath] = normalizeJSON(dbCache[filePath]);
      }

      // Reject patch ops that touch chat-internal fields. Lazy loading
      // strips chats to stubs in dbCache; the only legitimate chat ops
      // are stub metadata (id, name, _stub, lastDate, folderId, modules)
      // or whole-chat add/replace/remove. Field-level ops on chats —
      // particularly remove of message/hypaV3Data/scriptstate/etc —
      // strip the `_stub` flag and cause silent on-disk data loss when
      // reassembleFullDb later sees the metadata-only chat. Reject as
      // 409 so the client falls through to a full write and rebases its
      // patcher baseline. See findStubFlagLossChats for the disk-side
      // partner guard.
      const chatInternalOps = decodedKey === 'database/database.bin'
        ? findChatInternalFieldOps(patch)
        : [];
      if (chatInternalOps.length > 0) {
        const sample = chatInternalOps.slice(0, 5).map(v => `${v.op} ${v.path}`).join(', ');
        console.warn(
          `[Patch] Rejected ${chatInternalOps.length} chat-internal field op(s) `
          + `(would corrupt lazy-loaded chats): ${sample}`
        );
        let currentEtag;
        try {
          currentEtag = computeBufferEtag(Buffer.from(encodeRisuSaveLegacy(dbCache[filePath])));
          setDbetag(currentEtag);
        } catch { }
        return c.json({
          error: 'Patch rejected: chat-internal field ops not allowed for lazy-loaded chats',
          code: 'CHAT_GUARD_REJECTED',
          chatGuardRejected: true,
          currentEtag,
        }, 409);
      }

    let pluginKvOps: any[] = [];
    if (decodedKey === "database/database.bin") {
      const partition = partitionPluginStorageOps(patch);
      if (partition.rejected.length > 0) {
        return c.json({ error: "Patch rejected: unsupported op on pluginCustomStorage", code: "PLUGIN_STORAGE_OPS_REJECTED" }, 409);
      }
      pluginKvOps = partition.kvOps;
      patch = partition.rest;
    }
    const applyPluginKvOps = () => {
      try {
        for (const op of pluginKvOps) {
          if (op.op === "remove") pluginStorage.remove(op.key);
          else pluginStorage.set(op.key, op.value);
        }
      } catch (error) {
        recordPersistFailure(error, "patch:plugin-storage");
        throw error;
      }
    };
    
    const serverHash = decodedKey === "database/database.bin"
      ? databasePatchHashCache.hash(dbCache[filePath]).toString(16)
      : calculateHash(dbCache[filePath]).toString(16);

    if (expectedHash !== serverHash) {
      console.log(`[Patch] Hash mismatch for ${decodedKey}: expected=${expectedHash}, server=${serverHash}`);
      let currentEtag = undefined;
      if (decodedKey === "database/database.bin") {
        currentEtag = computeBufferEtag(Buffer.from(encodeRisuSaveLegacy(dbCache[filePath])));
        setDbetag(currentEtag);
      }
      return c.json({error: "Hash mismatch", currentEtag}, 409);
    }
    
    if (Array.isArray(patch) && patch.length === 0) {
      applyPluginKvOps();
      if (pluginKvOps.length > 0 && decodedKey === "database/database.bin") {
        setDbetag(computeBufferEtag(Buffer.from(encodeRisuSaveLegacy(dbCache[filePath]))));
      }
      const persistWarning = currentPersistWarning();
      return c.json({
        success: true,
        appliedOperations: pluginKvOps.length,
        etag: decodedKey === "database/database.bin" ? getDbetag() : undefined,
        ...(persistWarning ? { persistWarning } : {}),
      });
    }

    const previous = dbCache[filePath];
    const snapshot = decodedKey === "database/database.bin"
      ? clonePatchSnapshot(previous, patch)
      : structuredClone(previous);
    let result;
    try {
      result = applyPatch(snapshot, patch, true);
    } catch (patchErr) {
      delete dbCache[filePath];
      throw patchErr;
    }
    const next = result.newDocument;
    const validRoot = next !== null && typeof next === "object"
      && (decodedKey !== "database/database.bin" || !Array.isArray(next));
    if (!validRoot) {
      return c.json({ error: "Patch must leave the document as an object" }, 400);
    }
    if (decodedKey === "database/database.bin") {
      const losses = findAssetManifestLossOwners(previous, next);
      if (losses.length > 0) {
        const currentEtag = computeBufferEtag(Buffer.from(encodeRisuSaveLegacy(previous)));
        setDbetag(currentEtag);
        return c.json({
          error: "Patch rejected: owner would lose its asset manifest without an inline asset list",
          code: "ASSET_MANIFEST_GUARD_REJECTED",
          assetManifestGuardRejected: true,
          currentEtag,
        }, 409);
      }
      databasePatchHashCache.update(previous, next, patch);
    }
    dbCache[filePath] = next;
    applyPluginKvOps();

    if (saveTimers[filePath]) {
      clearTimeout(saveTimers[filePath]);
    }
    saveTimers[filePath] = setTimeout(async () => {
      try {
        if (decodedKey === "database/database.bin") {
          await persistDbCacheWithChats(filePath, decodedKey);
        } else {
          const data = Buffer.from(encodeRisuSaveLegacy(dbCache[filePath]));
          try {
            kvSet(decodedKey, data);
          } catch (err) {
            if (err && typeof err === 'object') {
              try { (err as { attemptedSize?: number }).attemptedSize = data.length; } catch { }
            }
            throw err;
          }
        }
        // Persist succeeded — clear before backup so a backup-only
        // failure isn't attributed to data loss.
        clearPersistFailure();
        if (decodedKey === "database/database.bin") {
          try {
            createBackupAndRotate();
          } catch (backupErr) {
            console.warn(`[Patch] Backup rotation failed for ${decodedKey}:`, backupErr);
          }
        }
      } catch (error) {
        console.error(`Error saving ${decodedKey}:`, error);
        recordPersistFailure(error, `patch:${decodedKey}`);
      } finally {
        delete saveTimers[filePath];
      }
    }, SAVE_INTERVAL);

    if (decodedKey === "database/database.bin") {
      setDbetag(computeBufferEtag(Buffer.from(encodeRisuSaveLegacy(dbCache[filePath]))));
    }

    const responsePayload: {
      success: boolean;
      appliedOperations: number;
      etag: string | null | undefined;
      persistWarning?: ReturnType<typeof currentPersistWarning>;
    } = {
      success: true,
      appliedOperations: result.length + pluginKvOps.length,
      etag: decodedKey === "database/database.bin" ? getDbetag() : undefined,
    };

    const persistWraning = currentPersistWarning();
    if (persistWraning) {
      responsePayload.persistWarning = persistWraning;
    }

    return c.json(responsePayload);
  });
  } catch (error) {
    console.error("Error applying patch:", error);
    return c.json({error: 'Failed to apply patch'}, 500);
}
})
