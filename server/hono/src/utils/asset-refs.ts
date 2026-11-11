// Asset reference walkers shared by the storage dashboard, the orphan sweep
// and the character archive index.

export function statsBasename(s: unknown): string {
  if (!s) return "";
  return String(s).replace(/\\/g, "/").split("/").pop() ?? "";
}

// Every stored asset reference reachable from the DB. Keep this aligned with
// the settings-only backup planner in backup.ts.
export function buildUncleanableSet(dbObj: any, { includeModuleAssets = true } = {}) {
  const set = new Set<string>();
  const add = (v: unknown) => {
    const bn = statsBasename(v);
    if (bn) set.add(bn);
  };
  if (!dbObj) return set;
  add(dbObj.customBackground);
  add(dbObj.userIcon);
  add(dbObj.messageSound);
  add(dbObj.translateSound);
  if (Array.isArray(dbObj.customSounds))
    for (const sound of dbObj.customSounds) add(sound?.path);
  add(dbObj.NAIImgConfig?.character_image);
  add(dbObj.NAIImgConfig?.image);
  add(dbObj.wavespeedImage?.reference_image);
  if (Array.isArray(dbObj.characters)) {
    for (const cha of dbObj.characters) {
      if (!cha) continue;
      add(cha.image);
      if (Array.isArray(cha.emotionImages))
        for (const em of cha.emotionImages) add(em?.[1]);
      if (Array.isArray(cha.additionalAssets))
        for (const em of cha.additionalAssets) add(em?.[1]);
      if (cha.vits?.files)
        for (const k of Object.keys(cha.vits.files)) add(cha.vits.files[k]);
      if (Array.isArray(cha.ccAssets))
        for (const a of cha.ccAssets) add(a?.uri);
      add(cha.gptSoVitsConfig?.ref_audio_data?.assetId);
    }
  }
  if (Array.isArray(dbObj.modules)) {
    for (const m of dbObj.modules) {
      if (includeModuleAssets && Array.isArray(m?.assets))
        for (const a of m.assets) add(a?.[1]);
      add(m?.icon);
    }
  }
  if (Array.isArray(dbObj.personas)) {
    for (const p of dbObj.personas) {
      add(p?.icon);
      add(p?.image);
      const embedded = p?.embeddedModule;
      if (includeModuleAssets && Array.isArray(embedded?.assets)) {
        for (const a of embedded.assets) add(a?.[1]);
      }
      add(embedded?.icon);
    }
  }
  if (Array.isArray(dbObj.characterOrder)) {
    for (const item of dbObj.characterOrder) {
      if (item && typeof item === "object" && "imgFile" in item)
        add(item.imgFile);
    }
  }
  if (dbObj.pluginCustomStorage && typeof dbObj.pluginCustomStorage === "object") {
    for (const value of Object.values(dbObj.pluginCustomStorage)) for (const ref of extractAssetRefs(value)) add(ref);
  }
  return set;
}

export function extractAssetRefs(value: unknown) {
  let text = "";
  try { text = typeof value === "string" ? value : JSON.stringify(value) || ""; } catch { return []; }
  return Array.from(text.matchAll(/assets[/\\][\w-]+\.\w+/g), (match) => match[0]);
}
