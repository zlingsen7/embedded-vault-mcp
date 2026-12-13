import { describe, expect, it } from "vitest";
import { detectMetadata } from "../src/ingest/metadata.js";
import {
  confirmedImports,
  createMetadataReview,
  generatePackSlug,
  hasBatchMetadata,
  hasDetectedMetadata,
  matchingChipPack,
  needsMetadataReview,
  packFromMetadata,
  preferredTargetPackId,
  reconcileApproved,
  reviewValues,
  selectImportItems,
} from "../public/metadata-review.js";

function mixedBatch() {
  const files = [
    { id: "item-0", relPath: "stm32cubef4/Drivers/driver.h" },
    { id: "item-1", relPath: "stm32cubef4/Examples/board.ioc", snippet: "Mcu.UserName=STM32F407VG" },
    { id: "item-2", relPath: "esp-idf-v5.3.2/sdkconfig", snippet: 'CONFIG_IDF_TARGET="esp32c3"' },
    { id: "item-3", relPath: "esp-idf-v5.3.2/sdkconfig.defaults", snippet: 'CONFIG_IDF_TARGET="esp32s3"' },
  ];
  const groups = detectMetadata(files);
  return { files, groups, review: createMetadataReview(groups) };
}

function unrecognizedBatch() {
  const files = [
    { id: "item-0", relPath: "notes/pinout.md", snippet: "# Board pinout\nPA1 -> LED" },
    { id: "item-1", relPath: "docs/checklist.txt", snippet: "power rail check" },
  ];
  const groups = detectMetadata(files);
  return { files, groups, review: createMetadataReview(groups) };
}

describe("panel metadata review", () => {
  it("auto-adopts unambiguous metadata while keeping conflicted fields blank until resolved", () => {
    const { review, groups } = mixedBatch();
    const cubeIdx = groups.findIndex(g => g.root === "stm32cubef4");
    const espIdx = groups.findIndex(g => g.root.startsWith("esp-idf"));
    const auto = confirmedImports(review);

    expect(auto).toHaveLength(2);
    expect(auto.find(entry => entry.group === cubeIdx)?.values).toEqual(reviewValues(review, groups[cubeIdx]));
    const espAuto = auto.find(entry => entry.group === espIdx);
    expect(espAuto?.values.sdk).toBe("ESP-IDF");
    expect(espAuto?.values.version).toBe("5.3.2");
    expect(espAuto?.values.model).toBe("");

    review.index = espIdx;
    review.onlyGroup = true;
    expect(confirmedImports(review)).toEqual([{ group: espIdx, values: reviewValues(review, groups[espIdx]) }]);
  });

  it("suppresses auto-adoption when disabled or dismissed while preserving explicit empty confirmations", () => {
    const { review, groups } = mixedBatch();
    const cubeIdx = groups.findIndex(g => g.root === "stm32cubef4");
    const espIdx = groups.findIndex(g => g.root.startsWith("esp-idf"));
    const cube = groups[cubeIdx]!;
    const esp = groups[espIdx]!;

    review.dismissed.add(esp);
    expect(reviewValues(review, esp)).toEqual({ vendor: "", series: "", model: "", sdk: "", version: "" });
    expect(confirmedImports(review)).toEqual([{ group: cubeIdx, values: reviewValues(review, cube) }]);

    review.enabled = false;
    expect(confirmedImports(review)).toEqual([]);

    const cleared = { vendor: "", series: "", model: "", sdk: "", version: "" };
    review.confirmed.set(cube, cleared);
    expect(confirmedImports(review)).toEqual([{ group: cubeIdx, values: cleared }]);
  });

  it("reports whether a group or batch has detected or manually confirmed metadata", () => {
    const empty = unrecognizedBatch();
    expect(empty.groups.length).toBeGreaterThan(0);
    expect(hasDetectedMetadata(empty.groups[0]!)).toBe(false);
    expect(hasBatchMetadata(empty.review)).toBe(false);

    empty.review.confirmed.set(empty.groups[0]!, {
      vendor: "ST", series: "STM32F4", model: "", sdk: "", version: "",
    });
    expect(hasDetectedMetadata(empty.groups[0]!)).toBe(false);
    expect(hasBatchMetadata(empty.review)).toBe(true);

    const detected = mixedBatch();
    expect(detected.groups.every(group => hasDetectedMetadata(group))).toBe(true);
    expect(hasBatchMetadata(detected.review)).toBe(true);
  });

  it("keeps scoped candidates out of pack names and preserves manual corrections for one batch", () => {
    const { review, groups } = mixedBatch();
    const cube = groups.find(g => g.root === "stm32cubef4")!;
    const esp = groups.find(g => g !== cube)!;
    const initial = reviewValues(review, cube);
    expect(initial.model).toBe("");
    expect(packFromMetadata(initial).name).toBe("STM32F4");
    const corrected = { ...initial, model: "STM32F407VG", version: "1.28.2" };
    review.confirmed.set(cube, corrected);
    review.enabled = false;
    expect(reviewValues(review, cube)).toEqual(corrected);
    expect(reviewValues(review, esp).sdk).toBe("");
    expect(packFromMetadata(corrected)).toEqual({
      name: "STM32F407VG", description: "STMicroelectronics · STM32F4 · STM32CubeF4 · SDK 版本 1.28.2",
    });
    expect(reviewValues(createMetadataReview(groups), cube)).toEqual(initial);
  });

  it("lets the user resolve a conflict without changing extracted evidence", () => {
    const { review, groups } = mixedBatch();
    const esp = groups.find(g => g.root.startsWith("esp-idf"))!;
    expect(needsMetadataReview(review, esp)).toBe(true);
    expect(reviewValues(review, esp).model).toBe("");
    review.confirmed.set(esp, { ...reviewValues(review, esp), model: "ESP32-C3" });
    expect(needsMetadataReview(review, esp)).toBe(false);
    expect(esp.fields.model.conflict).toBe(true);
    expect(esp.fields.model.candidates).toHaveLength(2);
  });

  it("scopes single-group imports via itemIds and keepRemaining without polluting overrides", () => {
    const { review, files, groups } = mixedBatch();
    review.index = groups.findIndex(g => g.root === "stm32cubef4");
    const overrides = {
      "item-0": { category: "sdk", relPath: "renamed.h" },
      "item-2": { category: "note", relPath: "esp.md" },
    };

    review.onlyGroup = true;
    const selected = selectImportItems(review, files, overrides);
    expect(selected.items.map((i: { id: string }) => i.id)).toEqual(["item-0", "item-1"]);
    expect(selected.itemIds).toEqual(["item-0", "item-1"]);
    expect(selected.keepRemaining).toBe(true);
    expect(selected.overrides).toEqual({ "item-0": overrides["item-0"] });
    expect("item-2" in selected.overrides).toBe(false);
    expect("item-3" in selected.overrides).toBe(false);

    review.onlyGroup = false;
    expect(selectImportItems(review, files, overrides)).toEqual({
      items: files,
      itemIds: undefined,
      overrides,
      keepRemaining: false,
    });
    expect(overrides["item-2"].relPath).toBe("esp.md");
  });

  it("reconciles conflict approvals without wiping unaffected items", () => {
    const approved = new Map([
      ["item-0", { target: "sdk/a.h", existingHash: "aaa111" }],
      ["item-1", { target: "sdk/b.h", existingHash: "bbb222" }],
      ["item-2", { target: "sdk/c.h", existingHash: "ccc333" }],
      ["item-3", { target: "sdk/d.h", existingHash: "ddd444" }],
    ]);
    const previewItems = [
      { id: "item-0", status: "conflict", target: "sdk/a.h", comparison: { existing: "aaa111" } },
      { id: "item-1", status: "conflict", target: "sdk/b.h", comparison: { existing: "bbb999" } },
      { id: "item-2", status: "conflict", target: "sdk/v2/c.h", comparison: { existing: "ccc333" } },
      { id: "item-3", status: "new", target: "sdk/d.h" },
    ];

    const { next, dropped } = reconcileApproved(approved, previewItems);
    expect(dropped).toBe(3);
    expect(Array.from(next.entries())).toEqual([
      ["item-0", { target: "sdk/a.h", existingHash: "aaa111" }],
    ]);
  });

  it("generates valid deterministic pack slugs for ASCII, mixed, and pure Chinese names", () => {
    const slugPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
    expect(generatePackSlug("STM32F407VG")).toBe("stm32f407vg");
    expect(generatePackSlug("  Drone FC_v2.1  ")).toBe("drone-fc_v2.1");
    expect(generatePackSlug("飞控主板 STM32F4")).toBe("stm32f4");

    const cnSlug1 = generatePackSlug("飞控主板");
    const cnSlug2 = generatePackSlug("  飞控主板  ");
    const cnSlugOther = generatePackSlug("电机驱动板");
    expect(cnSlug1).toMatch(/^pack-[0-9a-f]{6}$/);
    expect(slugPattern.test(cnSlug1)).toBe(true);
    expect(cnSlug1).toBe(cnSlug2);
    expect(cnSlug1).not.toBe(cnSlugOther);
    expect(generatePackSlug("   ")).toBe("");
  });

  it("only offers a unique matching chip pack and never substitutes a family for a specific model", () => {
    const values = { model: "ESP32-S3", series: "ESP32" };
    const chip = { kind: "chip", slug: "esp32s3" };
    const others = [{ kind: "project", slug: "esp32-s3" }, { kind: "chip", slug: "esp32" }];
    expect(matchingChipPack(values, others)).toBeNull();
    expect(matchingChipPack(values, [...others, chip])).toBe(chip);
    expect(matchingChipPack(values, [chip, { ...chip, slug: "esp32-s3" }])).toBeNull();
  });

  it("prefers a unique matching chip pack for the remaining group and falls back otherwise", () => {
    const { groups } = mixedBatch();
    const cubeOnly = createMetadataReview(groups.filter(g => g.root === "stm32cubef4"));
    const entries = [
      { packId: "chip:esp32-c3", kind: "chip", slug: "esp32-c3" },
      { packId: "chip:stm32f4", kind: "chip", slug: "stm32f4" },
      { packId: "project:stm32f4", kind: "project", slug: "stm32f4" },
    ];
    expect(preferredTargetPackId(cubeOnly, entries, "chip:esp32-c3")).toBe("chip:stm32f4");
    expect(preferredTargetPackId(cubeOnly, entries.slice(0, 1), "chip:esp32-c3")).toBe("chip:esp32-c3");
    expect(preferredTargetPackId(createMetadataReview([]), entries, "chip:esp32-c3")).toBe("chip:esp32-c3");
  });
});
