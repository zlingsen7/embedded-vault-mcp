// Review state belongs to one staged batch, independent of file edits and target changes.
export const metadataLabels = {
  vendor: "厂商", series: "芯片系列", model: "具体型号", sdk: "SDK 名称", version: "SDK 版本",
};

const METADATA_KEYS = Object.keys(metadataLabels);
const PACK_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const emptyValues = () => Object.fromEntries(METADATA_KEYS.map(key => [key, ""]));

export function createMetadataReview(groups = []) {
  return {
    groups,
    index: 0,
    onlyGroup: false,
    confirmed: new Map(),
    dismissed: new Set(),
    enabled: true,
    conflictsOnly: false,
  };
}

export function hasDetectedMetadata(group) {
  if (!group?.fields) return false;
  return Object.values(group.fields).some(
    field => Boolean(field?.value) || (field?.candidates?.length ?? 0) > 0,
  );
}

export function hasBatchMetadata(review) {
  if (!review?.groups?.length) return false;
  return review.groups.some(group => hasDetectedMetadata(group) || review.confirmed.has(group));
}

export function reviewValues(review, group) {
  if (review.confirmed.has(group)) return review.confirmed.get(group);
  if (!review.enabled || review.dismissed.has(group)) return emptyValues();
  return Object.fromEntries(METADATA_KEYS.map(key => {
    const field = group.fields[key];
    return [key, field?.conflict ? "" : field?.value ?? ""];
  }));
}

export function needsMetadataReview(review, group) {
  if (review.confirmed.has(group) || review.dismissed.has(group)) return false;
  return Object.values(group.fields).some(field => field.conflict);
}

export function confirmedImports(review) {
  if (!review?.groups?.length) return [];
  return review.groups.flatMap((source, group) => {
    if (review.onlyGroup && group !== review.index) return [];
    if (review.confirmed.has(source)) {
      return [{ group, values: review.confirmed.get(source) }];
    }
    if (review.enabled && !review.dismissed.has(source)) {
      const values = reviewValues(review, source);
      if (Object.values(values).some(Boolean)) return [{ group, values }];
    }
    return [];
  });
}

// Scope both preview and commit using the original item IDs, never an editable filename.
export function selectImportItems(review, all, overrides) {
  if (!review?.onlyGroup || !review.groups?.[review.index]) {
    return { items: all, itemIds: undefined, overrides: { ...overrides }, keepRemaining: false };
  }
  const ids = new Set(review.groups[review.index].itemIds);
  const selectedItems = all.filter(item => ids.has(item.id));
  const selectedOverrides = {};
  for (const [id, override] of Object.entries(overrides)) {
    if (ids.has(id)) selectedOverrides[id] = override;
  }
  return {
    items: selectedItems,
    itemIds: selectedItems.map(item => item.id),
    overrides: selectedOverrides,
    keepRemaining: selectedItems.length < all.length,
  };
}

export function reconcileApproved(approvedMap, previewItems) {
  const byId = new Map(previewItems.map(row => [row.id, row]));
  const next = new Map();
  let dropped = 0;
  for (const [id, prev] of approvedMap.entries()) {
    const row = byId.get(id);
    if (
      row &&
      row.status === "conflict" &&
      row.target === prev.target &&
      (row.comparison?.existing ?? "") === prev.existingHash
    ) {
      next.set(id, prev);
    } else {
      dropped += 1;
    }
  }
  return { next, dropped };
}

export function generatePackSlug(rawName) {
  const trimmed = String(rawName ?? "").trim();
  if (!trimmed) return "";
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_.]+$/, "")
    .slice(0, 64);
  if (PACK_SLUG_PATTERN.test(ascii)) return ascii;
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(trimmed)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `pack-${hash.toString(16).padStart(8, "0").slice(0, 6)}`;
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

export function preferredTargetPackId(review, entries, fallbackPackId = "") {
  const group = review?.groups?.[review.index ?? 0];
  if (!group) return fallbackPackId;
  const match = matchingChipPack(reviewValues(review, group), entries);
  return match ? match.packId : fallbackPackId;
}
