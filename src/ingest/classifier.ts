import path from "node:path";
import { AssetCategory, PdfSubtype } from "../domain/types.js";

export type ClassificationConfidence = "high" | "medium" | "low";

export interface ClassificationResult {
  category: AssetCategory | "ignore";
  pdfSubtype?: PdfSubtype;
  peripheral: string | null;
  reason: string;
  confidence: ClassificationConfidence;
}

interface PeripheralRule {
  peripheral: string;
  tokens: readonly string[];
  pattern?: RegExp;
}

const PERIPHERAL_TABLE: readonly PeripheralRule[] = [
  { peripheral: "LPUART", tokens: ["LPUART"] },
  { peripheral: "USART", tokens: ["USART"] },
  { peripheral: "UART", tokens: ["UART"] },
  { peripheral: "FDCAN", tokens: ["FDCAN"] },
  { peripheral: "CAN", tokens: ["CAN"] },
  { peripheral: "QSPI", tokens: ["QSPI", "QUADSPI"] },
  { peripheral: "OSPI", tokens: ["OSPI", "OCTOSPI"] },
  { peripheral: "SPI", tokens: ["SPI"] },
  { peripheral: "I2C", tokens: ["I2C", "IIC", "TWI"] },
  { peripheral: "I2S", tokens: ["I2S"] },
  { peripheral: "SAI", tokens: ["SAI"] },
  { peripheral: "SDMMC", tokens: ["SDMMC", "SDIO"] },
  { peripheral: "USB", tokens: ["USB", "USBD", "USBH", "TINYUSB"] },
  { peripheral: "ETH", tokens: ["ETH", "ETHERNET", "ENET", "EMAC"] },
  { peripheral: "ADC", tokens: ["ADC"] },
  { peripheral: "DAC", tokens: ["DAC"] },
  { peripheral: "PWM", tokens: ["PWM", "LEDC"] },
  { peripheral: "TIM", tokens: ["TIM", "TIMER", "LPTIM", "HRTIM"] },
  { peripheral: "EXTI", tokens: ["EXTI"] },
  { peripheral: "GPIO", tokens: ["GPIO"], pattern: /^GPIO[A-K]$/ },
  { peripheral: "RTC", tokens: ["RTC"] },
  { peripheral: "IWDG", tokens: ["IWDG"] },
  { peripheral: "WWDG", tokens: ["WWDG"] },
  { peripheral: "FMC", tokens: ["FMC", "FSMC"] },
  { peripheral: "BLE", tokens: ["BLE", "NIMBLE", "BLUENRG"] },
  { peripheral: "WIFI", tokens: ["WIFI", "WLAN"] },
  { peripheral: "DMA", tokens: ["DMA", "DMAMUX", "BDMA", "MDMA"] },
  { peripheral: "RCC", tokens: ["RCC"] },
  { peripheral: "PWR", tokens: ["PWR"] },
  { peripheral: "FLASH", tokens: ["FLASH"] },
];

const PDF_SUBTYPE_TABLE: readonly { subtype: PdfSubtype; pattern: RegExp }[] = [
  { subtype: "errata", pattern: /(?:^|[^a-z0-9])(errata|erratum)(?:[^a-z0-9]|$)/i },
  {
    subtype: "schematic",
    pattern: /(?:^|[^a-z0-9])(schematics?|sch|pcb|pinout|wiring)(?:[^a-z0-9]|$)/i,
  },
  {
    subtype: "reference_manual",
    pattern:
      /(?:^|[^a-z0-9])(reference[_\s-]?manual|ref[_\s-]?man|programming[_\s-]?manual|technical[_\s-]?reference|trm|rm\d{3,})(?:[^a-z0-9]|$)/i,
  },
  {
    subtype: "app_note",
    pattern:
      /(?:^|[^a-z0-9])(app(?:lication)?[_\s-]?note|apnote|an\d{3,})(?:[^a-z0-9]|$)/i,
  },
  {
    subtype: "datasheet",
    pattern: /(?:^|[^a-z0-9])(data[_\s-]?sheet|product[_\s-]?spec|ds\d{3,})(?:[^a-z0-9]|$)/i,
  },
];

const IGNORED_DIRS = new Set([
  "__macosx",
  ".git",
  "node_modules",
  "debug",
  "release",
]);

const IGNORED_FILES = new Set([".ds_store", "thumbs.db"]);

const IGNORED_EXTENSIONS = new Set([
  ".o",
  ".obj",
  ".elf",
  ".axf",
  ".hex",
  ".bin",
  ".map",
  ".d",
  ".lst",
  ".uvoptx",
  ".uvguix",
  ".bak",
  ".tmp",
]);

const EXAMPLE_DIR_PATTERN =
  /^(examples?|samples?|demos?|projects?|applications?|templates?)$/i;

const DRIVER_DIR_PATTERN =
  /^(drivers?|hal|bsp|cmsis|middleware|middlewares|components?)$/i;

const C_SOURCE_EXTENSIONS = new Set([".c", ".cpp"]);

const SDK_EXTENSIONS = new Set([".h", ".hpp", ".c", ".cpp", ".inc", ".s"]);

const NOTE_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".csv",
  ".tsv",
  ".yaml",
  ".yml",
  ".json",
]);

const ENTRYPOINT_PATTERN = /\b(?:int\s+main|void\s+app_main)\s*\(/;

function tokenizeForPeripheral(text: string): string[] {
  const normalized = text.replace(/WiFi/g, "WIFI").replace(/wi-?fi/gi, "WIFI");
  const rawSegments = normalized.split(/[^a-zA-Z0-9]+/).filter((s) => s.length > 0);
  const tokens: string[] = [];

  for (const seg of rawSegments) {
    tokens.push(seg.toUpperCase());
    const strippedDigits = seg.replace(/\d+$/, "");
    if (strippedDigits && strippedDigits !== seg) {
      tokens.push(strippedDigits.toUpperCase());
    }

    const camelParts = seg
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(" ")
      .filter((p) => p.length > 0);

    if (camelParts.length > 1) {
      for (const part of camelParts) {
        tokens.push(part.toUpperCase());
        const partNoDigits = part.replace(/\d+$/, "");
        if (partNoDigits && partNoDigits !== part) {
          tokens.push(partNoDigits.toUpperCase());
        }
      }
    }
  }

  return tokens;
}

function matchPeripheralTokens(tokens: readonly string[]): string | null {
  if (tokens.length === 0) {
    return null;
  }
  const tokenSet = new Set(tokens);
  for (const rule of PERIPHERAL_TABLE) {
    if (rule.tokens.some((t) => tokenSet.has(t))) {
      return rule.peripheral;
    }
    if (rule.pattern && tokens.some((t) => rule.pattern?.test(t))) {
      return rule.peripheral;
    }
  }
  return null;
}

export function detectPeripheral(relPath: string, snippet?: string): string | null {
  const pathMatch = matchPeripheralTokens(tokenizeForPeripheral(relPath));
  if (pathMatch !== null) {
    return pathMatch;
  }
  if (snippet) {
    return matchPeripheralTokens(tokenizeForPeripheral(snippet));
  }
  return null;
}

export function classifyPdfSubtype(filename: string): PdfSubtype {
  const base = path.posix.basename(filename.replace(/\\/g, "/"));
  for (const rule of PDF_SUBTYPE_TABLE) {
    if (rule.pattern.test(base)) {
      return rule.subtype;
    }
  }
  return "general";
}

function isSvdXml(ext: string, snippet?: string): boolean {
  if (ext === ".svd") {
    return true;
  }
  if (ext === ".xml" && snippet) {
    const lower = snippet.toLowerCase();
    return lower.includes("<device") && lower.includes("<peripherals");
  }
  return false;
}

export function classifyFile(relPath: string, snippet?: string): ClassificationResult {
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((s) => s.length > 0);
  const baseName = segments[segments.length - 1] ?? normalized;
  const dirSegments = segments.slice(0, -1);
  const lowerBase = baseName.toLowerCase();
  const ext = path.posix.extname(lowerBase);

  if (IGNORED_FILES.has(lowerBase)) {
    return {
      category: "ignore",
      peripheral: null,
      reason: `Ignored OS artifact "${baseName}"`,
      confidence: "high",
    };
  }

  if (dirSegments.some((seg) => IGNORED_DIRS.has(seg.toLowerCase()))) {
    return {
      category: "ignore",
      peripheral: null,
      reason: `Ignored build or VCS directory in "${normalized}"`,
      confidence: "high",
    };
  }

  if (IGNORED_EXTENSIONS.has(ext)) {
    return {
      category: "ignore",
      peripheral: null,
      reason: `Ignored build or IDE artifact (${ext})`,
      confidence: "high",
    };
  }

  if (isSvdXml(ext, snippet)) {
    return {
      category: "svd",
      peripheral: detectPeripheral(normalized),
      reason:
        ext === ".svd"
          ? "CMSIS-SVD register description (.svd)"
          : "XML file containing <device> and <peripherals> CMSIS-SVD tags",
      confidence: "high",
    };
  }

  if (ext === ".pdf") {
    const pdfSubtype = classifyPdfSubtype(baseName);
    return {
      category: "pdf",
      pdfSubtype,
      peripheral: detectPeripheral(normalized),
      reason: `PDF document (${pdfSubtype})`,
      confidence: "high",
    };
  }

  const peripheral = detectPeripheral(normalized, snippet);

  if (dirSegments.some((seg) => EXAMPLE_DIR_PATTERN.test(seg))) {
    return {
      category: "example",
      peripheral,
      reason: "Located inside an examples/demos/samples directory",
      confidence: "high",
    };
  }

  if (
    C_SOURCE_EXTENSIONS.has(ext) &&
    snippet &&
    ENTRYPOINT_PATTERN.test(snippet) &&
    !dirSegments.some((seg) => DRIVER_DIR_PATTERN.test(seg))
  ) {
    return {
      category: "example",
      peripheral,
      reason: "Contains application entry point outside driver/HAL directories",
      confidence: "medium",
    };
  }

  if (SDK_EXTENSIONS.has(ext)) {
    return {
      category: "sdk",
      peripheral,
      reason: `C/C++ or assembly SDK source/header (${path.posix.extname(baseName)})`,
      confidence: "high",
    };
  }

  if (NOTE_EXTENSIONS.has(ext)) {
    return {
      category: "note",
      peripheral,
      reason: `Documentation or structured note (${ext})`,
      confidence: "high",
    };
  }

  return {
    category: "ignore",
    peripheral,
    reason: `Unrecognized file type "${ext || baseName}"; excluded by default`,
    confidence: "low",
  };
}
