import path from "node:path";
import type { AssetRecord, PdfSubtype } from "../domain/types.js";
import type { ConfirmedValues } from "../vault/confirmed.js";

export interface ManualRequest {
  query?: string;
  peripheral?: string;
  register?: string;
  limit?: number;
}

export interface ManualCandidate {
  asset: AssetRecord;
  reason: string;
  revision: string;
}

const docNumber = /(?:^|[^a-z0-9])((?:rm|pm|ds|es|an|um)\d{3,})(?![a-z0-9])/i;
const chipNumber = /(?<![a-z0-9])(?:stm32|gd32|ch32|nrf|esp32|rp2|at32|mm32|imx|lpc|s32k|msp430|msp432|tm4c|tms320|cc26|cc13|sam(?:[a-z]\d|\d)|atmega|attiny|pic\d|ra\d|rx\d|rl78|xmc|tc\d|psoc|efm32|efr32)[a-z0-9-]*/i;
const embeddedRegPattern = /(?<![A-Za-z0-9_])([A-Z]{2,10}\d*|[A-Z]\d[A-Z]\d*)_([A-Z][A-Z0-9]{1,15})(?![A-Za-z0-9_])/;
const compact = (s: string) => s.toLowerCase().replace(/[\s_.-]/g, "");
const typeLabel: Record<PdfSubtype, string> = {
  reference_manual: "参考手册", schematic: "原理图", app_note: "应用笔记",
  datasheet: "数据手册", errata: "勘误表", general: "通用 PDF",
};

function desiredType(query: string, reg: string): PdfSubtype {
  if (/errata|erratum|known issues?|勘误|已知问题/i.test(query)) return "errata";
  if (/schematic|wiring|引脚连接|原理图|板级|接线/i.test(query)) return "schematic";
  if (/datasheet|package|electrical|pinout|封装|电气|引脚|数据手册/i.test(query)) return "datasheet";
  if (/app(lication)? note|应用笔记/i.test(query)) return "app_note";
  return reg || /register|寄存器|参考手册|reference manual/i.test(query) ? "reference_manual" : "general";
}

function splitTopicTerms(topic: string): string[] {
  const cleaned = topic.trim();
  if (!cleaned) return [];
  const parts = cleaned
    .split(/[\s,，、;；/+|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (parts.length <= 1) return [cleaned];
  // Prioritize concise technical/acronym terms (e.g. PWC, VDD, POR) and CJK keywords.
  return Array.from(new Set(parts)).slice(0, 6);
}

export function manualHints(opts: ManualRequest) {
  const query = opts.query?.replace(/\s+/g, " ").trim().slice(0, 240) ?? "";
  const doc = query.match(docNumber)?.[1]?.toUpperCase();
  const chip = query.match(chipNumber)?.[0]?.toUpperCase();
  const topic = query.replace(docNumber, " ").replace(chipNumber, " ").trim();
  const embedded = topic.match(embeddedRegPattern);
  const raw = opts.register?.replace(/\s+/g, " ").trim().toUpperCase() || embedded?.[2]?.toUpperCase() || "";
  const parts = raw.match(/^([A-Z]{2,10}\d*|[A-Z]\d[A-Z]\d*)_(.+)$/);
  const peripheral = (opts.peripheral?.replace(/\s+/g, " ").trim() || parts?.[1] || embedded?.[1] || "").toUpperCase();
  const family = peripheral.replace(/\d+$/, "");
  const register = parts?.[2] ?? raw;
  const topicTerms = topic ? splitTopicTerms(topic) : [];
  const extraTopicTerms = topicTerms.filter((t) => t.length >= 2 && !/[？?。！!]$/.test(t));
  const words = register && family
    ? [family + "_" + register, peripheral + "_" + register,
      register === "CR1" ? family + " control register" : "",
      ...extraTopicTerms]
    : register
      ? [register, ...extraTopicTerms]
      : topicTerms.length > 0
        ? topicTerms
        : [peripheral];
  return {
    doc, chip, topic, subtype: desiredType(query, register || peripheral),
    terms: [...new Set(words.filter(Boolean).map(word => word.slice(0, 100)))],
  };
}

const DEFAULT_SUBTYPE_PRIORITY: Record<PdfSubtype, number> = {
  reference_manual: 12,
  datasheet: 10,
  errata: 5,
  schematic: 4,
  app_note: 2,
  general: 0,
};

export function rankManuals(
  pdfs: AssetRecord[], confirmed: Map<number, ConfirmedValues>, packNames: Map<string, string>,
  hints: ReturnType<typeof manualHints>,
): ManualCandidate[] {
  const { doc, chip, subtype, topic } = hints;
  const ranked = [];
  for (const asset of pdfs) {
    const name = path.basename(asset.absPath);
    const fileDoc = asset.relPath.match(docNumber)?.[1]?.toUpperCase();
    if (doc && fileDoc !== doc) continue;
    const metadata = confirmed.get(asset.id);
    const pack = packNames.get(asset.packId) ?? "";
    const reasons = [typeLabel[asset.pdfSubtype ?? "general"]];
    let score = 0;
    if (doc) reasons.push("文档号 " + doc);
    if (chip) {
      const target = compact(chip);
      const model = compact(metadata?.model ?? "");
      const series = compact(metadata?.series ?? "");
      const packText = compact(asset.packId + " " + pack);
      if (model && (model.startsWith(target) || target.startsWith(model))) {
        score += 100;
        reasons.push("已确认型号 " + metadata!.model);
      } else if (model && target !== series && !doc) {
        continue;
      } else if (compact(asset.relPath).includes(target)) {
        score += 65;
        reasons.push("文件路径匹配 " + chip);
      } else if (packText.includes(target)) {
        score += 55;
        reasons.push("资料包匹配 " + chip);
      } else if (series && target.startsWith(series)) {
        score += 35;
        reasons.push("已确认系列 " + metadata!.series);
      } else if (!doc) {
        const family = pack.match(chipNumber)?.[0] || asset.packId.match(chipNumber)?.[0];
        if (!family || !target.startsWith(compact(family))) continue;
        score += 20;
        reasons.push("系列包 " + family);
      }
    }
    if (topic && compact(topic) && compact(name).includes(compact(topic))) {
      score += 15;
      reasons.push("文件名匹配");
    }
    if (subtype !== "general" && asset.pdfSubtype === subtype) {
      score += 40;
    } else if (subtype === "general") {
      score += DEFAULT_SUBTYPE_PRIORITY[asset.pdfSubtype ?? "general"];
      if (asset.packId.startsWith("chip:")) {
        score += 6;
      }
    }
    if (subtype === "schematic" && asset.packId.startsWith("project:")) {
      score += 12;
      reasons.push("项目资料");
    }
    const revision = name.match(/(?:^|[\s_.-])(rev(?:ision)?[\s_.-]*[a-z0-9]+(?:\.\d+)*)(?=[\s_.-]|$)/i)?.[1];
    ranked.push({ asset, score, reason: reasons.join(" · "),
      revision: revision ? revision + "（文件名）" : "未知" });
  }
  return ranked.sort((a, b) => b.score - a.score || a.asset.packId.localeCompare(b.asset.packId)
    || a.asset.relPath.localeCompare(b.asset.relPath));
}
