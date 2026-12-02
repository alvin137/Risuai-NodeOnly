import { expect, test } from "bun:test";
import { createSessionLock, type SessionHolder } from "./session-lock.js";

test("persisted revocation rejects the former holder after restart", () => {
  let stored: SessionHolder = null;
  let time = 1000;
  const start = () => createSessionLock({
    now: () => ++time,
    initialActive: stored,
    onActiveChange: (holder) => { stored = structuredClone(holder); },
  });
  const before = start();
  before.register("pc");
  before.checkWrite("pc");
  before.revokeAll();
  const after = start();
  expect(after.checkWrite("pc", true).ok).toBe(false);
  after.register("reloaded");
  expect(after.checkWrite("reloaded", true).tookOver).toBe(true);
});

test("claim rollback and holder writes are persisted; passive writes do not change the holder", () => {
  const changes: SessionHolder[] = [];
  let time = 0;
  const lock = createSessionLock({
    now: () => ++time,
    onActiveChange: (holder) => changes.push(structuredClone(holder)),
  });
  lock.register("pc");
  lock.checkWrite("pc");
  lock.register("phone");
  expect(lock.checkWrite("phone")).toMatchObject({ ok: true, passive: true });
  expect(changes).toHaveLength(2);
  expect(changes[1]!.lastWriteAt).toBeGreaterThan(changes[0]!.lastWriteAt);
  expect(lock.claim("next")).toBe(true);
  lock.unclaim("next");
  lock.revokeAll();
  expect(changes.map((holder) => holder?.id ?? null)).toEqual(["pc", "pc", "next", "pc", null]);
});

test("malformed persisted holders leave a free lock", () => {
  for (const initialActive of [null, 42, "pc", {}, { id: 5, lastWriteAt: 1 }, { id: "", lastWriteAt: 1 }, { id: "pc", lastWriteAt: NaN }, { id: "pc" }]) {
    const lock = createSessionLock({ initialActive });
    expect(lock.activeId()).toBeNull();
    expect(lock.checkWrite("first").ok).toBe(true);
  }
});
