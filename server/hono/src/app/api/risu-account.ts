import { Hono } from "hono";
import type { Context } from "hono";
import path from "node:path";
import { decodeRisuSave, encodeRisuSaveLegacy, savePath } from "../../utils/util";
import { queueStorageOperation } from "../../utils/asset.util";
import { AccountImportError, createRisuAccountImport } from "../../utils/risu-account-import.js";
import { BACKUP_DISK_HEADROOM, checkDiskSpace, importBackupFromSource } from "./backup";
import { isImportInProgress, setImportProgress } from "./migrate";
import { checkActiveSession, sessionLock, setAccountImportBlockingProbe } from "../session";

// ── RisuAI account import ───────────────────────────────────────────────────
// Downloads a risuai.xyz account (database, assets, cold storage) to a staging
// folder, then applies it through importBackupFromSource. Logic lives in
// utils/risu-account-import.ts; while an import is started, checkActiveSession
// refuses every data write. POCKETRISU_RISU_ACCOUNT_URL points tests at a fake
// account server and POCKETRISU_RISU_ACCOUNT_GAP_MS shortens the pause between
// account requests there.
export const risuAccountApp = new Hono();

const accountRequestGapMs = Number(process.env.POCKETRISU_RISU_ACCOUNT_GAP_MS);
export const risuAccountImport = createRisuAccountImport({
  baseUrl: process.env.POCKETRISU_RISU_ACCOUNT_URL || undefined,
  requestGapMs: process.env.POCKETRISU_RISU_ACCOUNT_GAP_MS && Number.isFinite(accountRequestGapMs) && accountRequestGapMs >= 0
    ? accountRequestGapMs
    : undefined,
  stagingDir: path.join(savePath, "account_import_staging"),
  logger: console,
  decodeRisuSave,
  encodeRisuSaveLegacy,
  checkDiskSpace,
  applyEntries: applyRisuAccountEntries,
});
setAccountImportBlockingProbe(() => risuAccountImport.isBlocking());

async function applyRisuAccountEntries(
  entries: AsyncGenerator<Buffer>,
  { totalBytes, onProgress }: { totalBytes: number; onProgress: (received: number) => void },
) {
  if (isImportInProgress()) {
    throw new AccountImportError("Another import is already in progress", "ACCOUNT_IMPORT_BUSY", 409);
  }
  setImportProgress(true);
  try {
    // Writes accepted before the import started may still wait in the
    // storage queue; they run before the swap, not after it. New ones are
    // refused while the import blocks.
    await queueStorageOperation(async () => {});
    const disk = await checkDiskSpace(totalBytes * BACKUP_DISK_HEADROOM);
    if (!disk.ok) {
      throw new AccountImportError("Not enough free disk space to apply the import", "ACCOUNT_DISK_FULL", 507);
    }
    try {
      return await importBackupFromSource(entries, { totalBytes, onProgress });
    } finally {
      // Every page loaded before the swap holds the old data in memory.
      // Also after a failure, which may come after the new data was
      // committed (inlay folder swap).
      sessionLock.revokeAll();
    }
  } finally {
    setImportProgress(false);
  }
}

function sendAccountImportError(c: Context, error: unknown) {
  if (error instanceof AccountImportError) {
    return c.json({ error: error.message, code: error.code }, error.status as any);
  }
  throw error;
}

risuAccountApp.get("/config", (c) => c.json(risuAccountImport.config()));

risuAccountApp.get("/status", async (c) => c.json(await risuAccountImport.status()));

risuAccountApp.post("/prepare", async (c) => {
  if (!checkActiveSession(c, { allowDuringAccountImport: true })) return c.json({ error: "Session deactivated" }, 423);
  const body = await c.req.json<any>().catch(() => null);
  try {
    // Reads the account database in the background; the client polls
    // status for the summary (or the error).
    risuAccountImport.prepare({ token: body?.token, id: body?.id });
    return c.json({ ok: true });
  } catch (error) {
    return sendAccountImportError(c, error);
  }
});

// The first call starts the import: from then on PocketRisu is blocked until
// it is applied or cancelled.
risuAccountApp.post("/download", (c) => {
  if (!checkActiveSession(c, { allowDuringAccountImport: true })) return c.json({ error: "Session deactivated" }, 423);
  try {
    return c.json(risuAccountImport.startDownload());
  } catch (error) {
    return sendAccountImportError(c, error);
  }
});

risuAccountApp.post("/cancel", async (c) => {
  if (!checkActiveSession(c, { allowDuringAccountImport: true })) return c.json({ error: "Session deactivated" }, 423);
  try {
    await risuAccountImport.cancel();
    return c.json({ ok: true });
  } catch (error) {
    return sendAccountImportError(c, error);
  }
});

// Applies a download with missing items once the user accepts them (one
// without missing items applies by itself). Runs in the background.
risuAccountApp.post("/apply", (c) => {
  if (!checkActiveSession(c, { allowDuringAccountImport: true })) return c.json({ error: "Session deactivated" }, 423);
  try {
    return c.json(risuAccountImport.startApply());
  } catch (error) {
    return sendAccountImportError(c, error);
  }
});
