import { Database } from "bun:sqlite"
import path from "node:path";
import fs from "node:fs";
import { createChunkStore } from "./chunkStore";

const saveDir = path.join(process.cwd(), 'save');
if (!fs.existsSync(saveDir)) {
    fs.mkdirSync(saveDir, { recursive: true });
}
const dbPath = path.join(saveDir, 'risuai.db');
// Keep VACUUM/temp files beside the database. Termux may not provide /tmp and
// Docker commonly mounts it as RAM, where a large VACUUM can trigger an OOM.
if (!process.env.SQLITE_TMPDIR) process.env.SQLITE_TMPDIR = saveDir;
const db = new Database(dbPath);

// WAL mode: better concurrent read performance, single-writer
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA cache_size = -64000');       // 64 MB (default 2 MB) — reduce disk I/O for large blobs
db.exec('PRAGMA temp_store = MEMORY');       // keep temp tables in RAM
db.exec('PRAGMA busy_timeout = 5000');       // wait up to 5 s on lock contention
db.exec('PRAGMA mmap_size = 268435456');     // 256 MB memory-mapped I/O for faster reads

// ─── KV table (replaces /save/ hex files) ────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS kv (
    key        TEXT    PRIMARY KEY,
    value      BLOB    NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
  )
`);

// Entity tables (characters, chats, settings, presets, modules) were used in
// a previous version. The tables are no longer created or used, but existing
// databases may still contain them. They are left in place (orphaned) to avoid
// destructive DDL on upgrade. clearEntities() handles cleanup during import.

// ─── Migration: /save/ hex files → kv table ──────────────────────────────────
const savePath = path.join(process.cwd(), 'save');
const migrationMarker = path.join(process.cwd(), 'save', '.migrated_to_sqlite');

function migrateFromSaveDir() {
    if (!fs.existsSync(savePath)) return;
    if (fs.existsSync(migrationMarker)) return;

    const hexRegex = /^[0-9a-fA-F]+$/;
    let files;
    try {
        files = fs.readdirSync(savePath);
    } catch {
        return;
    }

    const hexFiles = files.filter(f => hexRegex.test(f));
    if (hexFiles.length === 0) return;

    console.log(`[DB] Migrating ${hexFiles.length} file(s) from /save/ to SQLite...`);

    const insert = db.query(
        `INSERT OR IGNORE INTO kv (key, value, updated_at) VALUES (?, ?, ?)`
    );
    const now = Date.now();

    const run = db.transaction(() => {
      for (const f of hexFiles) {
        if (!f) continue;
        const key = Buffer.from(f, 'hex').toString('utf-8');
        const value = fs.readFileSync(path.join(savePath, f));
        if (key == DB_BLOB_KEY) chunkStore.putValue(key, value);
        else insert.run(key, value, now);
      }
    });
    run();

    fs.writeFileSync(migrationMarker, new Date().toISOString(), 'utf-8');
    console.log(`[DB] Migration complete. ${hexFiles.length} files preserved in /save/.`);
    console.log(`[DB] To free disk space, remove migrated files via Settings > Clean Up Save Folder.`);
}

// Chunk-aware store for the full DB blob. The blob is split into
// content-addressed chunks so a small change rewrites only the chunks that
// changed (dedup) and no single value hits the SQLite BLOB limit. Scoped to the
// DB blob: assets are already one row each, so chunking them would add overhead
// with no benefit. Creates its own chunks/manifest tables (kv stays as-is).
// Built before migrateFromSaveDir so legacy blob migration can chunk too.
const DB_BLOB_KEY = 'database/database.bin';
const chunkThreshold = process.env.POCKETRISU_CHUNK_THRESHOLD
    ? Number(process.env.POCKETRISU_CHUNK_THRESHOLD)
    : undefined;
const chunkStore = createChunkStore(db, { threshold: chunkThreshold });

migrateFromSaveDir();

// ─── KV operations ────────────────────────────────────────────────────────────
// kv reads/writes for the DB blob route through chunkStore (get/put/size/copy);
// the statements below serve the remaining direct-row keys.
//const stmtKvGet    = db.query<{value: Uint8Array}, [string]>(`SELECT value FROM kv WHERE key = ?`);
const stmtKvSet    = db.query<unknown, [string, Uint8Array, number]>(`INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)`);
//const stmtKvDel    = db.query<unknown, [string]>(`DELETE FROM kv WHERE key = ?`);
const stmtKvList   = db.query<{key: string}, []>(`SELECT key FROM kv`);
const stmtKvPrefix = db.query<{key: string}, [string]>(`SELECT key FROM kv WHERE key LIKE ? ESCAPE '\\'`);
const stmtKvPrefixSizes = db.query<{key: string, size: number}, [string]>(`SELECT key, LENGTH(value) as size FROM kv WHERE key LIKE ? ESCAPE '\\'`);
const stmtKvDelPrefix = db.query<unknown, [string]>(`DELETE FROM kv WHERE key LIKE ? ESCAPE '\\'`);
// Prefix lookups as a key range. LIKE is case-insensitive while the PRIMARY KEY
// index is BINARY, so SQLite never used the index for the LIKE forms above and
// every prefix lookup scanned the whole table — tens of seconds on a large save
// on slow storage (#102). Keys are written with exact case, so the range is
// also the intended match.
const stmtKvRange = db.query<{key: string}, [string, string]>(`SELECT key FROM kv WHERE key >= ? AND key < ?`);
const stmtKvRangeSizes = db.query<{key: string, size: number}, [string, string]>(`SELECT key, LENGTH(value) as size FROM kv WHERE key >= ? AND key < ?`);
const stmtKvDelRange = db.query<unknown, [string, string]>(`DELETE FROM kv WHERE key >= ? AND key < ?`);
//const stmtKvSize      = db.query<{size: number}, [string]>(`SELECT LENGTH(value) as size FROM kv WHERE key = ?`);
const stmtKvUpdatedAt = db.query<{updated_at: number}, [string]>(`SELECT updated_at FROM kv WHERE key = ?`);
// const stmtKvCopy = db.query<unknown, [string, number, string]>(
//     `INSERT OR REPLACE INTO kv (key, value, updated_at) SELECT ?, value, ? FROM kv WHERE key = ?`
// );

function kvGet(key: string) {
    // Reassembles chunked values; returns raw value for everything else.
    return chunkStore.getValue(key);
}

// Deactivated-character payloads (character archive) hold a whole character
// with its chats inline, so they share the DB blob's size profile and must
// never hit the single-BLOB ceiling either.
const ARCHIVE_CHUNKED_PREFIX = 'archive/';

function kvSet(key: string, value: any) {
    // The DB blob and archive payloads are chunked; all other keys keep the
    // exact prior path.
    if (key === DB_BLOB_KEY || key.startsWith(ARCHIVE_CHUNKED_PREFIX)) {
        chunkStore.putValue(key, value);
    } else {
        stmtKvSet.run(key, value, Date.now());
    }
}

function kvDel(key: string) {
    // Route through the chunk store so a chunked key (the DB blob or a chunked
    // snapshot, e.g. a rotated dbbackup-*) also drops its manifest — otherwise
    // its chunks stay referenced and GC can never reclaim them. For non-chunked
    // keys the manifest delete is a no-op, so this is safe and atomic for all.
    chunkStore.dropValue(key);
}

function kvSize(key: string) {
    // Logical (reassembled) size for chunked values; raw length otherwise.
    return chunkStore.sizeValue(key);
}

function kvGetUpdatedAt(key: string) {
    const row = stmtKvUpdatedAt.get(key);
    return row ? row.updated_at : null;
}

function kvCopyValue(srcKey: string, dstKey: string) {
    // Chunked src copies only its manifest (chunks stay shared); raw src copies
    // the value. Used for snapshots — keeps them near-free and byte-identical.
    chunkStore.snapshotValue(srcKey, dstKey)
}

// [prefix, upper) covering exactly the keys that start with `prefix`: the upper
// bound bumps the last character. Only for a printable-ASCII last character,
// where bumping it cannot cross a UTF-8 encoding boundary; other prefixes keep
// the LIKE path. Every prefix the server uses ends in ASCII.
function prefixRange(prefix: string): [string, string] | null {
    const last = prefix.charCodeAt(prefix.length - 1);
    if (!(last >= 0x20 && last <= 0x7e)) return null;
    return [prefix, prefix.slice(0, -1) + String.fromCharCode(last + 1)];
}

function likePrefix(prefix: string) {
    return `${prefix.replace(/[\\%_]/g, '\\$&')}%`;
}

function kvDelPrefix(prefix: string) {
    const range = prefixRange(prefix);
    if (range) stmtKvDelRange.run(...range);
    else stmtKvDelPrefix.run(likePrefix(prefix));
}

function kvList(prefix?: string) {
    if (prefix) {
        const range = prefixRange(prefix);
        const rows = range ? stmtKvRange.all(...range) : stmtKvPrefix.all(likePrefix(prefix));
        return rows.map(r => r.key);
    }
    return stmtKvList.all().map(r => r.key);
}

function kvListWithSizes(prefix: string) {
    const range = prefixRange(prefix);
    const rows = range ? stmtKvRangeSizes.all(...range) : stmtKvPrefixSizes.all(likePrefix(prefix));
    return rows.map(r => ({ key: r.key, size: r.size }));
}

function checkpointWal(mode = 'TRUNCATE') {
    return db.exec(`PRAGMA wal_checkpoint(${mode})`);
}

// Reclaim chunks no longer referenced by any manifest (live blob + snapshots).
// Returns the number deleted. Caller should run it serialized with saves (e.g.
// inside the storage queue) and before VACUUM so freed pages get compacted.
function gcChunks() {
    return chunkStore.gc();
}

// Bytes the next gc() would reclaim (true orphans + chunks held only by stale
// manifests). Drives the Optimize button so self-healable leaks can be cleared.
function reclaimableChunkBytes() {
    return chunkStore.reclaimableBytes();
}

// Whether the live DB blob is actually stored chunked right now (marker-backed),
// not merely that a manifest row exists.
function isDbBlobChunked() {
    return chunkStore.isChunkedKey(DB_BLOB_KEY);
}

// Marginal disk cost of a snapshot key vs the live DB blob (chunks it uniquely
// keeps alive). Use this to size snapshots for the disk limit — kvSize/LENGTH
// would report a chunked snapshot's shared logical size and over-trim.
function snapshotFootprint(key: string) {
    return chunkStore.snapshotCost(key, DB_BLOB_KEY);
}

function clearEntities() {
    // Entity tables may still exist from previous versions — clear them during backup import
    const tables = ['characters', 'chats', 'settings', 'presets', 'modules'];
    for (const table of tables) {
        const exists = db.query(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table);
        if (exists) db.exec(`DELETE FROM ${table}`);
    }
}

export {
    db,
    // KV
    kvGet, kvSet, kvDel, kvList, kvDelPrefix, kvListWithSizes, kvSize, kvGetUpdatedAt, kvCopyValue,
    clearEntities,
    checkpointWal,
    gcChunks,
    reclaimableChunkBytes,
    isDbBlobChunked,
    snapshotFootprint,
};
