import { Hono } from "hono";

import { checkActiveSession } from "../session.js";
import { addLogBatch, clearLogs, countLogs, queryLogs } from "./logs.js";

const LOGS_POST_MAX_ENTRIES = 1000;

export const serverLogsApp = new Hono();

const parseCsv = (value: string | undefined): string[] | undefined =>
  value ? value.split(",").filter(Boolean) : undefined;

const parseNumber = (value: string | undefined): number | undefined => {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

serverLogsApp.post("/", async (c) => {
  const body: unknown = await c.req.json();
  const entries = Array.isArray(body) ? body : [body];
  if (entries.length === 0) return c.json({ success: true, written: 0 });
  if (entries.length > LOGS_POST_MAX_ENTRIES) {
    return c.json(
      { error: `too many entries (max ${LOGS_POST_MAX_ENTRIES})` },
      413,
    );
  }

  const prepared = entries
    .filter(
      (entry): entry is Record<string, unknown> =>
        !!entry &&
        typeof entry === "object" &&
        typeof (entry as Record<string, unknown>).message === "string",
    )
    .map((entry) => ({
      timestamp:
        typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
      level: entry.level,
      origin: "client",
      message: entry.message,
      description: entry.description,
      source: entry.source,
      count: entry.count,
      platform: entry.platform,
      clientId: entry.clientId,
      userAgent: entry.userAgent,
    }));

  return c.json({ success: true, written: addLogBatch(prepared) });
});

serverLogsApp.get("/", (c) => {
  const query = c.req.query();
  const filters = {
    level: query.level,
    origin: query.origin,
    since: parseNumber(query.since),
    excludeLevels: parseCsv(query.exclude_levels),
    excludeOrigins: parseCsv(query.exclude_origins),
    excludeBackground: query.exclude_background === "1",
  };
  const rows = queryLogs({
    ...filters,
    beforeId: parseNumber(query.before_id),
    limit: parseNumber(query.limit),
  });
  return c.json({ success: true, content: rows, total: countLogs(filters) });
});

serverLogsApp.delete("/", (c) => {
  if (!checkActiveSession(c)) {
    return c.json({ error: "Session deactivated" }, 423);
  }
  clearLogs();
  return c.json({ success: true });
});
