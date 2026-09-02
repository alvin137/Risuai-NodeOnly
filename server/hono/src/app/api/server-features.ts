import { Hono } from "hono";
import { getConnInfo } from "hono/bun";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export const serverFeaturesApp = new Hono();
const UPDATE_CHECK_DISABLED = process.env.RISU_UPDATE_CHECK === "false";
const UPDATE_CHECK_URL = process.env.RISU_UPDATE_URL || "https://risu-update-worker.nodridan.workers.dev/check";
const PUBLIC_STATS_URL = UPDATE_CHECK_URL.replace(/\/check$/, "/api/public-stats");
const SUPPORTERS_URL = UPDATE_CHECK_URL.replace(/\/check$/, "/supporters");
const SUPPORTER_NAME_URL = UPDATE_CHECK_URL.replace(/\/check$/, "/patreon/name");

serverFeaturesApp.post("/termux-notify", async (c) => {
  const forwarded = c.req.header("x-forwarded-for");
  let address = "";
  try { address = String(getConnInfo(c).remote.address || ""); } catch {}
  const loopback = !forwarded && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
  if (!loopback) return c.json({ error: "localhost only" }, 403);
  const prefix = process.env.PREFIX;
  if (!prefix) return c.json({ error: "Termux environment not available" }, 503);
  const executable = path.join(prefix, "bin", "termux-notification");
  if (!existsSync(executable)) return c.json({ error: "termux-notification not installed" }, 503);
  const body = await c.req.json<any>();
  const elapsedMs = Number(body?.elapsedMs);
  const elapsedText = Number.isFinite(elapsedMs) ? `${(elapsedMs / 1000).toFixed(1)}s` : "time unavailable";
  const character = typeof body?.character === "string" ? body.character.trim().slice(0, 80) : "";
  const code = await new Promise<number>((resolve) => {
    const child = spawn(executable, ["--id", "8472", "--title", character ? `PocketRisu · ${character}` : "PocketRisu", "--content", `Response complete · ${elapsedText}`, "--priority", "high", "--sound"], { stdio: "ignore" });
    child.once("error", () => resolve(-1));
    child.once("close", (value) => resolve(value ?? -1));
  });
  return code === 0 ? c.json({ ok: true }) : c.json({ ok: false, error: "notification failed" }, 500);
});

serverFeaturesApp.get("/public-stats", async (c) => {
  try {
    const response = await fetch(PUBLIC_STATS_URL);
    return response.ok ? c.json(await response.json()) : c.json({ error: "upstream error" }, response.status as any);
  } catch { return c.json({ error: "fetch failed" }, 502); }
});

let supportersCache: { at: number; data: any } = { at: 0, data: null };
serverFeaturesApp.get("/supporters", async (c) => {
  if (UPDATE_CHECK_DISABLED) return c.json({ disabled: true, supporters: [], tiers: [] });
  if (supportersCache.data && Date.now() - supportersCache.at < 60_000) return c.json(supportersCache.data);
  try {
    const response = await fetch(SUPPORTERS_URL);
    if (!response.ok) return c.json({ error: "upstream error" }, response.status as any);
    const data: any = await response.json(); data.nameUrl = SUPPORTER_NAME_URL;
    supportersCache = { at: Date.now(), data };
    return c.json(data);
  } catch { return c.json({ error: "fetch failed" }, 502); }
});
