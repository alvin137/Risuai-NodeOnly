import { Hono } from "hono";
import { kvDel, kvList, kvSet } from "../utils/db.js"
import { savePath } from "../utils/util.js";
import { ensureChatStore, fullChatStore, listInlayFiles, queueStorageOperation, readInlaySidecar, writeInlayFile } from "../utils/asset.util.js";
import { addInlayRefCounts, archiveRowId, archiveMetaKey, decodeArchivePayload, INLAY_REFS_VERSION, listArchiveMetas } from "../utils/archive.js";
import "./asset.js";
import { registerCrud } from "./api/crud.js";

import path from "node:path";
import fs from "node:fs/promises";
import { streamSSE } from "hono/streaming";
import sharp from "sharp";
import { registerUpdateApi } from "./api/update.js";


const api = new Hono();

//api.route("/patch", patchApp);


registerCrud(api);
registerUpdateApi(api);

// TODO: Need to setup rateLimit



api.get('/list', async (c) => {

    const keyPrefix = c.req.header('key-prefix') ?? '';
    const data = await getKeysByPrefix(keyPrefix);

    return c.json({ success: true, content: data });
});




// ── Inlay bulk compression endpoint ──────────────────────────────────────────
const COMPRESS_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp']);

// Add sessionAuthMiddleware
api.post('/inlays/compress', async (c) => {
  const body = await c.req.json();
  const quality = typeof body.quality === 'number' ? body.quality : 85;

  c.header('cache-control', 'no-cache');
  c.header('connection', 'keep-alive');

  return streamSSE(c, async (s) => {
    const send = (data: any) => {
      s.writeSSE({ data: JSON.stringify(data) });
    };

    try {
      const files = await listInlayFiles();
      const imageFiles: typeof files = [];

      for (const entry of files) {
        if (!COMPRESS_IMAGE_EXTS.has(entry.ext)) continue;
        const sidecar = await readInlaySidecar(entry.id);
        if (sidecar && sidecar.type !== 'image') continue;
        imageFiles.push(entry);
      }

      const total = imageFiles.length;
      let compressed = 0;
      let skipped = 0;
      let totalSaved = 0;

      for (let i = 0; i < imageFiles.length; i++) {
        const entry = imageFiles[i];
        try {
          const original = await fs.readFile(entry.filePath);
          const webpBuf = await sharp(original).webp({ quality }).toBuffer();

          if (webpBuf.length < original.length) {
            const sidecar = await readInlaySidecar(entry.id);
            const info = sidecar || {};
            await writeInlayFile(entry.id, 'webp', webpBuf, { ...info, ext: 'webp' });
            kvDel(`inlay_thumb/${entry.id}`);
            const saved = original.length - webpBuf.length;
            totalSaved += saved;
            compressed++;
          } else {
            skipped++;
          }
        } catch {
          skipped++;
        }

        send({ type: 'progress', current: i + 1, total, compressed, skipped, totalSaved });
      }

      send({ type: 'done', total, compressed, skipped, totalSaved });
    } catch (err) {
      send({ type: 'error', message: (err as Error)?.message || 'Unknown error' });
    }
  });
});


// Which inlay images are still referenced by a chat message. The client
// cannot answer this itself: lazy-loaded chats are placeholders with no
// messages in the browser, and deactivated characters' chats live only in
// their archive rows (their counts come from archive-meta, orphan rows
// included — kept rows keep their images). Fails closed: an unreadable index
// makes the whole request fail rather than under-count.
api.get('/inlays/references', async (c) => {
  try {
    const result = await queueStorageOperation(async () => {
      await ensureChatStore();
      // Null-prototype map: an id such as "constructor" must still count.
      const refCounts: Record<string, number> = Object.create(null);
      let totalMessages = 0;
      let chats = 0;
      for (const charChats of fullChatStore!.values()) {
        const list = Array.from(charChats.values());
        chats += list.length;
        totalMessages += addInlayRefCounts(refCounts, list);
      }
      let archived = 0;
      for (const meta of listArchiveMetas()) {
        archived++;
        let refs = meta.inlayRefs;
        // Fail closed: an index row without inlay counts cannot vouch
        // for its chats, and skipping it would under-count.
        if (!refs || typeof refs !== 'object') {
          throw new Error(`archive index lacks inlay references: ${archiveRowId(meta.chaId, meta.archivedAt)}`);
        }
        if (meta.inlayRefsVersion !== INLAY_REFS_VERSION) {
          try {
            const decoded = await decodeArchivePayload(meta.chaId, meta.archivedAt);
            if (decoded) {
              refs = Object.create(null) as Record<string, number>;
              addInlayRefCounts(refs, decoded.payload.character.chats);
              kvSet(archiveMetaKey(meta.chaId, meta.archivedAt), Buffer.from(JSON.stringify({
                ...meta, inlayRefs: refs, inlayRefsVersion: INLAY_REFS_VERSION,
              }), 'utf-8'));
            }
          } catch (err) {
            console.warn(`[Inlay] archive ${archiveRowId(meta.chaId, meta.archivedAt)} kept its old inlay counts: ${(err as Error)?.message || err}`);
          }
        }
        for (const [id, count] of Object.entries(refs)) {
          if (typeof count === 'number' && count > 0) refCounts[id] = (refCounts[id] ?? 0) + count;
        }
      }
      return { scannedAt: Date.now(), totalMessages, refCounts, sources: { chats, archived } };
    });
    return c.json(result);
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    console.warn(`[Inlay] reference scan failed: ${message}`);
    return c.json({ error: `Inlay reference scan failed: ${message}` }, 500);
  }
});

async function getKeysByPrefix(prefix: string): Promise<string[]> {
    if (prefix === 'inlay/') {
        const fileKeys = (await listInlayFiles()).map(entry => `inlay/${entry.id}`);
        return [...new Set([...fileKeys, ...kvList('inlay/')])];
    }
    return kvList(prefix);
}

const inlayDir = path.join(savePath, 'inlays')

export default api;
