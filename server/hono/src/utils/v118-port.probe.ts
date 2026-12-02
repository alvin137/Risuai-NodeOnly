import assert from "node:assert/strict";
import { Database } from "bun:sqlite";

// The parent supplies a temporary cwd before any module opens its storage.
await import("../app/index.js");
const storage = await import("./db.js");
const assets = await import("./asset.util.js");
const utils = await import("./util.js");
const { kvGet, kvSet, kvList, db } = storage;
const { encodeRisuSaveLegacy: encode, decodeRisuSave: decode } = utils;
const DB_KEY = "database/database.bin";
const seed = (name: string) => ({ characters: [], modules: [], personas: [], name, pluginCustomStorage: {} });
const write = (value: unknown) => kvSet(DB_KEY, Buffer.from(encode(value)));
const snapshots = () => kvList("database/dbbackup-").filter(assets.isSnapshotKey).sort();
const mode = process.argv[2];

switch (mode) {
  case "snapshots": {
    // Simulate a clock reset after a restart with a snapshot from the future.
    const future = Math.round(Date.now() / 100) + 1_000_000;
    write(seed("old"));
    const previous = `database/dbbackup-${future}.bin`;
    storage.kvCopyValue(DB_KEY, previous);
    const now = Date.now;
    Date.now = () => 1_000_000;
    const first = assets.createBackupAndRotate({ force: true })!;
    write(seed("new"));
    const second = assets.createBackupAndRotate({ force: true })!;
    Date.now = now;
    assert.notEqual(first, second);
    assert.ok(Number(assets.snapshotPluginId(first)) > future);
    assert.ok(Number(assets.snapshotPluginId(second)) > Number(assets.snapshotPluginId(first)));
    assert.equal((await decode(kvGet(first)! ) as any).name, "old");
    assert.equal((await decode(kvGet(second)!) as any).name, "new");
    assert.equal(snapshots().length, 3);
    break;
  }
  case "import": {
    const { importBackupFromSource } = await import("../app/api/backup.js");
    write(seed("original-library"));
    kvSet(assets.SNAPSHOT_LIMIT_COUNT_KEY, Buffer.from("1"));
    const imported = { ...seed("imported"), pluginCustomStorage: { "plugin/key": "value" } };
    const data = Buffer.from(encode(imported));
    const name = Buffer.from("database.risudat");
    const header = Buffer.alloc(8 + name.length);
    header.writeUInt32LE(name.length, 0);
    name.copy(header, 4);
    header.writeUInt32LE(data.length, 4 + name.length);
    await importBackupFromSource([Buffer.concat([header, data])]);
    const keys = snapshots();
    assert.equal(keys.length, 2, "the pinned pre-import snapshot survives the one-snapshot limit");
    const contents = await Promise.all(keys.map(async (key) => (await decode(kvGet(key)!) as any).name));
    assert.ok(contents.includes("original-library"));
    assert.equal((await decode(kvGet(DB_KEY)!) as any).name, "imported");
    assets.trimSnapshotsToLimits();
    assert.equal(snapshots().length, 1, "pin is released after success");
    await assert.rejects(importBackupFromSource([Buffer.from([1, 2, 3])]));
    assets.trimSnapshotsToLimits();
    assert.equal(snapshots().length, 1, "pin is released after failure");
    break;
  }
  case "inlays": {
    const archive = await import("./archive.js");
    const { default: api } = await import("../app/api.js");
    write(seed("inlays"));
    const chats = [{ id: "chat", message: [{ role: "user", data: "{{inlay::shown}}", swipes: ["{{inlayed::other}}", "{{inlay::constructor}}"] }], scriptstate: { image: "{{inlayeddata::variable}}", number: 3 } }];
    const refs: Record<string, number> = Object.create(null);
    assert.equal(archive.addInlayRefCounts(refs, chats), 1);
    assert.equal(refs.shown, 1);
    assert.equal(refs.other, 1);
    assert.equal(refs.variable, 1);
    assert.equal(refs.constructor, 1);
    kvSet(archive.archiveKey("archived", 123), Buffer.from(encode({
      v: 1, archivedAt: 123, character: { chaId: "archived", chats },
    })));
    const meta = { v: 1, chaId: "archived", archivedAt: 123, assetRefs: [], inlayRefs: { shown: 1 } };
    kvSet(archive.archiveMetaKey("archived", 123), Buffer.from(JSON.stringify(meta)));
    const response = await api.request("/inlays/references");
    assert.equal(response.status, 200);
    const result: any = await response.json();
    assert.equal(result.refCounts.other, 1);
    assert.equal(result.refCounts.variable, 1);
    assert.equal(archive.readArchiveMeta("archived", 123)?.inlayRefsVersion, archive.INLAY_REFS_VERSION);
    // A missing archive payload keeps its old counts instead of losing them.
    kvSet(archive.archiveMetaKey("missing", 124), Buffer.from(JSON.stringify({ ...meta, chaId: "missing", archivedAt: 124, inlayRefs: { preserved: 2 } })));
    const fallback: any = await (await api.request("/inlays/references")).json();
    assert.equal(fallback.refCounts.preserved, 2);
    break;
  }
  case "jobs": {
    const { createModelJobs } = await import("./model-jobs.js");
    const jobs = createModelJobs({ saveDir: "save/job-test" });
    const journal = new Database("save/job-test/model-jobs.db");
    const insert = journal.query("INSERT INTO model_jobs(id,chat_id,status,kind,claimed,created_at,ended_at) VALUES(?,?,?,'main',0,?,?)");
    const now = Date.now(), old = now - 8 * 86400_000;
    insert.run("old-aborted", "a", "aborted", old, old);
    insert.run("recoverable", "r", "done", old, old);
    jobs.cleanupTerminalJobs();
    assert.equal(journal.query("SELECT id FROM model_jobs WHERE id='old-aborted'").get(), null);
    assert.ok(journal.query("SELECT id FROM model_jobs WHERE id='recoverable'").get());
    for (let i = 0; i < 60; i++) insert.run(`abort-${i}`, `a-${i}`, "aborted", now + i, now + i);
    jobs.cleanupTerminalJobs();
    assert.ok(journal.query("SELECT id FROM model_jobs WHERE id='recoverable'").get(), "aborted jobs cannot evict a recoverable response");
    assert.equal((journal.query("SELECT COUNT(*) n FROM model_jobs").get() as any).n, 50);
    jobs.close();
    journal.close();
    break;
  }
  case "path-validation":
    assert.equal(utils.isHex("__password"), false);
    assert.equal(utils.isHex(Buffer.from(DB_KEY).toString("hex")), true);
    break;
  case "session-write": {
    const { sessionLock } = await import("../app/session.js");
    sessionLock.register("old-phone");
    await Bun.sleep(2);
    sessionLock.register("current-pc");
    assert.equal(sessionLock.checkWrite("current-pc", true).ok, true);
    assert.equal(JSON.parse(Buffer.from(kvGet("config/session-lock")!).toString()).id, "current-pc");
    break;
  }
  case "session-read": {
    const { sessionLock } = await import("../app/session.js");
    assert.equal(sessionLock.activeId(), "current-pc");
    assert.equal(sessionLock.checkWrite("old-phone", true).ok, false);
    assert.equal(sessionLock.checkWrite("current-pc").ok, true);
    await Bun.sleep(2);
    sessionLock.register("reloaded-phone");
    assert.equal(sessionLock.checkWrite("reloaded-phone", true).tookOver, true);
    break;
  }
  case "shutdown-write":
    write(seed("before-shutdown"));
    await assets.ensureDatabaseCache();
    (assets.dbCache[assets.DB_HEX_KEY] as any).name = "saved-on-sighup";
    assets.scheduleDatabasePersist("test");
    process.kill(process.pid, "SIGHUP");
    await Bun.sleep(10_000);
    throw new Error("SIGHUP handler did not exit");
  case "shutdown-read":
    assert.equal((await decode(kvGet(DB_KEY)!) as any).name, "saved-on-sighup");
    break;
  default: throw new Error(`Unknown probe: ${mode}`);
}
db.close();
process.exit(0);
