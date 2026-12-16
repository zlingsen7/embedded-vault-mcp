const SVG_NS = "http://www.w3.org/2000/svg";
export const THEME_KEY = "emb-vault-theme";
export const DISMISSED_UPDATE_KEY = "emb-vault-dismissed-update";
export const FILE_LIST_PAGE_SIZE = 80;

export const CATEGORY_LABELS = {
  sdk: "SDK 源码",
  svd: "SVD 寄存器",
  example: "例程",
  note: "知识卡片 / 笔记",
  pdf: "PDF 手册",
  ignore: "忽略",
};

export const PDF_SUBTYPE_LABELS = {
  datasheet: "Datasheet",
  reference_manual: "参考手册",
  schematic: "原理图 / 引脚",
  errata: "勘误表",
  app_note: "应用笔记",
  general: "通用 PDF",
};

export const KIND_LABELS = {
  chip: "公共芯片",
  component: "公共外设",
  board: "公共开发板",
  project: "私有项目",
};

export const METADATA_LABELS = {
  vendor: "厂商",
  series: "芯片系列",
  model: "具体型号",
  sdk: "SDK 名称",
  version: "SDK 版本",
};

const PACK_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const ICON_PATHS = {
  panelLeft: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }], ["line", { x1: 9, y1: 3, x2: 9, y2: 21 }]],
  upload: [["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }], ["polyline", { points: "17 8 12 3 7 8" }], ["line", { x1: 12, y1: 3, x2: 12, y2: 15 }]],
  plus: [["line", { x1: 12, y1: 5, x2: 12, y2: 19 }], ["line", { x1: 5, y1: 12, x2: 19, y2: 12 }]],
  refreshCw: [["polyline", { points: "23 4 23 10 17 10" }], ["polyline", { points: "1 20 1 14 7 14" }], ["path", { d: "M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" }]],
  plug: [["path", { d: "M12 22v-5" }], ["path", { d: "M9 8V2" }], ["path", { d: "M15 8V2" }], ["path", { d: "M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" }]],
  sun: [["circle", { cx: 12, cy: 12, r: 4 }], ["path", { d: "M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" }]],
  moon: [["path", { d: "M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" }]],
  moreHorizontal: [["circle", { cx: 12, cy: 12, r: 1 }], ["circle", { cx: 19, cy: 12, r: 1 }], ["circle", { cx: 5, cy: 12, r: 1 }]],
  search: [["circle", { cx: 11, cy: 11, r: 8 }], ["line", { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }]],
  x: [["line", { x1: 18, y1: 6, x2: 6, y2: 18 }], ["line", { x1: 6, y1: 6, x2: 18, y2: 18 }]],
  fileText: [["path", { d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" }], ["polyline", { points: "14 2 14 8 20 8" }], ["line", { x1: 16, y1: 13, x2: 8, y2: 13 }], ["line", { x1: 16, y1: 17, x2: 8, y2: 17 }]],
  fileCode: [["path", { d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" }], ["polyline", { points: "14 2 14 8 20 8" }], ["polyline", { points: "10 13 8 15 10 17" }], ["polyline", { points: "14 13 16 15 14 17" }]],
  cpu: [["rect", { x: 4, y: 4, width: 16, height: 16, rx: 2 }], ["rect", { x: 9, y: 9, width: 6, height: 6 }], ["path", { d: "M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" }]],
  bookOpen: [["path", { d: "M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" }], ["path", { d: "M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" }]],
  package: [["path", { d: "M16.5 9.4 7.55 4.24" }], ["path", { d: "M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" }], ["polyline", { points: "3.29 7 12 12 20.71 7" }], ["line", { x1: 12, y1: 22, x2: 12, y2: 12 }]],
  file: [["path", { d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" }], ["polyline", { points: "14 2 14 8 20 8" }]],
};

export const state = {
  overview: null,
  activeView: "ingest",
  activePackId: null,
  packAssets: [],
  filteredAssets: [],
  packLoading: false,
  packCache: new Map(),
  packFetchSeq: 0,
  fileListObserver: null,
  searchRafId: null,
  assetCategoryFilter: "all",
  assetSearch: "",
  sidebarCollapsed: false,
  theme: "light",
  modalOnClose: null,
  modalCanClose: null,
  updateInfo: null,
  updateChecking: false,
};

const uiHandlers = {
  renderAll: () => {},
  renderChrome: () => {},
  openPackView: async () => {},
  reloadPack: async () => {},
  openCreatePackModal: () => {},
  openPackSettingsModal: () => {},
};

export function registerUiHandlers(next) {
  Object.assign(uiHandlers, next);
}

export const dispatchRenderAll = () => uiHandlers.renderAll();
export const dispatchOpenPackView = (packId) => uiHandlers.openPackView(packId);
export const dispatchReloadPack = (packId) => uiHandlers.reloadPack(packId);
export const dispatchOpenCreatePackModal = (mode) => uiHandlers.openCreatePackModal(mode);
export const dispatchOpenPackSettingsModal = (entry) => uiHandlers.openPackSettingsModal(entry);

export function svgIcon(name, size = 16) {
  const svg = document.createElementNS(SVG_NS, "svg");
  for (const [k, v] of [["width", size], ["height", size], ["viewBox", "0 0 24 24"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "1.75"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]]) {
    svg.setAttribute(k, String(v));
  }
  for (const [tag, attrs] of ICON_PATHS[name] || ICON_PATHS.file) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, String(v));
    svg.appendChild(shape);
  }
  return svg;
}

export function el(tag, opts = {}, ...children) {
  const node = document.createElement(tag);
  for (const prop of ["className", "id", "type", "placeholder", "title"]) if (opts[prop]) node[prop] = opts[prop];
  if (opts.value !== undefined) node.value = opts.value;
  if (opts.checked !== undefined) node.checked = Boolean(opts.checked);
  if (opts.disabled) node.disabled = true;
  if (opts.multiple) node.multiple = true;
  if (opts.rows !== undefined) node.rows = opts.rows;
  if (opts.text !== undefined) node.textContent = String(opts.text);
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) node.setAttribute(k, String(v));
  if (opts.on) for (const [evt, fn] of Object.entries(opts.on)) node.addEventListener(evt, fn);
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  return node;
}

export const clearNode = (node) => { while (node.firstChild) node.removeChild(node.firstChild); };
export const btn = (text, onClick, className = "btn") => el("button", { className, type: "button", text, on: { click: onClick } });
export const field = (label, control) => el("div", { className: "form-group" }, el("label", { className: "form-label", text: label }), control);

export function makeSelect(entries, selectedValue, onChange, className = "select") {
  const select = el(
    "select",
    { className, on: { change: () => onChange(select.value) } },
    entries.map(([val, label]) => {
      const opt = el("option", { value: val, text: label });
      if (val === selectedValue) opt.selected = true;
      return opt;
    }),
  );
  return select;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes ?? 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function showToast(message, variant = "info") {
  const toast = el("div", { className: `toast ${variant}` }, el("span", { className: "toast-dot" }), message);
  document.getElementById("toast-container").appendChild(toast);
  setTimeout(() => toast.remove(), 3600);
}

export async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制${label}`, "success");
  } catch {
    showToast("剪贴板受限，请手动复制", "error");
  }
}

export async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { error: text }; }
  }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

export const apiMutate = (method, url, body) =>
  apiJson(url, { method, headers: { "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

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

export function allPackEntries() {
  const m = state.overview?.manifest;
  if (!m) return [];
  return [
    ...Object.entries(m.projects || {}).map(([slug, cfg]) => ({ packId: `project:${slug}`, kind: "project", slug, cfg })),
    ...Object.entries(m.chips || {}).map(([slug, cfg]) => ({ packId: `chip:${slug}`, kind: "chip", slug, cfg })),
    ...Object.entries(m.components || {}).map(([slug, cfg]) => ({ packId: `component:${slug}`, kind: "component", slug, cfg })),
    ...Object.entries(m.boards || {}).map(([slug, cfg]) => ({ packId: `board:${slug}`, kind: "board", slug, cfg })),
  ];
}

export const findPackEntry = (packId) => allPackEntries().find((item) => item.packId === packId) || null;
export const parsePackIdClient = (packId) => ({ kind: packId.slice(0, packId.indexOf(":")), slug: packId.slice(packId.indexOf(":") + 1) });
export const packEndpoint = (kind, slug) => (kind === "project" ? `/api/projects/${encodeURIComponent(slug)}` : `/api/shared/${encodeURIComponent(kind)}/${encodeURIComponent(slug)}`);

export function buildPackSelectOptions(selectEl, selectedPackId) {
  clearNode(selectEl);
  const entries = allPackEntries();
  for (const [kind, label] of [["project", "私有项目"], ["chip", "公共芯片"], ["component", "公共外设"], ["board", "公共开发板"]]) {
    const subset = entries.filter((e) => e.kind === kind).sort((a, b) => a.slug.localeCompare(b.slug));
    if (subset.length === 0) continue;
    const og = document.createElement("optgroup");
    og.label = label;
    for (const item of subset) {
      const opt = el("option", { value: item.packId, text: `${item.cfg.name} (${item.slug})` });
      if (item.packId === selectedPackId) opt.selected = true;
      og.appendChild(opt);
    }
    selectEl.appendChild(og);
  }
  if (entries.length === 0) selectEl.appendChild(el("option", { value: "", text: "暂无目标包，请先新建" }));
}

export function applyTheme(theme) {
  state.theme = theme === "dark" ? "dark" : "light";
  if (state.theme === "dark") document.documentElement.setAttribute("data-theme", "dark");
  else document.documentElement.removeAttribute("data-theme");
  try { localStorage.setItem(THEME_KEY, state.theme); } catch {}
  const themeBtn = document.getElementById("btn-theme");
  if (themeBtn) {
    clearNode(themeBtn);
    themeBtn.appendChild(svgIcon(state.theme === "dark" ? "sun" : "moon", 15));
  }
}

export function invalidatePackCache(packId) {
  if (packId) state.packCache.delete(packId);
}

export async function refreshOverview() {
  state.overview = await apiJson("/api/overview");
  uiHandlers.renderChrome();
}

function runModalOnClose() {
  const fn = state.modalOnClose;
  state.modalOnClose = null;
  if (fn) fn();
}

export function showModal(title, bodyNode, footerNodes, opts = {}) {
  runModalOnClose();
  state.modalOnClose = opts.onClose || null;
  state.modalCanClose = opts.canClose || null;
  const root = document.getElementById("modal-root");
  document.getElementById("modal-card").classList.toggle("wide", Boolean(opts.wide));
  document.getElementById("modal-title").textContent = title;
  const body = document.getElementById("modal-body");
  const footer = document.getElementById("modal-footer");
  clearNode(body);
  clearNode(footer);
  body.appendChild(bodyNode);
  for (const node of footerNodes) if (node) footer.appendChild(node);
  root.classList.remove("hidden");
}

export function closeModal(force = false) {
  const root = document.getElementById("modal-root");
  if (root.classList.contains("hidden")) return;
  if (force !== true && state.modalCanClose && !state.modalCanClose()) return;
  state.modalCanClose = null;
  runModalOnClose();
  root.classList.add("hidden");
}

export function openConfirmModal(title, message, confirmLabel, onConfirm) {
  showModal(title, el("p", { text: message, attrs: { style: "margin:0" } }), [
    btn("取消", closeModal, "btn ghost"),
    btn(confirmLabel, async () => {
      try {
        await onConfirm();
        closeModal();
      } catch (err) {
        showToast(`操作失败：${err.message}`, "error");
      }
    }, "btn danger"),
  ]);
}
