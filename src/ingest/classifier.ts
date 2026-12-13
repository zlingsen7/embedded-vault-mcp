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

export interface ClassificationContext {
  exampleProjectRoots?: ReadonlySet<string>;
  buildOutputDirs?: ReadonlySet<string>;
}

export interface BatchClassifyInput {
  relPath: string;
  snippet?: string;
}

interface PeripheralRule {
  peripheral: string;
  tokens: readonly string[];
  pattern?: RegExp;
}

const PERIPHERAL_TABLE: readonly PeripheralRule[] = [
  { peripheral: "LPUART", tokens: ["LPUART"] },
  { peripheral: "USART", tokens: ["USART"] },
  { peripheral: "RS485", tokens: ["RS485"] },
  { peripheral: "MODBUS", tokens: ["MODBUS"] },
  { peripheral: "UART", tokens: ["UART"] },
  { peripheral: "FDCAN", tokens: ["FDCAN"] },
  { peripheral: "TWAI", tokens: ["TWAI"] },
  { peripheral: "CAN", tokens: ["CAN"] },
  { peripheral: "QSPI", tokens: ["QSPI", "QUADSPI"] },
  { peripheral: "OSPI", tokens: ["OSPI", "OCTOSPI"] },
  { peripheral: "SPI", tokens: ["SPI"] },
  { peripheral: "I3C", tokens: ["I3C"] },
  { peripheral: "I2C", tokens: ["I2C", "IIC", "TWI"] },
  { peripheral: "I2S", tokens: ["I2S"] },
  { peripheral: "SAI", tokens: ["SAI"] },
  { peripheral: "DFSDM", tokens: ["DFSDM"] },
  { peripheral: "SDMMC", tokens: ["SDMMC", "SDIO"] },
  { peripheral: "USB", tokens: ["USB", "USBD", "USBH", "TINYUSB"] },
  { peripheral: "ETH", tokens: ["ETH", "ETHERNET", "ENET", "EMAC"] },
  { peripheral: "LTDC", tokens: ["LTDC"] },
  { peripheral: "DCMI", tokens: ["DCMI"] },
  { peripheral: "ADC", tokens: ["ADC"] },
  { peripheral: "DAC", tokens: ["DAC"] },
  { peripheral: "COMP", tokens: ["COMP"] },
  { peripheral: "OPAMP", tokens: ["OPAMP"] },
  { peripheral: "MOTOR", tokens: ["MOTOR", "FOC", "BLDC", "MCPWM"] },
  { peripheral: "PWM", tokens: ["PWM", "LEDC"] },
  { peripheral: "RMT", tokens: ["RMT"] },
  { peripheral: "PCNT", tokens: ["PCNT"] },
  { peripheral: "TIM", tokens: ["TIM", "TIMER", "LPTIM", "HRTIM"] },
  { peripheral: "EXTI", tokens: ["EXTI"] },
  { peripheral: "GPIO", tokens: ["GPIO"], pattern: /^GPIO[A-K]$/ },
  { peripheral: "RTC", tokens: ["RTC"] },
  { peripheral: "IWDG", tokens: ["IWDG"] },
  { peripheral: "WWDG", tokens: ["WWDG"] },
  { peripheral: "CRC", tokens: ["CRC"] },
  { peripheral: "RNG", tokens: ["RNG"] },
  { peripheral: "CRYP", tokens: ["CRYP", "AES"] },
  { peripheral: "FMC", tokens: ["FMC", "FSMC"] },
  { peripheral: "BLE", tokens: ["BLE", "NIMBLE", "BLUENRG"] },
  { peripheral: "WIFI", tokens: ["WIFI", "WLAN"] },
  { peripheral: "DMA", tokens: ["DMA", "DMAMUX", "BDMA", "MDMA"] },
  { peripheral: "RCC", tokens: ["RCC"] },
  { peripheral: "PWR", tokens: ["PWR"] },
  { peripheral: "FLASH", tokens: ["FLASH"] },
];

const CHINESE_PERIPHERAL_RULES: readonly { peripheral: string; pattern: RegExp }[] = [
  { peripheral: "WWDG", pattern: /窗口看门狗/ },
  { peripheral: "IWDG", pattern: /看门狗/ },
  { peripheral: "EXTI", pattern: /外部中断/ },
  { peripheral: "UART", pattern: /串口/ },
  { peripheral: "TIM", pattern: /定时器/ },
  { peripheral: "RTC", pattern: /实时时钟/ },
  { peripheral: "ETH", pattern: /以太网|网口/ },
  { peripheral: "BLE", pattern: /蓝牙/ },
  { peripheral: "WIFI", pattern: /无线/ },
  { peripheral: "GPIO", pattern: /按键|跑马灯|流水灯|蜂鸣器/ },
  { peripheral: "MOTOR", pattern: /电机/ },
  { peripheral: "LTDC", pattern: /触摸|显示/ },
  { peripheral: "DCMI", pattern: /摄像头/ },
  { peripheral: "RNG", pattern: /随机数/ },
  { peripheral: "CRYP", pattern: /加解密|加密/ },
  { peripheral: "ADC", pattern: /模数转换/ },
  { peripheral: "DAC", pattern: /数模转换/ },
];

const PDF_SUBTYPE_TABLE: readonly { subtype: PdfSubtype; pattern: RegExp }[] = [
  {
    subtype: "errata",
    pattern: /(?:^|[^a-z0-9])(?:errata|erratum|es\d{3,})(?:[^a-z0-9]|$)|(?:勘误表|勘误手册|勘误)/i,
  },
  {
    subtype: "schematic",
    pattern:
      /(?:^|[^a-z0-9])(?:schematics?|sch|pcb|pinouts?|wiring|layout|bom)(?:[^a-z0-9]|$)|(?:原理图|电路图|引脚图|引脚分配|接线图|板级图)/i,
  },
  {
    subtype: "reference_manual",
    pattern:
      /(?:^|[^a-z0-9])(?:reference[_\s-]?manuals?|ref[_\s-]?mans?|programming[_\s-]?manuals?|technical[_\s-]?references?|trm|rm\d{3,}|pm\d{3,}|user[_\s-]?manuals?|um\d{3,}|hardware[_\s-]?manuals?)(?:[^a-z0-9]|$)|(?:技术参考手册|参考手册|编程手册|用户手册|开发指南|寄存器手册)/i,
  },
  {
    subtype: "app_note",
    pattern:
      /(?:^|[^a-z0-9])(?:app(?:lication)?[_\s-]?notes?|apnotes?|an\d{3,})(?:[^a-z0-9]|$)|(?:应用笔记|应用指南|应用手册|设计指南)/i,
  },
  {
    subtype: "datasheet",
    pattern:
      /(?:^|[^a-z0-9])(?:data[_\s-]?sheets?|product[_\s-]?specs?|ds\d{3,}|product[_\s-]?briefs?)(?:[^a-z0-9]|$)|(?:数据手册|规格书|芯片手册|参数手册|产品手册)/i,
  },
];

const IGNORED_DIRS = new Set([
  "__macosx",
  ".git",
  ".svn",
  ".vscode",
  ".idea",
  ".settings",
  "node_modules",
  "build",
  "objects",
  "listings",
  "obj",
  "out",
  "rte",
]);

const BUILD_OUTPUT_DIRS = new Set(["debug", "release"]);

const IGNORED_FILES = new Set([".ds_store", "thumbs.db"]);

const IGNORED_TOOL_JSON_FILES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "compile_commands.json",
  "c_cpp_properties.json",
  "launch.json",
  "tasks.json",
  "settings.json",
  "sdkconfig.json",
  "flasher_args.json",
  "project_description.json",
  "cmakepresets.json",
  "cmakeuserpresets.json",
]);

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
  ".uvprojx",
  ".uvproj",
  ".uvoptx",
  ".uvopt",
  ".uvguix",
  ".ewp",
  ".eww",
  ".ewd",
  ".ewt",
  ".eproject",
  ".cproject",
  ".project",
  ".mxproject",
  ".ioc",
  ".launch",
  ".jlink",
  ".dbgconf",
  ".dep",
  ".crf",
  ".lnp",
  ".htm",
  ".html",
  ".log",
  ".sct",
  ".icf",
  ".ld",
  ".a",
  ".lib",
  ".so",
  ".dll",
  ".exe",
  ".bat",
  ".pyc",
  ".bak",
  ".tmp",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".ico",
  ".svg",
  ".docx",
  ".xlsx",
  ".pptx",
]);

const EXAMPLE_DIR_PATTERN =
  /(?:^|[_\s\-.])(?:examples?|samples?|demos?|projects?|applications?|templates?|tutorials?)(?:$|[_\s\-.\d])|(?:例程|示例|实验|演示|程序源码|标准例程|工程模板|测试程序)/i;

const VENDOR_SDK_DIR_PATTERN =
  /^(?:drivers|hal|hal_driver|ll_driver|cmsis|fwlib|stdperiph|libraries|library|middleware|middlewares|third_party|sdk|bsp|rtos|freertos|lwip|fatfs)$|(?:_hal_driver|_ll_driver|_stdperiph_driver|_standard_peripheral)$/i;

const PROJECT_SUBDIR_NAMES = new Set(["src", "user", "app", "main", "application", "source"]);

const C_SOURCE_EXTENSIONS = new Set([".c", ".cpp", ".cc"]);

const SDK_EXTENSIONS = new Set([".h", ".hpp", ".hh", ".c", ".cpp", ".cc", ".inc", ".s"]);

const EXAMPLE_DOC_FILES = new Set(["readme", "cmakelists.txt", "makefile", "prj.conf"]);
const EXAMPLE_DOC_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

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

const ENTRYPOINT_PATTERN = /\b(?:int\s+main|void\s+(?:app_main|setup|loop))\s*\(/;

export function isIgnoredDir(segment: string): boolean {
  const lower = segment.toLowerCase();
  return IGNORED_DIRS.has(lower) || lower.startsWith("cmake-build-");
}

function isExampleEligibleFile(lowerBase: string, ext: string): boolean {
  return (
    SDK_EXTENSIONS.has(ext) ||
    EXAMPLE_DOC_EXTENSIONS.has(ext) ||
    EXAMPLE_DOC_FILES.has(lowerBase)
  );
}

function findDeepestDirIndex(dirSegments: readonly string[], pattern: RegExp): number {
  for (let i = dirSegments.length - 1; i >= 0; i -= 1) {
    if (pattern.test(dirSegments[i]!)) {
      return i;
    }
  }
  return -1;
}

function findDeepestProjectRootDepth(
  dirSegments: readonly string[],
  roots?: ReadonlySet<string>,
): number {
  if (!roots || roots.size === 0 || dirSegments.length === 0) {
    return -1;
  }
  for (let len = dirSegments.length; len >= 1; len -= 1) {
    const prefix = dirSegments.slice(0, len).join("/");
    if (roots.has(prefix) || roots.has(prefix.toLowerCase())) {
      return len;
    }
  }
  return -1;
}

function inferExampleProjectRoot(dirSegments: readonly string[]): string | null {
  if (dirSegments.length === 0) {
    return null;
  }
  const parent = dirSegments.join("/");
  if (parent.toLowerCase().endsWith("/core/src")) {
    const stripped = dirSegments.slice(0, -2).join("/");
    return stripped || null;
  }
  const lastSeg = dirSegments[dirSegments.length - 1]!.toLowerCase();
  if (PROJECT_SUBDIR_NAMES.has(lastSeg)) {
    const stripped = dirSegments.slice(0, -1).join("/");
    return stripped || null;
  }
  return parent || null;
}

function tokenizeForPeripheral(text: string): string[] {
  const normalized = text.replace(/wi-?fi/gi, "WIFI");
  const rawSegments = normalized.split(/[^a-zA-Z0-9]+/).filter((s) => s.length > 0);
  const tokens: string[] = [];

  for (const seg of rawSegments) {
    tokens.push(seg.toUpperCase());
    const strippedDigits = seg.replace(/\d+$/, "");
    if (strippedDigits && strippedDigits !== seg) {
      tokens.push(strippedDigits.toUpperCase());
    }

    if (!/[A-Z]/.test(seg) || !/[a-z]/.test(seg)) continue;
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

function matchChinesePeripheral(text: string): string | null {
  for (const rule of CHINESE_PERIPHERAL_RULES) {
    if (rule.pattern.test(text)) {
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
  const pathChinese = matchChinesePeripheral(relPath);
  if (pathChinese !== null) {
    return pathChinese;
  }
  if (snippet) {
    const snippetMatch = matchPeripheralTokens(tokenizeForPeripheral(snippet));
    if (snippetMatch !== null) {
      return snippetMatch;
    }
    return matchChinesePeripheral(snippet);
  }
  return null;
}

function matchPdfSubtypeSegment(segment: string): PdfSubtype | null {
  for (const rule of PDF_SUBTYPE_TABLE) {
    if (rule.pattern.test(segment)) {
      return rule.subtype;
    }
  }
  return null;
}

export function classifyPdfSubtype(relPathOrName: string): PdfSubtype {
  const segments = relPathOrName
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0);
  if (segments.length === 0) {
    return "general";
  }
  const fileMatch = matchPdfSubtypeSegment(segments[segments.length - 1]!);
  if (fileMatch !== null) {
    return fileMatch;
  }
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const dirMatch = matchPdfSubtypeSegment(segments[i]!);
    if (dirMatch !== null) {
      return dirMatch;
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

function parsePathSegments(relPath: string): {
  normalized: string;
  baseName: string;
  dirSegments: string[];
  lowerBase: string;
  ext: string;
} {
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((s) => s.length > 0);
  const baseName = segments[segments.length - 1] ?? normalized;
  const dirSegments = segments.slice(0, -1);
  const lowerBase = baseName.toLowerCase();
  const ext = path.posix.extname(lowerBase);
  return { normalized, baseName, dirSegments, lowerBase, ext };
}

function hasBuildOutputDir(
  dirSegments: readonly string[],
  buildOutputDirs?: ReadonlySet<string>,
): boolean {
  if (!buildOutputDirs || buildOutputDirs.size === 0 || dirSegments.length === 0) {
    return false;
  }
  for (let len = 1; len <= dirSegments.length; len += 1) {
    const prefix = dirSegments.slice(0, len).join("/");
    if (buildOutputDirs.has(prefix) || buildOutputDirs.has(prefix.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function getIgnoredReason(
  parts: {
    normalized: string;
    baseName: string;
    dirSegments: readonly string[];
    lowerBase: string;
    ext: string;
  },
  buildOutputDirs?: ReadonlySet<string>,
): string | null {
  if (IGNORED_FILES.has(parts.lowerBase)) {
    return `Ignored OS artifact "${parts.baseName}"`;
  }
  if (parts.dirSegments.some(isIgnoredDir) || hasBuildOutputDir(parts.dirSegments, buildOutputDirs)) {
    return `Ignored build or VCS directory in "${parts.normalized}"`;
  }
  if (IGNORED_EXTENSIONS.has(parts.ext)) {
    return `Ignored build or IDE artifact (${parts.ext})`;
  }
  if (IGNORED_TOOL_JSON_FILES.has(parts.lowerBase)) {
    return `Ignored build or IDE tool JSON "${parts.baseName}"`;
  }
  return null;
}

export function classifyFile(
  relPath: string,
  snippet?: string,
  context?: ClassificationContext,
): ClassificationResult {
  const parts = parsePathSegments(relPath);
  const { normalized, baseName, dirSegments, lowerBase, ext } = parts;

  const ignoredReason = getIgnoredReason(parts, context?.buildOutputDirs);
  if (ignoredReason !== null) {
    return {
      category: "ignore",
      peripheral: null,
      reason: ignoredReason,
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
    const pdfSubtype = classifyPdfSubtype(normalized);
    return {
      category: "pdf",
      pdfSubtype,
      peripheral: detectPeripheral(normalized),
      reason: `PDF document (${pdfSubtype})`,
      confidence: "high",
    };
  }

  const peripheral = detectPeripheral(normalized, snippet);
  const exampleDirIndex = findDeepestDirIndex(dirSegments, EXAMPLE_DIR_PATTERN);
  const vendorSdkDirIndex = findDeepestDirIndex(dirSegments, VENDOR_SDK_DIR_PATTERN);
  const projectRootDepth = findDeepestProjectRootDepth(dirSegments, context?.exampleProjectRoots);
  const isInVendorSdk = vendorSdkDirIndex > exampleDirIndex && vendorSdkDirIndex >= projectRootDepth;

  if (isExampleEligibleFile(lowerBase, ext) && !isInVendorSdk) {
    if (exampleDirIndex >= 0) {
      return {
        category: "example",
        peripheral,
        reason: "Located inside an examples/demos/samples directory",
        confidence: "high",
      };
    }
    if (projectRootDepth >= 1) {
      return {
        category: "example",
        peripheral,
        reason: "Part of application project containing entry point",
        confidence: "medium",
      };
    }
  }

  if (
    C_SOURCE_EXTENSIONS.has(ext) &&
    snippet &&
    ENTRYPOINT_PATTERN.test(snippet) &&
    vendorSdkDirIndex <= exampleDirIndex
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

export function classifyBatch(
  entries: readonly BatchClassifyInput[],
): Map<string, ClassificationResult> {
  const parsedEntries = entries.map((entry) => ({
    entry,
    parts: parsePathSegments(entry.relPath),
  }));
  const buildOutputDirs = new Set<string>();

  for (const { parts } of parsedEntries) {
    const { dirSegments, lowerBase, ext } = parts;
    let deepestBuildDirIndex = -1;
    let sawIgnoredDir = false;
    for (let i = 0; i < dirSegments.length; i += 1) {
      const seg = dirSegments[i]!;
      if (BUILD_OUTPUT_DIRS.has(seg.toLowerCase())) {
        deepestBuildDirIndex = i;
        if (sawIgnoredDir) {
          buildOutputDirs.add(dirSegments.slice(0, i + 1).join("/").toLowerCase());
        }
      }
      if (isIgnoredDir(seg)) {
        sawIgnoredDir = true;
      }
    }
    if (
      deepestBuildDirIndex >= 0 &&
      (IGNORED_EXTENSIONS.has(ext) || IGNORED_TOOL_JSON_FILES.has(lowerBase))
    ) {
      buildOutputDirs.add(
        dirSegments.slice(0, deepestBuildDirIndex + 1).join("/").toLowerCase(),
      );
    }
  }

  const exampleProjectRoots = new Set<string>();

  for (const { entry, parts } of parsedEntries) {
    if (getIgnoredReason(parts, buildOutputDirs) !== null) {
      continue;
    }
    const { dirSegments, ext } = parts;
    if (!C_SOURCE_EXTENSIONS.has(ext) || !entry.snippet || !ENTRYPOINT_PATTERN.test(entry.snippet)) {
      continue;
    }
    const exampleDirIndex = findDeepestDirIndex(dirSegments, EXAMPLE_DIR_PATTERN);
    const vendorSdkDirIndex = findDeepestDirIndex(dirSegments, VENDOR_SDK_DIR_PATTERN);
    if (vendorSdkDirIndex > exampleDirIndex) {
      continue;
    }
    const root = inferExampleProjectRoot(dirSegments);
    if (root) {
      exampleProjectRoots.add(root.toLowerCase());
    }
  }

  const context: ClassificationContext = { exampleProjectRoots, buildOutputDirs };
  const results = new Map<string, ClassificationResult>();
  for (const entry of entries) {
    results.set(entry.relPath, classifyFile(entry.relPath, entry.snippet, context));
  }
  return results;
}
