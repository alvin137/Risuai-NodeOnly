import { Hono } from "hono";
import { unlink } from "node:fs/promises";
import { decodeRisuSave, encodeRisuSaveLegacy, isHex, normalizeJSON } from "../../utils/util";
import { initChatStore, flushPendingDb, dbCache, computeBufferEtag, queueStorageOperation, normalizeInlayExt, decodeDataUri, writeInlayFile, writeInlaySidecar, ensureChatStore, reassembleFullDb, stripChatsFromDb, DB_HEX_KEY, saveTimers, createBackupAndRotate, getInlaySidecarPath, deleteInlayFile, readAndLoadValue, getStrippedData, setDbetag, getDbetag, recordPersistFailure, findStubFlagLossChats, assetManifestStore, ensureDatabaseCache } from "../../utils/asset.util";
import { db as sqliteDb, kvDel, kvSet } from "../../utils/db";
import { checkActiveSession } from "../session";
import { findAssetManifestLossOwners, hydrateAssetManifests, stripAssetManifests } from "../../utils/asset-manifest-migration.js";
import { pluginStorage } from "../../utils/plugin-storage-store.js";
import { findArchiveConflicts, findUnmergedArchivedChats, restoreArchivedChatsForDisk } from "../../utils/archive.js";
import { databaseHashDiagnostics, databasePatchHashCache } from "./patch.js";

export function registerCrud(api: Hono) {

  api.get("/read", async (c) => {
    const filePath = c.req.header("file-path");
    if (!filePath) {
      console.log("no path");
      return c.json({ error: "Invalid Request" }, 400);
    }

    if (!isHex(filePath)) {
      console.log("not hex");
      return c.json({ error: "Invalid Request" }, 400);
    }

    const key = Buffer.from(filePath, "hex").toString("utf-8");
    let value = await readAndLoadValue(key);

    if (value === null) return c.body(null);

    // Strip chat payloads from database.bin — client gets stubs only
    if (key === "database/database.bin") {
      const stripped = await getStrippedData(value, filePath);
      value = Buffer.from(encodeRisuSaveLegacy(stripped, true));
      setDbetag(computeBufferEtag(value));
      if (c.req.header("if-none-match") === getDbetag()) {
        return c.body(null, 304);
      }

      // Already set dbEtag before, why making error?
      c.header("x-db-etag", getDbetag() ?? "");
    }
    c.header("Content-Type", "application/octet-stream");
    return c.body(value);
  });

api.post("/write", async (c) => {
    if (!checkActiveSession(c)) return c.json({ error: 'Session deactivated' }, 423);
    const filePath = c.req.header('file-path');
    const raw = await c.req.arrayBuffer();
    const fileContent = Buffer.from(raw);
    if (!filePath || !fileContent) {
        return c.json({ error: 'File path required' }, 400);
    }
    if(!isHex(filePath)){
        return c.json({ error: 'Invalid Path' }, 400);
    }
    try {
        return await queueStorageOperation(async () => {
            const key = Buffer.from(filePath, 'hex').toString('utf-8');
            let persistedHashes: Record<string, unknown> | undefined;
            let persistedView: unknown;

            // ETag conflict detection for database.bin
            if (key === 'database/database.bin') {
                const ifMatch = c.req.header('x-if-match');
                if (ifMatch && !getDbetag()) {
                    const current = await ensureDatabaseCache();
                    if (current) setDbetag(computeBufferEtag(Buffer.from(encodeRisuSaveLegacy(current))));
                }
                if (ifMatch && getDbetag() && ifMatch !== getDbetag()) {
                    return c.json({
                        error: 'ETag mismatch - concurrent modification detected',
                        currentEtag: getDbetag()
                    }, 409);
                }
            }

            if (key.startsWith('inlay/')) {
                const id = key.slice('inlay/'.length)
                const parsed = JSON.parse(Buffer.from(fileContent).toString('utf-8'));
                const type = typeof parsed?.type === 'string' ? parsed.type : 'image';
                const ext = normalizeInlayExt(parsed?.ext);
                const buffer = type === 'signature'
                    ? Buffer.from(typeof parsed?.data === 'string' ? parsed.data : '', 'utf-8')
                    : decodeDataUri(parsed?.data).buffer;
                await writeInlayFile(id, ext, buffer, {
                    ext,
                    name: typeof parsed?.name === 'string' ? parsed.name : id,
                    type,
                    height: typeof parsed?.height === 'number' ? parsed.height : undefined,
                    width: typeof parsed?.width === 'number' ? parsed.width : undefined,
                });
                kvDel(key);
                kvDel(`inlay_thumb/${id}`);
                kvDel(`inlay_info/${id}`);
            } else if (key.startsWith('inlay_info/')) {
                const id = key.slice('inlay_info/'.length)
                const parsed = JSON.parse(Buffer.from(fileContent).toString('utf-8'));
                await writeInlaySidecar(id, parsed);
                kvDel(key);
            } else if (key === 'database/database.bin') {
                // Client sends stubs-only DB — merge full chats from server before persisting
                try {
                    let persistedEtag: string;
                    const incomingDb = await decodeRisuSave(fileContent);
                    const currentDb = await ensureDatabaseCache();
                    const archiveConflict = findArchiveConflicts(currentDb, incomingDb, null);
                    if (archiveConflict) {
                        console.warn(`[Write] Rejected: ${archiveConflict}`);
                        return c.json({
                            error: `Write rejected: ${archiveConflict}`,
                            code: 'ARCHIVE_GUARD_REJECTED',
                            currentEtag: getDbetag() ?? undefined,
                        }, 409);
                    }
                    const manifestLosses = currentDb
                        ? findAssetManifestLossOwners(currentDb, incomingDb)
                        : [];
                    if (manifestLosses.length > 0) {
                        const sample = manifestLosses.slice(0, 3).map((loss) => `${loss.kind}:${loss.ownerId}`).join(', ');
                        const error = new Error(`write aborted: ${manifestLosses.length} owner(s) would lose asset manifests. sample=[${sample}]`);
                        recordPersistFailure(error, '/api/write:asset-manifest-loss');
                        return c.json({ error: 'Write aborted: asset manifest integrity check failed' }, 500);
                    }
                    const pluginMigration = pluginStorage.migrateFromDb(incomingDb, {
                        createSnapshot: () => createBackupAndRotate({ force: true }),
                    });
                    if (pluginMigration.migrated) incomingDb.pluginCustomStorage = {};
                    await ensureChatStore();
                    let fullDb = hydrateAssetManifests(reassembleFullDb(incomingDb), assetManifestStore);
                    // Same archive-row restore as persistDbCacheWithChats: a
                    // full write must not land a reactivated character's
                    // bodiless stubs on disk while its rows hold the bodies.
                    if (findUnmergedArchivedChats(fullDb).length > 0) {
                        try {
                            fullDb = await restoreArchivedChatsForDisk(fullDb, '/api/write');
                        } catch (error) {
                            const err = new Error(`write aborted: a deactivated character's archive row is unreadable — ${(error as Error)?.message || error}`);
                            recordPersistFailure(err, '/api/write:archive-unreadable');
                            console.error(`[Write] ${err.message}`);
                            return c.json({ error: 'Write aborted: archive row unreadable' }, 500);
                        }
                    }

                    // Mirror the patch-persist guard (persistDbCacheWithChats):
                    // a malformed full-write payload could carry chats with
                    // neither `_stub` nor `message` (the v1.4.x metadata-only
                    // pattern). reassembleFullDb passes them through unchanged
                    // because there's no fullChat lookup to merge in, so they
                    // would land on disk and silently strip user messages.
                    // Normal clients are safe (RisuSaveEncoder runs chatToStub
                    // on every chat first), but external tools / future
                    // regressions could bypass that — keep the guard at the
                    // disk boundary for defense in depth.
                    const losses = findStubFlagLossChats(fullDb);
                    if (losses.length > 0) {
                        const sample = losses.slice(0, 3).map(l => `${l.chaId}/${l.chatId ?? l.chatIndex}`).join(', ');
                        const err = new Error(
                            `write aborted: ${losses.length} chat(s) lost _stub flag without upgrade — `
                            + `would silently strip messages on disk. sample=[${sample}]`
                        );
                        recordPersistFailure(err, '/api/write:stub-flag-loss');
                        console.error(`[Write] ${err.message}`);
                        return c.json({ error: 'Write aborted: chat data integrity check failed' }, 500);
                    }

                    const mergedContent = Buffer.from(encodeRisuSaveLegacy(fullDb));
                    // Re-init chat store from merged result
                    initChatStore(fullDb);
                    kvSet(key, mergedContent);
                    persistedView = normalizeJSON(stripAssetManifests(stripChatsFromDb(fullDb), assetManifestStore, { activate: 'reconcile' }).db);
                    persistedEtag = computeBufferEtag(Buffer.from(encodeRisuSaveLegacy(persistedView)));
                    setDbetag(persistedEtag);
                    // Hashes of that same view, so the client can tell at once
                    // whether the baseline it re-seeds from its own bytes matches
                    // what the server holds — a silent difference here is what
                    // turns every later save into a full write.
                    try {
                        // keyHashes first: hash() then composes from the cached
                        // per-key values instead of walking the view again.
                        const diagnostics = databaseHashDiagnostics(persistedView);
                        persistedHashes = {
                            serverHash: databasePatchHashCache.hash(persistedView).toString(16),
                            ...diagnostics,
                        };
                    } catch {
                        persistedHashes = undefined;
                    }
                } catch (e) {
                    console.error('[Write] Failed to merge chats into database.bin:', (e as Error).message);
                    // Do NOT write stubs-only to disk — that would permanently
                    // destroy existing full chat data. Preserve disk as-is.
                    return c.json({ error: 'Database merge failed' }, 500);
                }
            } else {
                kvSet(key, fileContent);
            }

            // Update ETag, backup, and invalidate cache after database.bin write
            if (key === 'database/database.bin') {
                // Keep the cache warm with the view just persisted: it is the
                // exact object the next /api/read or /api/patch would rebuild
                // by cold-decoding the blob (stripped + normalized, and the
                // patch hash cache is already keyed on it above). Dropping it
                // cost one full decode after every full write.
                if (persistedView) {
                    dbCache[DB_HEX_KEY] = persistedView;
                } else {
                    delete dbCache[DB_HEX_KEY];
                }
                if (saveTimers[DB_HEX_KEY]) {
                    clearTimeout(saveTimers[DB_HEX_KEY]);
                    delete saveTimers[DB_HEX_KEY];
                }
                // ETag based on stripped version (what client sees)
                if (!getDbetag()) setDbetag(computeBufferEtag(fileContent));
                createBackupAndRotate();
            }
            // TODO: handle dbEtag
            return c.json({
                success: true,
                etag: key === 'database/database.bin' ? getDbetag() : undefined,
                ...(key === 'database/database.bin' && persistedHashes ? persistedHashes : {}),
            });
        });
    } catch (error) {
        throw error;
    }
});

api.get("/remove", async (c) => {
    if (!checkActiveSession(c)) return c.json({ error: 'Session deactivated' }, 423);
    const filePath = c.req.header('file-path');
    if (!filePath) {
        return c.json({ error: 'File path required' }, 400);
    }
    if(!isHex(filePath)){
        return c.json({ error: 'Invalid Path' }, 400);
    }
    try {
        const key = Buffer.from(filePath, 'hex').toString('utf-8');
        if (key.startsWith('assets/') || key.startsWith('remotes/')) {
            return c.json({ error: 'asset removal must go through server-side cleanup' }, 409);
        }
        if (key.startsWith('inlay/')) {
            const id = key.slice('inlay/'.length)
            await deleteInlayFile(id)
            kvDel(key);
            kvDel(`inlay_thumb/${id}`);
            kvDel(`inlay_info/${id}`);
            return c.json({ success: true });
        }
        if (key.startsWith('inlay_info/')) {
            await unlink(getInlaySidecarPath(key.slice('inlay_info/'.length))).catch(() => {});
        }
        const snapshotMatch = key.match(/^database\/dbbackup-(\d+)\.bin$/);
        if (snapshotMatch) {
            sqliteDb.transaction(() => {
                kvDel(key);
                pluginStorage.dropSnapshot(snapshotMatch[1]);
            })();
        } else {
            kvDel(key);
        }
        return c.json({ success: true });
    } catch (error) {
        throw error;
    }
});

api.post('/db/flush', async (c) => {
    try {
        return await queueStorageOperation(async () => {
            await flushPendingDb();
            return c.json({
                success: true,
                etag: getDbetag() ?? undefined
            });
        });
    } catch (error) {
        throw error;
    }
});
}
