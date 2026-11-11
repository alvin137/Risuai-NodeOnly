import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import {
  assignMissingChatIds,
  dbCache,
  DB_HEX_KEY,
  ensureChatStore,
  ensureDatabaseCache,
  flushPendingDb,
  fullChatStore,
  pendingActivations,
  queueStorageOperation,
  stripDatabaseForClient,
} from "../../utils/asset.util";
import {
  archivedStubsOf,
  ARCHIVE_META_PREFIX,
  decodeArchivePayload,
  inlineArchivedCharacters,
  isArchivableChaId,
  isValidArchivedAt,
  listArchivePayloadKeysFor,
  writeArchiveRow,
} from "../../utils/archive.js";
import { db as sqliteDb, kvDel, kvList, kvSize } from "../../utils/db";
import { encodeRisuSaveLegacy, normalizeJSON } from "../../utils/util";
import { checkActiveSession } from "../session";

// Character archive endpoints (see utils/archive.ts for the storage model).
export const charactersApp = new Hono();

// Loads dbCache when missing. False when there is no blob on disk.
async function loadDbCacheIfMissing() {
  return (await ensureDatabaseCache()) != null;
}

const ARCHIVE_BATCH_MAX = 100;
charactersApp.post("/archive-batch", async (c) => {
  if (!checkActiveSession(c)) return c.json({ error: "Session deactivated" }, 423);
  const body = await c.req.json<any>().catch(() => null);
  const chaIds = body?.chaIds;
  if (!Array.isArray(chaIds) || chaIds.length === 0 || chaIds.length > ARCHIVE_BATCH_MAX
    || chaIds.some((id) => typeof id !== "string") || new Set(chaIds).size !== chaIds.length) {
    return c.json({ error: `chaIds must be 1-${ARCHIVE_BATCH_MAX} distinct character ids`, code: "ARCHIVE_BAD_BATCH" }, 400);
  }
  const acceptLostChats = body?.acceptLostChats === true;
  // Many characters in one request (bulk trash / deactivate from the character
  // manager): pending persists are flushed once for the whole request instead
  // of once per character — each flush rewrites all of database.bin — and each
  // character gets its own result. The client applies the successes to its
  // database and saves after every request, as for a single archive.
  return await queueStorageOperation(async () => {
    await flushPendingDb();
    if (!(await loadDbCacheIfMissing())) {
      return c.json({ error: "No database", code: "ARCHIVE_NO_DB" }, 404);
    }
    const db = dbCache[DB_HEX_KEY];
    const results: unknown[] = [];
    for (const chaId of chaIds as string[]) {
      if (!isArchivableChaId(chaId)) {
        results.push({ chaId, ok: false, error: "Invalid character id", code: "ARCHIVE_BAD_ID" });
        continue;
      }
      try {
        const result = await writeArchiveRow(db, chaId, { acceptLostChats });
        const { status: _status, ...rest } = result as typeof result & { status?: number };
        results.push({ chaId, ...rest });
      } catch (error) {
        // One unreadable character must not cost the others their
        // results: a row it may have left stays unreferenced (and
        // young rows are never purged), the character stays active.
        console.error(`[Archive] batch: ${chaId} failed:`, (error as Error)?.message || error);
        results.push({ chaId, ok: false, code: "ARCHIVE_FAILED", error: String((error as Error)?.message || error) });
      }
    }
    return c.json({ ok: true, results });
  });
});

// Every deactivated character as a full legacy-shaped object — for the
// client-assembled partial backup, which must carry them like the server
// export does. Missing rows fail the whole request (same rule as export).
charactersApp.get("/archived/inline", async (c) => {
  try {
    const result = await queueStorageOperation(async () => {
      await flushPendingDb();
      if (!(await loadDbCacheIfMissing())) return { characters: [] };
      const shell: any = { characters: [], nodeOnlyArchivedCharacters: archivedStubsOf(dbCache[DB_HEX_KEY]) };
      await inlineArchivedCharacters(shell);
      return { characters: shell.characters };
    });
    c.header("Content-Type", "application/octet-stream");
    return c.body(Buffer.from(encodeRisuSaveLegacy(result)));
  } catch (err: any) {
    if (err?.code === "ARCHIVE_PAYLOAD_MISSING") {
      return c.json({ error: err.message, code: err.code }, 409);
    }
    throw err;
  }
});

charactersApp.post("/:chaId/archive", async (c) => {
  if (!checkActiveSession(c)) return c.json({ error: "Session deactivated" }, 423);
  const chaId = c.req.param("chaId");
  if (!isArchivableChaId(chaId)) {
    return c.json({ error: "Invalid character id", code: "ARCHIVE_BAD_ID" }, 400);
  }
  const body = await c.req.json<any>().catch(() => null);
  return await queueStorageOperation(async () => {
    await flushPendingDb();
    if (!(await loadDbCacheIfMissing())) {
      return c.json({ error: "No database", code: "ARCHIVE_NO_DB" }, 404);
    }
    const result = await writeArchiveRow(dbCache[DB_HEX_KEY], chaId, {
      acceptLostChats: body?.acceptLostChats === true,
    });
    if (!result.ok) {
      const { ok: _ok, status, ...rest } = result;
      return c.json(rest, status);
    }
    return c.json({ ok: true, stub: result.stub });
  });
});

charactersApp.post("/:chaId/activate", async (c) => {
  if (!checkActiveSession(c)) return c.json({ error: "Session deactivated" }, 423);
  const chaId = c.req.param("chaId");
  if (!isArchivableChaId(chaId)) {
    return c.json({ error: "Invalid character id", code: "ARCHIVE_BAD_ID" }, 400);
  }
  const body = await c.req.json<any>().catch(() => null);
  return await queueStorageOperation(async () => {
    await flushPendingDb();
    if (!(await loadDbCacheIfMissing())) {
      return c.json({ error: "No database", code: "ARCHIVE_NO_DB" }, 404);
    }
    const db: any = dbCache[DB_HEX_KEY];
    if ((Array.isArray(db.characters) ? db.characters : []).some((ch: any) => ch?.chaId === chaId)) {
      return c.json({ error: "Character is already active", code: "ARCHIVE_ALREADY_ACTIVE" }, 409);
    }
    // Which version: the client's stub (its view of the database) or,
    // failing that, the stub in our own view.
    const requested = body && typeof body === "object" ? body.archivedAt : undefined;
    const stub = archivedStubsOf(db).find((s) => s.chaId === chaId);
    const archivedAt = isValidArchivedAt(requested) ? requested : stub?.archivedAt;
    if (!isValidArchivedAt(archivedAt)) {
      return c.json({ error: "Character is not deactivated", code: "ARCHIVE_PAYLOAD_MISSING" }, 404);
    }
    let decoded;
    try {
      decoded = await decodeArchivePayload(chaId, archivedAt);
    } catch (err: any) {
      console.error(`[Archive] payload unreadable for ${chaId}@${archivedAt}:`, err?.message || err);
      return c.json({ error: err?.message || "Archive payload unreadable", code: "ARCHIVE_PAYLOAD_INVALID" }, 400);
    }
    if (!decoded) {
      return c.json({ error: "Deactivated character data is missing", code: "ARCHIVE_PAYLOAD_MISSING" }, 404);
    }
    const full = decoded.payload.character;
    assignMissingChatIds({ characters: [full] });
    // The browser keeps every chaId and chat id unique across the
    // database and renames a returning chat whose id another chat took
    // meanwhile — away from its body. Rename here instead, where the
    // body moves with it (the row itself is left unchanged).
    const liveIds = new Set<string>();
    for (const ch of Array.isArray(db.characters) ? db.characters : []) {
      if (ch?.chaId) liveIds.add(ch.chaId);
      for (const chat of Array.isArray(ch?.chats) ? ch.chats : []) if (chat?.id) liveIds.add(chat.id);
    }
    const ownIds = new Set<string>([chaId]);
    for (const chat of full.chats) {
      if (!chat || typeof chat !== "object") continue;
      if (!chat.id || liveIds.has(chat.id) || ownIds.has(chat.id)) {
        const next = randomUUID();
        console.warn(`[Archive] activate ${chaId}: chat id ${chat.id || "(none)"} is taken; renamed to ${next}`);
        chat.id = next;
      }
      ownIds.add(chat.id);
    }
    await ensureChatStore();
    const charChats = new Map();
    for (const chat of full.chats) {
      if (!chat || chat._stub === true || !Array.isArray(chat.message)) continue;
      charChats.set(chat.id, chat);
    }
    fullChatStore!.set(chaId, charChats);
    pendingActivations.set(chaId, archivedAt);
    // Client view: chats as stubs, asset array as a manifest descriptor.
    const clientView = (stripDatabaseForClient({ characters: [full] }) as any).characters[0];
    console.info(`[Archive] activated ${chaId}@${archivedAt} (${charChats.size} chats registered); row retained`);
    return c.json({ ok: true, character: normalizeJSON(clientView) });
  });
});

// Permanent deletion of a deactivated (trashed) character: every archive row
// and index row of the chaId. The client drops the stub from its database
// itself; a chaId that is still active is refused so a stale trash view can
// never delete rows a live character may be re-deactivated against.
charactersApp.delete("/:chaId/archive", async (c) => {
  if (!checkActiveSession(c)) return c.json({ error: "Session deactivated" }, 423);
  const chaId = c.req.param("chaId");
  if (!isArchivableChaId(chaId)) {
    return c.json({ error: "Invalid character id", code: "ARCHIVE_BAD_ID" }, 400);
  }
  const result = await queueStorageOperation(async () => {
    await flushPendingDb();
    if (!(await loadDbCacheIfMissing())) return { status: 404, error: "No database", code: "ARCHIVE_NO_DB" };
    const db: any = dbCache[DB_HEX_KEY];
    if ((Array.isArray(db.characters) ? db.characters : []).some((ch: any) => ch?.chaId === chaId)) {
      return { status: 409, error: "Character is active", code: "ARCHIVE_ALREADY_ACTIVE" };
    }
    const payloadKeys = listArchivePayloadKeysFor(chaId);
    const metaKeys = kvList(ARCHIVE_META_PREFIX + chaId + "/");
    let bytes = 0;
    for (const key of payloadKeys) bytes += kvSize(key) || 0;
    sqliteDb.transaction(() => {
      for (const key of payloadKeys) kvDel(key);
      for (const key of metaKeys) kvDel(key);
    })();
    return { ok: true, deleted: payloadKeys.length, metas: metaKeys.length, bytes };
  });
  if (result.error) return c.json({ error: result.error, code: result.code }, result.status);
  console.info(`[Archive] deleted ${chaId}: ${result.deleted} row(s), ${result.metas} index row(s), ${result.bytes} bytes`);
  return c.json(result);
});
