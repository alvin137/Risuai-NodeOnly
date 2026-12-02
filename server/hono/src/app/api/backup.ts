import { Hono } from "hono";
import {
  createBackupAndRotate,
  setPreImportSnapshotKey,
  COLD_STORAGE_FLAT_NAME_RE,
  decodeDatabaseWithPersistentChatIds,
  decodeDataUri,
  encodeColdStorageCanonicalBuffer,
  ensureInlayDir,
  flushPendingDb,
  getInlaySidecarPath,
  initChatStoreFromDisk,
  invalidateDbCache,
  dbCache,
  DB_HEX_KEY,
  isInvalidBackupPathSegment,
  isSafeInlayId,
  listInlayFiles,
  normalizeColdStorageStorageKey,
  normalizeInlayExt,
  parseColdStorageJsonBuffer,
  readColdStorageJsonEntry,
  REMOTE_MIGRATION_MARKER_KEY,
  toColdStorageBackupName,
} from "../../utils/asset.util";
import {
  checkpointWal,
  clearEntities,
  kvDel,
  kvDelPrefix,
  kvGet,
  kvGetUpdatedAt,
  kvList,
  kvListWithSizes,
  kvSet,
  kvSize,
  db as sqliteDb,
} from "../../utils/db";
import path from "node:path";
import fs from "node:fs/promises";
import { stream, streamText } from "hono/streaming";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import {
  decodeRisuSave,
  encodeRisuSaveLegacy,
  inlayDir,
  inlayMigrationMarker,
  savePath,
} from "../../utils/util";
import {
  BACKUP_IMPORT_MAX_BYTES,
  isImportInProgress,
  setImportProgress,
} from "./migrate";
import { checkActiveSession, countSessionWriteUntilBodyEnd } from "../session";
import { pluginStorage } from "../../utils/plugin-storage-store.js";
import { watchUploadStall } from "../../utils/upload-stall.js";
import {
  ARCHIVE_META_PREFIX,
  ARCHIVE_PREFIX,
  archivedStubsOf,
  inlineArchivedCharacters,
} from "../../utils/archive.js";

export const backupApp = new Hono();

async function buildFullExportDbValue() {
  const raw = kvGet("database/database.bin");
  if (!raw) return null;
  const hasPluginRows = pluginStorage.list().length > 0;
  // Stubs count too: a database that still points at rows which are gone
  // must fail the export below instead of shipping the raw stub list
  // (which importers would silently drop).
  const hasArchive = kvList(ARCHIVE_META_PREFIX).length > 0 || kvList(ARCHIVE_PREFIX).length > 0
    || (dbCache[DB_HEX_KEY] ? archivedStubsOf(dbCache[DB_HEX_KEY]).length > 0 : false);
  if (!hasPluginRows && !hasArchive) return Buffer.from(raw);
  const database: any = await decodeRisuSave(raw);
  if (hasPluginRows) {
    const merged = pluginStorage.readAll();
    const inline = database.pluginCustomStorage;
    if (inline && typeof inline === "object") {
      for (const key of Object.keys(inline)) Object.defineProperty(merged, key, {
        value: Object.getOwnPropertyDescriptor(inline, key)!.value,
        enumerable: true, writable: true, configurable: true,
      });
    }
    database.pluginCustomStorage = merged;
  }
  // Deactivated characters travel inline: a .bin must be a complete legacy
  // database for upstream RisuAI and older PocketRisu builds, which know
  // nothing about the archive. Throws when a payload is missing rather than
  // shipping a backup that would import as a lost character.
  await inlineArchivedCharacters(database);
  return Buffer.from(encodeRisuSaveLegacy(database));
}

async function estimateServerBackupSize() {
  let total = (await buildFullExportDbValue())?.length || 0;
  for (const prefix of ["assets/", "coldstorage/", "inlay_meta/"]) {
    total += kvListWithSizes(prefix).reduce((sum, entry) => sum + entry.size, 0);
  }
  for (const entry of await listInlayFiles()) {
    try { total += (await fs.stat(entry.filePath)).size; } catch {}
    try { total += (await fs.stat(getInlaySidecarPath(entry.id))).size; } catch {}
  }
  // Deactivated characters are inlined into database.risudat on export.
  // Counting every archive row (orphans included) over-estimates, which is
  // the safe direction for a free-space preflight.
  for (const key of kvList(ARCHIVE_PREFIX)) total += kvSize(key) || 0;
  return total;
}

const BACKUP_ENTRY_NAME_MAX_BYTES = 1024;
// Minimum free disk space headroom multiplier: require 2× the backup size to be free
export const BACKUP_DISK_HEADROOM = 2;

// Heartbeat interval for NDJSON import progress stream. 5 s by default —
// shorter than every common reverse-proxy response timeout (nginx 60 s, Cloudflare
// 100 s). Operators behind more aggressive proxies can tighten this. Clamped to
// 100 ms so a misconfiguration can't spam the socket.
const BACKUP_NDJSON_HEARTBEAT_MS = Math.max(
  100,
  Number(process.env.BACKUP_NDJSON_HEARTBEAT_MS ?? "5000") || 5000,
);

// Server-side backup directory (outside save/ to avoid bloating updater copies).
// Configurable at runtime via the kv key `config/server-backup-path`. When the
// user changes the path the old directory is left in place (existing backups
// stay where they were); only future backups land at the new path.
export const DEFAULT_BACKUPS_DIR = path.join(process.cwd(), "backups");
export const BACKUP_PATH_CONFIG_KEY = "config/server-backup-path";
const MANAGED_BACKUP_PATH_ROOTS = new Set([
  "server",
  "dist",
  "scripts",
  "bin",
  "node_modules",
  ".update-tmp",
]);
// Plaintext marker the updater reads to preserve a custom in-tree backup dir
// during in-place updates. KV lives inside the SQLite DB so the updater (which
// runs without npm deps) can't read it; this marker bridges that gap.
const BACKUP_PATH_MARKER = path.join(savePath, "__backup_path");

function readBackupsDirConfig() {
  try {
    const raw = kvGet(BACKUP_PATH_CONFIG_KEY);
    if (!raw) return DEFAULT_BACKUPS_DIR;
    const text = Buffer.from(raw).toString("utf-8").trim();
    return text || DEFAULT_BACKUPS_DIR;
  } catch {
    return DEFAULT_BACKUPS_DIR;
  }
}

function writeBackupPathMarker(absPath) {
  try {
    require("fs").writeFileSync(BACKUP_PATH_MARKER, absPath, "utf-8");
  } catch {
    // Best-effort; marker absence only means the updater falls back to the
    // hard-coded `backups` keep — same as before this feature existed.
  }
}

function isManagedBackupPath(absPath) {
  const rel = path.relative(process.cwd(), absPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  if (!rel) return true;
  return MANAGED_BACKUP_PATH_ROOTS.has(rel.split(path.sep)[0]);
}

export let backupsDir = readBackupsDirConfig();

if (!existsSync(backupsDir)) {
  try {
    mkdirSync(backupsDir, { recursive: true });
  } catch {
    backupsDir = DEFAULT_BACKUPS_DIR;
    mkdirSync(backupsDir, { recursive: true });
  }
}
writeBackupPathMarker(backupsDir);
export const BACKUP_FILENAME_REGEX = /^risu-backup-\d+\.bin$/;

export function listColdStorageBackupEntries() {
  const canonicalKeys = Array.from(
    new Set(
      kvList("coldstorage/").map((key) => normalizeColdStorageStorageKey(key)),
    ),
  ).sort((a, b) => a.localeCompare(b));

  return canonicalKeys.map((storageKey) => {
    const entry = readColdStorageJsonEntry(storageKey, {
      migrateLegacy: true,
      allowPlainJsonFallback: true,
    });
    if (!entry) {
      throw new Error(
        `[ColdStorage] missing cold storage entry while exporting: ${storageKey}`,
      );
    }
    const plainJson = Buffer.from(JSON.stringify(entry.coldData), "utf-8");
    return {
      kind: "buffer",
      buffer: plainJson,
      backupName: toColdStorageBackupName(storageKey),
      sortKey: toColdStorageBackupName(storageKey),
      size: plainJson.length,
    };
  });
}

function parseInlayBackupName(name: string) {
  if (!name.startsWith("inlay/")) return null;
  const suffix = name.slice("inlay/".length);
  if (!suffix || suffix.includes("/")) return null;
  const dotIdx = suffix.lastIndexOf(".");
  if (dotIdx <= 0) {
    return { id: suffix, ext: null };
  }
  return {
    id: suffix.slice(0, dotIdx),
    ext: suffix.slice(dotIdx + 1),
  };
}

function parseInlaySidecarBackupName(name: string) {
  if (!name.startsWith("inlay_sidecar/")) return null;
  const id = name.slice("inlay_sidecar/".length);
  if (!isSafeInlayId(id)) return null;
  return { id };
}

function encodeBackupEntry(name: string, data: any) {
  const encodedName = Buffer.from(name, "utf-8");
  const nameLength = Buffer.allocUnsafe(4);
  nameLength.writeUInt32LE(encodedName.length, 0);
  const dataLength = Buffer.allocUnsafe(4);
  dataLength.writeUInt32LE(data.length, 0);
  return Buffer.concat([nameLength, encodedName, dataLength, data]);
}

export async function checkDiskSpace(requiredBytes: number) {
  try {
    const saveDir = path.join(process.cwd(), "save");
    const stats = await fs.statfs(saveDir);
    const availableBytes = stats.bavail * stats.bsize;
    return { ok: availableBytes >= requiredBytes, available: availableBytes };
  } catch {
    // statfs unavailable on this platform — skip check
    return { ok: true, available: -1 };
  }
}

function resolveBackupStorageKey(name: string) {
  if (Buffer.byteLength(name, "utf-8") > BACKUP_ENTRY_NAME_MAX_BYTES) {
    throw new Error(`Backup entry name too long: ${name.slice(0, 64)}`);
  }

  if (name === "database.risudat") {
    return "database/database.bin";
  }

  if (name.startsWith("inlay_thumb/") || name.startsWith("inlay_meta/")) {
    if (isInvalidBackupPathSegment(name)) {
      throw new Error(`Invalid backup entry name: ${name}`);
    }
    return name;
  }

  if (name.startsWith("inlay/")) {
    const parsed = parseInlayBackupName(name);
    if (!parsed || !isSafeInlayId(parsed.id)) {
      throw new Error(`Invalid inlay backup entry name: ${name}`);
    }
    return name;
  }

  if (name.startsWith("inlay_sidecar/")) {
    const parsed = parseInlaySidecarBackupName(name);
    if (!parsed) {
      throw new Error(`Invalid inlay sidecar backup entry name: ${name}`);
    }
    return name;
  }

  // Upstream backups transport cold storage as coldstorage/<uuid>.json or
  // the flat coldstorage_<uuid>.json form introduced by upstream #1484.
  // Normalize back to the runtime KV key: coldstorage/<uuid>.
  if (name.startsWith("coldstorage/") || COLD_STORAGE_FLAT_NAME_RE.test(name)) {
    return normalizeColdStorageStorageKey(name);
  }

  if (isInvalidBackupPathSegment(name) || name !== path.basename(name)) {
    throw new Error(`Invalid asset backup entry name: ${name}`);
  }

  return `assets/${name}`;
}

function parseBackupChunk(buffer, onEntry) {
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const nameLength = buffer.readUInt32LE(offset);
    if (offset + 4 + nameLength > buffer.length) {
      break;
    }
    const nameStart = offset + 4;
    const nameEnd = nameStart + nameLength;
    const name = buffer.subarray(nameStart, nameEnd).toString("utf-8");
    if (nameEnd + 4 > buffer.length) {
      break;
    }
    const dataLength = buffer.readUInt32LE(nameEnd);
    const dataStart = nameEnd + 4;
    const dataEnd = dataStart + dataLength;
    if (dataEnd > buffer.length) {
      break;
    }
    onEntry(name, buffer.subarray(dataStart, dataEnd));
    offset = dataEnd;
  }
  return buffer.subarray(offset);
}

// ─── Backup import guards ───────────────────────────────────────────────────

function backupImportError(message: string, code: string) {
  const error: Error & { code?: string } = new Error(message);
  error.code = code;
  return error;
}

// Upstream RisuAI (web build, account sync) has encrypted database.risudat in
// its local backups since v2026.6.102 (kwaroran/RisuAI d0548267). The key is
// fetched from sv.risuai.xyz per backup and is not obtainable from here.
const BACKUP_ENCRYPTED_MESSAGE =
  'This backup was exported from the RisuAI web version (risuai.xyz), so its database is encrypted and can only be opened on risuai.xyz. ' +
  'Turn on "Save Data in Account" in RisuAI, then use "Import from RisuAI account" in Data Migration. Your existing database was not replaced.';

// decodeRisuSave has lenient fallbacks that can turn random bytes into a
// msgpack primitive instead of throwing, so the result must also be an object.
async function assertBackupDatabaseDecodable(raw: Uint8Array) {
  let decoded;
  try {
    decoded = await decodeRisuSave(raw);
  } catch (error) {
    throw backupImportError(
      `Backup database could not be decoded (${(error as Error)?.message || error}). The file may be corrupted or encrypted. Your existing database was not replaced.`,
      "BACKUP_DATABASE_UNREADABLE",
    );
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw backupImportError(
      "Backup database is not a RisuAI database. The file may be corrupted or encrypted. Your existing database was not replaced.",
      "BACKUP_DATABASE_UNREADABLE",
    );
  }
}

// ─── Shared backup import logic ─────────────────────────────────────────────
// Accepts any async iterable of Buffer chunks (HTTP request body, file stream, etc.)
export async function importBackupFromSource(
  dataSource: any,
  options: any = {},
) {
  try {
    return await importBackupFromSourceUnguarded(dataSource, options);
  } finally {
    setPreImportSnapshotKey(null);
  }
}

async function importBackupFromSourceUnguarded(
  dataSource: any,
  { maxBytes = 0, totalBytes = 0, onProgress = null }: any = {},
) {
  const BATCH_SIZE = 5000;
  // Defer Buffer.concat until enough bytes for the next entry are buffered.
  // Concatenating on every chunk arrival is O(n²) when a single entry (e.g.
  // database.risudat) far exceeds chunk size.
  let pendingChunks = [];
  let pendingTotal = 0;
  let nextEntryThreshold = 8;
  // database.risudat is held back and written only after the whole stream
  // was read and the payload proved decodable (see below the loop).
  let pendingDatabase: Buffer | null = null;
  // Set when the upstream encryption marker is seen. The upload is then
  // only drained: replying while the client is still sending makes the
  // browser report a connection reset instead of delivering the error
  // event, so the rejection waits for the stream end.
  let encryptedMarker = false;
  let assetsRestored = 0;
  let bytesReceived = 0;
  let batchCount = 0;
  const seenEntryNames = new Set();
  const importedInlayIds = new Set();
  const importedSidecarIds = new Set();
  const explicitSidecarMap = new Map();
  const legacyInlayInfoMap = new Map();
  // Rows a backup replaces wholesale. They are deleted in the final
  // transaction, and only those the backup did not bring: entries are
  // committed in BATCH_SIZE batches, so a delete in the first batch survived
  // a rejection later in the stream (duplicate entry, the encryption marker
  // upstream writes after every asset, a truncated upload, an undecodable
  // database) and left the old database without its images and cold items.
  // Rows the import creates are removed again when it fails (createdKeys).
  // Incoming rows overwrite same-named old rows on the way in and stay;
  // asset names are content hashes and cold ids are UUIDs, so those carry
  // the same data.
  const REPLACED_PREFIXES = ["assets/", "inlay/", "inlay_thumb/", "inlay_meta/", "inlay_info/", "coldstorage/", "drafts/", "remotes/"];
  const importedKeys = new Set<string>();
  const createdKeys = new Set<string>();

  const stagingDir = path.join(savePath, "inlays_import_staging");
  const backupInlayDir = path.join(savePath, "inlays_import_backup");
  await fs.rm(stagingDir, { recursive: true, force: true });
  await fs.rm(backupInlayDir, { recursive: true, force: true });
  await fs.mkdir(stagingDir, { recursive: true });

  // Entry ids become file names here. Ids are validated before use, and
  // this check keeps a crafted name from writing outside the staging dir
  // even if a parser misses one (e.g. "\" separators on Windows).
  const resolvedStagingDir = path.resolve(stagingDir) + path.sep;
  function assertInsideStagingDir(filePath: string) {
    if (!path.resolve(filePath).startsWith(resolvedStagingDir)) {
      throw new Error(`Path escapes inlay import staging directory: ${filePath}`);
    }
    return filePath;
  }
  function stagingInlayFilePath(id, ext) {
    return assertInsideStagingDir(path.join(stagingDir, `${id}.${normalizeInlayExt(ext)}`));
  }
  function stagingSidecarPath(id) {
    return assertInsideStagingDir(path.join(stagingDir, `${id}.meta.json`));
  }
  function writeStagingInlayFileSync(id, ext, buffer, info) {
    const normalizedExt = normalizeInlayExt(ext);
    writeFileSync(stagingInlayFilePath(id, normalizedExt), Buffer.from(buffer));
    const sidecar = {
      ext: normalizedExt,
      name: typeof info?.name === "string" ? info.name : id,
      type: typeof info?.type === "string" ? info.type : "image",
      height: typeof info?.height === "number" ? info.height : undefined,
      width: typeof info?.width === "number" ? info.width : undefined,
    };
    writeFileSync(stagingSidecarPath(id), JSON.stringify(sidecar));
  }
  function writeStagingSidecarSync(id, info) {
    const sidecar = {
      ext: normalizeInlayExt(info?.ext),
      name: typeof info?.name === "string" ? info.name : id,
      type: typeof info?.type === "string" ? info.type : "image",
      height: typeof info?.height === "number" ? info.height : undefined,
      width: typeof info?.width === "number" ? info.width : undefined,
    };
    writeFileSync(stagingSidecarPath(id), JSON.stringify(sidecar));
  }

  await flushPendingDb();
  // Always snapshot the live database right before it is replaced. The
  // default cooldown could skip this when an autosave snapshot landed
  // within the last few minutes, leaving no pre-import copy to restore.
  setPreImportSnapshotKey(createBackupAndRotate({ force: true }) ?? null);

  sqliteDb.exec("PRAGMA synchronous = OFF");

  sqliteDb.exec("BEGIN");

  try {
    for await (const chunk of dataSource) {
      bytesReceived += chunk.length;
      if (maxBytes > 0 && bytesReceived > maxBytes) {
        throw new Error(`Backup exceeds max allowed size (${maxBytes} bytes)`);
      }
      if (onProgress) onProgress(bytesReceived, totalBytes);

      pendingChunks.push(Buffer.from(chunk));
      pendingTotal += chunk.length;
      if (pendingTotal < nextEntryThreshold) continue;

      const buffer =
        pendingChunks.length === 1
          ? pendingChunks[0]
          : Buffer.concat(pendingChunks, pendingTotal);
      pendingChunks = [];
      pendingTotal = 0;

      const remaining = parseBackupChunk(buffer, (name, data) => {
        if (encryptedMarker) return;
        if (seenEntryNames.has(name)) {
          throw new Error(`Duplicate backup entry: ${name}`);
        }
        seenEntryNames.add(name);

        const inlayRaw = parseInlayBackupName(name);
        const inlaySidecar = parseInlaySidecarBackupName(name);

        if (inlayRaw) {
          // parseInlayBackupName only rejects "/"; an id with "\"
          // or ".." would escape the staging dir on Windows.
          if (!isSafeInlayId(inlayRaw.id)) {
            throw new Error(`Invalid inlay backup entry name: ${name}`);
          }
          importedInlayIds.add(inlayRaw.id);
          if (inlayRaw.ext) {
            writeStagingInlayFileSync(
              inlayRaw.id,
              inlayRaw.ext,
              data,
              legacyInlayInfoMap.get(inlayRaw.id) || {
                ext: inlayRaw.ext,
                name: inlayRaw.id,
                type: "image",
              },
            );
          } else if (data.length > 0 && data[0] === 0x7b) {
            const parsed = JSON.parse(data.toString("utf-8"));
            const type =
              typeof parsed?.type === "string" ? parsed.type : "image";
            const ext = normalizeInlayExt(parsed?.ext);
            const buffer =
              type === "signature"
                ? Buffer.from(
                    typeof parsed?.data === "string" ? parsed.data : "",
                    "utf-8",
                  )
                : decodeDataUri(parsed?.data).buffer;
            writeStagingInlayFileSync(
              inlayRaw.id,
              ext,
              buffer,
              legacyInlayInfoMap.get(inlayRaw.id) || {
                ext,
                name:
                  typeof parsed?.name === "string" ? parsed.name : inlayRaw.id,
                type,
                height:
                  typeof parsed?.height === "number"
                    ? parsed.height
                    : undefined,
                width:
                  typeof parsed?.width === "number" ? parsed.width : undefined,
              },
            );
          } else {
            writeStagingInlayFileSync(
              inlayRaw.id,
              "bin",
              data,
              legacyInlayInfoMap.get(inlayRaw.id) || {
                ext: "bin",
                name: inlayRaw.id,
                type: "image",
              },
            );
          }
          if (explicitSidecarMap.has(inlayRaw.id)) {
            writeStagingSidecarSync(
              inlayRaw.id,
              explicitSidecarMap.get(inlayRaw.id),
            );
          } else if (!importedSidecarIds.has(inlayRaw.id)) {
            const legacyInfo = legacyInlayInfoMap.get(inlayRaw.id);
            if (legacyInfo) {
              writeStagingSidecarSync(inlayRaw.id, legacyInfo);
            }
          }
          assetsRestored += 1;
        } else if (inlaySidecar) {
          const parsed = JSON.parse(data.toString("utf-8"));
          explicitSidecarMap.set(inlaySidecar.id, parsed);
          writeStagingSidecarSync(inlaySidecar.id, parsed);
          importedSidecarIds.add(inlaySidecar.id);
        } else if (name.startsWith("inlay_info/")) {
          const id = name.slice("inlay_info/".length);
          if (!isSafeInlayId(id)) {
            throw new Error(`Invalid legacy inlay info entry name: ${name}`);
          }
          const parsed = JSON.parse(data.toString("utf-8"));
          legacyInlayInfoMap.set(id, {
            ext: normalizeInlayExt(parsed?.ext),
            name: typeof parsed?.name === "string" ? parsed.name : id,
            type: typeof parsed?.type === "string" ? parsed.type : "image",
            height:
              typeof parsed?.height === "number" ? parsed.height : undefined,
            width: typeof parsed?.width === "number" ? parsed.width : undefined,
          });
          if (importedInlayIds.has(id) && !importedSidecarIds.has(id)) {
            writeStagingSidecarSync(id, legacyInlayInfoMap.get(id));
          }
        } else if (name.startsWith("inlay_thumb/")) {
          // Skip deprecated thumbnail entries from legacy backups
        } else if (name === "encryption.risudat") {
          // Upstream RisuAI (web build, account sync) writes this
          // marker when database.risudat is AES-GCM encrypted with
          // a key only sv.risuai.xyz hands out. We cannot read it,
          // and storing the ciphertext bricked the instance on the
          // next boot, so nothing after this marker is stored and
          // the import is rejected once the upload has been read.
          let meta: any = null;
          try { meta = JSON.parse(data.toString("utf-8")); } catch (_) {}
          if (meta?.type === "account") {
            encryptedMarker = true;
          }
          // Unknown marker shape: upstream ignores it and loads the
          // database as-is, so do the same — the decode check
          // below the loop still guards against garbage.
        } else {
          const storageKey = resolveBackupStorageKey(name);
          if (storageKey === "database/database.bin") {
            pendingDatabase = data;
          } else {
            const storageValue = storageKey.startsWith("coldstorage/")
              ? encodeColdStorageCanonicalBuffer(
                  parseColdStorageJsonBuffer(data, name, { allowPlainJson: true })
                    .coldData,
                )
              : data;
            if (kvGetUpdatedAt(storageKey) === null) createdKeys.add(storageKey);
            kvSet(storageKey, storageValue);
            importedKeys.add(storageKey);
            assetsRestored += 1;
          }
        }

        batchCount++;
        if (batchCount >= BATCH_SIZE) {
          sqliteDb.exec("COMMIT");
          sqliteDb.exec("BEGIN");
          batchCount = 0;
        }
      });

      if (remaining.length === 0) {
        nextEntryThreshold = 8;
      } else {
        pendingChunks.push(remaining);
        pendingTotal = remaining.length;
        if (remaining.length < 4) {
          nextEntryThreshold = 8;
        } else {
          const nameLen = remaining.readUInt32LE(0);
          const headerEnd = 4 + nameLen + 4;
          if (remaining.length < headerEnd) {
            nextEntryThreshold = headerEnd;
          } else {
            const dataLen = remaining.readUInt32LE(4 + nameLen);
            nextEntryThreshold = headerEnd + dataLen;
          }
        }
      }
    }

    if (encryptedMarker) {
      throw backupImportError(BACKUP_ENCRYPTED_MESSAGE, "BACKUP_ENCRYPTED");
    }
    if (pendingTotal > 0) {
      throw new Error("Backup stream ended with incomplete entry");
    }
    if (!pendingDatabase) {
      throw new Error("Backup does not contain database.risudat");
    }
    // Prove the database decodes before it replaces the live blob. Up to
    // v1.11.2 the bytes were committed first and decoded only afterwards,
    // so an unreadable payload (encrypted upstream backup, corrupt file)
    // left /api/read failing with 500 on every boot — infinite loading
    // with no way back from the UI.
    await assertBackupDatabaseDecodable(pendingDatabase);
    kvSet("database/database.bin", pendingDatabase);
    for (const [id, info] of legacyInlayInfoMap.entries()) {
      if (importedInlayIds.has(id) && !importedSidecarIds.has(id)) {
        writeStagingSidecarSync(id, info);
      }
    }
    // Full backup import replaces plugin storage too. The backup carries it
    // inside database.risudat and the post-import decode splits it back to KV.
    kvDelPrefix(pluginStorage.PREFIX);
    // See REPLACED_PREFIXES. archive/ and archive-meta/ rows are
    // deliberately NOT wiped: the imported database is inlined and
    // references none of them, and the pre-import snapshot may still.
    // They become orphan rows for the dashboard purge. Composer drafts are
    // session/device-local and not carried in the backup, so stale ones
    // go and an old snapshot's chats don't resurrect later drafts. Stale
    // remote payloads go for the same reason as in clearExistingData
    // (save-folder import): .bin backups never carry REMOTE blocks today,
    // but keeping the two import paths consistent avoids a contamination
    // regression if that ever changes.
    for (const prefix of REPLACED_PREFIXES) {
      for (const key of kvList(prefix)) {
        if (!importedKeys.has(key)) kvDel(key);
      }
    }
    // Allow remote-block migration to re-evaluate against the new
    // database.bin — a fresh import is a clear "data changed" signal.
    kvDel(REMOTE_MIGRATION_MARKER_KEY);
    clearEntities();
    sqliteDb.exec("COMMIT");
  } catch (error) {
    try {
      sqliteDb.exec("ROLLBACK");
    } catch (_) {}
    // Earlier batches are committed already: take back the rows they added.
    if (createdKeys.size > 0) {
      try {
        sqliteDb.transaction(() => {
          for (const key of createdKeys) kvDel(key);
        })();
      } catch (cleanupError) {
        console.error(
          `[Backup Import] Could not remove ${createdKeys.size} row(s) of the failed import:`,
          cleanupError,
        );
      }
    }
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    await fs
      .rm(backupInlayDir, { recursive: true, force: true })
      .catch(() => {});
    throw error;
  } finally {
    sqliteDb.exec("PRAGMA synchronous = NORMAL");
  }

  // The new database is committed: drop what describes the old one now. A
  // failure in the inlay swap below throws past the rest of this function,
  // and a store left behind would be flushed back over the import.
  invalidateDbCache();

  await ensureInlayDir();
  try {
    if (existsSync(inlayDir)) {
      await fs.rename(inlayDir, backupInlayDir);
    }
    await fs.rename(stagingDir, inlayDir);
    await fs.writeFile(inlayMigrationMarker, new Date().toISOString(), "utf-8");
    await fs
      .rm(backupInlayDir, { recursive: true, force: true })
      .catch(() => {});
  } catch (swapError) {
    if (existsSync(backupInlayDir)) {
      await fs.rm(inlayDir, { recursive: true, force: true }).catch(() => {});
      await fs.rename(backupInlayDir, inlayDir).catch(() => {});
    }
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw swapError;
  }

  // Trigger cold storage migration now so import result includes failure count.
  const dbRaw = kvGet("database/database.bin");
  let coldStorageFailed = 0;
  let pluginStorageColdFailed = 0;
  if (dbRaw) {
    const migration: any = {};
    const dbObj = await decodeDatabaseWithPersistentChatIds(dbRaw, {
      createBackup: false,
      migrationResult: migration,
    });
    coldStorageFailed = migration.coldStorageFailed || 0;
    pluginStorageColdFailed = migration.pluginStorageColdFailed || 0;
    await initChatStoreFromDisk(dbObj);
  }

  try {
    checkpointWal("TRUNCATE");
  } catch (checkpointError) {
    console.warn(
      "[Backup Import] WAL checkpoint after import failed:",
      checkpointError,
    );
  }

  console.log(
    `[Backup Import] Complete: ${assetsRestored} assets restored, ${(bytesReceived / 1024 / 1024).toFixed(1)}MB processed`,
  );
  if (coldStorageFailed > 0) {
    console.error(
      `[Backup Import] ${coldStorageFailed} cold storage character(s) could not be restored`,
    );
  }
  if (pluginStorageColdFailed > 0) {
    console.error(
      `[Backup Import] ${pluginStorageColdFailed} plugin storage item(s) could not be restored from cold storage`,
    );
  }
  return { assetsRestored, bytesReceived, coldStorageFailed, pluginStorageColdFailed };
}

// ── Server-side backup endpoints ────────────────────────────────────────────

// Save current data as a .bin backup file on the server
backupApp.post("/server/save", async (c) => {
  if (!checkActiveSession(c, { changesData: false }))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    await flushPendingDb();
    const exportDbValue = await buildFullExportDbValue();

    // Pre-flight disk check — bail before streaming if the target dir
    // can't fit the backup. Avoids wasted minutes + half-written tmp files.
    try {
      const estimate = await estimateServerBackupSize();
      const required = Math.ceil(estimate * 1.05); // 5% safety margin
      const sf = await fs.statfs(backupsDir);
      const free = sf.bsize * sf.bavail;
      if (estimate > 0 && free < required) {
        return c.json(
          {
            error: `Insufficient disk space (need ~${(required / 1024 / 1024).toFixed(0)} MB, free ${(free / 1024 / 1024).toFixed(0)} MB)`,
            code: "insufficient_space",
            required,
            free,
          },
          400,
        );
      }
    } catch (e) {
      // Non-fatal: log and proceed. statfs may be unavailable, in which
      // case the streaming fallback path below still fails gracefully.
      console.warn("[Backup] pre-flight disk check failed:", e?.message || e);
    }

    const inlayFiles = await listInlayFiles();
    const inlayEntries = await Promise.all(
      inlayFiles.map(async (entry) => {
        const stat = await fs.stat(entry.filePath);
        return {
          kind: "file",
          sourcePath: entry.filePath,
          backupName: `inlay/${entry.id}.${entry.ext}`,
          size: stat.size,
        };
      }),
    );
    const sidecarEntries = (
      await Promise.all(
        inlayFiles.map(async (entry) => {
          const sidecarPath = getInlaySidecarPath(entry.id);
          try {
            const stat = await fs.stat(sidecarPath);
            return {
              kind: "sidecar",
              sourcePath: sidecarPath,
              backupName: `inlay_sidecar/${entry.id}`,
              size: stat.size,
            };
          } catch {
            return null;
          }
        }),
      )
    ).filter(Boolean);

    const namespacedEntries = [
      ...kvListWithSizes("assets/").map((e) => ({
        kind: "kv",
        key: e.key,
        backupName: path.basename(e.key),
        size: e.size,
      })),
      ...listColdStorageBackupEntries(),
      ...kvListWithSizes("inlay_meta/").map((e) => ({
        kind: "kv",
        key: e.key,
        backupName: e.key,
        size: e.size,
      })),
      ...inlayEntries,
      ...sidecarEntries,
    ];

    const totalEntries = namespacedEntries.length + 1;
    const totalBytes = namespacedEntries.reduce((sum, e) => sum + e.size, 0) + (exportDbValue?.length || 0);

    const filename = `risu-backup-${Date.now()}.bin`;
    const finalPath = path.join(backupsDir, filename);
    const tmpPath = finalPath + ".tmp";

    c.header("content-type", "application/x-ndjson");

    return stream(c, async (s) => {
      const { createWriteStream: createFsWriteStream } = require("fs");
      const writeStream = createFsWriteStream(tmpPath);

      let closed = false;
      let writeComplete = false;

      s.onAbort(() => {
        closed = true;
        writeStream.destroy(new Error("Client aborted the request"));
      });

      try {
        await new Promise<void>((resolve, reject) => {
          writeStream.on("error", reject);
          (async () => {
            let written = 0;
            let bytesWritten = 0;
            for (const entry of namespacedEntries) {
              if (closed) break;
              const value =
                entry.kind === "kv"
                  ? kvGet(entry.key)
                  : entry.kind === "buffer"
                    ? entry.buffer
                    : await fs.readFile(entry.sourcePath);
              if (value) {
                const ok = writeStream.write(
                  encodeBackupEntry(entry.backupName, value),
                );
                if (!ok) await new Promise((r) => writeStream.once("drain", r));
                bytesWritten += value.length;
              }
              written++;
              if (written % 50 === 0 || written === namespacedEntries.length) {
                await s.write(
                  JSON.stringify({
                    type: "progress",
                    current: written,
                    total: totalEntries,
                    bytes: bytesWritten,
                    totalBytes,
                  }) + "\n",
                );
              }
            }
            if (closed)
              throw new Error("Client disconnected during backup save");
            const dbValue = exportDbValue;
            if (dbValue) {
              const ok = writeStream.write(
                encodeBackupEntry("database.risudat", dbValue),
              );
              if (!ok) await new Promise((r) => writeStream.once("drain", r));
              bytesWritten += dbValue.length;
            }
            await s.write(
              JSON.stringify({
                type: "progress",
                current: totalEntries,
                total: totalEntries,
                bytes: bytesWritten,
                totalBytes,
              }) + "\n",
            );
            writeStream.end(resolve);
          })().catch(reject);
        });

        await fs.rename(tmpPath, finalPath);
        writeComplete = true;

        const stat = await fs.stat(finalPath);
        console.log(
          `[Server Backup] Saved: ${filename} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`,
        );
        await s.write(
          JSON.stringify({
            type: "done",
            ok: true,
            filename,
            size: stat.size,
          }) + "\n",
        );
      } catch (innerError) {
        if (!writeComplete) {
          await fs.unlink(tmpPath).catch(() => {});
        }
        await s.write(
          JSON.stringify({
            type: "error",
            message: (innerError as Error).message,
          }) + "\n",
        );
      }
    });
  } catch (error) {
    return c.json({ error: (error as Error).message }, 500);
  }
});

// List backup files on the server
backupApp.get("/server/list", async (c) => {
  let entries;
  try {
    entries = await fs.readdir(backupsDir, { withFileTypes: true });
  } catch {
    return c.json({ backups: [] });
  }
  const backups = [];
  for (const entry of entries) {
    if (!entry.isFile() || !BACKUP_FILENAME_REGEX.test(entry.name)) continue;
    const stat = await fs.stat(path.join(backupsDir, entry.name));
    const tsMatch = entry.name.match(/^risu-backup-(\d+)\.bin$/);
    backups.push({
      filename: entry.name,
      size: stat.size,
      createdAt: tsMatch ? Number(tsMatch[1]) : stat.mtimeMs,
    });
  }
  backups.sort((a, b) => b.createdAt - a.createdAt);
  return c.json({ backups });
});

backupApp.post("/server/restore", async (c) => {
  if (!checkActiveSession(c, { replacesData: true }))
    return c.json({ error: "Session deactivated" }, 423);

  if (isImportInProgress()) {
    return c.json({ error: "Another import is already in progress" }, 409);
  }
  setImportProgress(true);

  try {
    const body = await c.req.json();
    const filename = body?.filename;
    if (!filename || !BACKUP_FILENAME_REGEX.test(filename)) {
      return c.json({ error: "Invalid backup filename" }, 400);
    }

    const filePath = path.join(backupsDir, filename);
    let fileStat;
    try {
      fileStat = await fs.stat(filePath);
    } catch {
      return c.json({ error: "Backup file not found" }, 404);
    }

    const disk = await checkDiskSpace(fileStat.size * BACKUP_DISK_HEADROOM);
    if (!disk.ok) {
      return c.json(
        {
          error: "Insufficient disk space",
          available: disk.available,
          required: fileStat.size * BACKUP_DISK_HEADROOM,
        },
        507,
      );
    }

    c.header("content-type", "application/x-ndjson");

    countSessionWriteUntilBodyEnd(c);
    return stream(c, async (s) => {
      try {
        let lastProgressWrite = 0;
        const fileStream = Bun.file(filePath).stream();
        const result = await importBackupFromSource(fileStream, {
          totalBytes: fileStat.size,
          onProgress: (received: number, total: number) => {
            const now = Date.now();
            if (now - lastProgressWrite < 200) return;
            lastProgressWrite = now;
            s.write(
              JSON.stringify({
                type: "progress",
                bytes: received,
                totalBytes: total,
              }) + "\n",
            );
          },
        });
        await s.write(
          JSON.stringify({
            type: "done",
            ok: true,
            assetsRestored: result.assetsRestored,
            coldStorageFailed: result.coldStorageFailed,
            pluginStorageColdFailed: result.pluginStorageColdFailed,
          }) + "\n",
        );
      } catch (error) {
        await s.write(
          JSON.stringify({ type: "error", message: (error as Error).message, code: (error as any)?.code }) +
            "\n",
        );
      } finally {
        setImportProgress(false);
      }
    });
  } catch (error) {
    setImportProgress(false);
    return c.json({ error: (error as Error).message }, 500);
  }
});

// Delete a server backup file
backupApp.delete("/server/:filename", async (c, next) => {
  if (!checkActiveSession(c))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    const filename = c.req.param("filename");
    if (!BACKUP_FILENAME_REGEX.test(filename)) {
      return c.json({ error: "Invalid backup filename" }, 400);
    }
    const filePath = path.join(backupsDir, filename);
    try {
      await fs.unlink(filePath);
    } catch (err) {
      if (err.code === "ENOENT") {
        return c.json({ error: "Backup file not found" }, 404);
      }
      throw err;
    }
    return c.json({ ok: true });
  } catch (error) {
    throw error;
  }
});

// Download a server backup file
backupApp.get("/server/download/:filename", async (c, next) => {
  try {
    const filename = c.req.param("filename");
    if (!BACKUP_FILENAME_REGEX.test(filename)) {
      return c.json({ error: "Invalid backup filename" }, 400);
    }
    const filePath = path.join(backupsDir, filename);
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      return c.json({ error: "Backup file not found" }, 404);
    }
    return new Response(Bun.file(filePath), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${filename}"`,
        "content-length": stat.size.toString(),
      },
    });
  } catch (error) {
    throw error;
  }
});

// ── Settings-only export ────────────────────────────────────────────────────

function stripToSettingsOnly(dbObj: any) {
  return { ...dbObj, characters: [], characterOrder: [], nodeOnlyArchivedCharacters: [] };
}

function statsBasename(value: unknown): string {
  if (!value) return "";
  return String(value).replace(/\\/g, "/").split("/").pop() ?? "";
}

function buildSettingsAssetSet(
  dbObj: any,
  { includeModuleAssets = true } = {},
) {
  const result = new Set<string>();
  const add = (value: unknown) => {
    const name = statsBasename(value);
    if (name) result.add(name);
  };

  add(dbObj?.customBackground);
  add(dbObj?.userIcon);
  add(dbObj?.messageSound);
  add(dbObj?.translateSound);
  if (Array.isArray(dbObj?.customSounds))
    for (const sound of dbObj.customSounds) add(sound?.path);
  add(dbObj?.NAIImgConfig?.character_image);
  add(dbObj?.NAIImgConfig?.image);
  add(dbObj?.wavespeedImage?.reference_image);

  if (Array.isArray(dbObj?.modules)) {
    for (const module of dbObj.modules) {
      if (includeModuleAssets && Array.isArray(module?.assets)) {
        for (const asset of module.assets) add(asset?.[1]);
      }
      add(module?.icon);
    }
  }
  if (Array.isArray(dbObj?.personas)) {
    for (const persona of dbObj.personas) {
      add(persona?.icon);
      const embedded = persona?.embeddedModule;
      if (includeModuleAssets && Array.isArray(embedded?.assets)) {
        for (const asset of embedded.assets) add(asset?.[1]);
      }
      add(embedded?.icon);
    }
  }
  return result;
}

async function buildSettingsOnlyPlan({ includeModuleAssets = true } = {}) {
  const raw = kvGet("database/database.bin");
  if (!raw) return null;
  const trimmed = stripToSettingsOnly(await decodeRisuSave(raw));
  const dbValue = Buffer.from(encodeRisuSaveLegacy(trimmed, true));
  const withModules = buildSettingsAssetSet(trimmed);
  const withoutModules = buildSettingsAssetSet(trimmed, {
    includeModuleAssets: false,
  });
  const keepNames = includeModuleAssets ? withModules : withoutModules;

  let baseCount = 0;
  let baseBytes = 0;
  let moduleCount = 0;
  let moduleBytes = 0;
  for (const entry of kvListWithSizes("assets/")) {
    const name = path.basename(entry.key);
    if (withoutModules.has(name)) {
      baseCount++;
      baseBytes += entry.size;
    } else if (withModules.has(name)) {
      moduleCount++;
      moduleBytes += entry.size;
    }
  }

  const modulesWithAssets = (trimmed.modules ?? []).filter(
    (module: any) => Array.isArray(module?.assets) && module.assets.length > 0,
  ).length;
  return {
    dbValue,
    keepNames,
    breakdown: {
      dbBytes: dbValue.length,
      baseAssets: { count: baseCount, bytes: baseBytes },
      moduleAssets: {
        count: moduleCount,
        bytes: moduleBytes,
        moduleCount: modulesWithAssets,
      },
    },
  };
}

backupApp.get("/export/settings-estimate", async (c) => {
  await flushPendingDb();
  const plan = await buildSettingsOnlyPlan({ includeModuleAssets: true });
  if (!plan) return c.json({ error: "database.bin missing" }, 500);
  return c.json(plan.breakdown);
});

backupApp.get("/export", async (c) => {
  try {
    // ?target=upstream excludes NodeOnly-only inlay namespaces (inlay/,
    // inlay_sidecar/, inlay_meta/). Their entry names contain a slash,
    // which upstream RisuAI's import treats as a path under assets/ and
    // fails with ENOENT. The export becomes lossy on inlay images but
    // imports cleanly into upstream.
    const target =
      c.req.query("target") === "upstream" ? "upstream" : "nodeonly";
    const settingsOnly = c.req.query("mode") === "settings";
    const includeModuleAssets = c.req.query("moduleAssets") !== "0";
    await flushPendingDb();

    let settingsDbValue: Buffer | null = null;
    let settingsAssetNames: Set<string> | null = null;
    if (settingsOnly) {
      const plan = await buildSettingsOnlyPlan({ includeModuleAssets });
      if (!plan) return c.json({ error: "database.bin missing" }, 500);
      settingsDbValue = plan.dbValue;
      settingsAssetNames = plan.keepNames;
    }
    const exportDbValue = settingsOnly ? settingsDbValue : await buildFullExportDbValue();

    const skipInlay = settingsOnly || target === "upstream";
    const inlayFiles = skipInlay ? [] : await listInlayFiles();
    const inlayEntries = await Promise.all(
      inlayFiles.map(async (entry) => {
        const stat = await fs.stat(entry.filePath);
        return {
          kind: "file",
          sourcePath: entry.filePath,
          backupName: `inlay/${entry.id}.${entry.ext}`,
          sortKey: `inlay/${entry.id}`,
          size: stat.size,
        };
      }),
    );
    const sidecarEntries = await Promise.all(
      inlayFiles.map(async (entry) => {
        const sidecarPath = getInlaySidecarPath(entry.id);
        try {
          const stat = await fs.stat(sidecarPath);
          return {
            kind: "sidecar",
            sourcePath: sidecarPath,
            backupName: `inlay_sidecar/${entry.id}`,
            sortKey: `inlay_sidecar/${entry.id}`,
            size: stat.size,
          };
        } catch {
          return null;
        }
      }),
    );
    const inlayMetaEntries = skipInlay
      ? []
      : kvListWithSizes("inlay_meta/").map((entry) => ({
          kind: "kv",
          key: entry.key,
          backupName: entry.key,
          sortKey: entry.key,
          size: entry.size,
        }));

    const namespacedEntries = [
      ...kvListWithSizes("assets/")
        .filter(
          (entry) =>
            !settingsAssetNames ||
            settingsAssetNames.has(path.basename(entry.key)),
        )
        .map((entry) => ({
          kind: "kv",
          key: entry.key,
          backupName: path.basename(entry.key),
          sortKey: entry.key,
          size: entry.size,
        })),
      ...(settingsOnly ? [] : listColdStorageBackupEntries()),
      ...inlayMetaEntries,
      ...inlayEntries,
      ...sidecarEntries.filter(Boolean),
    ].sort((a, b) => a.sortKey.localeCompare(b.sortKey));

    const dbSize = exportDbValue?.length || 0;
    const totalBytes =
      namespacedEntries.reduce((sum, entry) => {
        return (
          sum + 8 + Buffer.byteLength(entry.backupName, "utf-8") + entry.size
        );
      }, 0) +
      (dbSize
        ? 8 + Buffer.byteLength("database.risudat", "utf-8") + dbSize
        : 0);

    const filenameBase = settingsOnly ? "risu-settings" : "risu-backup";
    const filenameSuffix = settingsOnly
      ? ""
      : target === "upstream"
        ? "-upstream"
        : "";

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();

    // 백그라운드에서 스트리밍 쓰기
    (async () => {
      try {
        for (const entry of namespacedEntries) {
          const value =
            entry.kind === "kv"
              ? kvGet(entry.key)
              : entry.kind === "buffer"
                ? entry.buffer
                : await fs.readFile(entry.sourcePath);
          if (value) {
            await writer.write(encodeBackupEntry(entry.backupName, value));
          }
        }
        if (dbSize) {
          const dbValue = exportDbValue;
          if (dbValue) {
            await writer.write(encodeBackupEntry("database.risudat", dbValue));
          }
        }
        await writer.close();
      } catch (e) {
        await writer.abort(e);
      }
    })();

    return new Response(readable, {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${filenameBase}-${Date.now()}${filenameSuffix}.bin"`,
        "content-length": String(totalBytes),
        "x-risu-backup-assets": String(namespacedEntries.length),
      },
    });
  } catch (error) {
    return c.json({ error: (error as Error).message }, 500);
  }
});

// Pre-flight check: auth + size + disk space before client starts uploading
backupApp.post("/import/prepare", async (c) => {
  if (!checkActiveSession(c))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    if (isImportInProgress()) {
      return c.json({ error: "Another import is already in progress" }, 409);
    }
    const body = await c.req.json();
    const size = Number(body.size ?? 0);
    if (BACKUP_IMPORT_MAX_BYTES > 0 && size > BACKUP_IMPORT_MAX_BYTES) {
      return c.json({ error: "Backup exceeds max allowed size" }, 413);
    }

    if (size > 0) {
      const disk = await checkDiskSpace(size * BACKUP_DISK_HEADROOM);
      if (!disk.ok) {
        return c.json(
          {
            error: "Insufficient disk space",
            available: disk.available,
            required: size * BACKUP_DISK_HEADROOM,
          },
          507,
        );
      }
    }

    return c.json({ ok: true });
  } catch (error) {
    throw error;
  }
});

backupApp.post("/import", async (c, next) => {
  if (!checkActiveSession(c, { replacesData: true }))
    return c.json({ error: "Session deactivated" }, 423);

  if (isImportInProgress()) {
    return c.json({ error: "Another import is already in progress" }, 409);
  }

  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (
    BACKUP_IMPORT_MAX_BYTES > 0 &&
    Number.isFinite(contentLength) &&
    contentLength > BACKUP_IMPORT_MAX_BYTES
  ) {
    return c.json({ error: "Backup exceeds max allowed size" }, 413);
  }
  setImportProgress(true);
  // The request body stream (HonoRequest itself is not async-iterable),
  // cut off when the client stops sending (upload-stall.ts).
  const uploadBody = c.req.raw.body ? watchUploadStall(c.req.raw.body) : [];

  // NDJSON streaming keeps the response socket alive during long
  // post-upload work (WAL checkpoint, cold-storage migration). Without it
  // a reverse proxy in front of the server can hit its response timeout
  // and bounce the request back to the client as 502 Bad Gateway.
  const wantsNdjson = String(c.req.header("accept") ?? "").includes(
    "application/x-ndjson",
  );
  let heartbeatTimer = null;

  if (!wantsNdjson) {
    // Simple path — no streaming
    try {
      const result = await importBackupFromSource(uploadBody, {
        maxBytes: BACKUP_IMPORT_MAX_BYTES,
      });
      return c.json({
        ok: true,
        assetsRestored: result.assetsRestored,
        bytesReceived: result.bytesReceived,
        coldStorageFailed: result.coldStorageFailed,
        pluginStorageColdFailed: result.pluginStorageColdFailed,
      });
    } catch (error) {
      return c.json({ error: (error as Error)?.message || "backup import failed", code: (error as any)?.code }, 500);
    } finally {
      setImportProgress(false);
    }
  }

  // TODO: AI Generated, need to review

  countSessionWriteUntilBodyEnd(c);
  return streamText(
    c,
    async (stream) => {
      // Set headers for NDJSON streaming
      // Note: Hono's streamText sets text/plain by default;
      // override via the response init below instead.

      let heartbeatTimer: Timer | undefined;

      try {
        heartbeatTimer = setInterval(async () => {
          try {
            await stream.write('{"type":"heartbeat"}\n');
          } catch {
            /* stream already closed */
          }
        }, 15_000);

        let lastProgressWrite = 0;
        const totalBytes = Number.isFinite(contentLength) ? contentLength : 0;

        const result = await importBackupFromSource(uploadBody, {
          maxBytes: BACKUP_IMPORT_MAX_BYTES,
          totalBytes,
          onProgress: async (received: number, total: number) => {
            const now = Date.now();
            if (now - lastProgressWrite < 200) return;
            lastProgressWrite = now;
            try {
              await stream.write(
                JSON.stringify({
                  type: "progress",
                  bytes: received,
                  totalBytes: total,
                }) + "\n",
              );
            } catch {
              /* client disconnected */
            }
          },
        });

        await stream.write(
          JSON.stringify({
            type: "done",
            ok: true,
            assetsRestored: result.assetsRestored,
            coldStorageFailed: result.coldStorageFailed,
            pluginStorageColdFailed: result.pluginStorageColdFailed,
          }) + "\n",
        );
      } catch (error) {
        try {
          await stream.write(
            JSON.stringify({
              type: "error",
              message: (error as Error)?.message || "backup import failed",
              code: (error as any)?.code,
            }) + "\n",
          );
        } catch {
          /* stream already closed */
        }
      } finally {
        clearInterval(heartbeatTimer);
        setImportProgress(false);
      }
    },
    {
      // Response init — override content-type and add proxy hints
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    },
  );
});

// ── Boot-time backup reminder ───────────────────────────────────────────────

const BOOT_REMINDER_KEY = "config/boot-backup-reminder";

function readBootReminder() {
  try {
    const raw = kvGet(BOOT_REMINDER_KEY);
    if (!raw) return false;
    return Buffer.from(raw).toString("utf-8").trim() === "1";
  } catch {
    return false;
  }
}

backupApp.get("/boot-reminder", async (c, next) => {
  try {
    return c.json({ enabled: readBootReminder() });
  } catch (err) {
    next(err);
  }
});

backupApp.put("/boot-reminder", async (c, next) => {
  if (!checkActiveSession(c))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    const body = await c.req.json<{ enabled?: unknown }>();
    const enabled = !!body.enabled;
    kvSet(BOOT_REMINDER_KEY, Buffer.from(enabled ? "1" : "0", "utf-8"));
    return c.json({ enabled });
  } catch (err) {
    next(err);
  }
});

// ── Backup directory configuration ──────────────────────────────────────────

backupApp.get("/server/path", async (c, next) => {
  try {
    return c.json({
      path: backupsDir,
      default: DEFAULT_BACKUPS_DIR,
      isDefault: backupsDir === DEFAULT_BACKUPS_DIR,
    });
  } catch (err) {
    next(err);
  }
});

backupApp.put("/server/path", async (c, next) => {
  if (!checkActiveSession(c))
    return c.json({ error: "Session deactivated" }, 423);
  try {
    const body = await c.req.json<{ path?: unknown }>();
    const next = typeof body.path === "string" ? body.path.trim() : "";
    if (!next) {
      return c.json({ error: "Path required" }, 400);
    }
    const resolved = path.resolve(next);
    if (isManagedBackupPath(resolved)) {
      return c.json(
        {
          error:
            "Backup path cannot be inside PocketRisu app files. Choose a separate folder such as data/backups.",
        },
        400,
      );
    }
    // Ensure parent exists / target is writable. Create the dir if missing.
    try {
      if (!existsSync(resolved)) {
        mkdirSync(resolved, { recursive: true });
      }
      // Probe writability with a tmpfile.
      const probe = path.join(resolved, `.risu-write-probe-${Date.now()}`);
      require("fs").writeFileSync(probe, "");
      require("fs").unlinkSync(probe);
    } catch (e) {
      return c.json(
        { error: "Path is not writable: " + (e?.message || String(e)) },
        400,
      );
    }
    const previous = backupsDir;
    backupsDir = resolved;
    kvSet(BACKUP_PATH_CONFIG_KEY, Buffer.from(resolved, "utf-8"));
    writeBackupPathMarker(resolved);
    return c.json({
      path: backupsDir,
      previous,
      default: DEFAULT_BACKUPS_DIR,
      isDefault: backupsDir === DEFAULT_BACKUPS_DIR,
    });
  } catch (err) {
    next(err);
  }
});
