// Review state belongs to one staged batch, independent of file edits and target changes.
export const metadataLabels = {
  vendor: "厂商", series: "芯片系列", model: "具体型号", sdk: "SDK 名称", version: "SDK 版本",
};

export function createMetadataReview(groups = []) {
  return {
    groups,
    index: 0,
    onlyGroup: false,
    confirmed: new Map(),
    enabled: true,
    conflictsOnly: false,
  };
}

export function reviewValues(review, group) {
  const saved = review.confirmed.get(group);
  return saved ?? Object.fromEntries(Object.keys(metadataLabels).map(key => [
    key, review.enabled ? group.fields[key].value ?? "" : "",
  ]));
}

export function needsMetadataReview(review, group) {
  return !review.confirmed.has(group) && Object.values(group.fields).some(field => field.conflict);
}

export function confirmedImports(review) {
  return review.groups.flatMap((source, group) => {
    if (review.onlyGroup && group !== review.index) return [];
    const values = review.confirmed.get(source);
    return values ? [{ group, values }] : [];
  });
}

// Scope both preview and commit using the original item IDs, never an editable filename.
export function selectImportItems(review, all, overrides) {
  if (!review.onlyGroup) return { items: all, overrides: { ...overrides } };
  const ids = new Set(review.groups[review.index].itemIds);
  const selected = { ...overrides };
  for (const item of all) {
    if (!ids.has(item.id)) selected[item.id] = { category: "ignore" };
  }
  return { items: all.filter(item => ids.has(item.id)), overrides: selected };
}

export function packFromMetadata({ vendor, series, model, sdk, version }) {
  const name = model || series || sdk;
  const details = [vendor, series, model, sdk].filter(v => v && v !== name);
  if (version) details.push(`SDK 版本 ${version}`);
  return { name, description: details.join(" · ") };
}

export function matchingChipPack({ model, series }, entries) {
  const normalize = value => value.toLowerCase().replace(/[-_. ]/g, "");
  const key = normalize(model || series);
  if (!key) return null;
  const matches = entries.filter(entry => entry.kind === "chip" && normalize(entry.slug) === key);
  return matches.length === 1 ? matches[0] : null;
}
