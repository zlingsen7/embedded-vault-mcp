import { detectPeripheral } from "../ingest/classifier.js";
import type { RefScope, RelatedEntity, SourceRef, VaultDb } from "../storage/db.js";
import type { ManualRequest } from "./manual.js";

const compareRefs = new Intl.Collator("en", { numeric: true }).compare;

type Origin = RelatedEntity | SourceRef;
export interface Link {
  reason: string;
  ref: string;
  rank: number;
  line?: number;
  finding?: string;
  via?: string[];
}
export interface RelatedSet {
  subject: string;
  links: Link[];
  limited?: boolean;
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

interface Trail {
  reverse: boolean;
  edges: SourceRef[];
}

// Breadth first within one package and one confirmed SDK release. Every edge has a source line.
function extendTrails(db: VaultDb, scope: RefScope, root: RelatedEntity, depth: number, seeds: Trail[], links: Link[]) {
  const same = (item: Origin) => group(item) === group(root);
  const end = (r: SourceRef) => r.kind === "register" ? r.peripheral + "." + r.target : r.target;
  const queue = seeds.filter(({edges: [row]}) => same(row) && row.owner !== end(row));
  const seen = new Set<string>();
  const registers = new Map<string, SourceRef>();
  let expanded = 0, added = 0;
  let limited = false;
  for (let i = 0; i < queue.length; i++) {
    const { edges, reverse } = queue[i];
    if (edges.length >= depth) continue;
    const boundary = reverse ? edges[0] : edges[edges.length - 1];
    if ((reverse && boundary.exampleDir) || (!reverse && boundary.kind !== "call")) continue;
    const name = reverse ? boundary.owner : boundary.target;
    const key = JSON.stringify([reverse, name]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (++expanded > 24 || added >= 48) { limited = true; break; }
    const defs = db.relatedEntities(scope, "function", name).filter(d => same(d) && d.kind === "definition");
    if (defs.length !== 1 || (reverse && defs[0].assetId !== boundary.assetId)) continue;
    const neighbors = db.findCodeRefs(scope, reverse ? { target: name, kind: "call" }
      : { owner: name, assetId: defs[0].assetId }).filter(r => same(r) && (r.kind === "call" || r.kind === "register"));
    const names = [edges[0].owner, ...edges.map(end)];
    for (const row of neighbors) {
      const next = reverse ? row.owner : end(row);
      if (names.includes(next)) continue;
      if (added >= 48) { limited = true; break; }
      const path = reverse ? [row, ...edges] : [...edges, row];
      const label = [path[0].owner, ...path.map(end)].join(" → ");
      const example = path[0].exampleDir;
      const terminal = path[path.length - 1];
      if (terminal.kind === "register") registers.set(end(terminal), terminal);
      // A direct example-to-driver link is already reported by the one-hop register search.
      if (!(reverse && example && root.kind === "svd" && path.length === 2)) {
        links.push({ rank: example || row.kind === "register" ? 16 : 27,
          reason: (example ? "示例 " + example + " · " : "") + "静态路径 " + label,
          ref: source(row), line: row.line, via: edges.map(source) });
        added++;
      }
      if (path.length < depth) queue.push({ edges: path, reverse });
    }
  }
  return { limited, registers: [...registers.values()] };
}

export function collectRelated(db: VaultDb, scope: RefScope, opts: ManualRequest & { depth?: number }): RelatedSet {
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
    const qualified = !peripheral ? query.match(/^([a-z][a-z0-9]*)_([a-z][a-z0-9_]*)$/i) : null;
    if (qualified) {
      const candPeriph = qualified[1].toUpperCase();
      const candReg = qualified[2].toUpperCase();
      const matchedRegs = db.relatedEntities(scope, "register", candReg, candPeriph);
      const hasRegister = matchedRegs.length > 0
        || db.findCodeRefs(scope, { kind: "register", target: candReg, peripheral: candPeriph }).length > 0;
      if (hasRegister || /^[a-z]+\d+$/i.test(qualified[1])) {
        peripheral = candPeriph;
        register = candReg;
        entities = matchedRegs;
      }
    }
    if (!register) {
      if (peripheral) {
        register = query.toUpperCase();
      } else {
        const matches = db.relatedEntities(scope, "register", query);
        if (matches.length) return ambiguous(matches, query);
      }
    }
  }
  if (register) {
    if (!entities.length) entities = db.relatedEntities(scope, "register", register, peripheral);
    if (!peripheral) {
      return entities.length
        ? ambiguous(entities, register)
        : { subject: register + " · 未找到精确定义", links };
    }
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
  const seeds: Trail[] = [];
  const depth = Math.min(3, opts.depth ?? 1);
  const seed = (rows: SourceRef[], reverse: boolean) => {
    if (depth > 1) for (const row of rows) seeds.push({ edges: [row], reverse });
  };
  let manualPack = anchor;
  if (register) {
    const direct = db.findCodeRefs(scope, { kind: "register", target: register, peripheral }).filter(compatible);
    seed(direct, true);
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
    seed(refs.filter(row => row.kind === "call"), false);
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
    if (root?.kind === "definition" && entities.filter(e => e.kind === "definition").length === 1) {
      seed(calls, true);
      seed(refs.filter(r => r.kind === "call" && r.assetId === root.assetId), false);
    }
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

  let limited = false;
  if (root && seeds.length) {
    const paths = extendTrails(db, localScope, root, depth, seeds, links);
    limited = paths.limited;
    if (!register && paths.registers.length === 1) {
      const hit = paths.registers[0];
      peripheral = hit.peripheral;
      register = hit.target;
      for (const svd of db.relatedEntities(localScope, "register", register, peripheral)) add(svd, 2, describe(svd));
    }
  }
  const ordered = links.sort((a, b) => a.rank - b.rank || compareRefs(a.ref, b.ref)
    || a.reason.localeCompare(b.reason));
  const unique = new Map<string, Link>();
  for (const link of ordered) {
    const key = link.ref + "\n" + link.reason;
    if (!unique.has(key)) unique.set(key, link);
  }
  const title = subject + (!root ? " · 未找到精确定义" : "");
  return {
    subject: title, links: [...unique.values()], limited,
    manual: manualPack && (register || peripheral) ? {
      packIds: [manualPack], peripheral, register,
    } : undefined,
  };
}
