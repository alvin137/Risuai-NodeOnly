import path from "node:path";
import nodeCrypto from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Hono } from "hono";
import type { Context, HonoRequest, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { createSessionLock } from "../utils/session-lock.js";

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
export const sessionLock = createSessionLock();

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

/**
 * Check Header "x-session-id".
 * If no session ID provided, allow by default (for clients without session support).
 * The lock implementation distinguishes fresh, passive and stale writers.
 * @param {Context} c - Hono context
 * @returns {boolean} - true if request is allowed to proceed, false if it should be rejected with 423
 */
export function checkActiveSession(
  c: Context,
  { allowDuringAccountImport = false } = {},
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

sessionApp.post("/", async (c) => {
  const clientSessionId = c.req.header("x-session-id");
  if (clientSessionId) {
    sessionLock.register(clientSessionId);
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
