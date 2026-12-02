import path from "node:path";
import nodeCrypto from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Hono } from "hono";
import type { Context, HonoRequest, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { createSessionLock } from "../utils/session-lock.js";
import { queueStorageOperation } from "../utils/asset.util.js";
import { kvGet, kvSet } from "../utils/db.js";

export const sessionApp = new Hono();

// ── Session store for direct asset URL auth (F-0) ──────────────────────────
// <img src="/api/asset/..."> cannot send custom headers, so we use a session
// cookie issued after initial JWT auth. Single-user environment: Map is fine.
// Sessions are persisted to disk so they survive server restarts.
const SESSION_FILE = path.join(process.cwd(), "save", "__sessions");
export const sessions = new Map(); // token → expiresAt (ms)

function loadSessions() {
  try {
    const raw = readFileSync(SESSION_FILE, "utf-8");
    const now = Date.now();
    for (const [token, exp] of JSON.parse(raw)) {
      if (exp > now) sessions.set(token, exp);
    }
  } catch {
    /* file missing or corrupt – start fresh */
  }
}

function saveSessions() {
  try {
    writeFileSync(SESSION_FILE, JSON.stringify([...sessions]));
  } catch {
    /* non-critical */
  }
}

loadSessions();

export function parseSessionCookie(req: HonoRequest) {
  const cookieHeader = req.header("cookie") || "";
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === "risu-session")
      return part.slice(eq + 1).trim();
  }
  return null;
}

export function sessionAuthMiddleware(c: Context, next: Next) {
  const token = parseSessionCookie(c.req);
  if (token && (sessions.get(token) ?? 0) > Date.now()) return next();
  return c.body(null, 401);
}

// ── Active writer session (single-writer lock) ────────────────────────────────
// Page loads register a boot without stealing the lock. A fresh session only
// takes ownership on a user-active write; stale writers receive 423.
const SESSION_LOCK_KEY = "config/session-lock";
function readStoredSessionHolder(): unknown {
  try {
    const raw = kvGet(SESSION_LOCK_KEY);
    return raw ? JSON.parse(Buffer.from(raw).toString("utf-8")) : null;
  } catch {
    return null;
  }
}
export const sessionLock = createSessionLock({
  initialActive: readStoredSessionHolder(),
  onActiveChange(holder) {
    try {
      kvSet(SESSION_LOCK_KEY, Buffer.from(JSON.stringify(holder), "utf-8"));
    } catch (error) {
      console.warn("[Session] Could not store the write lock holder:", (error as Error)?.message);
    }
  },
});

// A started RisuAI account import (api/risu-account.ts) will replace all
// data: nothing may write until it ends. The probe is registered by that
// module so this one does not import the backup stack.
let accountImportBlocking: () => boolean = () => false;
export function setAccountImportBlockingProbe(probe: () => boolean) {
  accountImportBlocking = probe;
}
export function isAccountImportBlocking() {
  return accountImportBlocking();
}

const SESSION_WRITE_MAX_MS = process.env.POCKETRISU_SESSION_WRITE_MAX_MS
  ? Number(process.env.POCKETRISU_SESSION_WRITE_MAX_MS)
  : 5 * 60 * 1000;
// Below the client's 30 s request timeout, so the page gets an answer.
const SESSION_IDLE_WAIT_MS = 10 * 1000;

// Waits until no accepted write is under way, then runs onIdle in that same
// synchronous step: another request can start a write between a waiter's
// wake-up and the code after its await. Returns false without running
// onIdle if the wait takes longer than SESSION_IDLE_WAIT_MS.
async function whenSessionWritesIdle(onIdle: () => void) {
  const deadline = Date.now() + SESSION_IDLE_WAIT_MS;
  while (!sessionLock.isIdle()) {
    const left = deadline - Date.now();
    if (left <= 0 || !(await sessionLock.whenIdle(left))) return false;
  }
  onIdle();
  return true;
}

type SessionWrite = { end: () => void; untilBodyEnd: boolean };
const SESSION_WRITE_KEY = "sessionWrite";

// Ends a counted write (checkActiveSession) once its route has answered.
// Registered before every route. A route has applied its write when its
// handler returns, except one that does the work inside a streamed answer
// (backup import, server restore): it calls countSessionWriteUntilBodyEnd
// and counts until that body is done or the client cancels it.
export async function sessionWriteMiddleware(c: Context, next: Next) {
  try {
    await next();
  } catch (error) {
    (c.get(SESSION_WRITE_KEY) as SessionWrite | undefined)?.end();
    throw error;
  }
  const write = c.get(SESSION_WRITE_KEY) as SessionWrite | undefined;
  if (!write) return;
  const body = c.res.body;
  if (!write.untilBodyEnd || !body) {
    write.end();
    return;
  }
  const reader = body.getReader();
  c.res = new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            write.end();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          write.end();
          controller.error(error);
        }
      },
      cancel(reason) {
        write.end();
        return reader.cancel(reason);
      },
    }),
    c.res,
  );
}

// For a route about to return a streamed answer that does its write.
export function countSessionWriteUntilBodyEnd(c: Context) {
  const write = c.get(SESSION_WRITE_KEY) as SessionWrite | undefined;
  if (write) write.untilBodyEnd = true;
}

// Counts an accepted write as under way until its route answers (see
// sessionWriteMiddleware), so a page booting meanwhile waits for it.
function startSessionWrite(c: Context, replacesData: boolean) {
  if (c.get(SESSION_WRITE_KEY)) return; // already counted for this request
  sessionLock.writeStarted();
  // 'running' → 'released' (by the cap) → 'ended'
  let state: "running" | "released" | "ended" = "running";
  let cap: ReturnType<typeof setTimeout> | null = null;
  const end = () => {
    if (state === "ended") return;
    if (cap) clearTimeout(cap);
    // Pages booted after the cap let them through read the data
    // without this write: none of them may save over it now.
    if (state === "released") sessionLock.revokeAll();
    else sessionLock.writeEnded();
    state = "ended";
  };
  c.set(SESSION_WRITE_KEY, { end, untilBodyEnd: false } satisfies SessionWrite);
  // A write still running after SESSION_WRITE_MAX_MS must not hold every
  // page boot back. Whatever it has put in the storage queue lands first;
  // whatever it does later is covered by end(). Backup imports
  // (replacesData) replace the data outside that queue, so a release would
  // let pages boot fresh and save right before the import overwrites them:
  // those keep counting until they end, and cut off a stalled upload
  // themselves (watchUploadStall).
  if (!replacesData) {
    cap = setTimeout(() => {
      queueStorageOperation(async () => {}).then(() => {
        if (state !== "running") return;
        state = "released";
        sessionLock.writeEnded();
      });
    }, SESSION_WRITE_MAX_MS);
    cap.unref?.();
  }
}

/**
 * Check Header "x-session-id".
 * If no session ID provided, allow by default (for clients without session support).
 * The lock implementation distinguishes fresh, passive and stale writers.
 * @param {Context} c - Hono context
 * @returns {boolean} - true if request is allowed to proceed, false if it should be rejected with 423
 */
export function checkActiveSession(
  c: Context,
  { allowDuringAccountImport = false, changesData = true, replacesData = false } = {},
): boolean {
  // Its own routes work from any open import screen; every other write is
  // refused with a code the client turns into the import screen. Thrown so
  // every caller answers with this body instead of its generic 423.
  if (accountImportBlocking()) {
    if (allowDuringAccountImport) return true;
    throw new HTTPException(423, {
      res: Response.json(
        { error: "A RisuAI account import is in progress", code: "ACCOUNT_IMPORT_ACTIVE" },
        { status: 423 },
      ),
    });
  }
  const clientSessionId = c.req.header("x-session-id") ?? "";
  const userActive = c.req.header("x-user-active") === "1";
  const result = sessionLock.checkWrite(clientSessionId, userActive);
  if (result.tookOver) {
    console.log("[Session] Write lock taken over by a freshly-booted session");
  }
  // Routes that leave the data as it was (a backup copy, compacting the
  // database) can run for minutes and a page booting meanwhile reads the
  // same data, so they are not counted.
  if (result.ok && changesData) startSessionWrite(c, replacesData);
  return result.ok;
}

// ── Session cookie issuance (F-0) ──────────────────────────────────────────
// Called once after JWT auth succeeds. Issues a long-lived cookie so that
// <img src="/api/asset/..."> requests can be authenticated without JS.

sessionApp.get("/lock-status", (c) => {
  const id = c.req.header("x-session-id") ?? "";
  // During an account import every open page reloads into the import screen.
  return c.json({ state: accountImportBlocking() ? "stale" : sessionLock.peek(id) });
});

// "Keep using this tab" from the deactivated dialog: hands the write lock to
// the id the tab boots with after its reload (session-lock.ts claim()).
sessionApp.post("/claim", async (c) => {
  if (accountImportBlocking()) {
    return c.json({ error: "A RisuAI account import is in progress", code: "ACCOUNT_IMPORT_ACTIVE" }, 423);
  }
  const id = c.req.header("x-session-id");
  if (!id) return c.json({ error: "Missing session id" }, 400);
  if (!sessionLock.claim(id)) return c.json({ error: "Session id already in use" }, 409);
  // Writes accepted before the claim may still be under way. Answer once
  // they have landed, so the reload that follows reads them instead of a
  // copy it would later save over them: it boots as the holder, so no
  // stale check would stop it. If they take too long, refuse and give the
  // lock back; the client then keeps its old id and that page stays stale.
  if (!(await whenSessionWritesIdle(() => {}))) {
    sessionLock.unclaim(id);
    return c.json({ error: "Earlier writes are still in progress" }, 503);
  }
  await queueStorageOperation(async () => {});
  console.log("[Session] Write lock claimed by user request");
  return c.json({ ok: true });
});

sessionApp.post("/", async (c) => {
  const clientSessionId = c.req.header("x-session-id");
  if (clientSessionId) {
    // Registers the boot; takes the lock only if nobody holds it. The page
    // reads its data after this answer, so writes still under way land
    // first; if they take too long, the boot counts as stale.
    const register = () => sessionLock.register(clientSessionId);
    if (!(await whenSessionWritesIdle(register))) sessionLock.register(clientSessionId, true);
    console.log("[Session] Session boot registered");
  }
  const token = nodeCrypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  sessions.set(token, expiresAt);
  // Prune stale sessions (bounded by single-user usage, safe to do inline)
  for (const [t, exp] of sessions) {
    if (exp < Date.now()) sessions.delete(t);
  }
  saveSessions();
  const maxAge = 7 * 24 * 60 * 60; // seconds
  c.res.headers.set(
    "Set-Cookie",
    `risu-session=${token}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}; Path=/`,
  );
  return c.json({ ok: true });
});
