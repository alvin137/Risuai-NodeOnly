import { Hono } from "hono";
import path from "node:path";
import {
  listInlayFiles,
  getInlaySidecarPath,
  dbCache,
  DB_HEX_KEY,
  ensureChatStore,
  fullChatStore,
  queueStorageOperation,
  flushPendingDb,
  invalidateDbCache,
  computeBufferEtag,
  getDbetag,
  SNAPSHOT_LIMIT_COUNT_KEY,
  SNAPSHOT_LIMIT_BYTES_KEY,
  SNAPSHOT_LIMIT_MIN_COUNT,
  SNAPSHOT_LIMIT_MIN_BYTES,
  SNAPSHOT_LIMIT_MAX_BYTES,
  SNAPSHOT_LIMIT_MAX_COUNT,
  trimSnapshotsToLimits,
  setDbetag,
  getSnapshotLimits,
  SNAPSHOT_LIMIT_DEFAULT_COUNT,
  SNAPSHOT_LIMIT_DEFAULT_BYTES,
  REMOTE_MIGRATION_MARKER_KEY,
  decodeDatabaseWithPersistentChatIds,
  snapshotUsage,
  assetManifestStore,
  ensureDatabaseCache,
  initChatStoreFromDisk,
  setRestoringSnapshotKey,
  snapshotPluginSizer,
} from "../../utils/asset.util";
import {
  kvSize,
  kvListWithSizes,
  kvList,
  kvGet,
  checkpointWal,
  kvSet,
  kvDel,
  kvCopyValue,
  db as sqliteDb,
  isDbBlobChunked,
  reclaimableChunkBytes,
  gcChunks,
  kvGetUpdatedAt,
} from "../../utils/db";
import { decodeRisuSave } from "../../utils/util";
import fs from "node:fs/promises";
import {
  backupsDir,
  BACKUP_FILENAME_REGEX,
  DEFAULT_BACKUPS_DIR,
  listColdStorageBackupEntries,
} from "./backup";
import { checkActiveSession } from "../session";
import { pluginStorage } from "../../utils/plugin-storage-store.js";
import { buildUncleanableSet, extractAssetRefs, statsBasename } from "../../utils/asset-refs.js";
import { characterOwnerId, moduleOwnerId, personaOwnerId } from "../../utils/asset-manifest-migration.js";
import {
  addArchivedCharacterRefs,
  ARCHIVE_PREFIX,
  archivedStubsOf,
  hasArchivePayload,
  isValidArchivedAt,
  listOrphanArchiveRows,
  purgeOrphanArchiveRows,
  readArchiveMeta,
} from "../../utils/archive.js";

export const dbApp = new Hono();

// ── Storage dashboard endpoints ──────────────────────────────────────────────

export const DB_BLOB_KEY = "database/database.bin";
const DB_BACKUP_PREFIX = "database/dbbackup-";
const DB_BACKUP_KEY_RE = /^database\/dbbackup-(\d+)\.bin$/;
const ASSET_PREFIXES = [
  "assets/",
  "remotes/",
  "inlay/",
  "inlay_thumb/",
  "inlay_meta/",
  "inlay_info/",
  "coldstorage/",
  "archive/",
  "archive-meta/",
];

function collectPluginStorageAssetRefs(target: Set<string>) {
  for (const key of [...kvList("cache/plugin-storage/"), ...kvList(pluginStorage.PREFIX)]) {
    const raw = kvGet(key); if (!raw) continue;
    for (const ref of extractAssetRefs(Buffer.from(raw).toString("utf8"))) target.add(statsBasename(ref));
  }
}

// The persisted blob is currently hydrated for upstream compatibility, but
// manifests are authoritative for the lazy client view. Union the manifests of
// the owners `dbObj` still has, so a partial/stripped object (the warm dbCache
// always is) can never make referenced assets look orphaned. Live rows are
// never deleted when an owner goes away, so unioning every live row kept a
// deleted module's or character's assets referenced forever; an owner whose
// array is empty references nothing either. Per owner both the descriptor it
// carries and its current live pointer count (a stale descriptor must not
// under-count). Deactivated characters are covered by addArchivedCharacterRefs.
// Throws when a manifest fails to verify — callers must then refuse to purge /
// report the count as unavailable.
function addLiveManifestRefs(target: Set<string>, dbObj: any) {
  const manifestIds = new Set<string>();
  const addOwner = (kind: string, ownerId: string, descriptor: any, inlineItems: unknown) => {
    const hasDescriptor = !!descriptor && typeof descriptor.id === "string";
    if (!hasDescriptor && !(Array.isArray(inlineItems) && inlineItems.length > 0)) return;
    if (hasDescriptor) manifestIds.add(descriptor.id);
    const live: any = assetManifestStore.getLiveDescriptor(kind, ownerId);
    if (live) manifestIds.add(live.id);
  };
  (Array.isArray(dbObj?.modules) ? dbObj.modules : []).forEach((module: any, index: number) => {
    if (!module) return;
    addOwner("module", module.assetManifest?.ownerId || moduleOwnerId(module, index), module.assetManifest, module.assets);
  });
  (Array.isArray(dbObj?.characters) ? dbObj.characters : []).forEach((character: any, index: number) => {
    if (!character) return;
    addOwner("character", character.additionalAssetManifest?.ownerId || characterOwnerId(character, index),
      character.additionalAssetManifest, character.additionalAssets);
  });
  (Array.isArray(dbObj?.personas) ? dbObj.personas : []).forEach((persona: any, index: number) => {
    const embedded = persona?.embeddedModule;
    if (!embedded) return;
    addOwner("persona-module", embedded.assetManifest?.ownerId || personaOwnerId(persona, index),
      embedded.assetManifest, embedded.assets);
  });
  for (const id of manifestIds) {
    const verified: any = assetManifestStore.verifyManifest(id);
    if (!verified.ok) throw new Error(`Asset manifest verification failed: ${id} (${verified.error})`);
    for (const item of assetManifestStore.loadItems(id) || []) {
      const basename = statsBasename(item?.[1]);
      if (basename) target.add(basename);
    }
  }
}

// Every reference source besides the database walk, for the dashboard counts.
// Throws like its parts; callers report the count as unavailable.
function addExternalAssetRefs(target: Set<string>, dbObj: any) {
  addLiveManifestRefs(target, dbObj);
  addArchivedCharacterRefs(target, dbObj);
  collectPluginStorageAssetRefs(target);
}

// A new install keeps the client's boot placeholder `{}` on disk until the
// first change is saved, so the database has no character list yet. That is
// not a bad decode, but it is only safe to treat as "nothing to do" while no
// row the sweep could delete exists: with any present, a missing character
// list still means we cannot tell what is referenced, so the sweep refuses.
function isNewSaveWithNothingToSweep(dbObj: any, { includeAssets, includeRemotes, assets }: { includeAssets: boolean; includeRemotes: boolean; assets: unknown[] }) {
  if (!dbObj || typeof dbObj !== "object" || Array.isArray(dbObj) || "characters" in dbObj) return false;
  if (includeAssets && assets.length > 0) return false;
  if (includeRemotes && kvList("remotes/").length > 0) return false;
  return true;
}

const EMPTY_ASSET_SWEEP = Object.freeze({ ok: true, deleted: 0, assetsDeleted: 0, remotesDeleted: 0, bytes: 0, scanned: 0 });

const AUTO_SWEEP_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
async function computeAssetSweep({ includeAssets, assetGraceMs = 0, includeRemotes = false }: { includeAssets: boolean; assetGraceMs?: number; includeRemotes?: boolean }) {
  let database: any;
  // updated_at is stored after the value BLOB, so reading it walks the whole
  // value's overflow pages — for every asset that took minutes on a large
  // library (#102). Only unreferenced candidates need it; it is read below.
  const assets = includeAssets ? kvListWithSizes("assets/") : [];
  const referenced = new Set<string>();
  if (includeAssets) {
    await flushPendingDb();
    const raw = kvGet(DB_BLOB_KEY); if (!raw) return { error: "No database blob" };
    database = await decodeRisuSave(raw);
    if (isNewSaveWithNothingToSweep(database, { includeAssets, includeRemotes, assets })) return { ...EMPTY_ASSET_SWEEP };
    if (!database || !Array.isArray(database.characters)) return { error: "Database decode failed" };
    for (const bn of buildUncleanableSet(database)) referenced.add(bn);
    try { addLiveManifestRefs(referenced, database); }
    catch (error) { return { error: `Manifest reference scan failed — refusing to purge: ${(error as Error).message}` }; }
    try { addArchivedCharacterRefs(referenced, database); }
    catch (error) { return { error: `Deactivated-character reference scan failed — refusing to purge: ${(error as Error).message}` }; }
    // Check the DB walk before plugin KV references are added: plugin data must
    // not mask a malformed/empty decoded database and make a full purge appear safe.
    if (referenced.size === 0 && assets.length > 0) return { error: "Reference scan produced no references — refusing to purge" };
    collectPluginStorageAssetRefs(referenced);
  } else {
    // Remote-only sweep (the boot auto-sweep with asset cleanup off): it
    // needs only the live and deactivated chaIds. The stripped dbCache
    // holds both and is at least as fresh as disk, so skip the flush,
    // the full blob decode and every asset reference scan — on a large
    // save those ran inside the storage queue and held up saves at boot.
    database = await ensureDatabaseCache();
    if (!database) return { error: "No database blob" };
    if (isNewSaveWithNothingToSweep(database, { includeAssets, includeRemotes, assets })) return { ...EMPTY_ASSET_SWEEP };
    if (!Array.isArray(database.characters)) return { error: "Database decode failed" };
  }
  const now = Date.now();
  const assetVictims = assets.filter((entry) => !referenced.has(statsBasename(entry.key)) && !(assetGraceMs > 0 && now - Number(kvGetUpdatedAt(entry.key) || 0) <= assetGraceMs));
  const remoteVictims: typeof assets = [], metadataToCreate: string[] = []; let remotesScanned = 0;
  if (includeRemotes) {
    const characterIds = new Set(database.characters.map((value: any) => value?.chaId).filter(Boolean));
    // A deactivated character still owns its remote cache.
    for (const stub of archivedStubsOf(database)) characterIds.add(stub.chaId);
    const rows = kvListWithSizes("remotes/"); const byKey = new Map(rows.map((entry) => [entry.key, entry]));
    for (const entry of rows) {
      if (entry.key.endsWith(".meta")) continue; remotesScanned++;
      const basename = statsBasename(entry.key); if (!basename.endsWith(".local.bin")) continue;
      if (characterIds.has(basename.slice(0, -".local.bin".length))) continue;
      const metadataKey = `${entry.key}.meta`, metadata = byKey.get(metadataKey);
      if (!metadata) { metadataToCreate.push(metadataKey); continue; }
      let lastUsed = 0;
      try { lastUsed = Number(JSON.parse(Buffer.from(kvGet(metadataKey)!).toString("utf8"))?.lastUsed) || 0; } catch {}
      if (now - Math.max(Number(kvGetUpdatedAt(entry.key) || 0), lastUsed) > AUTO_SWEEP_GRACE_MS) remoteVictims.push(entry, metadata);
    }
    for (const entry of rows) if (entry.key.endsWith(".meta") && !byKey.has(entry.key.slice(0, -5))) remoteVictims.push(entry);
  }
  const victims = [...assetVictims, ...remoteVictims];
  sqliteDb.transaction(() => {
    for (const key of metadataToCreate) kvSet(key, Buffer.from(JSON.stringify({ lastUsed: now })));
    for (const entry of victims) kvDel(entry.key);
  })();
  if (victims.length) { try { checkpointWal("TRUNCATE"); } catch {} }
  return { ok: true, deleted: assetVictims.length, assetsDeleted: assetVictims.length, remotesDeleted: remoteVictims.length, bytes: victims.reduce((sum, entry) => sum + entry.size, 0), scanned: assets.length + remotesScanned };
}

function statSafe(p) {
  try {
    return require("fs").statSync(p);
  } catch {
    return null;
  }
}

async function diskFreeStat(dirPath) {
  try {
    const sf = await fs.statfs(dirPath);
    return { free: sf.bsize * sf.bavail, total: sf.bsize * sf.blocks };
  } catch {
    return { free: null, total: null };
  }
}

// Sum the on-disk inlay payload (image files + sidecar JSONs in save/inlays).
// Returns 0 if the directory is missing. Used by both the backup-size
// estimator and the dashboard inlay total — kv inlay/* prefixes don't
// reflect filesystem bytes after the inlay→fs migration.
async function sumInlayFsBytes() {
  let total = 0;
  try {
    const inlayFiles = await listInlayFiles();
    await Promise.all(
      inlayFiles.map(async (entry) => {
        try {
          const st = await fs.stat(entry.filePath);
          total += st.size;
        } catch {
          /* missing — skip */
        }
        try {
          const sst = await fs.stat(getInlaySidecarPath(entry.id));
          total += sst.size;
        } catch {
          /* sidecar may not exist */
        }
      }),
    );
  } catch {
    /* dir missing */
  }
  return total;
}

// Estimated server-backup size — mirrors the enumeration in
// /api/backup/server/save without writing anything. Inlay files live on the
// filesystem (post-migration), so we have to fs.stat them rather than read
// kvSize. Cost: ~5-50 ms typical, ~200 ms for users with thousands of inlays.
async function estimateServerBackupSize() {
  let total = 0;
  total += kvSize(DB_BLOB_KEY) || 0;
  for (const it of pluginStorage.list()) total += it.size;
  for (const it of kvListWithSizes("assets/")) total += it.size;
  for (const it of kvListWithSizes("inlay_meta/")) total += it.size;
  for (const e of listColdStorageBackupEntries()) total += e.size;
  total += await sumInlayFsBytes();
  return total;
}

dbApp.get("/stats", async (c, next) => {
  try {
    const saveDir = path.join(process.cwd(), "save");
    const dbFilePath = path.join(saveDir, "risuai.db");
    const walPath = dbFilePath + "-wal";
    const shmPath = dbFilePath + "-shm";

    const files = {
      db: statSafe(dbFilePath)?.size ?? 0,
      wal: statSafe(walPath)?.size ?? 0,
      shm: statSafe(shmPath)?.size ?? 0,
    };

    const disk = await diskFreeStat(saveDir);
    // Backup destination disk — same as save/ in the default config but
    // can diverge when the user points backupsDir at a different mount.
    // Surfaced separately so backup-side warnings target the right disk.
    // `sameAsSaveDir` is true when both paths land on the same filesystem
    // (compared by Stat.dev). Dashboard uses this to decide whether to
    // count file backups against the save/ disk in the storage chart.
    let backupDisk;
    if (backupsDir === DEFAULT_BACKUPS_DIR) {
      backupDisk = { ...disk, path: backupsDir, sameAsSaveDir: true };
    } else {
      const bDisk = await diskFreeStat(backupsDir);
      let sameAsSaveDir = false;
      try {
        const saveStat = require("fs").statSync(saveDir);
        const bStat = require("fs").statSync(backupsDir);
        sameAsSaveDir = saveStat.dev === bStat.dev;
      } catch {
        /* non-fatal */
      }
      backupDisk = { ...bDisk, path: backupsDir, sameAsSaveDir };
    }

    const pageSize = sqliteDb.query("PRAGMA page_size").get().page_size;
    const pageCount = sqliteDb.query("PRAGMA page_count").get().page_count;
    const freelistCount = sqliteDb
      .query("PRAGMA freelist_count")
      .get().freelist_count;
    const journalMode = sqliteDb
      .query("PRAGMA journal_mode")
      .get().journal_mode;
    const autoVacuum = sqliteDb.query("PRAGMA auto_vacuum").get().auto_vacuum;
    const reclaimable = freelistCount * pageSize;

    const dbBlobSize = kvSize(DB_BLOB_KEY) || 0;

    // Physical storage of the chunked DB blob (and all snapshots, which share
    // chunks). This is where the blob bytes actually live post-chunking — kv
    // holds only a tiny marker, so the chart must count this table separately.
    const chunkStat = sqliteDb
      .prepare(
        "SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(data)), 0) AS b FROM chunks",
      )
      .get();
    // Bytes the next gc() would reclaim (true orphans + chunks pinned only by
    // stale/raw-overwritten manifests) — drives the Optimize button.
    const orphanChunkBytes = reclaimableChunkBytes();
    const liveChunked = isDbBlobChunked();

    // Prefix breakdown — split database/ into the live blob vs rotated backups.
    const prefixes = {};
    prefixes[DB_BLOB_KEY] = {
      totalSize: dbBlobSize,
      count: dbBlobSize > 0 ? 1 : 0,
    };
    const backupKeys = kvList(DB_BACKUP_PREFIX).filter((key) => DB_BACKUP_KEY_RE.test(key));
    let backupTotal = 0;
    let backupOldest = null,
      backupNewest = null;
    const pluginSize = snapshotPluginSizer();
    for (const k of backupKeys) {
      const sz = (kvSize(k) || 0) + pluginSize(k).bytes;
      backupTotal += sz;
      const tsRaw = parseInt(k.slice(DB_BACKUP_PREFIX.length, -4), 10);
      if (Number.isFinite(tsRaw)) {
        const ts = tsRaw * 100;
        if (!backupOldest || ts < backupOldest) backupOldest = ts;
        if (!backupNewest || ts > backupNewest) backupNewest = ts;
      }
    }
    prefixes[DB_BACKUP_PREFIX] = {
      totalSize: backupTotal,
      count: backupKeys.length,
    };
    for (const p of ASSET_PREFIXES) {
      if (p === ARCHIVE_PREFIX) {
        // Chunk-routed rows hold only a marker in kv; report logical size.
        const keys = kvList(p);
        let total = 0;
        for (const k of keys) total += kvSize(k) || 0;
        (prefixes as Record<string, unknown>)[p] = { totalSize: total, count: keys.length };
        continue;
      }
      const items = kvListWithSizes(p);
      let total = 0;
      for (const it of items) total += it.size;
      prefixes[p] = { totalSize: total, count: items.length };
    }

    const kvRows = sqliteDb.prepare("SELECT COUNT(*) AS c FROM kv").get().c;
    const kvTotalBytes = sqliteDb
      .prepare("SELECT COALESCE(SUM(LENGTH(value)), 0) AS s FROM kv")
      .get().s;

    let fileBackups = { count: 0, totalSize: 0, oldest: null, newest: null };
    try {
      const entries = await fs.readdir(backupsDir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile() || !BACKUP_FILENAME_REGEX.test(e.name)) continue;
        const st = await fs.stat(path.join(backupsDir, e.name));
        fileBackups.count++;
        fileBackups.totalSize += st.size;
        const ts = st.mtimeMs;
        if (!fileBackups.oldest || ts < fileBackups.oldest)
          fileBackups.oldest = ts;
        if (!fileBackups.newest || ts > fileBackups.newest)
          fileBackups.newest = ts;
      }
    } catch {
      /* backups dir may not exist */
    }

    // Quick estimates from in-memory cache only — never decode the BLOB just for stats.
    let trashed = { count: 0, available: false };
    let orphan = { count: 0, totalSize: 0, available: false };
    let archiveOrphan = { count: 0, totalSize: 0, available: false };
    const stripped: any = dbCache[DB_HEX_KEY];
    if (stripped && Array.isArray(stripped.characters)) {
      try {
        const rows = listOrphanArchiveRows(stripped);
        archiveOrphan = { count: rows.payloads.length, totalSize: rows.bytes, available: true };
      } catch (error) {
        console.warn(`[Stats] archive orphan scan skipped: ${(error as Error)?.message || error}`);
      }
    }
    if (stripped?.characters) {
      for (const c of stripped.characters) {
        if (c?.trashTime) trashed.count++;
      }
      for (const stub of archivedStubsOf(stripped)) {
        if (isValidArchivedAt(stub.trashedAt)) trashed.count++;
      }
      trashed.available = true;
    }
    if (stripped && Array.isArray(stripped.characters)) {
      const uncleanable = buildUncleanableSet(stripped);
      try {
        addExternalAssetRefs(uncleanable, stripped);
        for (const it of kvListWithSizes("assets/")) {
          if (!uncleanable.has(statsBasename(it.key))) {
            orphan.count++;
            orphan.totalSize += it.size;
          }
        }
        orphan.available = true;
      } catch {
        orphan.available = false;
      }
    }

    const estimatedBackupSize = await estimateServerBackupSize();
    // Inlay payload now lives on the filesystem (post-migration) rather
    // than in kv `inlay/*` prefixes. Surface explicitly so the dashboard
    // chart can include it in the inlay slice instead of underreporting.
    const inlayFsBytes = await sumInlayFsBytes();

    return c.json({
      files,
      disk,
      backupDisk,
      sqlite: {
        pageSize,
        pageCount,
        freelistCount,
        reclaimable,
        journalMode,
        autoVacuum,
      },
      chunks: {
        count: chunkStat.c,
        bytes: chunkStat.b,
        orphanBytes: orphanChunkBytes,
        liveChunked,
      },
      prefixes,
      kvRows,
      kvTotalBytes,
      estimatedBackupSize,
      inlayFsBytes,
      backups: {
        kv: {
          count: backupKeys.length,
          totalSize: backupTotal,
          oldest: backupOldest,
          newest: backupNewest,
        },
        file: fileBackups,
      },
      trashed,
      orphan,
      archiveOrphan,
      etag: getDbetag(),
    });
  } catch (err) {
    next(err);
  }
});

dbApp.get("/stats/characters", async (c, next) => {
  try {
    await ensureChatStore();
    const raw = kvGet(DB_BLOB_KEY);
    if (!raw) {
      return c.json({
        characters: [],
        orphan: { count: 0, totalSize: 0 },
        chatBytesNote: "estimate",
      });
    }
    const dbObj = await decodeRisuSave(raw);

    const assetSize = new Map();
    for (const it of kvListWithSizes("assets/")) {
      assetSize.set(statsBasename(it.key), it.size);
    }
    // remotes/<chaId>.local.bin (+ optional .meta sidecar) → bucket by chaId.
    const remoteSize = new Map();
    for (const it of kvListWithSizes("remotes/")) {
      const bn = statsBasename(it.key).replace(/\.meta$/, "");
      const chaId = bn.replace(/\.local\.bin$/, "");
      if (chaId) remoteSize.set(chaId, (remoteSize.get(chaId) || 0) + it.size);
    }

    const claimed = new Set();
    const characters = [];
    const list = Array.isArray(dbObj.characters) ? dbObj.characters : [];
    for (const cha of list) {
      if (!cha) continue;
      const refs = [];
      const collect = (v) => {
        if (v) refs.push(statsBasename(v));
      };
      collect(cha.image);
      if (Array.isArray(cha.emotionImages))
        for (const em of cha.emotionImages) collect(em?.[1]);
      if (Array.isArray(cha.additionalAssets))
        for (const em of cha.additionalAssets) collect(em?.[1]);
      if (cha.vits?.files)
        for (const k of Object.keys(cha.vits.files)) collect(cha.vits.files[k]);
      if (Array.isArray(cha.ccAssets))
        for (const a of cha.ccAssets) collect(a?.uri);

      // Same asset shared across characters is attributed to the first one we see — avoids double-counting.
      let imgBytes = 0;
      for (const bn of refs) {
        if (!bn || claimed.has(bn)) continue;
        const sz = assetSize.get(bn);
        if (sz != null) {
          imgBytes += sz;
          claimed.add(bn);
        }
      }
      const remoteBytes = remoteSize.get(cha.chaId) || 0;

      let chatBytes = 0;
      const charChats = fullChatStore?.get(cha.chaId);
      if (charChats) {
        for (const chat of charChats.values()) {
          try {
            chatBytes += JSON.stringify(chat).length;
          } catch {
            /* skip un-serializable */
          }
        }
      }

      // Card body = the character row minus chats (which we count separately).
      // Asset URIs themselves are tiny strings — leaving them in card body is fine.
      let cardBytes = 0;
      try {
        const { chats: _drop, ...body } = cha;
        cardBytes = JSON.stringify(body).length;
      } catch {
        /* skip un-serializable */
      }

      characters.push({
        chaId: cha.chaId || "",
        name: cha.name || "",
        image: cha.image || "",
        trashed: !!cha.trashTime,
        cardBytes,
        imgBytes: imgBytes + remoteBytes,
        chatBytes,
        totalBytes: cardBytes + imgBytes + remoteBytes + chatBytes,
      });
    }

    // Deactivated characters are not in dbObj.characters; list them from
    // their stubs so the dashboard shows where the bytes went and can
    // offer to re-activate. Sizes come from the archive-meta index.
    for (const stub of archivedStubsOf(dbObj)) {
      let meta = null;
      try { meta = readArchiveMeta(stub.chaId, stub.archivedAt); } catch { meta = null; }
      const refs = meta ? meta.assetRefs : [stub.image];
      let imgBytes = remoteSize.get(stub.chaId) || 0;
      for (const ref of refs) {
        const bn = statsBasename(ref);
        if (!bn || claimed.has(bn)) continue;
        const sz = assetSize.get(bn);
        if (sz != null) {
          imgBytes += sz;
          claimed.add(bn);
        }
      }
      const cardBytes = meta?.cardBytes ?? 0;
      const chatBytes = meta?.chatBytes ?? 0;
      characters.push({
        chaId: stub.chaId,
        name: stub.name || "",
        image: stub.image || "",
        trashed: isValidArchivedAt(stub.trashedAt),
        archived: true,
        archiveMissing: !meta || !hasArchivePayload(stub.chaId, stub.archivedAt),
        cardBytes,
        imgBytes,
        chatBytes,
        totalBytes: cardBytes + imgBytes + chatBytes,
      });
    }

    // Same fail-closed rule as /api/db/stats: an unreadable reference
    // source must not make the whole library look orphaned.
    let orphan = { count: 0, totalSize: 0, available: false };
    try {
      const uncleanable = buildUncleanableSet(dbObj);
      addExternalAssetRefs(uncleanable, dbObj);
      let orphanCount = 0,
        orphanTotal = 0;
      for (const it of kvListWithSizes("assets/")) {
        if (!uncleanable.has(statsBasename(it.key))) {
          orphanCount++;
          orphanTotal += it.size;
        }
      }
      orphan = { count: orphanCount, totalSize: orphanTotal, available: true };
    } catch (error) {
      console.warn(`[Stats] per-character orphan scan skipped: ${(error as Error)?.message || error}`);
    }

    characters.sort((a, b) => b.totalBytes - a.totalBytes);
    return c.json({
      characters,
      orphan,
      chatBytesNote: "JSON.stringify estimate; on-disk msgpack ~0.6×",
      etag: getDbetag(),
    });
  } catch (err) {
    next(err);
  }
});

// Per-module breakdown — modules live inside database.bin (no separate kv keys
// for module bodies), so size = JSON.stringify of the module + sum of its
// referenced assets. Assets attribution is independent from /characters; an
// asset shared between a character and a module would be counted in both.
dbApp.get("/stats/modules", async (c, next) => {
  try {
    const raw = kvGet(DB_BLOB_KEY);
    if (!raw) {
      return c.json({ modules: [] });
    }
    const dbObj = await decodeRisuSave(raw);
    const list = Array.isArray(dbObj.modules) ? dbObj.modules : [];

    const assetSize = new Map();
    for (const it of kvListWithSizes("assets/")) {
      assetSize.set(statsBasename(it.key), it.size);
    }

    const modules = [];
    for (const m of list) {
      if (!m) continue;

      let bodyBytes = 0;
      try {
        const { assets: _drop, ...body } = m;
        bodyBytes = JSON.stringify(body).length;
      } catch {
        /* skip un-serializable */
      }

      let assetBytes = 0;
      const seen = new Set();
      if (Array.isArray(m.assets)) {
        for (const a of m.assets) {
          const bn = statsBasename(a?.[1]);
          if (!bn || seen.has(bn)) continue;
          seen.add(bn);
          const sz = assetSize.get(bn);
          if (sz != null) assetBytes += sz;
        }
      }

      modules.push({
        id: m.id || m.namespace || m.name || "",
        name: m.name || m.namespace || "",
        bodyBytes,
        assetBytes,
        totalBytes: bodyBytes + assetBytes,
      });
    }

    modules.sort((a, b) => b.totalBytes - a.totalBytes);
    return c.json({ modules, etag: getDbetag() });
  } catch (err) {
    next(err);
  }
});

dbApp.post("/assets/purge-orphans", async (c) => {
  if (!checkActiveSession(c)) return c.json({ error: "Session deactivated" }, 423);
  const result = await queueStorageOperation(() => computeAssetSweep({ includeAssets: true }));
  return "error" in result ? c.json(result, 400) : c.json(result);
});

dbApp.post("/assets/auto-sweep", async (c) => {
  if (!checkActiveSession(c)) return c.json({ error: "Session deactivated" }, 423);
  const body = await c.req.json<any>().catch(() => ({}));
  const result = await queueStorageOperation(() => computeAssetSweep({
    includeAssets: body?.assets === true,
    assetGraceMs: AUTO_SWEEP_GRACE_MS,
    includeRemotes: true,
  }));
  return "error" in result ? c.json(result, 400) : c.json(result);
});

// Explicit reclaim of archive rows the live database no longer references.
// Refuses when the database cannot be loaded — without it every row would
// look orphaned.
dbApp.post("/archive/purge-orphans", async (c) => {
  if (!checkActiveSession(c)) return c.json({ error: "Session deactivated" }, 423);
  const result = await queueStorageOperation(async () => {
    await flushPendingDb();
    const db: any = await ensureDatabaseCache();
    if (!db) return { error: "Database unavailable — refusing to purge" };
    if (!Array.isArray(db.characters)) return { error: "Database decode failed — refusing to purge" };
    return { ok: true, ...purgeOrphanArchiveRows(db) };
  });
  if (result.error) return c.json(result, 400);
  console.info(`[Archive] purged ${result.deleted} orphan row(s), ${result.metas} index row(s), ${result.bytes} bytes`);
  return c.json(result);
});

dbApp.post("/optimize", async (c, next) => {
  if (!checkActiveSession(c, { changesData: false }))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    const saveDir = path.join(process.cwd(), "save");
    const dbFilePath = path.join(saveDir, "risuai.db");
    const preDbSize = statSafe(dbFilePath)?.size ?? 0;

    const { free } = await diskFreeStat(saveDir);
    if (preDbSize > 0 && free != null && free < preDbSize * 2.2) {
      return c.json(
        {
          error: "Insufficient disk space for VACUUM",
          required: Math.ceil(preDbSize * 2.2),
          free,
        },
        400,
      );
    }

    const result = await queueStorageOperation(async () => {
      await flushPendingDb();
      const t0 = Date.now();
      // Reclaim chunks orphaned by edits/snapshot rotation before VACUUM, so
      // their pages get compacted in the same pass. Serialized with saves by
      // the surrounding queueStorageOperation.
      let gcDeleted = 0;
      try {
        gcDeleted = gcChunks();
        gcDeleted += pluginStorage.gcBlobs();
      } catch (e) {
        console.warn("[Optimize] chunk gc failed:", e?.message || e);
      }
      try {
        checkpointWal("TRUNCATE");
      } catch (e) {
        console.warn("[Optimize] checkpoint failed:", e?.message || e);
      }
      sqliteDb.exec("VACUUM");
      // VACUUM streams the whole DB through the WAL; without this checkpoint the
      // -wal file stays inflated until the next 5-min background TRUNCATE.
      try {
        checkpointWal("TRUNCATE");
      } catch (e) {
        console.warn(
          "[Optimize] post-VACUUM checkpoint failed:",
          e?.message || e,
        );
      }
      const elapsed = Date.now() - t0;
      const postDbSize = statSafe(dbFilePath)?.size ?? 0;
      return {
        ok: true,
        elapsedMs: elapsed,
        preDbSize,
        postDbSize,
        reclaimed: Math.max(0, preDbSize - postDbSize),
        chunksReclaimed: gcDeleted,
      };
    });
    return c.json(result);
  } catch (err) {
    next(err);
  }
});

// ── Snapshot list (database/dbbackup-* keys) ─────────────────────────────────

dbApp.get("/snapshots/limits", async (c, next) => {
  try {
    const { maxCount, maxBytes } = getSnapshotLimits();
    const usage = snapshotUsage();
    return c.json({
      maxCount,
      maxBytes,
      currentCount: usage.count,
      currentBytes: usage.bytes,
      logicalBytes: usage.logicalBytes,
      bounds: {
        minCount: SNAPSHOT_LIMIT_MIN_COUNT,
        maxCount: SNAPSHOT_LIMIT_MAX_COUNT,
        minBytes: SNAPSHOT_LIMIT_MIN_BYTES,
        maxBytes: SNAPSHOT_LIMIT_MAX_BYTES,
      },
      defaults: {
        count: SNAPSHOT_LIMIT_DEFAULT_COUNT,
        bytes: SNAPSHOT_LIMIT_DEFAULT_BYTES,
      },
    });
  } catch (err) {
    next(err);
  }
});

dbApp.put("/snapshots/limits", async (c, next) => {
  if (!checkActiveSession(c))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    const body = await c.req.json<{ maxCount?: unknown; maxBytes?: unknown }>();
    const rawCount = Number(body.maxCount);
    const rawBytes = Number(body.maxBytes);
    if (
      !Number.isFinite(rawCount) ||
      rawCount < SNAPSHOT_LIMIT_MIN_COUNT ||
      rawCount > SNAPSHOT_LIMIT_MAX_COUNT
    ) {
      return c.json(
        {
          error: `maxCount out of range (${SNAPSHOT_LIMIT_MIN_COUNT}-${SNAPSHOT_LIMIT_MAX_COUNT})`,
        },
        400,
      );
    }
    if (
      !Number.isFinite(rawBytes) ||
      rawBytes < SNAPSHOT_LIMIT_MIN_BYTES ||
      rawBytes > SNAPSHOT_LIMIT_MAX_BYTES
    ) {
      return c.json({ error: `maxBytes out of range` }, 400);
    }
    const maxCount = Math.floor(rawCount);
    const maxBytes = Math.floor(rawBytes);
    kvSet(SNAPSHOT_LIMIT_COUNT_KEY, Buffer.from(String(maxCount), "utf-8"));
    kvSet(SNAPSHOT_LIMIT_BYTES_KEY, Buffer.from(String(maxBytes), "utf-8"));
    const trim = trimSnapshotsToLimits();
    const usage = snapshotUsage();
    return c.json({
      maxCount,
      maxBytes,
      currentCount: usage.count,
      currentBytes: usage.bytes,
      logicalBytes: usage.logicalBytes,
      removed: trim.removed,
    });
  } catch (err) {
    next(err);
  }
});

dbApp.get("/snapshots", async (c, next) => {
  try {
    const pluginSize = snapshotPluginSizer();
    const out = kvList(DB_BACKUP_PREFIX)
      .filter((key) => DB_BACKUP_KEY_RE.test(key))
      .map((key) => {
        const tsRaw = parseInt(key.slice(DB_BACKUP_PREFIX.length, -4), 10);
        const ts = Number.isFinite(tsRaw) ? tsRaw * 100 : null;
        // Logical size — the full data this snapshot represents (the whole DB),
        // not its marginal on-disk cost. Users expect "this backup = my 53 MB
        // DB"; the dedup win is shown once, as the section's savings figure.
        // (kvSize reassembles via the manifest; the marker's 13 bytes are not
        // what a user wants to see for a full backup.) Trimming still sizes by
        // snapshotFootprint in db.cjs, so this display change can't over-trim.
        return { key, size: (kvSize(key) || 0) + pluginSize(key).logicalBytes, timestamp: ts };
      })
      .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
    return c.json({ snapshots: out });
  } catch (err) {
    next(err);
  }
});

dbApp.delete("/snapshots", async (c, next) => {
  if (!checkActiveSession(c))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    const key =
      typeof c.req.query("key") === "string" ? c.req.query("key") : "";
    // Restrict to snapshot prefix — never let this endpoint touch other kv keys.
    const match = key.match(DB_BACKUP_KEY_RE);
    if (!match) {
      return c.json({ error: "Invalid snapshot key" }, 400);
    }
    const snapshotId = match[1]!;
    sqliteDb.transaction(() => {
      kvDel(key);
      pluginStorage.dropSnapshot(snapshotId);
    })();
    return c.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Restore a snapshot atomically server-side: copy snapshot blob → live blob,
// invalidate caches, rebuild chat store. Client-side setDatabase + reload is
// racy because the patch-sync save loop is debounced and the reload can fire
// before the snapshot data lands on disk.
dbApp.post("/snapshots/restore", async (c, next) => {
  if (!checkActiveSession(c))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    const body = await c.req.json<{ key?: unknown }>();
    const key = typeof body?.key === "string" ? body.key : "";
    const match = key.match(DB_BACKUP_KEY_RE);
    if (!match) {
      return c.json({ error: "Invalid snapshot key" }, 400);
    }
    const blob = kvGet(key);
    if (!blob) {
      return c.json({ error: "Snapshot not found" }, 404);
    }
    let snapshotMissing = false;
    await queueStorageOperation(async () => {
      setRestoringSnapshotKey(key);
      try {
        // Drain any pending debounced persist first — same pattern as
        // /api/db/optimize. Without this, an in-flight save could land
        // after kvCopyValue and overwrite the restored snapshot.
        await flushPendingDb();
      } finally {
        setRestoringSnapshotKey(null);
      }
      // A delete may have run while this waited in the queue. Copying a
      // missing snapshot is a silent no-op that would still wipe the
      // live plugin storage below, so stop here instead.
      if (kvSize(key) === null) {
        snapshotMissing = true;
        return;
      }
      const snapshotId = match[1]!;
      sqliteDb.transaction(() => {
        kvCopyValue(key, DB_BLOB_KEY);
        pluginStorage.restoreFrom(snapshotId);
      })();
      // The flush above may have left one snapshot over the limits
      // while the restored one was protected.
      trimSnapshotsToLimits();
      invalidateDbCache();
      // Snapshot may pre-date the remote-block migration. Clear the marker
      // so migrateRemoteBlocksIfNeeded re-evaluates against the restored
      // bytes instead of skipping based on the prior post-migration state.
      kvDel(REMOTE_MIGRATION_MARKER_KEY);
      // Pre-warm chat store from the just-restored blob so subsequent
      // /api/read fetches and patch-sync baselines see the new data.
      // Use decodeDatabaseWithPersistentChatIds so it runs the migration
      // (now unmarked) and refreshes stale raw if the snapshot was a
      // REMOTE-block format.
      try {
        const raw = kvGet(DB_BLOB_KEY);
        if (raw) {
          const dbObj = await decodeDatabaseWithPersistentChatIds(raw, {
            createBackup: false,
          });
          await initChatStoreFromDisk(dbObj);
          // Migration may have rewritten database.bin — etag must
          // reflect the post-migration bytes the next /api/read sends.
          const finalRaw = kvGet(DB_BLOB_KEY);
          if (finalRaw) setDbetag(computeBufferEtag(Buffer.from(finalRaw)));
        }
      } catch (e) {
        console.warn(
          "[Snapshot restore] post-restore decode failed:",
          e?.message || e,
        );
      }
    });
    if (snapshotMissing) {
      return c.json({ error: "Snapshot not found" }, 404);
    }
    return c.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

dbApp.post("/wal-checkpoint", async (c, next) => {
  if (!checkActiveSession(c, { changesData: false }))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    const saveDir = path.join(process.cwd(), "save");
    const walFilePath = path.join(saveDir, "risuai.db-wal");
    const preWalSize = statSafe(walFilePath)?.size ?? 0;

    const result = await queueStorageOperation(async () => {
      await flushPendingDb();
      const t0 = Date.now();
      checkpointWal("TRUNCATE");
      const elapsed = Date.now() - t0;
      const postWalSize = statSafe(walFilePath)?.size ?? 0;
      return {
        ok: true,
        elapsedMs: elapsed,
        preWalSize,
        postWalSize,
        reclaimed: Math.max(0, preWalSize - postWalSize),
      };
    });
    return c.json(result);
  } catch (err) {
    throw err;
  }
});
