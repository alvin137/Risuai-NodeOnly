// ── Character archive (user-facing: deactivate / activate) ─────────────────
// A deactivated character leaves `characters` for the small stub list
// `nodeOnlyArchivedCharacters`. Its full body — chats inline, asset arrays
// inline (manifest hydrated) — lives in kv `archive/<chaId>/<archivedAt>`
// (chunk-routed, see db.ts) with a sidecar index
// `archive-meta/<chaId>/<archivedAt>` holding the asset references for the
// orphan sweep and sizes for the dashboard.
//
// Invariants:
// - Pointers never leave the server: every .bin export re-inlines archived
//   characters (inlineArchivedCharacters), so upstream RisuAI and older
//   PocketRisu builds only ever see a complete legacy database.
// - Rows are immutable and never deleted automatically. Each deactivation
//   writes a new `<archivedAt>` row and the stub names its own row, so a
//   restored database.bin snapshot resolves to the exact body it was taken
//   with — never to a newer deactivation, never to nothing. Rows no longer
//   referenced by the live database are "orphan" and reclaimed only by the
//   dashboard's explicit purge (same policy as assets/*). Backup import does
//   not touch them either: the imported database is inlined and references
//   no rows, and the pre-import snapshot may still.
// - The endpoints (app/api/characters.ts) only write/read rows. Moving the
//   character between `characters` and the stub list is done by the client
//   through the normal /api/patch path, so dbCache, hashes and etag stay in
//   one flow.
import { db as sqliteDb, kvDel, kvGet, kvList, kvSet, kvSize } from "./db";
import { calculateHash, decodeRisuSave, encodeRisuSaveLegacy, normalizeJSON } from "./util";
import {
  ensureChatStore,
  fullChatStore,
  hydrateDatabaseForDisk,
  mergeChatStubWithFullChat,
} from "./asset.util";
import { buildUncleanableSet, statsBasename } from "./asset-refs.js";

export const ARCHIVE_PREFIX = "archive/";
export const ARCHIVE_META_PREFIX = "archive-meta/";
const ARCHIVE_FORMAT_VERSION = 1;

export type ArchivedStub = {
  chaId: string;
  archivedAt: number;
  name?: string;
  image?: string;
  trashedAt?: number;
  [key: string]: unknown;
};

export type ArchiveMeta = {
  v: number;
  chaId: string;
  archivedAt: number;
  name: string;
  image: string;
  bytes: number;
  chatCount: number;
  chatIds: string[];
  cardBytes: number;
  chatBytes: number;
  assetRefs: string[];
  inlayRefs?: Record<string, number>;
  inlayRefsVersion?: number;
};

export function isArchivableChaId(chaId: unknown): chaId is string {
  return typeof chaId === "string" && chaId.length > 0 && chaId.length <= 256
    && !chaId.includes("/") && chaId !== "§temp" && chaId !== "§playground";
}
export function isValidArchivedAt(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) > 0;
}
export function archiveRowId(chaId: string, archivedAt: number) { return `${chaId}/${archivedAt}`; }
export function archiveKey(chaId: string, archivedAt: number) { return ARCHIVE_PREFIX + archiveRowId(chaId, archivedAt); }
export function archiveMetaKey(chaId: string, archivedAt: number) { return ARCHIVE_META_PREFIX + archiveRowId(chaId, archivedAt); }

// `<prefix><chaId>/<archivedAt>` → { chaId, archivedAt } or null.
export function parseArchiveRowKey(key: string, prefix: string) {
  if (typeof key !== "string" || !key.startsWith(prefix)) return null;
  const rowId = key.slice(prefix.length);
  const slash = rowId.lastIndexOf("/");
  if (slash <= 0) return null;
  const chaId = rowId.slice(0, slash);
  const archivedAt = Number(rowId.slice(slash + 1));
  if (!isArchivableChaId(chaId) || !isValidArchivedAt(archivedAt)) return null;
  return { chaId, archivedAt, rowId };
}

export function archivedStubsOf(dbObj: any): ArchivedStub[] {
  const list = dbObj?.nodeOnlyArchivedCharacters;
  return Array.isArray(list)
    ? list.filter((s: any) => s && typeof s.chaId === "string" && isValidArchivedAt(s.archivedAt))
    : [];
}

export function hasArchivePayload(chaId: string, archivedAt: number) {
  return (kvSize(archiveKey(chaId, archivedAt)) || 0) > 0;
}
export function listArchivePayloadKeysFor(chaId: string) {
  return kvList(ARCHIVE_PREFIX + chaId + "/");
}
function hasAnyArchivePayload(chaId: string) {
  return listArchivePayloadKeysFor(chaId).length > 0;
}

// Parsed archive-meta row, or null when absent. Throws on a malformed row.
export function readArchiveMeta(chaId: string, archivedAt: number): ArchiveMeta | null {
  const raw = kvGet(archiveMetaKey(chaId, archivedAt));
  if (!raw) return null;
  const meta = JSON.parse(Buffer.from(raw).toString("utf-8"));
  if (!meta || typeof meta !== "object" || meta.chaId !== chaId || meta.archivedAt !== archivedAt || !Array.isArray(meta.assetRefs)) {
    throw new Error(`archive index malformed: ${archiveRowId(chaId, archivedAt)}`);
  }
  return meta;
}

export function listArchiveMetas() {
  const out: ArchiveMeta[] = [];
  for (const key of kvList(ARCHIVE_META_PREFIX)) {
    const parsed = parseArchiveRowKey(key, ARCHIVE_META_PREFIX);
    if (!parsed) throw new Error(`archive index key malformed: ${key}`);
    const meta = readArchiveMeta(parsed.chaId, parsed.archivedAt);
    if (meta) out.push(meta);
  }
  return out;
}

// Decoded payload row, or null when absent. Throws when the row exists but is
// not a payload for this character/version.
export async function decodeArchivePayload(chaId: string, archivedAt: number) {
  const raw = kvGet(archiveKey(chaId, archivedAt));
  if (!raw) return null;
  const payload: any = normalizeJSON(await decodeRisuSave(raw));
  const character = payload?.character;
  if (!character || typeof character !== "object" || character.chaId !== chaId
    || payload.archivedAt !== archivedAt || !Array.isArray(character.chats)) {
    throw new Error(`archive payload malformed: ${archiveRowId(chaId, archivedAt)}`);
  }
  return { payload, bytes: raw.length };
}

function buildArchivedCharacterStub(character: any, { archivedAt, bytes }: { archivedAt: number; bytes: number }) {
  const chats = Array.isArray(character.chats) ? character.chats : [];
  const stub: Record<string, unknown> = {
    chaId: character.chaId,
    name: typeof character.name === "string" ? character.name : "",
    image: typeof character.image === "string" ? character.image : "",
    tags: Array.isArray(character.tags) ? character.tags.filter((t: unknown) => typeof t === "string") : [],
    lastInteraction: typeof character.lastInteraction === "number" ? character.lastInteraction : 0,
    archivedAt,
    bytes,
    chatCount: chats.length,
    chatIds: chats.map((c: any) => c?.id).filter((id: unknown) => typeof id === "string"),
  };
  if (typeof character.nickname === "string") stub.nickname = character.nickname;
  if (typeof character.creation_date === "number") stub.creation_date = character.creation_date;
  return stub;
}

function referencedArchiveRowIds(dbObj: any) {
  return new Set(archivedStubsOf(dbObj).map((s) => archiveRowId(s.chaId, s.archivedAt)));
}

// Asset references of every archive row, added to `uncleanable`. Mirrors
// addLiveManifestRefs: an unreadable index row throws, and a stub the
// database still points at whose payload or index is gone throws too — a
// partial view must never turn into a purge. Orphan rows (no stub) still
// count: they are kept until explicitly purged, so their assets are kept.
export function addArchivedCharacterRefs(uncleanable: Set<string>, dbObj: any) {
  const referenced = referencedArchiveRowIds(dbObj);
  const indexed = new Set<string>();
  for (const meta of listArchiveMetas()) {
    const rowId = archiveRowId(meta.chaId, meta.archivedAt);
    indexed.add(rowId);
    if (referenced.has(rowId) && !hasArchivePayload(meta.chaId, meta.archivedAt)) {
      throw new Error(`deactivated character payload missing: ${meta.name || rowId}`);
    }
    for (const ref of meta.assetRefs) {
      const bn = statsBasename(ref);
      if (bn) uncleanable.add(bn);
    }
  }
  for (const rowId of referenced) {
    if (!indexed.has(rowId)) throw new Error(`deactivated character index missing: ${rowId}`);
  }
}

// Archive rows the live database no longer points at (re-activated, deleted,
// or replaced by a backup import). Sizes are logical (chunk-aware).
// A row just written is referenced by no stub until the client's save lands
// (a bulk run keeps rows in that state for a whole chunk). Rows this young are
// never orphans, so a purge in that window cannot delete them.
const ARCHIVE_ORPHAN_GRACE_MS = process.env.POCKETRISU_ARCHIVE_ORPHAN_GRACE_MS
  ? Number(process.env.POCKETRISU_ARCHIVE_ORPHAN_GRACE_MS)
  : 10 * 60 * 1000; // override for tests that purge rows they just wrote

export function listOrphanArchiveRows(dbObj: any) {
  const referenced = referencedArchiveRowIds(dbObj);
  const payloads: Array<{ key: string; size: number }> = [];
  const metas: string[] = [];
  let bytes = 0;
  const youngestOrphan = Date.now() - ARCHIVE_ORPHAN_GRACE_MS;
  for (const key of kvList(ARCHIVE_PREFIX)) {
    const parsed = parseArchiveRowKey(key, ARCHIVE_PREFIX);
    if (parsed && (referenced.has(parsed.rowId) || parsed.archivedAt > youngestOrphan)) continue;
    const size = kvSize(key) || 0;
    payloads.push({ key, size });
    bytes += size;
  }
  for (const key of kvList(ARCHIVE_META_PREFIX)) {
    const parsed = parseArchiveRowKey(key, ARCHIVE_META_PREFIX);
    if (parsed && (referenced.has(parsed.rowId) || parsed.archivedAt > youngestOrphan)) continue;
    metas.push(key);
  }
  return { payloads, metas, bytes };
}

export function purgeOrphanArchiveRows(dbObj: any) {
  const orphan = listOrphanArchiveRows(dbObj);
  sqliteDb.transaction(() => {
    // kvDel routes through the chunk store so chunked payloads drop their
    // manifests too; the index rows are plain kv.
    for (const it of orphan.payloads) kvDel(it.key);
    for (const key of orphan.metas) kvDel(key);
  })();
  return { deleted: orphan.payloads.length, metas: orphan.metas.length, bytes: orphan.bytes };
}

// A chat the server holds no body for: a `_stub` with nothing in fullChatStore.
// Bodies are never re-hydrated once lost, so this state is permanent.
function isBodilessChat(chat: any) {
  return !!chat && (chat._stub === true || !Array.isArray(chat.message));
}

// What a bodiless chat already shows the user: its metadata over no messages.
function emptyChatFrom(chat: any) {
  const { _stub, ...meta } = chat;
  return { note: "", localLore: [], ...meta, message: [] };
}

// Full legacy-shaped character for one dbCache entry: chats merged from
// fullChatStore, asset arrays hydrated from the manifest store. A bodiless chat
// has nothing to archive; it is refused (its name reported) unless the caller
// accepts storing it as the empty chat it already is.
async function hydrateCharacterForArchive(character: any, { acceptLostChats = false } = {}): Promise<any> {
  await ensureChatStore();
  let full: any = (hydrateDatabaseForDisk({ characters: [character] }) as any).characters[0];
  // A character reactivated earlier may still have its bodies only in its
  // archive rows.
  if (full.chats?.some((c: any) => c && c._stub === true)) {
    full = (await restoreUnmergedArchivedChats({ characters: [full] })).db.characters[0];
  }
  const chats = Array.isArray(full.chats) ? full.chats : [];
  const lost = chats.filter(isBodilessChat);
  if (lost.length > 0 && !acceptLostChats) {
    const err: any = new Error(`${lost.length} chat(s) of "${character.name}" have no body on the server`);
    err.code = "ARCHIVE_CHATS_UNAVAILABLE";
    err.chats = lost.map((c: any) => (typeof c.name === "string" ? c.name : ""));
    throw err;
  }
  return normalizeJSON(lost.length > 0
    ? { ...full, chats: chats.map((c: any) => (isBodilessChat(c) ? emptyChatFrom(c) : c)) }
    : full);
}

// Re-inline deactivated characters into a decoded database (export path).
// Mutates and returns dbObj. Throws when any referenced row is missing.
export async function inlineArchivedCharacters(dbObj: any) {
  const stubs = archivedStubsOf(dbObj);
  if (stubs.length > 0) {
    if (!Array.isArray(dbObj.characters)) dbObj.characters = [];
    const present = new Set(dbObj.characters.map((c: any) => c?.chaId).filter(Boolean));
    const missing: string[] = [];
    for (const stub of stubs) {
      if (present.has(stub.chaId)) continue;
      let decoded = null;
      try { decoded = await decodeArchivePayload(stub.chaId, stub.archivedAt); } catch { decoded = null; }
      if (!decoded) {
        missing.push(stub.name || stub.chaId);
        continue;
      }
      const inlined = decoded.payload.character;
      // A trashed stub travels as upstream's trash marker so any importer
      // (upstream RisuAI, older PocketRisu) files it under its own trash.
      if (isValidArchivedAt(stub.trashedAt)) inlined.trashTime = stub.trashedAt;
      else delete inlined.trashTime;
      dbObj.characters.push(inlined);
      present.add(stub.chaId);
    }
    if (missing.length > 0) {
      const err: any = new Error(`Deactivated character data missing: ${missing.join(", ")}`);
      err.code = "ARCHIVE_PAYLOAD_MISSING";
      throw err;
    }
  }
  if ("nodeOnlyArchivedCharacters" in dbObj) delete dbObj.nodeOnlyArchivedCharacters;
  return dbObj;
}

function patchTouchesCharacterLists(patch: unknown) {
  if (!Array.isArray(patch)) return true;
  return patch.some((op) => typeof op?.path === "string"
    && (op.path === "" || op.path.startsWith("/characters") || op.path.startsWith("/nodeOnlyArchivedCharacters")));
}

// Returns a human-readable conflict, or null. `prev` may be undefined (cold
// write). `patch` null means "assume the lists were touched".
export function findArchiveConflicts(prev: any, next: any, patch: unknown) {
  if (!next || typeof next !== "object") return null;
  if (!patchTouchesCharacterLists(patch)) return null;
  const archived = new Set(archivedStubsOf(next).map((s) => s.chaId));
  const nextChars = Array.isArray(next.characters) ? next.characters : [];
  if (archived.size > 0) {
    for (const c of nextChars) {
      if (c?.chaId && archived.has(c.chaId)) return `character ${c.chaId} is both active and deactivated`;
    }
  }
  const prevIds = new Set((Array.isArray(prev?.characters) ? prev.characters : []).map((c: any) => c?.chaId).filter(Boolean));
  for (const c of nextChars) {
    if (!c?.chaId || prevIds.has(c.chaId)) continue;
    if (!hasAnyArchivePayload(c.chaId)) continue;
    const hasStubChat = Array.isArray(c.chats) && c.chats.some((ch: any) => ch && ch._stub === true);
    if (hasStubChat && !(fullChatStore && fullChatStore.has(c.chaId))) {
      return `character ${c.chaId} returned from the archive without activation`;
    }
  }
  return null;
}

// Characters in a reassembled (disk-shaped) database that still carry `_stub`
// chats AND have an archive row — the activation-without-chats case.
export function findUnmergedArchivedChats(fullDb: any) {
  const out: string[] = [];
  for (const c of Array.isArray(fullDb?.characters) ? fullDb.characters : []) {
    if (!c?.chaId || !Array.isArray(c.chats)) continue;
    if (!c.chats.some((ch: any) => ch && ch._stub === true)) continue;
    if (hasAnyArchivePayload(c.chaId)) out.push(c.chaId);
  }
  return out;
}

// Fill the bodiless `_stub` chats of live characters that have archive rows
// from those rows, matched by chat id, newest row first. Such a character
// came back from the archive without its chats registered in this process
// (a restart in between, a store rebuild, or a full write from a client).
// Only chats the server holds no body for are filled, so nothing newer can be
// overwritten. A chat no row holds has no body anywhere and stays a stub —
// refusing to persist over it would block every save of the whole database
// and recover nothing. Throws when a row cannot be read (fail closed).
// Returns a new database object; `fullDb`'s branches are never mutated.
async function restoreUnmergedArchivedChats(fullDb: any) {
  // Only a stub with no message array lacks its body. A legacy hybrid
  // (`_stub: true` and a real message array) carries the body itself and
  // may be newer than any row; initChatStore just drops its flag.
  const lacksBody = (ch: any) => !!ch && ch._stub === true && !Array.isArray(ch.message);
  const result: { db: any; restored: string[]; unresolved: string[] } = { db: fullDb, restored: [], unresolved: [] };
  const characters = Array.isArray(fullDb?.characters) ? fullDb.characters : null;
  if (!characters) return result;
  let nextCharacters: any[] | null = null;
  for (let i = 0; i < characters.length; i++) {
    const c = characters[i];
    if (!c?.chaId || !Array.isArray(c.chats) || !c.chats.some(lacksBody)) continue;
    const rows = listArchivePayloadKeysFor(c.chaId)
      .map((key) => parseArchiveRowKey(key, ARCHIVE_PREFIX))
      .filter((row): row is NonNullable<typeof row> => !!row && row.chaId === c.chaId)
      .sort((a, b) => b.archivedAt - a.archivedAt);
    if (rows.length === 0) continue;
    const wanted = new Set(c.chats.filter((ch: any) => lacksBody(ch) && ch.id).map((ch: any) => ch.id));
    const found = new Map<string, any>();
    for (const row of rows) {
      if (found.size === wanted.size) break;
      const decoded = await decodeArchivePayload(c.chaId, row.archivedAt);
      for (const chat of decoded?.payload.character.chats || []) {
        if (chat?.id && wanted.has(chat.id) && !found.has(chat.id) && Array.isArray(chat.message)) {
          found.set(chat.id, chat);
        }
      }
    }
    const chats = c.chats.map((ch: any) => {
      if (!lacksBody(ch)) return ch;
      const body = ch.id ? found.get(ch.id) : undefined;
      if (!body) {
        result.unresolved.push(`${c.chaId}/${ch.id || "?"}`);
        return ch;
      }
      result.restored.push(`${c.chaId}/${ch.id}`);
      return mergeChatStubWithFullChat(ch, body);
    });
    if (found.size > 0) {
      const updated: any[] = nextCharacters ?? characters.slice();
      updated[i] = { ...c, chats };
      nextCharacters = updated;
    }
  }
  if (nextCharacters) result.db = { ...fullDb, characters: nextCharacters };
  return result;
}

// Chats already reported as missing from the rows: every later persist sees
// them again, so each is logged once per process.
const reportedUnresolvedArchiveChats = new Set<string>();

// persistDbCacheWithChats / /api/write: restore what the archive rows hold
// and log what they do not. Throws only when a row is unreadable.
export async function restoreArchivedChatsForDisk(fullDb: any, source: string) {
  const r = await restoreUnmergedArchivedChats(fullDb);
  if (r.restored.length > 0) {
    console.info(`[Archive] ${source}: restored ${r.restored.length} chat body(s) from archive rows. sample=[${r.restored.slice(0, 3).join(", ")}]`);
  }
  const fresh = r.unresolved.filter((key) => !reportedUnresolvedArchiveChats.has(key));
  if (fresh.length > 0) {
    for (const key of fresh) reportedUnresolvedArchiveChats.add(key);
    console.warn(`[Archive] ${source}: ${fresh.length} chat(s) of reactivated characters have no body on the server or in their archive rows; kept as-is. sample=[${fresh.slice(0, 3).join(", ")}]`);
  }
  return r.db;
}

function jsonLength(value: unknown) {
  try { return JSON.stringify(value).length; } catch { return 0; }
}

// `{{inlay::id}}` / `{{inlayed::id}}` / `{{inlayeddata::id}}` references in
// chat messages. Mirrors INLAY_REF_REGEX in src/ts/process/files/inlays.ts.
const INLAY_REF_RE = /\{\{(?:inlay|inlayed|inlayeddata)::(.+?)\}\}/g;
export const INLAY_REFS_VERSION = 2;

export function addInlayRefCounts(refCounts: Record<string, number>, chats: unknown) {
  let messages = 0;
  const scan = (text: unknown) => {
    if (typeof text !== "string") return;
    INLAY_REF_RE.lastIndex = 0;
    let match;
    while ((match = INLAY_REF_RE.exec(text)) !== null) {
      const id = match[1]!;
      refCounts[id] = (refCounts[id] ?? 0) + 1;
    }
  };
  for (const chat of Array.isArray(chats) ? chats : []) {
    if (chat?.scriptstate && typeof chat.scriptstate === "object") {
      for (const value of Object.values(chat.scriptstate)) scan(value);
    }
    if (!Array.isArray(chat?.message)) continue;
    for (const msg of chat.message) {
      if (typeof msg?.data !== "string") continue;
      messages++;
      scan(msg.data);
      if (Array.isArray(msg.swipes)) for (const swipe of msg.swipes) scan(swipe);
    }
  }
  return messages;
}

export type ArchiveWriteResult =
  | { ok: true; stub: Record<string, unknown> }
  | { ok: false; status: 404 | 409 | 500; error: string; code: string; chats?: string[] };

// Write the archive row (and index row) for one live character of `db`,
// verified by reading it back. The database itself is left alone: the client
// moves the character to its stub list and saves. Caller holds the storage
// queue and has flushed pending persists.
export async function writeArchiveRow(db: any, chaId: string, { acceptLostChats = false } = {}): Promise<ArchiveWriteResult> {
  const character = (Array.isArray(db.characters) ? db.characters : []).find((c: any) => c?.chaId === chaId);
  if (!character) {
    return { ok: false, status: 404, error: "Character not found", code: "ARCHIVE_CHARACTER_NOT_FOUND" };
  }
  if (archivedStubsOf(db).some((s) => s.chaId === chaId)) {
    return { ok: false, status: 409, error: "Character is already deactivated", code: "ARCHIVE_ALREADY" };
  }
  let full: any;
  try {
    full = await hydrateCharacterForArchive(character, { acceptLostChats });
  } catch (err: any) {
    if (err?.code === "ARCHIVE_CHATS_UNAVAILABLE") {
      return { ok: false, status: 409, error: err.message, code: err.code, chats: err.chats };
    }
    throw err;
  }
  // The trash marker lives on the stub (`trashedAt`), never in the row:
  // a legacy-trashed character migrating into the archive must come
  // back clean when activated.
  delete full.trashTime;
  // New row per deactivation; never overwrite an existing version.
  let archivedAt = Date.now();
  while (kvSize(archiveKey(chaId, archivedAt)) || kvGet(archiveMetaKey(chaId, archivedAt))) archivedAt++;
  const payload = { v: ARCHIVE_FORMAT_VERSION, chaId, archivedAt, character: full };
  const encoded = Buffer.from(encodeRisuSaveLegacy(payload));
  kvSet(archiveKey(chaId, archivedAt), encoded);
  // Read back before anything depends on it: the next step (the client
  // dropping the character from `characters`) is only safe if this
  // row decodes to exactly what we hydrated.
  try {
    const verified = await decodeArchivePayload(chaId, archivedAt);
    if (!verified || calculateHash(verified.payload.character) !== calculateHash(full)) {
      throw new Error("read-back does not match");
    }
  } catch (err: any) {
    kvDel(archiveKey(chaId, archivedAt));
    console.error(`[Archive] verification failed for ${chaId}:`, err?.message || err);
    return { ok: false, status: 500, error: `Archive verification failed: ${err?.message || err}`, code: "ARCHIVE_VERIFY_FAILED" };
  }
  const { chats: fullChats, ...card } = full;
  const inlayRefs: Record<string, number> = Object.create(null);
  addInlayRefCounts(inlayRefs, fullChats);
  const meta: ArchiveMeta = {
    v: ARCHIVE_FORMAT_VERSION,
    chaId,
    archivedAt,
    name: typeof full.name === "string" ? full.name : "",
    image: typeof full.image === "string" ? full.image : "",
    bytes: encoded.length,
    chatCount: Array.isArray(fullChats) ? fullChats.length : 0,
    chatIds: (Array.isArray(fullChats) ? fullChats : []).map((c: any) => c?.id).filter((id: unknown) => typeof id === "string"),
    cardBytes: jsonLength(card),
    chatBytes: jsonLength(fullChats),
    // Same walker as the live sweep, so the two can never disagree
    // about which fields hold asset references.
    assetRefs: Array.from(buildUncleanableSet({ characters: [full] })),
    // Inlay references of the archived chats, for /api/inlays/references.
    inlayRefs,
    inlayRefsVersion: INLAY_REFS_VERSION,
  };
  kvSet(archiveMetaKey(chaId, archivedAt), Buffer.from(JSON.stringify(meta), "utf-8"));
  console.info(`[Archive] deactivated ${chaId}@${archivedAt} (${encoded.length} bytes, ${meta.chatCount} chats, ${meta.assetRefs.length} asset refs)`);
  return { ok: true, stub: buildArchivedCharacterStub(full, { archivedAt, bytes: encoded.length }) };
}
