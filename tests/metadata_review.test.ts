import { describe, expect, it } from "vitest";
import { detectMetadata } from "../src/ingest/metadata.js";
import {
  confirmedImports, createMetadataReview, matchingChipPack, needsMetadataReview, packFromMetadata,
  reviewValues, selectImportItems,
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

describe("panel metadata review", () => {
  it("submits only explicit confirmations using the original batch group indices", () => {
    const { review, groups } = mixedBatch();
    expect(confirmedImports(review)).toEqual([]);
    groups.forEach(group => review.confirmed.set(group, reviewValues(review, group)));
    expect(confirmedImports(review)).toHaveLength(2);
    review.index = 1;
    review.onlyGroup = true;
    expect(confirmedImports(review)).toEqual([{ group: 1, values: reviewValues(review, groups[1]) }]);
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

  it("excludes other groups by ID without losing overrides when restoring all", () => {
    const { review, files, groups } = mixedBatch();
    review.index = groups.findIndex(g => g.root === "stm32cubef4");
    const overrides = {
      "item-0": { category: "sdk", relPath: "renamed.h" },
      "item-2": { category: "note", relPath: "esp.md" },
    };
    review.onlyGroup = true;
    const selected = selectImportItems(review, files, overrides);
    expect(selected.items.map((i: { id: string }) => i.id)).toEqual(["item-0", "item-1"]);
    expect(selected.overrides).toEqual({
      "item-0": overrides["item-0"], "item-2": { category: "ignore" }, "item-3": { category: "ignore" },
    });
    review.onlyGroup = false;
    expect(selectImportItems(review, files, overrides)).toEqual({ items: files, overrides });
    expect(overrides["item-2"].relPath).toBe("esp.md");
  });

  it("only offers a unique matching chip pack and never substitutes a family for a specific model", () => {
    const values = { model: "ESP32-S3", series: "ESP32" };
    const chip = { kind: "chip", slug: "esp32s3" };
    const others = [{ kind: "project", slug: "esp32-s3" }, { kind: "chip", slug: "esp32" }];
    expect(matchingChipPack(values, others)).toBeNull();
    expect(matchingChipPack(values, [...others, chip])).toBe(chip);
    expect(matchingChipPack(values, [chip, { ...chip, slug: "esp32-s3" }])).toBeNull();
  });
});
