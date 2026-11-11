import { Hono } from "hono";
import {
  assetManifestStore,
  computeBufferEtag,
  dbCache,
  DB_HEX_KEY,
  ensureDatabaseCache,
  queueStorageOperation,
  scheduleDatabasePersist,
  setDbetag,
} from "../../utils/asset.util.js";
import { assetManifestSummary, characterOwnerId, moduleOwnerId, personaOwnerId } from "../../utils/asset-manifest-migration.js";
import { encodeRisuSaveLegacy } from "../../utils/util.js";
import { checkActiveSession } from "../session.js";
import { databasePatchHashCache } from "./patch.js";

export const assetManifestApp = new Hono();

assetManifestApp.get("/stats", (c) => c.json({
  ...assetManifestStore.stats(),
  migration: assetManifestStore.listMigrationState(),
  runtime: dbCache[DB_HEX_KEY] ? assetManifestSummary(dbCache[DB_HEX_KEY]) : null,
}));

assetManifestApp.get("/owner/:kind/:ownerId", (c) => {
  const { kind, ownerId } = c.req.param();
  try {
    const descriptor = assetManifestStore.getLiveDescriptor(kind, ownerId);
    return descriptor
      ? c.json({ ...descriptor, ownerKind: kind, ownerId })
      : c.json({ error: "Asset manifest owner not found" }, 404);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }
});

assetManifestApp.get("/:manifestId", (c) => {
  const page = assetManifestStore.getPage(c.req.param("manifestId"), {
    offset: Number(c.req.query("offset")),
    limit: Number(c.req.query("limit")),
    search: c.req.query("search") || "",
  });
  if (!page) return c.json({ error: "Asset manifest not found" }, 404, { "Cache-Control": "no-store" });
  // Manifest ids are content-addressed, so a page for a given id and query
  // never changes: let the browser keep it across reloads. The client's
  // in-memory manifest cache is cold on every page load, and re-downloading
  // every page over a remote link is what made chat entry slow. The page JSON
  // shape is part of the manifest format — bump MANIFEST_FORMAT_VERSION (the
  // client sends it as `v`) when changing it, so stale cached pages are never
  // read by newer code. `private`: the route is auth-gated, so only the
  // browser may keep it.
  return c.json(page, 200, { "Cache-Control": "private, max-age=31536000, immutable" });
});

assetManifestApp.post("/resolve", async (c) => {
  const body = await c.req.json<any>();
  const owners = Array.isArray(body?.owners) ? body.owners : [];
  const names = Array.isArray(body?.names) ? body.names : [];
  if (owners.length > 200 || names.length > 1000) return c.json({ error: "Too many asset manifest owners or names" }, 413);
  const fuzzy = new Set<string>();
  const resolved = assetManifestStore.resolveNames(owners, names, { maxDistance: body?.maxDistance, fuzzyNamesOut: fuzzy });
  return c.json({ resolved, fuzzy: [...fuzzy] });
});

function locate(database: any, kind: string, ownerId: string) {
  if (kind === "module") return { collectionKey: "modules", index: (database.modules || []).findIndex((v: any, i: number) => moduleOwnerId(v, i) === ownerId), key: "assetManifest", nested: false };
  if (kind === "character") return { collectionKey: "characters", index: (database.characters || []).findIndex((v: any, i: number) => characterOwnerId(v, i) === ownerId), key: "additionalAssetManifest", nested: false };
  if (kind === "persona-module") return { collectionKey: "personas", index: (database.personas || []).findIndex((v: any, i: number) => personaOwnerId(v, i) === ownerId), key: "assetManifest", nested: true };
  return null;
}

assetManifestApp.patch("/owner/:kind/:ownerId", async (c) => {
  if (!checkActiveSession(c)) return c.json({ error: "Session deactivated" }, 423);
  const { kind, ownerId } = c.req.param();
  const body = await c.req.json<any>();
  try {
    const descriptor = await queueStorageOperation(async () => {
      const current = await ensureDatabaseCache() as any;
      if (!current) throw Object.assign(new Error("Database not found"), { code: "MANIFEST_VALIDATION" });
      const location = locate(current, kind, ownerId);
      if (!location || location.index < 0) throw Object.assign(new Error(`Asset manifest owner not found: ${kind}/${ownerId}`), { code: "MANIFEST_VALIDATION" });
      const nextDescriptor = assetManifestStore.applyOperations(kind, ownerId, body?.expectedManifestId, body?.operations);
      const enriched = { ...nextDescriptor, ownerKind: kind, ownerId };
      const list = current[location.collectionKey].slice();
      const owner = list[location.index];
      list[location.index] = location.nested
        ? { ...owner, embeddedModule: { ...owner.embeddedModule, [location.key]: enriched } }
        : { ...owner, [location.key]: enriched };
      const next = { ...current, [location.collectionKey]: list };
      databasePatchHashCache.update(current, next, [{
        op: "replace",
        path: `/${location.collectionKey}`,
        value: next[location.collectionKey],
      }]);
      dbCache[DB_HEX_KEY] = next;
      setDbetag(computeBufferEtag(Buffer.from(encodeRisuSaveLegacy(next))));
      scheduleDatabasePersist("asset-manifest");
      return enriched;
    });
    return c.json(descriptor);
  } catch (error: any) {
    if (error?.code === "MANIFEST_CONFLICT") return c.json({ error: error.message, current: error.current ? { ...error.current, ownerKind: kind, ownerId } : null }, 409);
    if (error?.code === "MANIFEST_VALIDATION") return c.json({ error: error.message }, 400);
    throw error;
  }
});
