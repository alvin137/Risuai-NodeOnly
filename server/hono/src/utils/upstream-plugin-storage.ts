// Upstream RisuAI keeps V3 plugin storage in cold storage. Two layouts reach
// NodeOnly through .bin backups and copied save folders:
//
//  - cad8595a: pluginCustomStorage._coldplugin = { key: coldId }, one cold
//    item per value.
//  - 68b5d032c (v2026.10.210+): pluginCustomStorage._coldpluginIndex = the
//    cold id of an index item { type: 'risu-plugin-storage-index', version: 1,
//    entries: [{ k, s?, l? }], trash: [...] }. `s` is the value's JSON text,
//    `l` the cold id of a large value kept in its own item. Upstream moves
//    every user with plugin data to this layout on first boot.
//
// NodeOnly keeps plugin storage as plain keys in kv, so both layouts are
// folded back into keys here (migration only; the upstream runtime layout is
// never written). Cold items are never deleted, and whatever cannot be
// restored comes back as a recovery record for the caller to keep outside
// the plugin key space.

export const LEGACY_MAP_KEY = '_coldplugin';
export const INDEX_KEY = '_coldpluginIndex';
export const RESERVED_KEYS: readonly string[] = Object.freeze([INDEX_KEY, LEGACY_MAP_KEY]);
export const INDEX_TYPE = 'risu-plugin-storage-index';
const INDEX_VERSION = 1;
// Shadowed values stay in their cold items, so only a sample of the keys is
// recorded as a hint.
const SHADOWED_SAMPLE_LIMIT = 200;

function hasOwn(obj: object, key: string) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isReservedKey(key: string) {
    return RESERVED_KEYS.includes(key);
}

export function hasReservedKeys(storage: unknown): storage is Record<string, any> {
    return isPlainObject(storage) && RESERVED_KEYS.some((key) => hasOwn(storage, key));
}

// Throws when the index item is missing or not a layout this code knows, so
// an unknown future version is reported instead of being half-read.
function readIndexEntries(pointer: string, readCold: (id: string) => unknown) {
    const index = readCold(pointer);
    if (index === undefined) throw new Error('index item not found');
    if (!isPlainObject(index) || index.type !== INDEX_TYPE) throw new Error('not a plugin storage index');
    if (index.version !== INDEX_VERSION) throw new Error(`unsupported index version ${index.version}`);
    if (!Array.isArray(index.entries) || !Array.isArray(index.trash)) throw new Error('malformed index');
    const entries = new Map<string, { large?: string; json?: string }>();
    for (const entry of index.entries) {
        if (typeof entry?.k !== 'string') continue;
        // Same precedence as upstream's PluginStorageStore: a large item wins
        // over inline JSON, and a repeated key keeps its last entry.
        if (typeof entry.l === 'string') entries.set(entry.k, { large: entry.l });
        else if (typeof entry.s === 'string') entries.set(entry.k, { json: entry.s });
    }
    return { entries, trashCount: index.trash.length };
}

function sample(keys: string[]) {
    return keys.length > SHADOWED_SAMPLE_LIMIT ? keys.slice(0, SHADOWED_SAMPLE_LIMIT) : keys;
}

/**
 * Folds the upstream layouts found under the reserved keys of `storage` back
 * into plain plugin keys. Nothing is written; the caller applies `assign`.
 *
 * @param {object} storage pluginCustomStorage-shaped object; only its
 *   reserved keys are read.
 * @param {object} opts
 * @param {(id: string) => unknown} opts.readCold parsed cold item, or
 *   undefined when it does not exist; may throw when it cannot be read.
 * @param {(key: string) => boolean} opts.isPresent whether `key` already holds
 *   a live value that wins over the cold copies.
 * @param {string} opts.source recorded with the recovery entry.
 * @returns {{ assign: Array<[string, unknown]>, record: object|null, restored: number, failed: number }}
 */
export type UpstreamPluginStorageResult = {
    assign: Array<[string, unknown]>;
    record: Record<string, any> | null;
    restored: number;
    failed: number;
};

export function resolveUpstreamPluginStorage(
    storage: Record<string, any>,
    { readCold, isPresent, source }: { readCold: (id: string) => unknown; isPresent: (key: string) => boolean; source: string },
): UpstreamPluginStorageResult {
    const assign: Array<[string, unknown]> = [];
    const assigned = new Set<string>();
    const record: Record<string, any> = { source, at: Date.now() };
    let failed = 0;
    let keepRecord = false;

    let indexEntries = new Map<string, { large?: string; json?: string }>();
    const hasPointer = hasOwn(storage, INDEX_KEY);
    if (hasPointer) {
        const pointer = storage[INDEX_KEY];
        record.pointer = pointer;
        keepRecord = true;
        if (typeof pointer !== 'string' || !pointer) {
            record.pointerError = 'invalid pointer';
            failed++;
        } else {
            try {
                const read = readIndexEntries(pointer, readCold);
                indexEntries = read.entries;
                record.trashCount = read.trashCount;
            } catch (err: any) {
                record.pointerError = String(err?.message || err);
                failed++;
            }
        }
    }

    const shadowedIndex: string[] = [];
    const failedEntries: Array<{ k: string; l?: string }> = [];
    for (const [key, entry] of indexEntries) {
        if (isReservedKey(key)) continue;
        if (isPresent(key)) {
            shadowedIndex.push(key);
            continue;
        }
        try {
            let value;
            if (entry.large !== undefined) {
                value = readCold(entry.large);
                if (value === undefined) throw new Error('large item not found');
            } else {
                value = JSON.parse(entry.json!);
            }
            assign.push([key, value]);
            assigned.add(key);
        } catch {
            failedEntries.push(entry.large !== undefined ? { k: key, l: entry.large } : { k: key });
            failed++;
        }
    }

    const legacyFailed: Record<string, unknown> = {};
    const shadowedLegacy: string[] = [];
    if (hasOwn(storage, LEGACY_MAP_KEY)) {
        const legacyMap = storage[LEGACY_MAP_KEY];
        if (!isPlainObject(legacyMap)) {
            record.invalidLegacyMap = legacyMap;
            keepRecord = true;
        } else {
            // The per-key map predates the index, and a present key of the
            // same name was written after upstream moved it (an older build,
            // a V2 plugin), so both are newer — upstream's migrateLegacy drops
            // such a legacy entry unread. Its cold row is left in place.
            for (const key of Object.keys(legacyMap)) {
                const id = legacyMap[key];
                if (isReservedKey(key)) continue;
                if (indexEntries.has(key) || assigned.has(key) || isPresent(key)) {
                    shadowedLegacy.push(key);
                    continue;
                }
                let value;
                try {
                    value = typeof id === 'string' && id ? readCold(id) : undefined;
                } catch {
                    value = undefined;
                }
                if (value === undefined) {
                    legacyFailed[key] = id;
                    failed++;
                    continue;
                }
                assign.push([key, value]);
                assigned.add(key);
            }
        }
    }

    if (failedEntries.length > 0) record.failedEntries = failedEntries;
    if (Object.keys(legacyFailed).length > 0) record.legacyFailed = legacyFailed;
    if (shadowedIndex.length > 0) {
        record.shadowedIndexCount = shadowedIndex.length;
        record.shadowedIndexKeys = sample(shadowedIndex);
    }
    if (shadowedLegacy.length > 0) {
        record.shadowedLegacyCount = shadowedLegacy.length;
        record.shadowedLegacyKeys = sample(shadowedLegacy);
    }
    if (failed > 0 || shadowedIndex.length > 0 || shadowedLegacy.length > 0) keepRecord = true;

    return { assign, record: keepRecord ? record : null, restored: assign.length, failed };
}
