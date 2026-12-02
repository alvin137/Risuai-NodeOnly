import { Hono } from "hono";
import type { Context } from "hono";
import { clearPersistFailure, createBackupAndRotate, DB_HEX_KEY, dbCache, ensureChatStore, fullChatStore, persistDbCacheWithChats, queueStorageOperation, reassembleFullDb, recordChatPost, recordPersistFailure, restoreColdStorageChat, retryColdPersistLater, retryDatabasePersistLater, SAVE_INTERVAL, saveTimers, stripChatsFromDb } from "../../utils/asset.util";
import { messageFingerprints, prefixFingerprint } from "../../utils/chatFingerprint.js";
import { decodeRisuSave, encodeRisuSaveLegacy, normalizeJSON } from "../../utils/util";
import { kvGet, kvSet } from "../../utils/db";
import { checkActiveSession } from "../session";
import type { Database } from "../../types/database.types";


export const chatApp = new Hono();

// ── Chat delta sync ─────────────────────────────────────────────────────────
// The client may say "I already hold the first N messages, whose prefix
// fingerprint is F" (x-chat-base-count / x-chat-base-fp). When the stored
// chat's first N messages fingerprint to the same F, only the rest crosses
// the wire: a GET returns the chat with message = messages[N:] (response
// header x-chat-delta-base: N), a POST body carries only messages[N:] and is
// spliced onto the stored prefix. Anything that does not verify falls back
// to a full transfer (GET) or a 409 the client answers with a full save
// (POST) — the delta path never guesses. See chatFingerprint.ts.
function readChatDeltaBase(c: Context) {
    const countHeader = c.req.header('x-chat-base-count');
    const fp = c.req.header('x-chat-base-fp');
    if (typeof countHeader !== 'string' || typeof fp !== 'string' || !fp) return null;
    const count = Number(countHeader);
    if (!Number.isInteger(count) || count < 1) return null;
    return { count, fp };
}

function chatPrefixMatches(chat: any, base: { count: number; fp: string }) {
    const messages = Array.isArray(chat?.message) ? chat.message : null;
    if (!messages || base.count > messages.length) return false;
    return prefixFingerprint(messageFingerprints(messages.slice(0, base.count)), base.count) === base.fp;
}

function sendChatContent(c: Context, chat: any) {
    // The body depends on the base headers, so a cached response must never
    // be reused for a request with different ones.
    c.header('Vary', 'x-chat-base-count, x-chat-base-fp');
    c.header('Content-Type', 'application/octet-stream');
    const base = readChatDeltaBase(c);
    if (base && chatPrefixMatches(chat, base)) {
        c.header('x-chat-delta-base', String(base.count));
        return c.body(Buffer.from(encodeRisuSaveLegacy({ ...chat, message: chat.message.slice(base.count) })));
    }
    return c.body(Buffer.from(encodeRisuSaveLegacy(chat)));
}


// GET /api/chat-content/:chaId/:chatIndex — retrieve full chat from server
chatApp.get('/:chaId/:chatIndex', async (c) => {
    try {
        const chaId = c.req.param("chaId");
        const chatIndex = parseInt(c.req.param("chatIndex"), 10);
        const expectedChatId = c.req.header('x-chat-id');

        await ensureChatStore();
        // First try fullChatStore (fast path)
        if (fullChatStore === null) throw new Error("fullChatStore not initialized");
        const charChats = fullChatStore.get(chaId);
        if (charChats && expectedChatId) {
            const chat = charChats.get(expectedChatId);
            if (chat) {
                if (!restoreColdStorageChat(chat)) {
                    return c.json({ error: 'Cold storage restore failed' }, 500);
                }
                return sendChatContent(c, chat);
            }
        }

        // Fallback: load from disk and find by index
        const raw = kvGet('database/database.bin');
        if (!raw) {
            return c.json({ error: 'Database not found' }, 404);
        }
        const dbObj: Database = await decodeRisuSave(raw);

        const char = dbObj.characters?.find(cha => cha?.chaId === chaId);
        if (!char?.chats?.[chatIndex]) {
            return c.json({ error: 'Chat not found' }, 404);
        }
        const chat = char.chats[chatIndex];
        // Verify chatId matches if provided
        if (expectedChatId && chat.id !== expectedChatId) {
            return c.json({ error: 'Chat ID mismatch — index may have shifted' }, 409);
        }
        if (!restoreColdStorageChat(chat)) {
            return c.json({ error: 'Cold storage restore failed' }, 500);
        }
        return sendChatContent(c, chat);
    } catch (error) {
        throw error;
    }
});

// POST /api/chat-content/:chaId/:chatIndex — save chat content to server
chatApp.post('/:chaId/:chatIndex', async (c) => {
    if (!checkActiveSession(c)) return c.json({ error: 'Session deactivated' }, 423);
    try {
        return await queueStorageOperation(async () => {
            const chaId = c.req.param("chaId");
            const chatIndex = parseInt(c.req.param("chatIndex"), 10);
            const expectedChatId = c.req.header('x-chat-id');
            let chatData;
            const contentType = c.req.header('Content-Type') || '';
            if (contentType.includes('application/octet-stream')) {
                // Binary msgpack body (application/octet-stream)
                try {
                    let body = new Uint8Array(await c.req.arrayBuffer());
                    // The client gzips chat saves (nodeStorage gzipForUpload).
                    // Express's raw parser inflated that on its own; Hono
                    // hands over the encoded bytes.
                    if (/\bgzip\b/i.test(c.req.header('content-encoding') ?? '')) {
                        body = new Uint8Array(Bun.gunzipSync(body));
                    }
                    chatData = await decodeRisuSave(body);
                } catch (e) {
                    return c.json({ error: 'Invalid binary chat data' }, 400);
                }
            } else {
                // JSON body (legacy)
                chatData = await c.req.json();
            }

            if (!chatData || !expectedChatId) {
                return c.json({ error: 'Chat data and x-chat-id required' }, 400);
            }

            await ensureChatStore();
            
            if (fullChatStore === null) throw new Error("fullChatStore not initialized");

            // Delta save: the body holds only the messages after a prefix the
            // client says the server already has. Splice it onto the stored
            // chat only when that prefix verifies; otherwise ask for a full
            // save (the client retries with the whole chat — never an error
            // the user sees, never a partial write).
            const deltaBase = readChatDeltaBase(c);
            if (deltaBase) {
                const stored = fullChatStore.get(chaId)?.get(expectedChatId);
                if (!stored || !restoreColdStorageChat(stored) || !Array.isArray(chatData.message) || !chatPrefixMatches(stored, deltaBase)) {
                    return c.json({ error: 'Chat delta base does not match', code: 'CHAT_DELTA_BASE_MISMATCH' }, 409);
                }
                chatData.message = stored.message.slice(0, deltaBase.count).concat(chatData.message);
            }

            // Update fullChatStore
            if (!fullChatStore.has(chaId)) {
                fullChatStore.set(chaId, new Map());
            }
            fullChatStore.get(chaId)?.set(expectedChatId, chatData);
            recordChatPost(chaId, expectedChatId);

            // Schedule debounced persist (reuses existing timer mechanism)
            if (saveTimers[DB_HEX_KEY]) {
                clearTimeout(saveTimers[DB_HEX_KEY]);
            }
            saveTimers[DB_HEX_KEY] = setTimeout(async () => {
                let failed = false;
                const cold = !dbCache[DB_HEX_KEY];
                try {
                    // If dbCache has stripped DB, persist with merged chats
                    if (dbCache[DB_HEX_KEY]) {
                        await persistDbCacheWithChats(DB_HEX_KEY, 'database/database.bin');
                    } else {
                        // No stripped cache — load, merge, save
                        const raw = kvGet('database/database.bin');
                        if (raw) {
                            const dbObj: any = normalizeJSON(await decodeRisuSave(raw));
                            const fullDb = reassembleFullDb(stripChatsFromDb(dbObj));
                            const encoded = Buffer.from(encodeRisuSaveLegacy(fullDb));
                            try {
                                kvSet('database/database.bin', encoded);
                            } catch (err) {
                                if (err && typeof err === 'object') {
                                    try { err.attemptedSize = encoded.length; } catch {}
                                }
                                throw err;
                            }
                        }
                    }
                    // Persist succeeded — clear before backup so a backup-only
                    // failure isn't attributed to data loss.
                    clearPersistFailure();
                    try {
                        createBackupAndRotate();
                    } catch (backupErr) {
                        console.warn('[ChatContent] Backup rotation failed:', backupErr);
                    }
                } catch (error) {
                    console.error('[ChatContent] Error persisting chat:', error);
                    recordPersistFailure(error, 'chat-content');
                    failed = true;
                } finally {
                    delete saveTimers[DB_HEX_KEY];
                }
                if (failed && cold) retryColdPersistLater('chat-content');
                else if (failed) retryDatabasePersistLater('chat-content');
            }, SAVE_INTERVAL);
            return c.json({ success: true });
        });
    } catch (error) {
        throw error;
    }
});