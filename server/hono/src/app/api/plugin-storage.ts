import { Hono } from "hono";
import { pluginStorage } from "../../utils/plugin-storage-store.js";

export const pluginStorageApp = new Hono();

pluginStorageApp.get("/index", (c) => c.json({
  entries: pluginStorage.list(),
  migrated: pluginStorage.isMigrated(),
}));

pluginStorageApp.get("/all", (c) => {
  // Pull-based, so a slow client applies backpressure instead of the whole
  // dump being buffered in memory.
  const entries = pluginStorage.entriesRaw();
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = entries.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(`${JSON.stringify([next.value.key, next.value.text])}\n`));
    },
  });
  const headers: Record<string, string> = { "content-type": "application/x-ndjson; charset=utf-8" };
  // The global compress() skips NDJSON (the streaming endpoints need their
  // heartbeats unbuffered), but this dump is a bulk transfer the client reads
  // to the end, and long-term-memory plugins push it to hundreds of MB of
  // text — over a remote link gzip pays off (#93).
  if (/\bgzip\b/.test(c.req.header("accept-encoding") ?? "")) {
    headers["content-encoding"] = "gzip";
    return new Response(body.pipeThrough(new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>), { headers });
  }
  return new Response(body, { headers });
});
