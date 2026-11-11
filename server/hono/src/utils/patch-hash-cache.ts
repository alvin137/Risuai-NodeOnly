const PRIME_MULTIPLIER = 31;
const SEED_OBJECT = 17;

export function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

export function collectTouchedTopLevelKeys(patch: unknown) {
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

export function createPatchHashCache(calculateHash: (value: unknown) => number) {
  type HashState = { valueHashes: Map<string, number> | null; fullHash: number | null };
  const states = new WeakMap<object, HashState>();
  const isObjectRoot = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

  const buildState = (database: unknown): HashState => {
    if (!isObjectRoot(database)) return { valueHashes: null, fullHash: calculateHash(database) };
    const valueHashes = new Map<string, number>();
    for (const key in database) valueHashes.set(key, calculateHash(database[key]));
    return { valueHashes, fullHash: null };
  };
  const getState = (database: unknown) => {
    if (!isObjectRoot(database)) return buildState(database);
    let state = states.get(database);
    if (!state) {
      state = buildState(database);
      states.set(database, state);
    }
    return state;
  };
  const compose = (database: unknown, state: HashState) => {
    if (!isObjectRoot(database) || state.valueHashes === null) return state.fullHash ?? calculateHash(database);
    let rootHash = SEED_OBJECT;
    for (const key in database) {
      let valueHash = state.valueHashes.get(key);
      if (valueHash === undefined && !state.valueHashes.has(key)) {
        valueHash = calculateHash(database[key]);
        state.valueHashes.set(key, valueHash);
      }
      rootHash += Math.imul(calculateHash(key), PRIME_MULTIPLIER) + valueHash!;
    }
    return rootHash >>> 0;
  };

  return {
    hash(database: unknown) {
      return compose(database, getState(database));
    },
    // Per-root-key hashes in the same form the client keeps in its
    // hashBlocks, so a 409 can name the keys that diverged instead of only
    // reporting that the whole document did. Fills any missing entries.
    keyHashes(database: unknown) {
      const out: Record<string, number> = {};
      if (!isObjectRoot(database)) return out;
      const state = getState(database);
      if (state.valueHashes === null) return out;
      for (const key in database) {
        let valueHash = state.valueHashes.get(key);
        if (valueHash === undefined && !state.valueHashes.has(key)) {
          valueHash = calculateHash(database[key]);
          state.valueHashes.set(key, valueHash);
        }
        out[key] = valueHash!;
      }
      return out;
    },
    update(previousDatabase: unknown, nextDatabase: unknown, patch: unknown) {
      if (!isObjectRoot(nextDatabase)) return calculateHash(nextDatabase);
      const previousState = isObjectRoot(previousDatabase) ? getState(previousDatabase) : null;
      const { keys, touchesRoot } = collectTouchedTopLevelKeys(patch);
      let nextState: HashState;
      if (touchesRoot || !previousState || previousState.valueHashes === null) {
        nextState = buildState(nextDatabase);
      } else {
        const valueHashes = new Map(previousState.valueHashes);
        for (const key of keys) {
          if (Object.prototype.hasOwnProperty.call(nextDatabase, key)) valueHashes.set(key, calculateHash(nextDatabase[key]));
          else valueHashes.delete(key);
        }
        nextState = { valueHashes, fullHash: null };
      }
      states.set(nextDatabase, nextState);
      return compose(nextDatabase, nextState);
    },
  };
}
