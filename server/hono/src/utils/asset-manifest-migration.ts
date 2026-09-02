import { createHash } from "node:crypto";

type Store = ReturnType<typeof import("./asset-manifest-store.js").createAssetManifestStore>;
const fallbackOwnerId = (prefix: string, name: unknown, index: number) =>
  `${prefix}-${createHash("sha256").update(`${String(name || "")}\0${index}`).digest("hex").slice(0, 24)}`;
export const moduleOwnerId = (module: any, index: number) => String(module?.id || module?.namespace || fallbackOwnerId("module", module?.name, index));
export const characterOwnerId = (character: any, index: number) => String(character?.chaId || fallbackOwnerId("character", character?.name, index));
export const personaOwnerId = (persona: any, index: number) => String(persona?.id || persona?.personaId || fallbackOwnerId("persona", persona?.name, index));
const enrich = (descriptor: any, ownerKind: string, ownerId: string) => ({ ...descriptor, ownerKind, ownerId });

export function stripAssetManifests(dbObj: any, store: Store, { activate = true as boolean | "reconcile" } = {}) {
  if (!dbObj || typeof dbObj !== "object") return { db: dbObj, migrated: [] };
  const migrated: any[] = [], out = { ...dbObj };
  const putCanonical = (kind: string, ownerId: string, items: any[]) => {
    if (activate !== "reconcile") return store.putManifest(kind, ownerId, items, { activate });
    const candidate = store.putManifest(kind, ownerId, items, { activate: false });
    const live = store.getLiveDescriptor(kind, ownerId);
    return live?.id === candidate.id ? live : store.putManifest(kind, ownerId, items, { activate: true });
  };
  if (Array.isArray(dbObj.modules)) out.modules = dbObj.modules.map((module: any, index: number) => {
    if (!module || !Array.isArray(module.assets) || !module.assets.length) return module;
    const ownerId = moduleOwnerId(module, index);
    try { const d = enrich(putCanonical("module", ownerId, module.assets), "module", ownerId); const next = { ...module, assetManifest: d }; delete next.assets; migrated.push(d); return next; }
    catch (error) { store.recordMigrationFailure("module", ownerId, error); throw error; }
  });
  if (Array.isArray(dbObj.characters)) out.characters = dbObj.characters.map((character: any, index: number) => {
    if (!character || !Array.isArray(character.additionalAssets) || !character.additionalAssets.length) return character;
    const ownerId = characterOwnerId(character, index);
    try { const d = enrich(putCanonical("character", ownerId, character.additionalAssets), "character", ownerId); const next = { ...character, additionalAssetManifest: d }; delete next.additionalAssets; migrated.push(d); return next; }
    catch (error) { store.recordMigrationFailure("character", ownerId, error); throw error; }
  });
  if (Array.isArray(dbObj.personas)) out.personas = dbObj.personas.map((persona: any, index: number) => {
    const embedded = persona?.embeddedModule;
    if (!embedded || !Array.isArray(embedded.assets) || !embedded.assets.length) return persona;
    const ownerId = personaOwnerId(persona, index);
    try { const d = enrich(putCanonical("persona-module", ownerId, embedded.assets), "persona-module", ownerId); const nextEmbedded = { ...embedded, assetManifest: d }; delete nextEmbedded.assets; migrated.push(d); return { ...persona, embeddedModule: nextEmbedded }; }
    catch (error) { store.recordMigrationFailure("persona-module", ownerId, error); throw error; }
  });
  return { db: out, migrated };
}

function loadDescriptorItems(store: Store, descriptor: any) {
  if (!descriptor?.id) throw new Error("Asset manifest descriptor is missing an id");
  const verified: any = store.verifyManifest(descriptor.id);
  if (!verified.ok) throw new Error(`Asset manifest is unavailable or corrupt: ${descriptor.id}`);
  if (descriptor.version !== undefined && verified.version !== descriptor.version) throw new Error(`Asset manifest version mismatch: ${descriptor.id}`);
  if (descriptor.count !== undefined && verified.count !== descriptor.count) throw new Error(`Asset manifest count mismatch: ${descriptor.id}`);
  if (descriptor.sha256 && verified.sha256 !== descriptor.sha256) throw new Error(`Asset manifest hash mismatch: ${descriptor.id}`);
  if (descriptor.ownerKind && verified.ownerKind !== descriptor.ownerKind) throw new Error(`Asset manifest owner kind mismatch: ${descriptor.id}`);
  if (descriptor.ownerId && verified.ownerId !== descriptor.ownerId) throw new Error(`Asset manifest owner id mismatch: ${descriptor.id}`);
  return store.loadItems(descriptor.id);
}

export function hydrateAssetManifests(dbObj: any, store: Store) {
  if (!dbObj || typeof dbObj !== "object") return dbObj;
  const out = { ...dbObj };
  if (Array.isArray(dbObj.modules)) out.modules = dbObj.modules.map((module: any) => {
    if (!module?.assetManifest) return module;
    const next = { ...module, assets: loadDescriptorItems(store, module.assetManifest) }; delete next.assetManifest; return next;
  });
  if (Array.isArray(dbObj.characters)) out.characters = dbObj.characters.map((character: any) => {
    if (!character?.additionalAssetManifest) return character;
    const next = { ...character, additionalAssets: loadDescriptorItems(store, character.additionalAssetManifest) }; delete next.additionalAssetManifest; return next;
  });
  if (Array.isArray(dbObj.personas)) out.personas = dbObj.personas.map((persona: any) => {
    const embedded = persona?.embeddedModule;
    if (!embedded?.assetManifest) return persona;
    const nextEmbedded = { ...embedded, assets: loadDescriptorItems(store, embedded.assetManifest) }; delete nextEmbedded.assetManifest;
    return { ...persona, embeddedModule: nextEmbedded };
  });
  return out;
}

export function assetManifestSummary(dbObj: any) {
  const descriptors: any[] = [];
  for (const module of dbObj?.modules || []) if (module?.assetManifest) descriptors.push(module.assetManifest);
  for (const character of dbObj?.characters || []) if (character?.additionalAssetManifest) descriptors.push(character.additionalAssetManifest);
  for (const persona of dbObj?.personas || []) if (persona?.embeddedModule?.assetManifest) descriptors.push(persona.embeddedModule.assetManifest);
  return { manifests: descriptors.length, items: descriptors.reduce((sum, descriptor) => sum + (Number(descriptor.count) || 0), 0), descriptors };
}

export function findAssetManifestLossOwners(prevDb: any, nextDb: any) {
  if (!prevDb || !nextDb) return [];
  const losses: Array<{ kind: string; ownerId: string; index: number }> = [];
  const check = (kind: string, prev: any[], next: any[], ownerIdOf: (v: any, i: number) => string, hasDescriptor: (v: any) => boolean, hasInline: (v: any) => boolean) => {
    if (!Array.isArray(prev) || !Array.isArray(next)) return;
    const ids = new Set<string>(); prev.forEach((owner, index) => { if (hasDescriptor(owner)) ids.add(ownerIdOf(owner, index)); });
    next.forEach((owner, index) => { if (owner && typeof owner === "object") { const ownerId = ownerIdOf(owner, index); if (ids.has(ownerId) && !hasDescriptor(owner) && !hasInline(owner)) losses.push({ kind, ownerId, index }); } });
  };
  check("module", prevDb.modules, nextDb.modules, moduleOwnerId, (v) => !!v?.assetManifest, (v) => Array.isArray(v?.assets));
  check("character", prevDb.characters, nextDb.characters, characterOwnerId, (v) => !!v?.additionalAssetManifest, (v) => Array.isArray(v?.additionalAssets));
  check("persona", prevDb.personas, nextDb.personas, personaOwnerId, (v) => !!v?.embeddedModule?.assetManifest, (v) => Array.isArray(v?.embeddedModule?.assets));
  return losses;
}
