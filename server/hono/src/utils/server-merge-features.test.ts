import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createAssetManifestStore } from "./asset-manifest-store.js";
import { findAssetManifestLossOwners, hydrateAssetManifests, stripAssetManifests } from "./asset-manifest-migration.js";
import { createPatchHashCache } from "./patch-hash-cache.js";
import { clonePatchSnapshot } from "./patch-selective-clone.js";
import { createPluginStorageStore } from "./plugin-storage-store.js";

describe("patch optimization", () => {
  const hash = (value: unknown): number => {
    if (value === null) return 0;
    if (typeof value === "number") return value >>> 0;
    if (typeof value === "string") return [...value].reduce((sum, char) => (Math.imul(sum, 31) + char.charCodeAt(0)) >>> 0, 0);
    if (Array.isArray(value)) return value.reduce((sum, item) => (sum + hash(item)) >>> 0, 1);
    let result = 17;
    for (const key in value as any) result += Math.imul(hash(key), 31) + hash((value as any)[key]);
    return result >>> 0;
  };

  it("clones only touched top-level branches and keeps the cached hash exact", () => {
    const previous = { characters: [{ name: "old" }], settings: { theme: "dark" } };
    const patch = [{ op: "replace", path: "/characters/0/name", value: "new" }];
    const next = clonePatchSnapshot(previous, patch);
    (next.characters[0] as any).name = "new";
    expect(next.characters).not.toBe(previous.characters);
    expect(next.settings).toBe(previous.settings);
    expect(previous.characters[0]!.name).toBe("old");
    const cache = createPatchHashCache(hash);
    expect(cache.hash(previous)).toBe(hash(previous));
    expect(cache.update(previous, next, patch)).toBe(hash(next));
  });
});

describe("asset manifests", () => {
  it("stores immutable revisions, strips and hydrates legacy arrays", () => {
    const database = new Database(":memory:");
    const store = createAssetManifestStore(database, { maxCacheBytes: 1024 * 1024 });
    const source = { modules: [{ id: "m1", assets: [["hero.png", "assets/hero.png", "png"]] }] };
    const stripped: any = stripAssetManifests(source, store).db;
    expect(stripped.modules[0].assets).toBeUndefined();
    expect(stripped.modules[0].assetManifest.count).toBe(1);
    const hydrated: any = hydrateAssetManifests(stripped, store);
    expect(hydrated.modules[0].assets).toEqual(source.modules[0]!.assets);
    hydrated.modules[0].assets[0][0] = "mutated";
    expect(store.getItemsByOwner("module", "m1")?.[0]![0]).toBe("hero.png");
    expect(findAssetManifestLossOwners(stripped, { modules: [{ id: "m1" }] })).toHaveLength(1);
    database.close();
  });

  it("resolves exact names before fuzzy names", () => {
    const database = new Database(":memory:");
    const store = createAssetManifestStore(database);
    store.putManifest("module", "m", [["smile.png", "assets/exact.png"]]);
    const fuzzy = new Set<string>();
    expect(store.resolveNames([{ kind: "module", ownerId: "m" }], ["smile.png"], { fuzzyNamesOut: fuzzy })).toEqual({ "smile.png": "assets/exact.png" });
    expect(fuzzy.size).toBe(0);
    database.close();
  });

  it("verifies persisted bytes even when the manifest cache is warm", () => {
    const database = new Database(":memory:");
    const store = createAssetManifestStore(database);
    const descriptor = store.putManifest("module", "m", [["safe.png", "assets/safe.png"]]);
    expect(store.loadItems(descriptor.id)).toHaveLength(1);
    database.query("UPDATE asset_manifests SET payload=? WHERE manifest_id=?")
      .run(Buffer.from("corrupt"), descriptor.id);
    expect(store.verifyManifest(descriptor.id).ok).toBe(false);
    expect(() => store.putManifest("module", "m", [["safe.png", "assets/safe.png"]]))
      .toThrow();
    database.close();
  });

  it("rejects stale edits and treats prototype-like names as data", () => {
    const database = new Database(":memory:");
    const store = createAssetManifestStore(database);
    const first = store.putManifest("module", "m", [["__proto__", "assets/proto"]]);
    const second = store.applyOperations("module", "m", first.id, [{ type: "append", item: ["next", "assets/next"] }]);
    expect(() => store.applyOperations("module", "m", first.id, [{ type: "remove", index: 0 }]))
      .toThrow("revision conflict");
    const resolved = store.resolveNames([{ kind: "module", ownerId: "m" }], ["__proto__"]);
    expect(Object.hasOwn(resolved, "__proto__")).toBe(true);
    expect(resolved["__proto__"]).toBe("assets/proto");
    expect(second.id).not.toBe(first.id);
    database.close();
  });
});

describe("plugin storage", () => {
  function makeStore() {
    const database = new Database(":memory:");
    database.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value BLOB NOT NULL, updated_at INTEGER NOT NULL)");
    const get = database.query("SELECT value FROM kv WHERE key=?");
    const set = database.query("INSERT OR REPLACE INTO kv(key,value,updated_at) VALUES(?,?,?)");
    const del = database.query("DELETE FROM kv WHERE key=?");
    const prefix = database.query("SELECT key,LENGTH(value) size FROM kv WHERE key LIKE ? ESCAPE '\\'");
    const delPrefix = database.query("DELETE FROM kv WHERE key LIKE ? ESCAPE '\\'");
    const escape = (value: string) => `${value.replace(/[\\%_]/g, "\\$&")}%`;
    const deps = {
      db: database,
      kvGet: (key: string) => (get.get(key) as any)?.value ?? null,
      kvSet: (key: string, value: Uint8Array) => set.run(key, value, Date.now()),
      kvDel: (key: string) => del.run(key),
      kvDelPrefix: (value: string) => delPrefix.run(escape(value)),
      kvListWithSizes: (value: string) => prefix.all(escape(value)) as Array<{ key: string; size: number }>,
      hasSnapshotBlob: () => true,
    };
    return { database, store: createPluginStorageStore(deps as any) };
  }

  it("migrates values and restores content-addressed snapshots", () => {
    const { database, store } = makeStore();
    const source = JSON.parse('{"pluginCustomStorage":{"__proto__":{"safe":true},"key":"value"}}');
    expect(store.migrateFromDb(source).migrated).toBe(true);
    expect(store.get("key")).toBe("value");
    expect(store.readAll()["__proto__"]).toEqual({ safe: true });
    store.snapshotTo("1");
    store.set("key", "changed");
    store.restoreFrom("1");
    expect(store.get("key")).toBe("value");
    database.close();
  });

  it("deduplicates unchanged snapshot values and collects them after the last snapshot", () => {
    const { database, store } = makeStore();
    store.set("key", { large: "x".repeat(1024) });
    store.snapshotTo("1");
    store.snapshotTo("2");
    expect((database.query("SELECT COUNT(*) count FROM kv WHERE key LIKE 'plugin-storage-blob/%'").get() as any).count).toBe(1);
    store.dropSnapshot("1");
    expect((database.query("SELECT COUNT(*) count FROM kv WHERE key LIKE 'plugin-storage-blob/%'").get() as any).count).toBe(1);
    store.dropSnapshot("2");
    expect((database.query("SELECT COUNT(*) count FROM kv WHERE key LIKE 'plugin-storage-blob/%'").get() as any).count).toBe(0);
    database.close();
  });
});
