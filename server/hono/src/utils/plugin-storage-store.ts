import { createHash } from "node:crypto";
import { db, kvDel, kvDelPrefix, kvGet, kvListWithSizes, kvSet } from "./db.js";

export const PREFIX = "plugin-storage/";
export const MIGRATED_MARKER_KEY = `${PREFIX}__migrated__`;
export const SNAPSHOT_PREFIX = "plugin-storage-snapshot/";
export const BLOB_PREFIX = "plugin-storage-blob/";
const MIGRATION_VERSION = 1;
const SNAPSHOT_MAP_VERSION = 2;
export const snapshotPrefixFor = (id: string) => `${SNAPSHOT_PREFIX}${id}/`;
export const snapshotMapKeyFor = (id: string) => `${SNAPSHOT_PREFIX}${id}`;
export const blobKeyFor = (sha: string) => `${BLOB_PREFIX}${sha}`;
const sha256 = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
export const encodeKey = (key: string) => Buffer.from(String(key), "utf8").toString("base64url");
export const decodeKey = (key: string) => Buffer.from((key.startsWith(PREFIX) ? key.slice(PREFIX.length) : key), "base64url").toString("utf8");
export const kvKeyFor = (key: string) => `${PREFIX}${encodeKey(key)}`;
const serializeValue = (value: unknown) => { const text = JSON.stringify(value); return Buffer.from(text === undefined ? "null" : text, "utf8"); };
const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

interface Deps {
  db: any;
  kvGet: typeof kvGet; kvSet: typeof kvSet; kvDel: typeof kvDel; kvDelPrefix: typeof kvDelPrefix; kvListWithSizes: typeof kvListWithSizes;
  hasSnapshotBlob?: (id: string) => boolean;
}

export function createPluginStorageStore(deps: Deps) {
  const { db, kvGet, kvSet, kvDel, kvDelPrefix, kvListWithSizes } = deps;
  const list = () => kvListWithSizes(PREFIX).filter((entry) => entry.key !== MIGRATED_MARKER_KEY).map((entry) => ({ key: decodeKey(entry.key), size: entry.size }));
  const get = (key: string) => { const raw = kvGet(kvKeyFor(key)); return raw == null ? null : JSON.parse(Buffer.from(raw).toString("utf8")); };
  const set = (key: string, value: unknown) => kvSet(kvKeyFor(key), serializeValue(value));
  const remove = (key: string) => kvDel(kvKeyFor(key));
  const removeAll = () => kvDelPrefix(PREFIX);
  const isMigrated = () => kvGet(MIGRATED_MARKER_KEY) != null;
  function* entriesRaw() {
    for (const entry of kvListWithSizes(PREFIX)) {
      if (entry.key === MIGRATED_MARKER_KEY) continue;
      const raw = kvGet(entry.key); if (raw != null) yield { key: decodeKey(entry.key), text: Buffer.from(raw).toString("utf8") };
    }
  }
  const readAll = () => {
    const out: Record<string, unknown> = Object.create(null);
    for (const entry of entriesRaw()) Object.defineProperty(out, entry.key, { value: JSON.parse(entry.text), enumerable: true, writable: true, configurable: true });
    return out;
  };

  const getValue = db.query("SELECT value FROM kv WHERE key = ?");
  const insertIgnore = db.query("INSERT OR IGNORE INTO kv (key,value,updated_at) VALUES (?,?,?)");
  const copyRow = db.query("INSERT OR REPLACE INTO kv (key,value,updated_at) SELECT ?,value,? FROM kv WHERE key=?");
  const copyPrefix = db.query(`INSERT OR REPLACE INTO kv (key,value,updated_at) SELECT ? || substr(key, ?),value,updated_at FROM kv WHERE key LIKE ? ESCAPE '\\'`);
  const copyPrefixRows = (from: string, to: string) => copyPrefix.run(to, from.length + 1, `${from.replace(/[\\%_]/g, "\\$&")}%`);
  const readSnapshotMap = (id: string) => {
    const raw = kvGet(snapshotMapKeyFor(id)); if (raw == null) return null;
    const map = JSON.parse(Buffer.from(raw).toString("utf8"));
    if (!map || !Array.isArray(map.entries)) throw new Error(`plugin-storage snapshot map ${id} is malformed`);
    return map as { marker: string | null; entries: Array<[string, string]> };
  };
  const listSnapshotMaps = () => kvListWithSizes(SNAPSHOT_PREFIX).flatMap((entry) => {
    const id = entry.key.slice(SNAPSHOT_PREFIX.length);
    return id.includes("/") ? [] : [{ id, size: entry.size, map: readSnapshotMap(id)! }];
  });
  const snapshotTo = (id: string) => {
    kvDelPrefix(snapshotPrefixFor(id));
    const entries: Array<[string, string]> = []; let marker: string | null = null; const now = Date.now();
    for (const row of kvListWithSizes(PREFIX)) {
      const raw = (getValue.get(row.key) as any)?.value; if (raw == null) continue;
      if (row.key === MIGRATED_MARKER_KEY) { marker = Buffer.from(raw).toString("utf8"); continue; }
      const sha = sha256(raw); insertIgnore.run(blobKeyFor(sha), raw, now); entries.push([row.key.slice(PREFIX.length), sha]);
    }
    kvSet(snapshotMapKeyFor(id), Buffer.from(JSON.stringify({ v: SNAPSHOT_MAP_VERSION, marker, entries }), "utf8"));
  };
  const restoreFrom = (id: string) => {
    const map = readSnapshotMap(id); kvDelPrefix(PREFIX);
    if (!map) { copyPrefixRows(snapshotPrefixFor(id), PREFIX); return; }
    for (const [encoded, sha] of map.entries) {
      const result = copyRow.run(`${PREFIX}${encoded}`, Date.now(), blobKeyFor(sha)) as any;
      if (result.changes !== 1) throw new Error(`plugin-storage snapshot ${id}: blob ${sha} missing for key ${encoded}`);
    }
    if (typeof map.marker === "string") kvSet(MIGRATED_MARKER_KEY, Buffer.from(map.marker, "utf8"));
  };
  const gcBlobs = () => {
    const referenced = new Set<string>();
    for (const { id, map } of listSnapshotMaps()) {
      if (deps.hasSnapshotBlob && !deps.hasSnapshotBlob(id)) { kvDel(snapshotMapKeyFor(id)); kvDelPrefix(snapshotPrefixFor(id)); continue; }
      for (const [, sha] of map.entries) referenced.add(sha);
    }
    let removed = 0;
    for (const entry of kvListWithSizes(BLOB_PREFIX)) if (!referenced.has(entry.key.slice(BLOB_PREFIX.length))) { kvDel(entry.key); removed++; }
    return removed;
  };
  const dropSnapshotTx = db.transaction((id: string) => { kvDel(snapshotMapKeyFor(id)); kvDelPrefix(snapshotPrefixFor(id)); gcBlobs(); });
  const blobSizes = () => new Map(kvListWithSizes(BLOB_PREFIX).map((entry) => [entry.key.slice(BLOB_PREFIX.length), entry.size]));
  const legacyBytes = (id: string) => kvListWithSizes(snapshotPrefixFor(id)).reduce((sum, entry) => sum + entry.size, 0);
  const snapshotBytes = (id: string) => {
    const maps = listSnapshotMaps(), self = maps.find((map) => map.id === id); if (!self) return legacyBytes(id);
    const shared = new Set<string>(); for (const other of maps) if (other.id !== id) for (const [, sha] of other.map.entries) shared.add(sha);
    const sizes = blobSizes(), counted = new Set<string>(); let total = self.size;
    for (const [, sha] of self.map.entries) if (!shared.has(sha) && !counted.has(sha)) { counted.add(sha); total += sizes.get(sha) || 0; }
    return total;
  };
  const snapshotLogicalBytes = (id: string) => {
    const self = listSnapshotMaps().find((map) => map.id === id); if (!self) return legacyBytes(id);
    const sizes = blobSizes(); return self.size + self.map.entries.reduce((sum, [, sha]) => sum + (sizes.get(sha) || 0), 0);
  };
  const migrateFromDb = (database: any, { createSnapshot = null as (() => void) | null, kvWinsOnRemigration = false } = {}) => {
    const storage = database?.pluginCustomStorage;
    if (!isPlainObject(storage) || !Object.keys(storage).length) return { migrated: false, keys: 0, bytes: 0 };
    const remigration = isMigrated(); if (!remigration) createSnapshot?.();
    return db.transaction(() => {
      const expected = new Map<string, number>(); let bytes = 0, skipped = 0; const keys: string[] = [];
      for (const key of Object.keys(storage)) {
        const kvKey = kvKeyFor(key);
        if (remigration && kvWinsOnRemigration && kvGet(kvKey) != null) { skipped++; continue; }
        const value = Object.getOwnPropertyDescriptor(storage, key)!.value, buffer = serializeValue(value);
        kvSet(kvKey, buffer); expected.set(kvKey, buffer.length); bytes += buffer.length; keys.push(key);
      }
      const actual = new Map(kvListWithSizes(PREFIX).map((entry) => [entry.key, entry.size]));
      for (const [key, size] of expected) if (actual.get(key) !== size) throw new Error(`plugin-storage migration verification failed: ${key}`);
      kvSet(MIGRATED_MARKER_KEY, Buffer.from(JSON.stringify({ version: MIGRATION_VERSION, at: Date.now(), keys: keys.length }), "utf8"));
      return { migrated: true, keys: keys.length, bytes, skipped };
    })();
  };
  return { PREFIX, list, get, set, remove, removeAll, readAll, entriesRaw, isMigrated, migrateFromDb, snapshotTo, restoreFrom, dropSnapshot: dropSnapshotTx, gcBlobs, snapshotBytes, snapshotLogicalBytes };
}

export const pluginStorage = createPluginStorageStore({
  db, kvGet, kvSet, kvDel, kvDelPrefix, kvListWithSizes,
  hasSnapshotBlob: (id) => kvListWithSizes(`database/dbbackup-${id}.bin`).length > 0,
});
