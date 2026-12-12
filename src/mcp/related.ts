import { detectPeripheral } from "../ingest/classifier.js";
import type { RefScope, RelatedEntity, SourceRef, VaultDb } from "../storage/db.js";
import type { ManualRequest } from "./manual.js";

type Origin = RelatedEntity | SourceRef;
export interface Link {
  reason: string;
  ref: string;
  rank: number;
  line?: number;
  finding?: string;
}
export interface RelatedSet {
  subject: string;
  links: Link[];
  manual?: ManualRequest & { packIds: RefScope["packIds"] };
}

function source(item: Origin) {
  return item.packId + ":" + item.relPath + (item.line ? ":" + item.line + "-" + item.line : "");
}

function describe(item: RelatedEntity) {
  switch (item.kind) {
    case "definition": return "函数定义 " + item.detail;
    case "declaration": return "函数声明 " + item.detail;
    case "example": return "示例目录 " + item.name;
    case "svd": return `SVD 寄存器 ${item.peripheral}.${item.name} · 偏移 ${item.detail}`;
  }
}

function version(item: Origin) {
  return [item.sdk, item.version].filter(Boolean).join(" ");
}

function group(item: Origin) {
  return JSON.stringify([item.packId, item.sdk, item.version]);
}

function ambiguous(items: RelatedEntity[], subject: string): RelatedSet {
  const groups = new Map<string, RelatedEntity>();
  for (const item of items) {
    const key = group(item) + (item.kind === "svd" ? item.peripheral : "");
    if (!groups.has(key)) groups.set(key, item);
  }
  return {
    subject: subject + " · 请指定外设、资料包或已确认的 SDK 版本后再查",
    links: [...groups.values()].map(item => ({
      reason: "候选 " + describe(item) + " · " + (version(item) || "版本未知"),
      rank: 0, ref: source(item), line: item.line || undefined,
    })),
  };
}

export function collectRelated(db: VaultDb, scope: RefScope, opts: ManualRequest): RelatedSet {
  const query = opts.query?.trim() || "";
  const pair = (opts.register?.trim() || query).match(/^([a-z][a-z0-9]*)(?:\.|->)([a-z][a-z0-9_]*)$/i);
  let peripheral = (opts.peripheral?.trim() || pair?.[1] || "").toUpperCase();
  let register = (pair?.[2] || opts.register?.trim() || "").toUpperCase();
  const directory = query.replace(/^examples\//, "").replace(/\/$/, "");
  const links: Link[] = [];
  if (!query && !register) {
    return { subject: "请提供精确函数名、示例目录或外设和寄存器名。", links };
  }
  let entities = !register ? db.relatedEntities(scope, "function", query) : [];
  if (!register && !entities.length) entities = db.relatedEntities(scope, "example", directory);
  if (!register && !entities.length && query) {
    const qualified = query.match(/^([a-z]+\d+)_([a-z][a-z0-9_]*)$/i);
    if (qualified) {
      peripheral = qualified[1].toUpperCase();
      register = qualified[2].toUpperCase();
    } else if (peripheral) {
      register = query.toUpperCase();
    } else {
      const matches = db.relatedEntities(scope, "register", query);
      if (matches.length) return ambiguous(matches, query);
    }
  }
  if (register) {
    entities = db.relatedEntities(scope, "register", register, peripheral);
    if (!peripheral) return ambiguous(entities, register);
  }
  const subject = register ? peripheral + "." + register : query;
  if (new Set(entities.map(group)).size > 1) return ambiguous(entities, subject);
  const root = entities[0];
  const isExample = root?.kind === "example";
  const anchor = root?.packId;
  const compatible = (item: Origin) => !root || (
    (!root.version || !item.version || root.version === item.version) &&
    (!root.sdk || !item.sdk || root.sdk.toLowerCase() === item.sdk.toLowerCase()));
  const add = (item: Origin, rank: number, reason: string) => {
    if (!compatible(item)) return;
    const label = version(item);
    const mismatch = anchor && anchor !== item.packId;
    const suffix = label ? " · " + label : root?.version ? " · 版本未知" : "";
    links.push({
      reason: (mismatch ? "跨包同名候选 · " : "") + reason + suffix,
      ref: source(item), line: item.line || undefined,
      rank: rank * 10 + (mismatch ? 2 : 0) + (root?.version && !item.version ? 1 : 0),
    });
  };
  for (const entity of isExample ? entities.slice(0, 1) : entities) {
    add(entity, entity.kind === "declaration" && root?.kind === "definition" ? 4 : 0, describe(entity));
  }
  const caller = (row: SourceRef, rank: number, qualifier = "") => {
    const example = row.exampleDir ? `示例 ${row.exampleDir} · ` : "";
    add(row, rank, `${qualifier}${example}${row.owner} 调用 ${row.target}`);
  };
  const access = (row: SourceRef, rank: number) => {
    if (row.kind === "register") add(row, rank, `${row.owner} 直接引用 ${row.peripheral}.${row.target}`);
    else add(row, rank, `${row.owner} 引用 ${row.target} · ${row.peripheral} 实例未确定`);
  };
  const localScope = anchor ? { ...scope, packIds: [anchor] } : scope;
  let manualPack = anchor;
  if (register) {
    const direct = db.findCodeRefs(scope, { kind: "register", target: register, peripheral }).filter(compatible);
    if (!anchor && new Set(direct.map(group)).size === 1) manualPack = direct[0].packId;
    const family = peripheral.replace(/\d+$/, "");
    const indirect = db.findCodeRefs(scope, { kind: "indirect", target: register, peripheral: family });
    for (const row of direct) access(row, 1);
    for (const row of indirect) access(row, 3);
    // Only a real driver call earns a call-site link. The handle cannot identify the hardware instance.
    const drivers = new Map<string, SourceRef>();
    for (const row of [...direct, ...indirect]) {
      if ((!anchor || row.packId === anchor) && compatible(row) && !row.exampleDir && !drivers.has(row.owner)) {
        drivers.set(row.owner, row);
      }
    }
    for (const driver of [...drivers.values()].slice(0, 10)) {
      const uncertain = driver.kind === "indirect" ? "实例未确定 · " : "";
      for (const row of db.findCodeRefs(scope, { target: driver.owner, kind: "call", exampleOnly: true })) {
        caller(row, driver.kind === "register" ? 2 : 4, uncertain);
      }
    }
    if (!drivers.size) {
      for (const row of db.findCodeRefs(localScope, { kind: "call", peripheral: family, exampleOnly: true })) {
        caller(row, 5, "同外设候选，未确认寄存器 · ");
      }
    }
  } else if (isExample) {
    const refs = db.findCodeRefs(localScope, { exampleDir: directory }).filter(compatible);
    const names = new Set<string>();
    for (const row of refs) {
      if (row.kind === "call") {
        caller(row, 1);
        names.add(row.target);
      } else if (row.kind === "register" || row.kind === "indirect") {
        access(row, row.kind === "register" ? 1 : 3);
      }
    }
    for (const name of [...names].slice(0, 10)) {
      const defs = db.relatedEntities(scope, "function", name).filter(compatible);
      const def = defs.find(d => d.packId === anchor) ?? defs[0];
      if (def) add(def, 2, describe(def));
    }
    peripheral = refs.find(r => r.peripheral)?.peripheral ?? "";
  } else {
    const calls = db.findCodeRefs(scope, { target: query, kind: "call" });
    for (const row of calls) caller(row, row.exampleDir ? 1 : 3);
    const refs = db.findCodeRefs(localScope, { owner: query }).filter(compatible);
    const direct = refs.filter(row => row.kind === "register");
    for (const row of direct) access(row, 1);
    for (const row of refs.filter(row => row.kind === "indirect")) access(row, 3);
    for (const row of db.findCodeRefs(scope, { target: query, kind: "text" })) {
      add(row, 5, "文本命中，无法确认直接调用 " + query);
    }
    for (const row of direct.slice(0, 5)) {
      for (const svd of db.relatedEntities(localScope, "register", row.target, row.peripheral)) {
        add(svd, 2, describe(svd));
      }
    }
    peripheral = direct[0]?.peripheral || root?.peripheral || detectPeripheral(query) || "";
    register = direct[0]?.target ?? "";
  }

  const ordered = links.sort((a, b) => a.rank - b.rank || a.ref.localeCompare(b.ref, "en", { numeric: true })
    || a.reason.localeCompare(b.reason));
  const unique = new Map<string, Link>();
  for (const link of ordered) unique.set(link.ref + "\n" + link.reason, link);
  const title = subject + (!root ? " · 未找到精确定义" : "");
  return {
    subject: title, links: [...unique.values()],
    manual: manualPack && (register || peripheral) ? {
      packIds: [manualPack], peripheral, register,
    } : undefined,
  };
}
