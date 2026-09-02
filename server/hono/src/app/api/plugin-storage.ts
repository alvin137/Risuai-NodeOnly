import { Hono } from "hono";
import { stream } from "hono/streaming";
import { pluginStorage } from "../../utils/plugin-storage-store.js";

export const pluginStorageApp = new Hono();

pluginStorageApp.get("/index", (c) => c.json({
  entries: pluginStorage.list(),
  migrated: pluginStorage.isMigrated(),
}));

pluginStorageApp.get("/all", (c) => {
  c.header("content-type", "application/x-ndjson; charset=utf-8");
  return stream(c, async (output) => {
    for (const entry of pluginStorage.entriesRaw()) {
      await output.write(`${JSON.stringify([entry.key, entry.text])}\n`);
    }
  });
});
