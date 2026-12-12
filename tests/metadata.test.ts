import { describe, expect, it } from "vitest";
import { detectMetadata, MetadataInput } from "../src/ingest/metadata.js";

function group(files: Record<string, string>) {
  const groups = detectMetadata(Object.entries(files).map(([relPath, snippet], i) => ({
    id: `item-${i}`, relPath, snippet,
  })));
  expect(groups).toHaveLength(1);
  return groups[0].fields;
}

const header = [
  "#define ESP_IDF_VERSION_MAJOR 5",
  "#define ESP_IDF_VERSION_MINOR 3",
  "#define ESP_IDF_VERSION_PATCH 2",
].join("\r\n");

describe("offline SDK metadata", () => {
  it("prefers a Cube release manifest and its patch over directory and HAL versions", () => {
    const root = "STM32Cube_FW_F4_V1.26.0";
    const fields = group({
      [`${root}/package.xml`]: '<Package><PackDescription Release="FW.F4.1.28.0" Patch="FW.F4.1.28.2"/></Package>',
      [`${root}/Drivers/STM32F4xx_HAL_Driver/Inc/stm32f4xx_hal.h`]: "#define __STM32F4xx_HAL_VERSION_MAIN 7",
      [`${root}/Drivers/stm32f407xx.h`]: "",
    });
    expect(fields.vendor.value).toBe("STMicroelectronics");
    expect(fields.sdk.value).toBe("STM32CubeF4");
    expect(fields.series.value).toBe("STM32F4");
    expect(fields.model.value).toBeNull();
    expect(fields.version).toMatchObject({
      value: "1.28.2", conflict: false,
      candidates: [
        { confidence: "high", source: `${root}/package.xml`, rule: "PackDescription.Patch" },
        { confidence: "low", value: "1.26.0" },
      ],
    });
  });

  it("does not promote a sample project's target to the containing SDK", () => {
    const fields = group({
      "STM32Cube_FW_F4_V1.28.0/Examples/other.ioc": "Mcu.UserName=STM32H743ZITx",
      "STM32Cube_FW_F4_V1.28.0/Drivers/stm32f407xx.h": "",
    });
    expect(fields.model.value).toBeNull();
    expect(fields.model.candidates[0]).toMatchObject({ scope: "project", value: "STM32H743ZITX" });
    expect(fields.series.value).toBe("STM32F4");
  });

  it("retains conflicting IDF version candidates without choosing one", () => {
    const fields = group({
      "esp-idf-v5.2.1/components/esp_common/include/esp_idf_version.h": header,
      "esp-idf-v5.2.1/tools/cmake/version.cmake":
        'set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR "4")\nset(IDF_VERSION_PATCH 1)',
      "esp-idf-v5.2.1/components/extra/idf_component.yml": 'version: "9.9.9"',
    });
    expect(fields.vendor.value).toBe("Espressif");
    expect(fields.sdk.value).toBe("ESP-IDF");
    expect(fields.version).toMatchObject({ conflict: true, value: null });
    expect(fields.version.candidates.map(c => c.value)).toEqual(["5.3.2", "5.4.1", "5.2.1"]);
  });

  it("groups projects independently and links every file, including ignored configs", () => {
    const files: MetadataInput[] = [
      { id: "0", relPath: "工程一/Core/main.c" },
      { id: "1", relPath: "工程二/sdkconfig", snippet: 'CONFIG_IDF_TARGET="esp32s3"\r\n' },
      { id: "2", relPath: "工程一/device.ioc", snippet: "Mcu.Name=STM32F407xx\nMcu.UserName=STM32F407VGT6" },
      { id: "3", relPath: "工程二/main/main.c" },
    ];
    for (const order of [files, [...files].reverse()]) {
      const groups = detectMetadata(order);
      expect(groups).toHaveLength(2);
      const st = groups.find(g => g.root === "工程一")!;
      const esp = groups.find(g => g.root === "工程二")!;
      expect(st.itemIds.sort()).toEqual(["0", "2"]);
      expect(st.fields.model.value).toBe("STM32F407VGT6");
      expect(esp.itemIds.sort()).toEqual(["1", "3"]);
      expect(esp.fields.model.value).toBe("ESP32-S3");
      expect(esp.fields.series.value).toBe("ESP32");
      expect(esp.fields.version.value).toBeNull();
    }
  });

  it("limits SVD evidence to the device name and preserves ambiguity across devices", () => {
    const a = "<device><name>STM32F407</name><peripherals><name>STM32H743</name>";
    const b = "<device><name>STM32F429</name></device>";
    expect(group({ "a.svd": a }).model.value).toBe("STM32F407");
    const mixed = group({ "a.svd": a, "b.svd": b });
    expect(mixed.series.value).toBe("STM32F4");
    expect(mixed.model).toMatchObject({ value: null, conflict: true });
    expect(mixed.model.candidates.map(c => c.value)).toEqual(["STM32F407", "STM32F429"]);
  });

  it("keeps unknown vendors and unrelated tools blank", () => {
    const fields = group({
      "STM32CubeMX/stm32tools.h": "#define VERSION 42",
      "STM32CubeMX/notes.txt": "stm32f407 and esp32s3",
      "STM32CubeMX/package.xml": '<!-- <PackDescription Release="FW.F4.1.0.0"/> -->',
    });
    for (const field of Object.values(fields)) expect(field.value).toBeNull();
  });

  it("ignores truncated, commented or incomplete version definitions", () => {
    for (const snippet of [header.split("\r\n").slice(0, 2).join("\n"), "/*\n" + header + "\n*/",
      "x".repeat(16384) + "\n" + header]) {
      expect(group({ "esp_idf_version.h": snippet }).version.value).toBeNull();
    }
  });

  it("does not mix a component version header with the SDK release", () => {
    const fields = group({
      "esp-idf-v5.3.2/components/esp_common/include/esp_idf_version.h": header,
      "esp-idf-v5.3.2/examples/vendor/esp_idf_version.h": header.replace("MAJOR 5", "MAJOR 4"),
    });
    expect(fields.version).toMatchObject({ value: "5.3.2", conflict: false });
  });
});
