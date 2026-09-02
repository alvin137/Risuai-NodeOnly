import { decodePointerSegment } from "./patch-hash-cache.js";

export function collectPatchTopLevelKeys(patch: unknown) {
  const keys = new Set<string>();
  let touchesRoot = false;
  for (const op of Array.isArray(patch) ? patch : []) {
    for (const field of ["path", "from"] as const) {
      const pointer = op?.[field];
      if (typeof pointer !== "string") continue;
      if (pointer === "" || !pointer.startsWith("/")) {
        touchesRoot = true;
        continue;
      }
      const nextSlash = pointer.indexOf("/", 1);
      keys.add(decodePointerSegment(nextSlash === -1 ? pointer.slice(1) : pointer.slice(1, nextSlash)));
    }
  }
  return { keys, touchesRoot };
}

export function clonePatchSnapshot<T>(database: T, patch: unknown): T {
  if (database === null || typeof database !== "object" || Array.isArray(database)) return structuredClone(database);
  const { keys, touchesRoot } = collectPatchTopLevelKeys(patch);
  if (touchesRoot) return structuredClone(database);
  const snapshot = { ...database } as T;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(database, key)) {
      Object.defineProperty(snapshot, key, {
        value: structuredClone((database as Record<string, unknown>)[key]),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return snapshot;
}
