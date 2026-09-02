import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Database } from "bun:sqlite";

export const MANIFEST_FORMAT_VERSION = 1;
const OWNER_KINDS = new Set(["module", "character", "persona-module"]);
const DEFAULT_CACHE_BYTES = 64 * 1024 * 1024;
const DEFAULT_FUZZY_DISTANCE = 4;
const TRIMMED_EXTENSIONS = ["webp", "png", "jpg", "jpeg", "gif", "mp4", "webm", "avi", "m4p", "m4v", "mp3", "wav", "ogg"];
type AssetTuple = [string, string, string?];
type Row = Record<string, any>;

function trimAssetName(input: string) {
  let value = input;
  for (const ext of TRIMMED_EXTENSIONS) if (value.endsWith(`.${ext}`)) value = value.slice(0, -ext.length - 1);
  return value.trim().replace(/[_ -.]/g, "");
}
function validationError(message: string) {
  return Object.assign(new Error(message), { code: "MANIFEST_VALIDATION" });
}
function assertOwner(kind: string, ownerId: string) {
  if (!OWNER_KINDS.has(kind)) throw validationError(`Unsupported asset manifest owner kind: ${kind}`);
  if (typeof ownerId !== "string" || !ownerId) throw validationError("Asset manifest owner id is required");
}
function assertItems(items: unknown): asserts items is AssetTuple[] {
  if (!Array.isArray(items)) throw validationError("Asset manifest items must be an array");
  items.forEach((item, index) => {
    if (!Array.isArray(item) || item.length < 2 || item.length > 3 || typeof item[0] !== "string" || typeof item[1] !== "string" || (item.length === 3 && item[2] != null && typeof item[2] !== "string")) {
      throw validationError(`Invalid asset tuple at index ${index}`);
    }
  });
}
export function encodeItems(items: unknown) {
  assertItems(items);
  const raw = Buffer.from(JSON.stringify(items), "utf8");
  return { raw, payload: deflateRawSync(raw, { level: 3 }), hash: createHash("sha256").update(raw).digest("hex") };
}
export function decodeItems(payload: Uint8Array, expectedHash?: string) {
  const raw = inflateRawSync(payload);
  const hash = createHash("sha256").update(raw).digest("hex");
  if (expectedHash && hash !== expectedHash) throw new Error(`Asset manifest checksum mismatch: expected ${expectedHash}, got ${hash}`);
  const items = JSON.parse(raw.toString("utf8"));
  assertItems(items);
  return { items, rawBytes: raw.length, hash };
}
export function manifestIdFor(kind: string, ownerId: string, contentHash: string) {
  return createHash("sha256").update(`${kind}\0${ownerId}\0${contentHash}`).digest("hex");
}
function decodeAndValidateRow(row: Row) {
  if (!row) throw new Error("Asset manifest row is missing");
  if (row.format_version !== MANIFEST_FORMAT_VERSION) throw new Error(`Unsupported asset manifest version: ${row.format_version}`);
  if (row.manifest_id !== manifestIdFor(row.owner_kind, row.owner_id, row.content_hash)) throw new Error(`Asset manifest identity mismatch: ${row.manifest_id}`);
  const decoded = decodeItems(row.payload, row.content_hash);
  if (decoded.items.length !== row.item_count || decoded.rawBytes !== row.raw_bytes) throw new Error(`Asset manifest metadata mismatch: ${row.manifest_id}`);
  return decoded;
}
export function stringDistance(a: string, b: string) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return previous[b.length]!;
}

export function createAssetManifestStore(db: Database, options: { maxCacheBytes?: number } = {}) {
  const maxCacheBytes = Number.isFinite(options.maxCacheBytes) ? Math.max(0, options.maxCacheBytes!) : DEFAULT_CACHE_BYTES;
  db.exec(`
    CREATE TABLE IF NOT EXISTS asset_manifests (
      manifest_id TEXT PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
      format_version INTEGER NOT NULL, item_count INTEGER NOT NULL, content_hash TEXT NOT NULL,
      raw_bytes INTEGER NOT NULL, payload BLOB NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_asset_manifests_owner ON asset_manifests(owner_kind, owner_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS asset_manifest_live (
      owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, manifest_id TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner_kind, owner_id), FOREIGN KEY(manifest_id) REFERENCES asset_manifests(manifest_id)
    );
    CREATE TABLE IF NOT EXISTS asset_manifest_migration (
      owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, manifest_id TEXT, source_hash TEXT,
      item_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, error TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner_kind, owner_id)
    );
  `);
  const getStmt = db.query("SELECT * FROM asset_manifests WHERE manifest_id = ?");
  const insertStmt = db.query(`INSERT OR IGNORE INTO asset_manifests
    (manifest_id, owner_kind, owner_id, format_version, item_count, content_hash, raw_bytes, payload, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const liveSet = db.query(`INSERT INTO asset_manifest_live(owner_kind, owner_id, manifest_id, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(owner_kind, owner_id) DO UPDATE SET manifest_id=excluded.manifest_id, updated_at=excluded.updated_at`);
  const liveGet = db.query(`SELECT l.owner_kind,l.owner_id,l.manifest_id,l.updated_at,m.format_version,m.item_count,m.content_hash,m.raw_bytes
    FROM asset_manifest_live l JOIN asset_manifests m ON m.manifest_id=l.manifest_id WHERE l.owner_kind=? AND l.owner_id=?`);
  const migrationSet = db.query(`INSERT INTO asset_manifest_migration
    (owner_kind,owner_id,manifest_id,source_hash,item_count,status,error,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(owner_kind,owner_id) DO UPDATE SET manifest_id=excluded.manifest_id,source_hash=excluded.source_hash,
    item_count=excluded.item_count,status=excluded.status,error=excluded.error,updated_at=excluded.updated_at`);
  const staleList = db.query("SELECT manifest_id FROM asset_manifests WHERE owner_kind=? AND owner_id=? AND manifest_id!=?");
  const staleDelete = db.query("DELETE FROM asset_manifests WHERE owner_kind=? AND owner_id=? AND manifest_id!=?");
  const migrationList = db.query("SELECT * FROM asset_manifest_migration ORDER BY owner_kind,owner_id");
  const cache = new Map<string, { items: AssetTuple[]; rawBytes: number }>();
  let cacheBytes = 0;
  const cacheGet = (id: string) => {
    const found = cache.get(id);
    if (!found) return null;
    cache.delete(id); cache.set(id, found); return found.items;
  };
  const cachePut = (id: string, items: AssetTuple[], rawBytes: number) => {
    if (maxCacheBytes <= 0 || rawBytes > maxCacheBytes) return;
    const previous = cache.get(id); if (previous) cacheBytes -= previous.rawBytes;
    cache.delete(id); cache.set(id, { items, rawBytes }); cacheBytes += rawBytes;
    while (cacheBytes > maxCacheBytes && cache.size) {
      const oldestId = cache.keys().next().value as string;
      cacheBytes -= cache.get(oldestId)!.rawBytes; cache.delete(oldestId);
    }
  };
  const cacheEvict = (id: string) => { const value = cache.get(id); if (value) { cacheBytes -= value.rawBytes; cache.delete(id); } };
  const loadShared = (id: string) => {
    const cached = cacheGet(id); if (cached) return cached;
    const row = getStmt.get(id) as Row | null; if (!row) return null;
    const decoded = decodeAndValidateRow(row); cachePut(id, decoded.items, decoded.rawBytes); return decoded.items;
  };
  const copyItems = (items: AssetTuple[]) => items.map((item) => item.slice() as AssetTuple);
  const descriptor = (row: Row | null) => row ? { id: row.manifest_id, version: row.format_version, count: row.item_count, sha256: row.content_hash } : null;

  const putTx = db.transaction((kind: string, ownerId: string, items: AssetTuple[], activate: boolean) => {
    assertOwner(kind, ownerId);
    const encoded = encodeItems(items), id = manifestIdFor(kind, ownerId, encoded.hash), now = Date.now();
    insertStmt.run(id, kind, ownerId, MANIFEST_FORMAT_VERSION, items.length, encoded.hash, encoded.raw.length, encoded.payload, now);
    const stored = getStmt.get(id) as Row;
    const decoded = decodeAndValidateRow(stored);
    if (stored.owner_kind !== kind || stored.owner_id !== ownerId || stored.content_hash !== encoded.hash) throw new Error(`Asset manifest owner mismatch: ${id}`);
    if (activate) {
      liveSet.run(kind, ownerId, id, now);
      for (const row of staleList.all(kind, ownerId, id) as Row[]) cacheEvict(row.manifest_id);
      staleDelete.run(kind, ownerId, id);
    }
    migrationSet.run(kind, ownerId, id, encoded.hash, items.length, "verified", null, now);
    cachePut(id, decoded.items, decoded.rawBytes);
    return { id, version: MANIFEST_FORMAT_VERSION, count: items.length, sha256: encoded.hash };
  });
  const putManifest = (kind: string, ownerId: string, items: AssetTuple[], { activate = true } = {}) => putTx(kind, ownerId, items, activate);
  const getLiveDescriptor = (kind: string, ownerId: string) => {
    assertOwner(kind, ownerId);
    const row = liveGet.get(kind, ownerId) as Row | null;
    if (row && row.format_version !== MANIFEST_FORMAT_VERSION) throw new Error(`Unsupported asset manifest version: ${row.format_version}`);
    return descriptor(row);
  };
  const loadItems = (id: string) => { const items = loadShared(id); return items ? copyItems(items) : null; };
  const getItemsByOwner = (kind: string, ownerId: string) => { const d = getLiveDescriptor(kind, ownerId); return d ? loadItems(d.id) : null; };
  const getPage = (id: string, { offset = 0, limit = 100, search = "" } = {}) => {
    const items = loadShared(id); if (!items) return null;
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const query = String(search).toLocaleLowerCase();
    const filtered = query ? items.filter((item) => item[0].toLocaleLowerCase().includes(query)) : items;
    return { total: filtered.length, offset: safeOffset, limit: safeLimit, items: copyItems(filtered.slice(safeOffset, safeOffset + safeLimit)) };
  };
  const resolveNames = (owners: any[], names: unknown[], { maxDistance = DEFAULT_FUZZY_DISTANCE, fuzzyNamesOut = null as Set<string> | null } = {}) => {
    const wanted = new Set((names || []).map((name) => String(name).toLocaleLowerCase()));
    const resolved: Record<string, string> = Object.create(null), loaded: Array<{ items: AssetTuple[]; fuzzy: boolean }> = [];
    for (const owner of owners || []) {
      if (!owner) continue;
      let d = owner.manifestId ? { id: owner.manifestId } : getLiveDescriptor(owner.kind, owner.ownerId);
      if (!d) continue;
      let items = loadShared(d.id);
      if (!items && owner.kind && owner.ownerId) { d = getLiveDescriptor(owner.kind, owner.ownerId); items = d ? loadShared(d.id) : null; }
      if (!items) continue;
      loaded.push({ items, fuzzy: owner.fuzzy !== false });
      for (const item of items) { const key = item[0].toLocaleLowerCase(); if (wanted.has(key) && !Object.hasOwn(resolved, key)) resolved[key] = item[1]; }
    }
    const ceiling = Math.max(0, Math.trunc(Number(maxDistance) || 0));
    for (const name of wanted) {
      if (Object.hasOwn(resolved, name)) continue;
      let bestDistance = Infinity, bestPath = "";
      for (const owner of loaded) if (owner.fuzzy) for (const item of owner.items) {
        const candidate = trimAssetName(item[0].toLocaleLowerCase()), target = trimAssetName(name);
        if (Math.abs(candidate.length - target.length) > ceiling) continue;
        const distance = stringDistance(target, candidate);
        if (distance < bestDistance) { bestDistance = distance; bestPath = item[1]; }
      }
      if (bestPath && bestDistance <= ceiling) { resolved[name] = bestPath; fuzzyNamesOut?.add(name); }
    }
    return resolved;
  };
  const applyOperations = (kind: string, ownerId: string, expectedId: string | undefined, operations: any[]) => {
    assertOwner(kind, ownerId);
    if (!Array.isArray(operations) || !operations.length || operations.length > 1000) throw validationError("Asset manifest operations must contain 1-1000 entries");
    const current = getLiveDescriptor(kind, ownerId);
    if (!current) throw validationError(`Asset manifest owner not found: ${kind}/${ownerId}`);
    if (expectedId && expectedId !== current.id) throw Object.assign(new Error("Asset manifest revision conflict"), { code: "MANIFEST_CONFLICT", current });
    const next = loadItems(current.id)!;
    for (const operation of operations) {
      const type = operation?.type;
      if (type === "append") { assertItems([operation.item]); next.push(operation.item.slice()); continue; }
      const index = Math.trunc(Number(operation?.index));
      if (!Number.isFinite(index) || index < 0 || index >= next.length + (type === "insert" ? 1 : 0)) throw validationError(`Invalid asset manifest operation index: ${operation?.index}`);
      if (type === "insert") { assertItems([operation.item]); next.splice(index, 0, operation.item.slice()); }
      else if (type === "remove") next.splice(index, 1);
      else if (type === "rename" && typeof operation.name === "string") next[index]![0] = operation.name;
      else if (type === "replace") { assertItems([operation.item]); next[index] = operation.item.slice(); }
      else throw validationError(`Unsupported asset manifest operation: ${type}`);
    }
    return putManifest(kind, ownerId, next, { activate: true });
  };
  const verifyManifest = (id: string) => {
    const row = getStmt.get(id) as Row | null; if (!row) return { ok: false, error: "not-found" };
    try { const decoded = decodeAndValidateRow(row); return { ok: true, manifestId: id, version: row.format_version, ownerKind: row.owner_kind, ownerId: row.owner_id, count: decoded.items.length, sha256: row.content_hash, rawBytes: row.raw_bytes }; }
    catch (error) { return { ok: false, manifestId: id, error: String((error as Error)?.message || error) }; }
  };
  const recordMigrationFailure = (kind: string, ownerId: string, error: unknown) => { assertOwner(kind, ownerId); migrationSet.run(kind, ownerId, null, null, 0, "failed", String((error as Error)?.message || error), Date.now()); };
  const listLiveDescriptors = () => (db.query(`SELECT m.manifest_id,m.owner_kind,m.owner_id,m.item_count,m.content_hash FROM asset_manifest_live l JOIN asset_manifests m ON m.manifest_id=l.manifest_id ORDER BY m.owner_kind,m.owner_id`).all() as Row[]).map((row) => ({ id: row.manifest_id, version: MANIFEST_FORMAT_VERSION, count: row.item_count, sha256: row.content_hash, ownerKind: row.owner_kind, ownerId: row.owner_id }));
  const stats = () => {
    const m = db.query("SELECT COUNT(*) count,COALESCE(SUM(item_count),0) items,COALESCE(SUM(raw_bytes),0) raw_bytes,COALESCE(SUM(LENGTH(payload)),0) stored_bytes FROM asset_manifests").get() as Row;
    const live = db.query("SELECT COUNT(*) count FROM asset_manifest_live").get() as Row;
    return { manifests: m.count, liveManifests: live.count, items: m.items, rawBytes: m.raw_bytes, storedBytes: m.stored_bytes, cacheEntries: cache.size, cacheRawBytes: cacheBytes };
  };
  return { putManifest, getLiveDescriptor, getItemsByOwner, loadItems, getPage, resolveNames, applyOperations, verifyManifest, recordMigrationFailure, listMigrationState: () => migrationList.all(), listLiveDescriptors, stats };
}
