import {
  confirmedImports, createMetadataReview, generatePackSlug, hasBatchMetadata,
  hasDetectedMetadata, matchingChipPack, metadataLabels, needsMetadataReview,
  packFromMetadata, preferredTargetPackId, reconcileApproved, reviewValues, selectImportItems,
} from "./metadata-review.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const THEME_KEY = "emb-vault-theme";
const DISMISSED_UPDATE_KEY = "emb-vault-dismissed-update";
const FILE_LIST_PAGE_SIZE = 80;
const STAGED_PAGE_SIZE = 100;

const CATEGORY_LABELS = { sdk: "SDK 源码", svd: "SVD 寄存器", example: "例程", note: "知识卡片 / 笔记", pdf: "PDF 手册", ignore: "忽略" };
const PDF_SUBTYPE_LABELS = { datasheet: "Datasheet", reference_manual: "参考手册", schematic: "原理图 / 引脚", errata: "勘误表", app_note: "应用笔记", general: "通用 PDF" };
const KIND_LABELS = { chip: "公共芯片", component: "公共外设", board: "公共开发板", project: "私有项目" };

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

const state = {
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
  stagedBatch: null,
  metadataReview: null,
  stagedOverrides: {},
  stagedTargetPackId: "",
  sidebarCollapsed: false,
  theme: "light",
  modalOnClose: null,
  modalCanClose: null,
  updateInfo: null,
  updateChecking: false,
};

function svgIcon(name, size = 16) {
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

function el(tag, opts = {}, ...children) {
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

const clearNode = (node) => { while (node.firstChild) node.removeChild(node.firstChild); };
const btn = (text, onClick, className = "btn") => el("button", { className, type: "button", text, on: { click: onClick } });
const field = (label, control) => el("div", { className: "form-group" }, el("label", { className: "form-label", text: label }), control);

function makeSelect(entries, selectedValue, onChange, className = "select") {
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

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes ?? 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function showToast(message, variant = "info") {
  const toast = el("div", { className: `toast ${variant}` }, el("span", { className: "toast-dot" }), message);
  document.getElementById("toast-container").appendChild(toast);
  setTimeout(() => toast.remove(), 3600);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制${label}`, "success");
  } catch {
    showToast("剪贴板受限，请手动复制", "error");
  }
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { error: text }; }
  }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

const apiMutate = (method, url, body) =>
  apiJson(url, { method, headers: { "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

function allPackEntries() {
  const m = state.overview?.manifest;
  if (!m) return [];
  return [
    ...Object.entries(m.projects || {}).map(([slug, cfg]) => ({ packId: `project:${slug}`, kind: "project", slug, cfg })),
    ...Object.entries(m.chips || {}).map(([slug, cfg]) => ({ packId: `chip:${slug}`, kind: "chip", slug, cfg })),
    ...Object.entries(m.components || {}).map(([slug, cfg]) => ({ packId: `component:${slug}`, kind: "component", slug, cfg })),
    ...Object.entries(m.boards || {}).map(([slug, cfg]) => ({ packId: `board:${slug}`, kind: "board", slug, cfg })),
  ];
}

const findPackEntry = (packId) => allPackEntries().find((item) => item.packId === packId) || null;
const parsePackIdClient = (packId) => ({ kind: packId.slice(0, packId.indexOf(":")), slug: packId.slice(packId.indexOf(":") + 1) });
const packEndpoint = (kind, slug) => (kind === "project" ? `/api/projects/${encodeURIComponent(slug)}` : `/api/shared/${encodeURIComponent(kind)}/${encodeURIComponent(slug)}`);

function buildPackSelectOptions(selectEl, selectedPackId) {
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

function applyTheme(theme) {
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

function initStaticIcons() {
  for (const [id, icon, size] of [["btn-toggle-sidebar", "panelLeft", 16], ["btn-new-project", "plus", 14], ["btn-new-shared", "plus", 14], ["btn-transfer", "package", 14], ["btn-reindex-all", "refreshCw", 14], ["modal-close", "x", 15]]) {
    const node = document.getElementById(id);
    clearNode(node);
    node.appendChild(svgIcon(icon, size));
  }
  const mcpBtn = document.getElementById("btn-open-mcp");
  clearNode(mcpBtn);
  mcpBtn.append(svgIcon("plug", 14), el("span", { text: "接入 MCP" }));
  const ingestNav = document.getElementById("nav-ingest");
  clearNode(ingestNav);
  ingestNav.append(svgIcon("upload", 15), el("span", { text: "AI 整理 & 总览" }));
}

function renderTitlebar() {
  const crumb = document.getElementById("titlebar-crumb");
  clearNode(crumb);
  crumb.appendChild(el("span", { text: "Embedded Vault MCP", attrs: { style: "cursor:pointer" }, on: { click: () => { state.activeView = "ingest"; state.activePackId = null; renderAll(); } } }));
  const entry = state.activeView === "pack" && state.activePackId ? findPackEntry(state.activePackId) : null;
  crumb.append("/", el("span", { className: "breadcrumb-strong", text: entry ? entry.cfg.name : "AI 整理 & 总览" }));
  renderUpdateButton();
}

function getDismissedUpdateVersion() {
  try { return localStorage.getItem(DISMISSED_UPDATE_KEY) || ""; } catch { return ""; }
}

function dismissUpdateVersion(version) {
  try { localStorage.setItem(DISMISSED_UPDATE_KEY, version || ""); } catch {}
}

function renderUpdateButton() {
  const node = document.getElementById("btn-check-update");
  if (!node) return;
  const current = state.updateInfo?.currentVersion || state.overview?.appVersion || "0.3.0";
  const hasUpdate = Boolean(state.updateInfo?.hasUpdate && state.updateInfo?.latestVersion);
  node.className = hasUpdate ? "btn update-pill sm" : "btn ghost sm";
  node.textContent = hasUpdate ? `新版本 v${state.updateInfo.latestVersion}` : `v${current}`;
  node.title = hasUpdate
    ? `发现 GitHub 新版本 v${state.updateInfo.latestVersion}，点击查看更新`
    : `当前版本 v${current}，点击检查 GitHub 更新`;
}

function renderUpdateBanner() {
  const info = state.updateInfo;
  if (!info?.hasUpdate || !info.latestVersion) return null;
  if (getDismissedUpdateVersion() === info.latestVersion) return null;
  return el(
    "div",
    { className: "update-banner" },
    el("div", { className: "update-banner-text" },
      el("strong", { text: `发现新版本 v${info.latestVersion}` }),
      el("span", { text: `（当前 v${info.currentVersion}）来自 GitHub Releases` }),
    ),
    el("div", { className: "update-banner-actions" },
      btn("查看更新", () => openUpdateModal(), "btn sm"),
      btn(info.canAutoInstall ? "立即下载并更新" : "前往下载", () => openUpdateModal({ autoStart: true }), "btn primary sm"),
      btn("稍后", () => { dismissUpdateVersion(info.latestVersion); renderAll(); }, "btn ghost sm"),
    ),
  );
}

async function checkForUpdatesSilent(force = false) {
  if (state.updateChecking) return state.updateInfo;
  state.updateChecking = true;
  try {
    const info = await apiJson(`/api/update/check${force ? "?force=1" : ""}`);
    state.updateInfo = info;
    renderUpdateButton();
    if (info.hasUpdate && getDismissedUpdateVersion() !== info.latestVersion) {
      renderAll();
    }
    return info;
  } catch {
    return null;
  } finally {
    state.updateChecking = false;
  }
}

async function triggerApplyUpdate(onProgress) {
  onProgress?.(true);
  try {
    const res = await apiMutate("POST", "/api/update/apply", {});
    if (res.action === "launched_installer") {
      showToast(`已下载 v${res.latestVersion} 安装包并启动更新程序`, "success");
    } else if (res.action === "opened_release_page") {
      showToast(`已在浏览器打开 v${res.latestVersion} 发布页`, "info");
    } else {
      showToast(`当前已是最新版本 v${res.currentVersion}`, "success");
    }
    return res;
  } catch (err) {
    showToast(`更新失败：${err.message}`, "error");
    return null;
  } finally {
    onProgress?.(false);
  }
}

function openUpdateModal(opts = {}) {
  const body = el("div", { className: "update-modal-body" });
  const footerWrap = el("div", { className: "form-row" });
  const progressBox = el("div", { className: "update-progress hidden" });
  const progressLabel = el("span", { className: "update-progress-label" });
  const progressStats = el("span", { className: "update-progress-stats mono" });
  const progressFill = el("div", { className: "update-progress-fill" });
  progressBox.append(
    el("div", { className: "update-progress-head" }, progressLabel, progressStats),
    el("div", { className: "update-progress-track" }, progressFill),
  );

  let busy = false;
  let pollTimer = null;
  let modalOpen = true;

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const renderProgress = (prog) => {
    if (!prog || prog.phase === "idle") {
      progressBox.classList.add("hidden");
      return;
    }
    progressBox.classList.remove("hidden");
    progressBox.classList.toggle("error", prog.phase === "error");
    progressBox.classList.toggle("done", prog.phase === "done");
    progressLabel.textContent = prog.message || "正在更新...";
    if (prog.totalBytes && prog.totalBytes > 0) {
      const pct = prog.percent ?? Math.min(100, Math.round((prog.downloadedBytes / prog.totalBytes) * 100));
      progressStats.textContent = `${formatBytes(prog.downloadedBytes)} / ${formatBytes(prog.totalBytes)} (${pct}%)`;
      progressFill.classList.remove("indeterminate");
      progressFill.style.width = `${pct}%`;
    } else if (prog.downloadedBytes > 0) {
      progressStats.textContent = formatBytes(prog.downloadedBytes);
      progressFill.classList.add("indeterminate");
      progressFill.style.width = "40%";
    } else if (prog.phase === "done") {
      progressStats.textContent = "100%";
      progressFill.classList.remove("indeterminate");
      progressFill.style.width = "100%";
    } else {
      progressStats.textContent = "";
      progressFill.classList.add("indeterminate");
      progressFill.style.width = "35%";
    }
  };

  const pollOnce = async () => {
    try {
      const prog = await apiJson("/api/update/progress");
      if (modalOpen) renderProgress(prog);
    } catch {}
  };

  const startDownload = async () => {
    if (busy) return;
    busy = true;
    renderModalBody();
    renderProgress({ phase: "downloading", downloadedBytes: 0, totalBytes: state.updateInfo?.assetSizeBytes ?? null, percent: 0, message: "正在连接 GitHub 下载安装包..." });
    stopPolling();
    pollTimer = setInterval(() => { void pollOnce(); }, 200);
    try {
      await triggerApplyUpdate();
      await pollOnce();
    } finally {
      stopPolling();
      busy = false;
      if (modalOpen) renderModalBody();
    }
  };

  const renderModalBody = () => {
    clearNode(body);
    clearNode(footerWrap);
    const info = state.updateInfo;
    const current = info?.currentVersion || state.overview?.appVersion || "0.3.0";

    if (!info) {
      body.appendChild(el("p", { text: "正在向 GitHub 查询最新版本..." }));
      footerWrap.appendChild(btn("关闭", closeModal, "btn ghost"));
      return;
    }

    const metaLines = [
      `当前版本：v${current}`,
      info.latestVersion ? `GitHub 最新版本：v${info.latestVersion}` : "GitHub 最新版本：未获取",
      `更新源：github.com/${info.repo}`,
    ];
    if (info.assetName && info.assetSizeBytes) {
      metaLines.push(`安装包：${info.assetName} (${formatBytes(info.assetSizeBytes)})`);
    }
    body.appendChild(
      el("div", { className: "update-meta" }, metaLines.map((line) => el("div", { text: line }))),
    );

    if (info.error) {
      body.appendChild(el("p", { className: "update-status warn", text: info.error }));
    } else if (info.hasUpdate) {
      body.appendChild(el("p", { className: "update-status ok", text: `有可用更新：v${info.latestVersion}` }));
      if (info.releaseNotes) {
        body.appendChild(el("pre", { className: "code-block update-notes", text: info.releaseNotes }));
      }
    } else {
      body.appendChild(el("p", { className: "update-status ok", text: "当前已是最新版本。" }));
    }

    body.appendChild(progressBox);

    const recheckBtn = el("button", {
      className: "btn ghost",
      type: "button",
      text: busy ? "处理中..." : "重新检查",
      disabled: busy,
      on: {
        click: async () => {
          busy = true;
          renderModalBody();
          await checkForUpdatesSilent(true);
          busy = false;
          renderModalBody();
        },
      },
    });
    footerWrap.append(btn("关闭", closeModal, "btn ghost"), recheckBtn);

    if (info.hasUpdate) {
      const applyBtn = el("button", {
        className: "btn primary",
        type: "button",
        text: busy ? "正在下载更新..." : (info.canAutoInstall ? "一键下载并安装" : "打开 GitHub 下载页"),
        disabled: busy,
        on: { click: () => void startDownload() },
      });
      footerWrap.appendChild(applyBtn);
    }
  };

  showModal("检查软件更新", body, [footerWrap], {
    wide: true,
    onClose: () => {
      modalOpen = false;
      stopPolling();
    },
  });
  renderModalBody();
  if (!state.updateInfo) {
    void checkForUpdatesSilent(true).then(() => {
      if (!modalOpen) return;
      renderModalBody();
      if (opts.autoStart && state.updateInfo?.hasUpdate) void startDownload();
    });
  } else if (opts.autoStart && state.updateInfo.hasUpdate) {
    void startDownload();
  }
}

function renderSidebarList(containerId, items, getMeta) {
  const container = document.getElementById(containerId);
  clearNode(container);
  if (items.length === 0) {
    container.appendChild(el("div", { className: "sidebar-empty", text: containerId === "sidebar-projects" ? "暂无项目" : "暂无芯片/外设/开发板" }));
    return;
  }
  for (const item of items) {
    const active = state.activeView === "pack" && state.activePackId === item.packId;
    container.appendChild(
      el(
        "button",
        { className: `pack-row ${active ? "active" : ""}`, type: "button", on: { click: () => void openPackView(item.packId) } },
        el("span", { className: "pack-row-name", text: item.name }),
        el("span", { className: "pack-row-meta", text: getMeta(item) }),
      ),
    );
  }
}

function renderSidebar() {
  if (!state.overview) return;
  const { vaultDir, manifest, stats } = state.overview;
  document.getElementById("nav-ingest").classList.toggle("active", state.activeView === "ingest");

  const projects = Object.values(manifest.projects || {}).sort((a, b) => a.slug.localeCompare(b.slug)).map((p) => ({ ...p, packId: `project:${p.slug}` }));
  renderSidebarList("sidebar-projects", projects, (p) => {
    const mounted = (p.uses?.chips?.length || 0) + (p.uses?.components?.length || 0) + (p.uses?.boards?.length || 0);
    return mounted > 0 ? `${mounted} 公共包` : `${stats.packs?.[p.packId]?.assets ?? 0} 资料`;
  });

  const shared = [
    ...Object.values(manifest.chips || {}).map((c) => ({ ...c, packId: `chip:${c.slug}`, kindLabel: "芯片" })),
    ...Object.values(manifest.components || {}).map((c) => ({ ...c, packId: `component:${c.slug}`, kindLabel: "外设" })),
    ...Object.values(manifest.boards || {}).map((c) => ({ ...c, packId: `board:${c.slug}`, kindLabel: "开发板" })),
  ].sort((a, b) => a.name.localeCompare(b.name));
  renderSidebarList("sidebar-shared", shared, (item) => item.kindLabel);

  const statusEl = document.getElementById("sidebar-status");
  statusEl.textContent = `${stats.assets ?? 0} 个资料`;
  statusEl.title = vaultDir;
}

function disconnectFileListObserver() {
  if (state.fileListObserver) {
    state.fileListObserver.disconnect();
    state.fileListObserver = null;
  }
}

function cancelScheduledSearchRender() {
  if (state.searchRafId !== null) {
    cancelAnimationFrame(state.searchRafId);
    state.searchRafId = null;
  }
}

function invalidatePackCache(packId) {
  if (packId) state.packCache.delete(packId);
}

function preparePackAssets(assets) {
  for (const asset of assets) {
    asset._searchKey = [asset.relPath, ...Object.values(asset.metadata ?? {})].join(" ").toLowerCase();
  }
  return assets;
}

function renderAll() {
  disconnectFileListObserver();
  cancelScheduledSearchRender();
  renderTitlebar();
  renderSidebar();
  const canvas = document.getElementById("main-canvas");
  clearNode(canvas);
  const banner = renderUpdateBanner();
  if (banner) canvas.appendChild(banner);
  canvas.appendChild(state.activeView === "pack" ? renderPackView() : renderIngestView());
}

async function refreshOverview() {
  state.overview = await apiJson("/api/overview");
  renderTitlebar();
  renderSidebar();
}

async function reloadPack(packId) {
  invalidatePackCache(packId);
  await refreshOverview();
  await openPackView(packId);
}

async function openPackView(packId) {
  if (!findPackEntry(packId)) {
    state.activeView = "ingest";
    state.activePackId = null;
    state.packLoading = false;
    return renderAll();
  }
  const reqSeq = ++state.packFetchSeq;
  state.activeView = "pack";
  state.activePackId = packId;
  state.assetCategoryFilter = "all";
  state.assetSearch = "";

  const cached = state.packCache.get(packId);
  if (cached) {
    state.packLoading = false;
    state.packAssets = cached.assets;
    renderAll();
  } else {
    state.packLoading = true;
    state.packAssets = [];
    renderAll();
  }

  const headers = {};
  if (cached?.etag) headers["If-None-Match"] = cached.etag;

  try {
    const res = await fetch(`/api/packs/${encodeURIComponent(packId)}/assets`, { headers });
    if (res.status === 304 && cached) return;

    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = { error: text }; }
    }
    if (!res.ok) {
      invalidatePackCache(packId);
      throw new Error(data?.error || `HTTP ${res.status}`);
    }

    const etag = res.headers.get("etag") || "";
    if (cached && etag && etag === cached.etag) return;

    const assets = preparePackAssets(data.assets || []);
    state.packCache.set(packId, { etag, assets });

    if (state.activeView !== "pack" || state.activePackId !== packId || state.packFetchSeq !== reqSeq) return;
    state.packLoading = false;
    state.packAssets = assets;
    if (cached) {
      const fileList = document.querySelector("#main-canvas .file-list");
      if (fileList) {
        renderFileList(fileList, packId);
        return;
      }
    }
    renderAll();
  } catch (err) {
    if (state.activeView === "pack" && state.activePackId === packId && state.packFetchSeq === reqSeq) {
      state.packLoading = false;
      if (!cached) renderAll();
    }
    showToast(`加载资料包失败：${err.message}`, "error");
  }
}

async function collectDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer.items || []);
  if (!items.some((item) => typeof item.webkitGetAsEntry === "function")) {
    return Array.from(dataTransfer.files || []).map((file) => ({ file, relPath: file.webkitRelativePath || file.name }));
  }
  const out = [];
  const walkEntry = async (entry, prefix) => {
    if (!entry) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, relPath: prefix ? `${prefix}/${entry.name}` : entry.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const readBatch = () => new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      for (let entries = await readBatch(); entries.length > 0; entries = await readBatch()) {
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        for (const child of entries) await walkEntry(child, nextPrefix);
      }
    }
  };
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    if (entry) await walkEntry(entry, "");
  }
  return out;
}

async function uploadStagedFiles(fileEntries) {
  if (fileEntries.length === 0) return showToast("未检测到有效文件", "error");
  const form = new FormData();
  for (const { file, relPath } of fileEntries) form.append("files", file, relPath || file.name);
  try {
    const res = await apiJson("/api/ingest/stage-upload", { method: "POST", body: form });
    if (res.detectedBundle) {
      openTransferModal("import", res.detectedBundle);
      showToast(`识别到知识包（${res.detectedBundle.packs.length} 个库）`, "success");
      return;
    }
    setStagedBatch(res);
    showToast(`已解析 ${res.items.length} 个文件`, "success");
  } catch (err) {
    showToast(`解析失败：${err.message}`, "error");
  }
}

function setStagedBatch(batch) {
  state.stagedBatch = batch;
  state.metadataReview = createMetadataReview(batch.metadataGroups);
  state.stagedOverrides = {};
  if (!state.stagedTargetPackId || !findPackEntry(state.stagedTargetPackId)) {
    state.stagedTargetPackId = allPackEntries()[0]?.packId || "";
  }
  renderAll();
  document.querySelector(".staged-section")?.scrollIntoView({ block: "start" });
}

const IMPORT_STATUS = {
  new: "新增",
  duplicate: "同内容 · 保留两份",
  identical: "相同文件 · 自动跳过",
  conflict: "已有不同版本",
  "batch-conflict": "批内路径冲突",
  blocked: "路径不可写",
  ignored: "已忽略",
};

const evidenceScope = { sdk: "SDK 发布信息", project: "工程目标", device: "SVD 设备", path: "目录或文件名" };
const confidenceLabel = { high: "高", medium: "中", low: "低" };

function reviewMetadataFields(review, group, onChange) {
  const fields = group.fields;
  const values = reviewValues(review, group);
  const inputs = {};
  const form = el("div", { className: "metadata-editor" },
    el("strong", { className: "review-path", text: group.root === "." ? "本次上传" : group.root }),
    el("p", { text: "选择候选值或手动修改。工程目标和 SVD 设备只代表各自的来源，不能确定时可留空。" }));
  for (const [key, label] of Object.entries(metadataLabels)) {
    const info = fields[key];
    const input = el("input", {
      className: "input", value: values[key], type: "text", placeholder: "未确定，可留空",
      attrs: { "aria-label": label, maxlength: "100", autocomplete: "off" },
    });
    inputs[key] = input;
    const row = el("div", { className: "metadata-edit-row" }, field(label, input));
    const sources = el("div", { className: "metadata-sources" });
    if (review.enabled && info.conflict) {
      sources.appendChild(el("strong", { className: "review-conflict", text: "多条依据不一致，请核对" }));
    }
    if (review.enabled && info.candidates.length) {
      for (const hint of info.candidates) {
        const use = btn(hint.value, () => {
          input.value = hint.value;
          input.focus();
        }, "btn sm");
        use.setAttribute("aria-label", `采用${label} ${hint.value}`);
        sources.appendChild(el("div", { className: "metadata-evidence" },
          el("div", { className: "metadata-line" }, use,
            el("span", { text: `${evidenceScope[hint.scope]} · 可信度${confidenceLabel[hint.confidence]}` })),
          el("div", { text: hint.rule }),
          el("div", { className: "mono", text: hint.source })));
      }
      if (info.omitted) sources.appendChild(el("span", { text: `另有 ${info.omitted} 个候选未展示` }));
    } else {
      sources.appendChild(el("span", { text: review.enabled ? "未找到可用依据" : "自动建议已隐藏" }));
    }
    row.appendChild(sources);
    form.appendChild(row);
  }
  form.appendChild(el("p", { text: "提交导入时，确认值将保存到本组文件，供 MCP 筛选。同路径、同内容的文件也会更新。全部留空并确认可清除原标签。" }));
  const save = () => {
    for (const input of Object.values(inputs)) {
      if (/[\\/\x00-\x1f\x7f]/.test(input.value)) {
        input.focus();
        return showToast("请填写名称或版本，不能包含斜杠或控制字符", "error");
      }
    }
    review.dismissed.delete(group);
    review.confirmed.set(group, Object.fromEntries(Object.entries(inputs).map(([k, input]) => [k, input.value.trim()])));
    closeModal();
    onChange();
  };
  showModal("核对识别依据", form, [
    btn("恢复初始值", () => {
      for (const [key, input] of Object.entries(inputs)) input.value = review.enabled ? fields[key].value ?? "" : "";
    }, "btn ghost"),
    btn("取消", closeModal, "btn ghost"),
    btn("确认本组", save, "btn primary"),
  ], { wide: true });
}

function renderMetadataPanel(review, { changeScope, createPack, choosePack, target }) {
  if (!review?.groups?.length) return null;
  const root = el("section", { className: "metadata-panel", attrs: { "aria-label": "资料识别" } });

  function update() {
    clearNode(root);
    const groups = review.groups;
    const nameOf = g => g.root === "." ? "本次上传" : g.root;

    if (!hasBatchMetadata(review)) {
      root.className = "metadata-panel metadata-panel-empty";
      const group = groups[review.index] || groups[0];
      root.appendChild(el("div", { className: "metadata-line metadata-empty-bar" },
        el("span", { className: "review-meta", text: "未自动识别到芯片或 SDK 标签" }),
        btn("补充芯片 / SDK 标签", () => reviewMetadataFields(review, group, update), "btn ghost sm")));
      return;
    }

    root.className = "metadata-panel";
    const conflicts = groups.filter(group => needsMetadataReview(review, group));
    if (!conflicts.length || !review.enabled || review.onlyGroup) review.conflictsOnly = false;
    if (review.conflictsOnly && !conflicts.includes(groups[review.index])) {
      review.index = groups.indexOf(conflicts[0]);
    }
    const group = groups[review.index];
    const confirmed = review.confirmed.has(group);
    const dismissed = review.dismissed.has(group);
    const values = reviewValues(review, group);

    const badgeText = confirmed ? "已手动确认" : review.enabled && !dismissed ? "自动保存" : "不保存标签";
    const badgeClass = confirmed ? "confirmed" : review.enabled && !dismissed ? "auto" : "off";
    const toggle = el("input", {
      type: "checkbox",
      checked: review.enabled,
      on: {
        change: () => {
          review.enabled = toggle.checked;
          update();
        },
      },
    });
    const head = el("div", { className: "metadata-line" },
      el("h3", { className: "section-title", text: "资料识别" }),
      el("span", { className: `metadata-badge ${badgeClass}`, text: badgeText }),
      el("label", { className: "metadata-switch" }, toggle, "保存识别标签"),
      btn("查看依据 / 编辑", () => reviewMetadataFields(review, group, update), "btn sm"));
    root.appendChild(head);

    if (groups.length > 1) {
      const source = el("div", { className: "metadata-line metadata-source" });
      const choices = groups.flatMap((g, i) => {
        const conflict = needsMetadataReview(review, g);
        if (review.conflictsOnly && !conflict) return [];
        const status = review.confirmed.has(g)
          ? "已确认"
          : review.enabled && conflict
            ? "有冲突"
            : hasDetectedMetadata(g)
              ? "自动识别"
              : "无标签";
        return [[String(i), `${nameOf(g)} · ${g.itemIds.length} 项 · ${status}`]];
      });
      const picker = makeSelect(choices, String(review.index), value => {
        review.index = Number(value);
        update();
      });
      picker.setAttribute("aria-label", "选择来源组");
      picker.disabled = review.onlyGroup;
      source.appendChild(picker);
      if (review.enabled && conflicts.length && !review.onlyGroup) {
        source.appendChild(btn(review.conflictsOnly ? "显示全部组" : `只看识别冲突 (${conflicts.length})`, () => {
          review.conflictsOnly = !review.conflictsOnly;
          update();
        }, "btn sm"));
      }
      source.appendChild(btn(review.onlyGroup ? "恢复全部组" : "仅导入本组", () => {
        review.onlyGroup = !review.onlyGroup;
        update();
        changeScope();
      }, "btn sm"));
      root.appendChild(source);
      root.appendChild(el("div", {
        className: "review-meta metadata-group-note",
        text: review.onlyGroup
          ? "提交后其余组保留，可继续导入其他包"
          : "当前所有组将导入同一个包，可切换组查看或仅导入本组",
      }));
    }

    const tags = el("div", { className: "metadata-tags" });
    for (const [key, label] of Object.entries(metadataLabels)) {
      if (!values[key]) continue;
      tags.appendChild(el("span", { className: "metadata-pill" },
        el("span", { className: "metadata-pill-key", text: `${label}:` }),
        el("span", { className: "metadata-pill-val", text: values[key] })));
    }
    if (tags.childNodes.length) {
      root.appendChild(tags);
    } else if (!review.enabled) {
      root.appendChild(el("div", { className: "review-meta metadata-empty-hint", text: "已关闭自动保存标签" }));
    }

    let hasInlineConflict = false;
    if (review.enabled && !confirmed && !dismissed) {
      for (const [key, label] of Object.entries(metadataLabels)) {
        const fieldInfo = group.fields[key];
        if (!fieldInfo?.conflict || !fieldInfo.candidates?.length) continue;
        hasInlineConflict = true;
        const seen = new Set();
        const uniqueHints = fieldInfo.candidates.filter(h => {
          if (seen.has(h.value)) return false;
          seen.add(h.value);
          return true;
        });
        const conflictRow = el("div", { className: "metadata-conflict-row" },
          el("span", { className: "review-conflict", text: `${label}冲突，点选:` }));
        for (const hint of uniqueHints) {
          conflictRow.appendChild(btn(hint.value, () => {
            review.confirmed.set(group, { ...values, [key]: hint.value });
            update();
          }, "btn sm conflict-pill"));
        }
        root.appendChild(conflictRow);
      }
    }

    if (!tags.childNodes.length && review.enabled && !hasInlineConflict) {
      root.appendChild(el("div", { className: "review-meta metadata-empty-hint", text: "本组暂无可自动保存的标签，可点击「查看依据 / 编辑」补充" }));
    }

    const single = groups.length === 1 || review.onlyGroup;
    if (single) {
      const draft = packFromMetadata(values);
      const match = matchingChipPack(values, allPackEntries());
      const packActions = el("div", { className: "metadata-line metadata-pack-actions" });
      if (match && match.packId !== target.value) {
        packActions.appendChild(btn(`选用已有包 ${match.slug}`, () => choosePack(match.packId), "btn sm"));
      }
      if (draft.name) {
        packActions.appendChild(btn("用识别结果新建包", () => createPack(draft), "btn sm"));
      }
      if (packActions.childNodes.length) root.appendChild(packActions);
    }
  }
  update();
  target.addEventListener("change", update);
  return root;
}

function renderStagedReview(batch) {
  const section = el("section", { className: "staged-section" });
  const endpoint = `/api/ingest/batches/${encodeURIComponent(batch.batchId)}`;
  const review = state.metadataReview;
  const batchItems = [...batch.items, ...batch.ignoredItems];
  const overrides = state.stagedOverrides;
  const selection = () => selectImportItems(review, batchItems, overrides);
  let all = selection().items;
  const target = el("select", { className: "select", attrs: { "aria-label": "目标资料包" } });
  buildPackSelectOptions(target, state.stagedTargetPackId);
  state.stagedTargetPackId = target.value;

  const status = el("div", { className: "import-summary", attrs: { role: "status" } });
  const filters = el("div", { className: "segmented review-filters" });
  const conflictBatchBar = el("div", { className: "conflict-batch-bar hidden" });
  const bulkBar = el("div", { className: "bulk-action-bar hidden" });
  const list = el("div", { className: "review-list" });
  const detailsWrap = el("div", { className: "staged-details hidden" });

  const discardBatch = async () => {
    try {
      await apiMutate("DELETE", endpoint);
      if (state.stagedBatch !== batch) return;
      state.stagedBatch = null;
      state.metadataReview = null;
      state.stagedOverrides = {};
      renderAll();
    } catch (err) { showToast(err.message, "error"); }
  };

  const topCancel = btn("取消", () => void discardBatch(), "btn ghost");
  const topCommit = btn("确认导入", () => void submit(), "btn primary");
  const bottomCancel = btn("取消", () => void discardBatch(), "btn ghost");
  const bottomCommit = btn("确认导入", () => void submit(), "btn primary");
  const retry = btn("重新检查", () => void refresh(), "btn sm");
  const toggleDetails = btn("查看文件明细", () => {
    detailsExpanded = !detailsExpanded;
    userToggledDetails = true;
    render();
  }, "btn ghost sm");

  const commitBar = el("div", { className: "commit-bar hidden" },
    el("div", { className: "review-meta", text: "同路径同内容自动跳过。不同路径保留副本，避免破坏 SDK 引用。" }),
    el("div", { className: "form-row" }, bottomCancel, bottomCommit));

  let revision = 0;
  let preview = null;
  let rows = new Map();
  let filter = "active";
  let visible = STAGED_PAGE_SIZE;
  let detailsExpanded = false;
  let autoExpandedOnConflict = false;
  let userToggledDetails = false;
  let approved = new Map();
  const selectedIds = new Set();
  let bulkCategory = "sdk";

  const effective = item => overrides[item.id] || { category: item.category };
  const payload = (forCommit = false) => {
    const { kind, slug } = parsePackIdClient(target.value);
    const sel = selection();
    return {
      packKind: kind,
      packSlug: slug,
      overrides: sel.overrides,
      ...(sel.itemIds?.length ? { itemIds: sel.itemIds } : {}),
      ...(forCommit && sel.keepRemaining ? { keepRemaining: true } : {}),
    };
  };
  const ignored = item => effective(item).category === "ignore";
  const needsReview = item => rows.get(item.id)?.action === "review" && !approved.has(item.id);
  const duplicate = item => ["duplicate", "identical"].includes(rows.get(item.id)?.status);

  function approveRow(item) {
    const row = rows.get(item.id);
    if (!row || row.status !== "conflict" || !row.target) return;
    approved.set(item.id, { target: row.target, existingHash: row.comparison?.existing ?? "" });
  }

  function edit(item, patch) {
    approved.delete(item.id);
    overrides[item.id] = { ...effective(item), ...patch };
    void refresh();
  }

  function openSubfolderModal(targetItems, title = "放入子目录") {
    const input = el("input", {
      className: "input mono",
      type: "text",
      placeholder: "例如 v2 或 docs/rev2",
      attrs: { "aria-label": "子目录前缀", autocomplete: "off" },
    });
    const apply = () => {
      const prefix = input.value.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (!prefix || /^[a-z]:/i.test(prefix) || prefix.split("/").some(seg => !seg || seg === "." || seg === "..")) {
        input.focus();
        return showToast("请输入有效的相对子目录名称", "error");
      }
      closeModal();
      for (const item of targetItems) {
        approved.delete(item.id);
        const cur = effective(item);
        const baseRel = (cur.relPath ?? item.relPath).replace(/^\/+/, "");
        overrides[item.id] = { ...cur, relPath: `${prefix}/${baseRel}` };
      }
      selectedIds.clear();
      void refresh();
    };
    input.addEventListener("keydown", e => { if (e.key === "Enter") apply(); });
    showModal(title, el("div", {},
      field("子目录前缀", input),
      el("p", { className: "muted", text: `将为 ${targetItems.length} 个文件的目标路径添加前缀，例如 <前缀>/原路径。` }),
    ), [btn("取消", closeModal, "btn ghost"), btn("应用子目录", apply, "btn primary")]);
    setTimeout(() => input.focus(), 20);
  }

  function rename(item) {
    const input = el("input", {
      className: "input mono", value: effective(item).relPath ?? item.relPath,
      attrs: { "aria-label": "新相对路径" },
    });
    const save = () => {
      const relPath = input.value.trim().replace(/\\/g, "/");
      if (!relPath || /^\/|^[a-z]:/i.test(relPath) || relPath.split("/").includes("..") || relPath.endsWith("/")) {
        return showToast("请输入分类目录内的文件相对路径", "error");
      }
      closeModal();
      edit(item, { relPath });
    };
    input.addEventListener("keydown", e => { if (e.key === "Enter") save(); });
    showModal("修改导入路径", el("div", {},
      field("新相对路径", input),
      el("p", { className: "muted", text: "可用 / 创建子目录。只更改本次导入的目标路径，原文件保持不变。" }),
    ), [btn("取消", closeModal, "btn ghost"), btn("应用路径", save, "btn primary")]);
    input.focus();
    input.select();
  }

  function syncCommitButtons(disabled, label) {
    topCommit.disabled = disabled;
    bottomCommit.disabled = disabled;
    topCommit.textContent = label;
    bottomCommit.textContent = label;
  }

  function renderBulkBar(currentItems) {
    clearNode(bulkBar);
    const allById = new Map(all.map(item => [item.id, item]));
    for (const id of Array.from(selectedIds)) {
      if (!allById.has(id)) selectedIds.delete(id);
    }
    if (selectedIds.size === 0 || !detailsExpanded) {
      bulkBar.classList.add("hidden");
      return;
    }
    bulkBar.classList.remove("hidden");
    const selectedItems = Array.from(selectedIds).map(id => allById.get(id)).filter(Boolean);
    const catSelect = makeSelect(
      ["sdk", "svd", "example", "note", "pdf"].map(k => [k, CATEGORY_LABELS[k]]),
      bulkCategory,
      val => { bulkCategory = val; },
      "select select-compact",
    );
    catSelect.setAttribute("aria-label", "批量修改分类");
    bulkBar.append(
      el("span", { className: "bulk-count", text: `已选 ${selectedItems.length} 项` }),
      catSelect,
      btn("应用分类", () => {
        for (const item of selectedItems) {
          approved.delete(item.id);
          overrides[item.id] = { ...effective(item), category: bulkCategory, pdfSubtype: undefined };
        }
        selectedIds.clear();
        void refresh();
      }, "btn sm"),
      btn("批量跳过", () => {
        for (const item of selectedItems) {
          approved.delete(item.id);
          overrides[item.id] = { ...effective(item), category: "ignore" };
        }
        selectedIds.clear();
        void refresh();
      }, "btn sm ghost"),
      btn("批量恢复", () => {
        let restored = 0;
        for (const item of selectedItems) {
          if (item.category !== "ignore" && effective(item).category === "ignore") {
            overrides[item.id] = { ...effective(item), category: item.category };
            restored += 1;
          }
        }
        selectedIds.clear();
        if (restored > 0) void refresh();
        else {
          showToast("选中的文件无需恢复（原忽略项请使用「应用分类」）");
          render();
        }
      }, "btn sm"),
      btn("放入子目录", () => openSubfolderModal(selectedItems, "批量放入子目录"), "btn sm"),
      btn("清空选择", () => {
        selectedIds.clear();
        if (currentItems) {
          for (const cb of list.querySelectorAll("input[data-row-check]")) cb.checked = false;
          const headCb = list.querySelector("input[data-head-check]");
          if (headCb) { headCb.checked = false; headCb.indeterminate = false; }
        }
        renderBulkBar(currentItems);
      }, "btn ghost sm"),
    );
  }

  function renderRow(item, onSelectionChange) {
    const eff = effective(item);
    const row = rows.get(item.id);
    const checkbox = el("input", {
      type: "checkbox",
      checked: selectedIds.has(item.id),
      attrs: { "data-row-check": item.id, "aria-label": `选择 ${item.relPath}` },
      on: {
        change: () => {
          if (checkbox.checked) selectedIds.add(item.id);
          else selectedIds.delete(item.id);
          onSelectionChange();
        },
      },
    });
    const name = el("div", { className: "review-path", text: row?.target || eff.relPath || item.relPath });
    const source = item.sourceName !== item.relPath && !/^([a-z]:|\/|\\)/i.test(item.sourceName)
      ? `${item.sourceName} · ${item.relPath}` : item.relPath;
    const meta = [source, formatBytes(item.sizeBytes), item.peripheral].filter(Boolean).join(" · ");
    const details = el("td", {}, name, el("div", { className: "review-meta", text: meta, title: item.reason }));
    if (row?.comparison) {
      const { incoming, existing, existingBytes } = row.comparison;
      details.appendChild(el("div", { className: "review-meta", title: "SHA-256 前 12 位",
        text: `新文件 ${incoming} · 原文件 ${existing}（${formatBytes(existingBytes)}）` }));
    }
    const category = makeSelect(Object.entries(CATEGORY_LABELS), eff.category, val => {
      edit(item, { category: val, pdfSubtype: undefined });
    }, "select select-compact");
    category.setAttribute("aria-label", `分类 ${item.relPath}`);
    const subtype = eff.category === "pdf" ? makeSelect(Object.entries(PDF_SUBTYPE_LABELS),
      eff.pdfSubtype || item.pdfSubtype || "general", val => edit(item, { pdfSubtype: val }), "select select-compact") : null;
    const result = el("div", { className: "review-result" });
    if (row) {
      result.appendChild(el("strong", {
        className: needsReview(item) ? "review-conflict" : approved.has(item.id) ? "review-replace" : "",
        text: approved.has(item.id) ? "将替换原文件" : IMPORT_STATUS[row.status],
      }));
      if (row.status === "duplicate") result.appendChild(el("div", { className: "review-meta", text: `与 ${row.duplicateOf} 相同` }));
    }
    const actions = el("div", { className: "review-actions" });
    if (!ignored(item)) {
      if (row?.status === "conflict") {
        const isApproved = approved.has(item.id);
        actions.appendChild(btn(isApproved ? "撤销替换" : "替换", () => {
          if (isApproved) approved.delete(item.id);
          else approveRow(item);
          render();
        }, isApproved ? "btn sm" : "btn sm danger"));
      }
      actions.append(btn("改名", () => rename(item), "btn sm"),
        btn("跳过", () => edit(item, { category: "ignore" }), "btn sm ghost"));
    } else if (item.category !== "ignore") {
      actions.appendChild(btn("恢复", () => edit(item, { category: item.category }), "btn sm"));
    } else {
      actions.appendChild(el("span", { className: "review-meta", text: "更改分类可导入" }));
    }
    return el("tr", {},
      el("td", { className: "review-col-check" }, checkbox),
      details,
      el("td", {}, el("div", { className: "review-category" }, category, subtype)),
      el("td", {}, result), el("td", {}, actions));
  }

  function render() {
    const groups = {
      active: all.filter(item => !ignored(item)),
      conflicts: all.filter(item => rows.get(item.id)?.action === "review"),
      duplicates: all.filter(duplicate),
      ignored: all.filter(ignored),
    };
    const pending = groups.conflicts.filter(needsReview).length;
    const writes = all.filter(item => rows.get(item.id)?.action === "write").length;
    const skipped = all.length - writes - groups.conflicts.length;

    if (preview && groups.conflicts.length > 0 && !autoExpandedOnConflict) {
      detailsExpanded = true;
      filter = "conflicts";
      autoExpandedOnConflict = true;
    }

    if (preview) {
      status.textContent = pending > 0
        ? `新增 ${writes} · 替换 ${approved.size} · 跳过 ${skipped} · 待处理 ${pending}`
        : `新增 ${writes} · 替换 ${approved.size} · 跳过 ${skipped}`;
      status.classList.toggle("review-conflict", pending > 0);
    }

    const commitDisabled = !preview || pending > 0 || !groups.active.length;
    const commitLabel = approved.size ? `确认导入并替换 ${approved.size} 项` : "确认导入";
    syncCommitButtons(commitDisabled, commitLabel);

    toggleDetails.textContent = detailsExpanded ? "收起文件明细" : `查看文件明细 (${all.length})`;
    topCancel.classList.toggle("hidden", detailsExpanded);
    topCommit.classList.toggle("hidden", detailsExpanded);
    retry.classList.toggle("hidden", !detailsExpanded);
    detailsWrap.classList.toggle("hidden", !detailsExpanded);
    commitBar.classList.toggle("hidden", !detailsExpanded);

    if (!detailsExpanded) {
      clearNode(conflictBatchBar);
      conflictBatchBar.classList.add("hidden");
      bulkBar.classList.add("hidden");
      clearNode(list);
      return;
    }

    clearNode(conflictBatchBar);
    if (groups.conflicts.length > 0) {
      const replaceable = groups.conflicts.filter(item => rows.get(item.id)?.status === "conflict");
      conflictBatchBar.classList.remove("hidden");
      conflictBatchBar.appendChild(el("span", { className: "review-conflict", text: `检测到 ${groups.conflicts.length} 项冲突` }));
      if (replaceable.length > 0) {
        conflictBatchBar.appendChild(btn(`全部替换 (${replaceable.length})`, () => {
          for (const item of replaceable) approveRow(item);
          render();
        }, "btn sm danger"));
      }
      conflictBatchBar.append(
        btn("全部跳过冲突", () => {
          for (const item of groups.conflicts) {
            approved.delete(item.id);
            overrides[item.id] = { ...effective(item), category: "ignore" };
          }
          selectedIds.clear();
          void refresh();
        }, "btn sm ghost"),
        btn("冲突项放入子目录", () => openSubfolderModal(groups.conflicts, "冲突项放入子目录"), "btn sm"),
      );
    } else {
      conflictBatchBar.classList.add("hidden");
    }

    if (!groups[filter].length && groups.active.length) filter = "active";
    if (!groups.active.length && groups.ignored.length) filter = "ignored";
    clearNode(filters);
    for (const [id, label] of Object.entries({ active: "待导入", conflicts: "冲突", duplicates: "重复", ignored: "忽略" })) {
      const tab = btn(`${label} ${groups[id].length}`, () => {
        filter = id;
        visible = STAGED_PAGE_SIZE;
        render();
      }, `seg-btn${filter === id ? " active" : ""}`);
      tab.disabled = !groups[id].length;
      filters.appendChild(tab);
    }

    const items = groups[filter];
    renderBulkBar(items);
    clearNode(list);
    if (!items.length) return;

    const headCheck = el("input", {
      type: "checkbox",
      attrs: { "data-head-check": "1", "aria-label": "全选当前列表" },
    });
    const syncHeadCheck = () => {
      const checkedCount = items.filter(item => selectedIds.has(item.id)).length;
      headCheck.checked = items.length > 0 && checkedCount === items.length;
      headCheck.indeterminate = checkedCount > 0 && checkedCount < items.length;
    };
    const onSelectionChange = () => {
      syncHeadCheck();
      renderBulkBar(items);
    };
    headCheck.addEventListener("change", () => {
      if (headCheck.checked) {
        for (const item of items) selectedIds.add(item.id);
      } else {
        for (const item of items) selectedIds.delete(item.id);
      }
      for (const cb of list.querySelectorAll("input[data-row-check]")) {
        cb.checked = selectedIds.has(cb.dataset.rowCheck);
      }
      syncHeadCheck();
      renderBulkBar(items);
    });
    syncHeadCheck();

    const body = el("tbody");
    list.appendChild(el("table", { className: "review-table" },
      el("thead", {}, el("tr", {},
        el("th", { className: "review-col-check" }, headCheck),
        ...["目标路径 / 来源", "分类", "检查结果", "操作"].map(text => el("th", { text })))),
      body));
    let count = 0;
    const more = btn("", () => { visible += STAGED_PAGE_SIZE; appendRows(); }, "load-more-row");
    function appendRows() {
      const fragment = document.createDocumentFragment();
      while (count < Math.min(visible, items.length)) fragment.appendChild(renderRow(items[count++], onSelectionChange));
      body.appendChild(fragment);
      more.textContent = `显示更多（已显示 ${count} / ${items.length}）`;
      more.hidden = count >= items.length;
    }
    list.appendChild(more);
    appendRows();
  }

  async function refresh() {
    const seq = ++revision;
    state.stagedTargetPackId = target.value;
    preview = null;
    rows.clear();
    syncCommitButtons(true, approved.size ? `确认导入并替换 ${approved.size} 项` : "确认导入");
    status.classList.remove("review-conflict");
    status.textContent = target.value ? "正在比对路径和文件内容…" : "请先选择或新建目标资料包";
    retry.disabled = true;
    list.inert = filters.inert = true;
    try {
      if (target.value) {
        const data = await apiMutate("POST", endpoint + "/preview", payload(false));
        if (seq !== revision) return;
        const reconciled = reconcileApproved(approved, data.items);
        approved = reconciled.next;
        if (reconciled.dropped > 0) showToast(`有 ${reconciled.dropped} 项替换勾选因文件变化已取消`);
        preview = data;
        rows = new Map(data.items.map(row => [row.id, row]));
      } else {
        approved.clear();
      }
    } catch (err) {
      if (seq !== revision) return;
      status.textContent = `检查失败，请修正后重试。${err.message}`;
      status.classList.add("review-conflict");
    } finally {
      if (seq === revision) {
        list.inert = filters.inert = false;
        retry.disabled = !target.value;
        render();
      }
    }
  }

  async function submit() {
    if (!preview || topCommit.disabled) return;
    const body = payload(true);
    body.confirmations = confirmedImports(review);
    body.previewId = preview.previewId;
    for (const item of all) {
      if (approved.has(item.id)) body.overrides[item.id] = { ...effective(item), replace: true };
    }
    section.inert = true;
    syncCommitButtons(true, "导入中…");
    try {
      const result = await apiMutate("POST", endpoint + "/commit", body);
      invalidatePackCache(result.packId);
      if (state.stagedBatch !== batch) return;
      if (result.remainingBatch) {
        const remainingIds = new Set([
          ...result.remainingBatch.items.map(i => i.id),
          ...result.remainingBatch.ignoredItems.map(i => i.id),
        ]);
        const nextOverrides = {};
        for (const [id, ov] of Object.entries(state.stagedOverrides)) {
          if (remainingIds.has(id)) nextOverrides[id] = ov;
        }
        state.stagedBatch = result.remainingBatch;
        state.metadataReview = createMetadataReview(result.remainingBatch.metadataGroups);
        state.stagedOverrides = nextOverrides;
        if (result.indexResult.warnings.length) showToast(result.indexResult.warnings.join(" · "), "error");
        await refreshOverview();
        const prevTarget = state.stagedTargetPackId;
        const nextTarget = preferredTargetPackId(state.metadataReview, allPackEntries(), prevTarget);
        state.stagedTargetPackId = nextTarget;
        const switchedEntry = nextTarget && nextTarget !== prevTarget ? findPackEntry(nextTarget) : null;
        showToast(
          switchedEntry
            ? `已导入 ${result.importedCount} 项，剩余 ${result.remainingBatch.items.length} 项已切换到 ${switchedEntry.cfg.name}`
            : `已导入 ${result.importedCount} 项，剩余 ${result.remainingBatch.items.length} 项可继续导入`,
          "success",
        );
        if (state.activeView === "pack" && (state.activePackId === result.packId || switchedEntry)) {
          await openPackView(state.stagedTargetPackId || result.packId);
        } else {
          renderAll();
        }
        return;
      }
      state.stagedBatch = null;
      state.metadataReview = null;
      state.stagedOverrides = {};
      showToast(`已导入 ${result.importedCount} 项，跳过 ${result.skippedCount} 项`, "success");
      if (result.indexResult.warnings.length) showToast(result.indexResult.warnings.join(" · "), "error");
      await refreshOverview();
      await openPackView(result.packId);
    } catch (err) {
      if (state.stagedBatch !== batch) return showToast(err.message, "error");
      section.inert = false;
      showToast(err.status === 409 ? "文件已变化，已撤销替换选择，请重新核对" : `导入失败：${err.message}`, "error");
      approved.clear();
      await refresh();
    }
  }

  target.addEventListener("change", () => {
    approved.clear();
    autoExpandedOnConflict = false;
    void refresh();
  });
  const createPack = draft => openCreatePackModal("any", id => {
    state.stagedTargetPackId = id;
    if (state.activeView === "pack" && state.activePackId !== id) {
      void openPackView(id);
      return;
    }
    renderAll();
  }, draft);
  const metadata = renderMetadataPanel(review, {
    target, createPack,
    choosePack(id) {
      target.value = id;
      target.dispatchEvent(new Event("change"));
    },
    changeScope() {
      all = selection().items;
      selectedIds.clear();
      filter = "active";
      visible = STAGED_PAGE_SIZE;
      autoExpandedOnConflict = false;
      if (!userToggledDetails) detailsExpanded = false;
      void refresh();
    },
  });

  const summaryCard = el("div", { className: "staged-summary-card" },
    el("div", { className: "staged-head" },
      el("h2", { className: "section-title", text: "导入预览" }),
      el("div", { className: "commit-target" }, target, btn("+ 新建目标包", () => createPack(), "btn ghost sm"))),
    el("div", { className: "staged-summary-bar" },
      status,
      el("div", { className: "staged-summary-actions" }, toggleDetails, retry, topCancel, topCommit)));

  detailsWrap.append(
    conflictBatchBar,
    el("div", { className: "review-toolbar" }, filters),
    bulkBar,
    list,
  );

  section.append(summaryCard, metadata || "");
  if (batch.warnings.length) section.appendChild(el("ul", { className: "warn-list" }, batch.warnings.map(text => el("li", { text }))));
  section.append(detailsWrap, commitBar);
  void refresh();
  return section;
}

function makeFilePicker(isDir) {
  const input = el("input", {
    type: "file",
    multiple: true,
    className: "hidden",
    ...(isDir ? { attrs: { webkitdirectory: "", directory: "" } } : {}),
    on: {
      change: () => {
        const files = Array.from(input.files || []).map((f) => ({ file: f, relPath: f.webkitRelativePath || f.name }));
        input.value = "";
        void uploadStagedFiles(files);
      },
    },
  });
  return input;
}

function renderIngestView() {
  const inboxDir = state.overview?.inboxDir || "~/.embedded-vault/inbox";
  const aiPrompt = `请使用 embedded-vault-clean 技能，把 ${inboxDir} 里的芯片、外设和开发板资料全部清洗整理成结构化知识卡片并入库。`;
  const view = el(
    "div",
    {},
    el("div", { className: "page-head" }, el("h1", { className: "page-title", text: "AI 清洗入库 & 资料库总览" })),
  );

  const openInboxFolder = async () => {
    try {
      await apiMutate("POST", "/api/open-inbox");
      showToast("已打开收件箱文件夹", "success");
    } catch (err) {
      showToast(`打开收件箱失败：${err.message}`, "error");
    }
  };

  const aiGuide = el(
    "section",
    { className: "ai-guide-card" },
    el("div", { className: "ai-guide-head" },
      el("strong", { text: "推荐流程：先扔给 AI 清洗，再在做项目时调 MCP" }),
      btn("接入 MCP", openMcpConfigModal, "btn primary sm"),
    ),
    el("ol", { className: "ai-guide-steps" },
      el("li", {},
        el("strong", { text: "扔进收件箱（不用手动分类）：" }),
        "把芯片手册、外设模块文档、开发板资料包、SDK 压缩包直接丢进下面这个文件夹（或任意文件夹）：",
        el("div", { className: "ai-copy-row" },
          el("code", { className: "mono ai-copy-text", text: inboxDir }),
          el("div", { className: "form-row" },
            btn("打开收件箱", () => void openInboxFolder(), "btn sm"),
            btn("复制路径", () => void copyText(inboxDir, "收件箱路径"), "btn sm"),
          ),
        ),
      ),
      el("li", {},
        el("strong", { text: "让 Claude Code / Codex 自动清洗并入库：" }),
        "打开你的 AI 命令行助手，直接发送下面这句话（桌面版首次启动会自动安装清洗技能；源码开发模式可运行 ",
        el("code", { className: "mono", text: "npm run setup" }),
        "）：",
        el("div", { className: "ai-copy-row" },
          el("code", { className: "mono ai-copy-text", text: aiPrompt }),
          btn("复制指令", () => void copyText(aiPrompt, " AI 清洗指令"), "btn primary sm"),
        ),
      ),
      el("li", {},
        el("strong", { text: "做项目时查库：" }),
        "点击右上角「接入 MCP」复制 Claude Code / Codex 一键命令，以后写代码时 AI 会直接查阅已清洗好的芯片/外设/开发板卡片与源码行号。",
      ),
    ),
  );
  view.appendChild(aiGuide);

  const manifest = state.overview?.manifest;
  const stats = state.overview?.stats;
  if (manifest) {
    const sections = [
      { title: "芯片库", kind: "chip", items: Object.values(manifest.chips || {}) },
      { title: "外设 / 模块库", kind: "component", items: Object.values(manifest.components || {}) },
      { title: "开发板库", kind: "board", items: Object.values(manifest.boards || {}) },
      { title: "私有项目", kind: "project", items: Object.values(manifest.projects || {}) },
    ];
    const grid = el("div", { className: "vault-overview-grid" });
    for (const sec of sections) {
      const card = el("div", { className: "vault-group-card" },
        el("div", { className: "vault-group-head" },
          el("strong", { text: `${sec.title} (${sec.items.length})` }),
        ),
      );
      if (sec.items.length === 0) {
        card.appendChild(el("div", { className: "muted", text: "暂未入库，把资料交给 AI 清洗后会自动出现在这里。" }));
      } else {
        const list = el("div", { className: "vault-group-list" });
        for (const item of sec.items.sort((a, b) => a.name.localeCompare(b.name))) {
          const packId = `${sec.kind}:${item.slug}`;
          const pStats = stats?.packs?.[packId];
          const noteCount = pStats?.noteSections ?? 0;
          const assetCount = pStats?.assets ?? 0;
          const metaText = `${noteCount} 笔记节 · ${assetCount} 文件`;
          list.appendChild(
            el(
              "button",
              { className: "vault-item-btn", type: "button", on: { click: () => void openPackView(packId) } },
              el("span", { className: "vault-item-name", text: item.name }),
              el("span", { className: "vault-item-meta muted", text: metaText }),
            ),
          );
        }
        card.appendChild(list);
      }
      grid.appendChild(card);
    }
    view.appendChild(grid);
  }

  const fileInput = makeFilePicker(false);
  const dirInput = makeFilePicker(true);

  const localPathInput = el("input", { className: "input mono", type: "text", placeholder: "或输入本地路径导入，如 D:\\STM32Cube_FW_F4" });
  const stageLocalPath = async (rawPath) => {
    const localPath = (rawPath || "").trim();
    if (!localPath) return showToast("请输入本地目录或压缩包路径", "error");
    try {
      const batch = await apiMutate("POST", "/api/ingest/stage-path", { localPath });
      setStagedBatch(batch);
      showToast(`已扫描 ${batch.items.length} 个文件`, "success");
    } catch (err) {
      showToast(`扫描失败：${err.message}`, "error");
    }
  };
  const scanLocalPath = () => stageLocalPath(localPathInput.value);

  const dropzone = el(
    "div",
    {
      className: "dropzone",
      on: {
        dragover: (e) => { e.preventDefault(); dropzone.classList.add("dragover"); },
        dragleave: () => dropzone.classList.remove("dragover"),
        drop: async (e) => {
          e.preventDefault();
          dropzone.classList.remove("dragover");
          await uploadStagedFiles(await collectDroppedFiles(e.dataTransfer));
        },
      },
    },
    fileInput,
    dirInput,
    el("div", { className: "dropzone-icon" }, svgIcon("upload", 24)),
    el("div", { className: "dropzone-title", text: "拖入文件、文件夹或 .zip / .tar.gz 压缩包" }),
    el("div", { className: "dropzone-hint", text: "自动分类 SDK、SVD、例程、笔记与 PDF 手册，并过滤构建杂项" }),
    el(
      "div",
      { className: "dropzone-actions" },
      btn("选择文件", () => fileInput.click()),
      btn("选择文件夹", () => dirInput.click(), "btn ghost"),
    ),
  );

  localPathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") void scanLocalPath(); });

  const pathRow = el(
    "div",
    { className: "path-row" },
    localPathInput,
    btn("导入路径", () => void scanLocalPath()),
  );

  const manualDetails = el(
    "details",
    { className: "advanced-manual-ingest" },
    el("summary", { className: "advanced-summary", text: "高级：手动拖拽 / 指定路径导入（如不想通过 AI 整理时使用）" }),
    el("div", { className: "advanced-manual-body" }, dropzone, pathRow),
  );
  if (state.stagedBatch) manualDetails.open = true;
  view.appendChild(manualDetails);
  if (state.stagedBatch) view.appendChild(renderStagedReview(state.stagedBatch));
  return view;
}

function categoryIconName(category) {
  if (category === "sdk" || category === "example") return "fileCode";
  if (category === "svd") return "cpu";
  if (category === "note") return "fileText";
  if (category === "pdf") return "bookOpen";
  return "file";
}

function renderMountRow(slug, project) {
  const m = state.overview.manifest;
  const sharedItems = [
    ...Object.values(m.chips || {}).map((c) => ({ ...c, kindLabel: "芯片" })),
    ...Object.values(m.components || {}).map((c) => ({ ...c, kindLabel: "外设" })),
    ...Object.values(m.boards || {}).map((c) => ({ ...c, kindLabel: "开发板" })),
  ].sort((a, b) => a.name.localeCompare(b.name));

  let saving = false;
  const pills = [];
  const setPillsDisabled = (disabled) => {
    for (const pill of pills) pill.disabled = disabled;
  };

  const saveUses = async (chips, components, boards) => {
    if (saving) return;
    saving = true;
    setPillsDisabled(true);
    try {
      await apiMutate("PATCH", `/api/projects/${encodeURIComponent(slug)}`, { uses: { chips, components, boards } });
      await refreshOverview();
      renderAll();
    } catch (err) {
      showToast(`更新挂载失败：${err.message}`, "error");
    } finally {
      saving = false;
      setPillsDisabled(false);
    }
  };

  const row = el("div", { className: "mount-row" }, el("span", { className: "mount-label", text: "挂载的公共库" }));
  if (sharedItems.length === 0) {
    row.appendChild(btn("+ 添加芯片/外设/开发板", () => openCreatePackModal("shared"), "btn ghost sm"));
    return row;
  }

  const projectBoards = project.uses.boards || [];
  for (const item of sharedItems) {
    const active = item.kind === "chip"
      ? project.uses.chips.includes(item.slug)
      : item.kind === "component"
        ? project.uses.components.includes(item.slug)
        : projectBoards.includes(item.slug);
    const pill = el(
      "button",
      {
        className: `mount-pill ${active ? "active" : ""}`,
        type: "button",
        on: {
          click: () => {
            if (saving) return;
            const latestUses = state.overview?.manifest?.projects?.[slug]?.uses || project.uses || {};
            const chips = new Set(latestUses.chips || []);
            const comps = new Set(latestUses.components || []);
            const boards = new Set(latestUses.boards || []);
            const set = item.kind === "chip" ? chips : item.kind === "component" ? comps : boards;
            if (set.has(item.slug)) set.delete(item.slug);
            else set.add(item.slug);
            void saveUses(Array.from(chips), Array.from(comps), Array.from(boards));
          },
        },
      },
      el("span", { className: "mount-pill-kind", text: item.kindLabel }),
      item.name,
    );
    pills.push(pill);
    row.appendChild(pill);
  }
  return row;
}

function buildFileRowNode(asset, idx) {
  const { vendor, series, model, sdk, version } = asset.metadata ?? {};
  const tags = [[sdk, version].filter(Boolean).join(" "), model, series, vendor].filter(Boolean).join(" · ");
  const infoParts = [];
  if (asset.symbolCount > 0) infoParts.push(`${asset.symbolCount} 符号`);
  else if (asset.registerCount > 0) infoParts.push(`${asset.registerCount} 寄存器`);
  else if (asset.noteSectionCount > 0) infoParts.push(`${asset.noteSectionCount} 章节`);
  else if (asset.pdfSubtype) infoParts.push(PDF_SUBTYPE_LABELS[asset.pdfSubtype] || asset.pdfSubtype);
  infoParts.push(formatBytes(asset.sizeBytes));

  const actions = el("div", { className: "file-actions" });
  if (asset.origin === "vault") {
    actions.append(
      el("button", { className: "btn ghost sm", type: "button", text: "移动", attrs: { "data-action": "move" } }),
      el("button", { className: "btn ghost sm", type: "button", text: "删除", attrs: { "data-action": "delete" } }),
    );
  }

  return el(
    "div",
    { className: "file-row", attrs: { tabindex: "0", "data-asset-idx": idx } },
    el("span", { className: "file-icon" }, svgIcon(categoryIconName(asset.category), 15)),
    el("span", { className: "file-path", text: asset.relPath, title: asset.relPath },
      tags ? el("span", { className: "file-sdk", text: tags, title: metadataText(asset) }) : null),
    el("span", { className: "file-meta", text: infoParts.join(" · ") }),
    actions,
  );
}

function metadataText(asset) {
  return Object.entries(metadataLabels).filter(([key]) => asset.metadata[key])
    .map(([key, label]) => `${label} ${asset.metadata[key]}`).join(" · ");
}

function renderFileList(listEl, packId) {
  disconnectFileListObserver();
  clearNode(listEl);

  if (state.packLoading) {
    state.filteredAssets = [];
    listEl.appendChild(el("div", { className: "empty-state", text: "正在加载资料列表…" }));
    return;
  }

  const query = state.assetSearch.trim().toLowerCase();
  const filtered = [];
  for (const asset of state.packAssets) {
    if (state.assetCategoryFilter !== "all" && asset.category !== state.assetCategoryFilter) continue;
    const key = asset._searchKey ?? asset.relPath.toLowerCase();
    if (query && !key.includes(query)) continue;
    filtered.push(asset);
  }
  state.filteredAssets = filtered;

  if (filtered.length === 0) {
    listEl.appendChild(el("div", { className: "empty-state", text: state.packAssets.length === 0 ? "当前包暂无资料，点击右上角「导入」或「新建笔记」。" : "没有匹配的文件。" }));
    return;
  }

  let renderedCount = 0;
  let loadMoreBtn = null;

  const appendNextSlice = () => {
    const nextEnd = Math.min(renderedCount + FILE_LIST_PAGE_SIZE, filtered.length);
    const frag = document.createDocumentFragment();
    for (let i = renderedCount; i < nextEnd; i += 1) {
      frag.appendChild(buildFileRowNode(filtered[i], i));
    }
    renderedCount = nextEnd;
    if (loadMoreBtn) {
      loadMoreBtn.remove();
      loadMoreBtn = null;
    }
    disconnectFileListObserver();
    listEl.appendChild(frag);

    if (renderedCount < filtered.length) {
      loadMoreBtn = el("button", {
        className: "load-more-row",
        type: "button",
        text: `加载更多（已显示 ${renderedCount} / ${filtered.length}）`,
        on: { click: () => appendNextSlice() },
      });
      listEl.appendChild(loadMoreBtn);
      if (typeof IntersectionObserver === "function") {
        const scrollRoot = document.getElementById("main-pane");
        state.fileListObserver = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting)) appendNextSlice();
          },
          { root: scrollRoot || null, rootMargin: "240px 0px" },
        );
        state.fileListObserver.observe(loadMoreBtn);
      }
    }
  };

  appendNextSlice();
}

function renderRelatedResults(data, results, status, scope, signal) {
  const related = data.meta.related;
  if (!related?.links.length) {
    status.textContent = data.text;
    return;
  }
  status.textContent = related.subject + " · " + related.links.length + " 条结果" +
    (data.meta.truncated ? " · 部分结果已省略，可指定型号或版本" : "");
  for (const item of related.links) {
    const row = el("div", { className: "metadata-line" }, el("strong", { text: item.ref }));
    const section = el("section", { className: "manual-result" }, row, el("div", { text: item.reason }));
    if (item.line) {
      const preview = el("div", { className: "manual-finding mono" });
      preview.hidden = true;
      const read = btn("查看源码", async () => {
        if (!preview.hidden) {
          preview.hidden = true;
          read.textContent = "查看源码";
          return;
        }
        read.disabled = true;
        try {
          const params = { ...scope, ref: item.ref, startLine: Math.max(1, item.line - 2), endLine: item.line + 2 };
          const source = await apiJson("/api/query", { method: "POST", signal,
            headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tool: "vault_read", params }) });
          preview.textContent = source.text;
        } catch (error) {
          preview.textContent = "读取失败，" + error.message;
        } finally {
          preview.hidden = false;
          read.textContent = "收起源码";
          read.disabled = false;
        }
      }, "btn sm");
      row.appendChild(read);
      section.appendChild(preview);
    }
    row.appendChild(btn("复制引用", () => void copyText(item.ref, "资料引用"), "btn sm"));
    if (item.finding) section.appendChild(el("div", { className: "manual-finding", text: item.finding }));
    for (const ref of item.via ?? []) {
      section.appendChild(el("div", { className: "metadata-line" },
        el("span", { className: "mono", text: ref }),
        btn("复制关联行", () => void copyText(ref, "关联行"), "btn sm")));
    }
    results.appendChild(section);
  }
}

function openLookup({ kind, packId, slug, cfg }, action) {
  const related = action === "related";
  const title = related ? "关联检索" : "查手册";
  const input = (label, placeholder) => el("input", { className: "input", type: "text", placeholder,
    attrs: { "aria-label": label, maxlength: "240", autocomplete: "off" } });
  const spec = related ? [
    ["query", "函数名、寄存器或示例目录", "HAL_SPI_Init、SPI1.CR1 或 examples/SPI"],
    ["model", "芯片型号", "选填，精确匹配"], ["version", "SDK 版本", "选填，如 1.28.2"],
  ] : [
    ["query", "型号、文档号或主题", "如 STM32F407 或 RM0008"],
    ["peripheral", "外设", "如 SPI1"], ["register", "寄存器", "如 CR1"],
  ];
  const controls = spec.map(([key, label, hint]) => ({ key, label, node: input(label, hint) }));
  const query = controls[0].node;
  const status = el("div", { className: "manual-status", attrs: { role: "status" },
    text: kind === "project" ? "仅查当前项目及已挂载的资料包。" : "仅查当前资料包。" });
  const results = el("div");
  const fields = el("div", { className: "manual-fields" }, controls.map(({ label, node }) => field(label, node)));
  const depth = makeSelect([["1", "直接关联"], ["2", "最多 2 跳"], ["3", "最多 3 跳"]], "1", () => {});
  if (related) {
    depth.setAttribute("aria-label", "关联深度");
    fields.appendChild(field("关联深度", depth));
  }
  const controller = new AbortController();
  const submit = btn(related ? "查找关联" : "查找手册", async () => {
    const scope = kind === "project" ? { project: slug } : { packId };
    const params = { action, ...scope };
    if (related) params.depth = Number(depth.value);
    for (const { key, node } of controls) if (node.value.trim()) params[key] = node.value.trim();
    clearNode(results);
    if (!params.query && !params.peripheral && !params.register) {
      status.textContent = related ? "请填写函数名、寄存器或示例目录。" : "请至少填写一项。";
      query.focus();
      return;
    }
    submit.disabled = fields.inert = true;
    status.textContent = related ? "正在检索关联并核对手册，关闭窗口可取消…" : "正在筛选手册并核对正文，关闭窗口可取消…";
    try {
      const data = await apiJson("/api/query", { method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tool: "vault_query", params }) });
      if (related) return renderRelatedResults(data, results, status, scope, controller.signal);
      const manuals = data.meta.manuals ?? [];
      status.textContent = manuals.length ? `候选手册 ${manuals.length} 本 · 页码按 PDF 文件从 1 开始${data.meta.truncated ? " · 部分候选已省略" : ""}` : data.text;
      for (const item of manuals) {
        results.appendChild(el("section", { className: "manual-result" },
          el("div", { className: "metadata-line" }, el("strong", { text: item.ref, title: item.path }),
            btn("复制路径", () => void copyText(item.path, "手册路径"), "btn sm")),
          el("div", { text: `修订版 ${item.revision} · ${item.reason}` }),
          el("div", { className: "manual-finding", text: item.finding })));
      }
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = "查询失败，" + error.message;
    } finally {
      submit.disabled = fields.inert = false;
    }
  }, "btn primary");
  fields.addEventListener("keydown", e => { if (e.key === "Enter" && !e.isComposing) submit.click(); });
  showModal(title + " · " + cfg.name, el("div", {}, fields, status, results),
    [btn("关闭", closeModal, "btn ghost"), submit], { wide: true, onClose: () => controller.abort() });
  query.focus();
}

function renderPackView() {
  const entry = findPackEntry(state.activePackId);
  if (!entry) return el("div", { className: "empty-state", text: "未找到选中的知识包。" });
  const { packId, kind, slug, cfg } = entry;
  const dropBanner = el("div", { className: "pack-drop-banner hidden", text: `松开以导入到「${cfg.name}」` });
  let dragDepth = 0;
  const isFileDrag = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
  const clearDropVisual = () => {
    dragDepth = 0;
    view.classList.remove("pack-drop-active");
    dropBanner.classList.add("hidden");
  };
  const view = el("div", {
    className: "pack-view",
    on: {
      dragenter: (e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        dragDepth += 1;
        view.classList.add("pack-drop-active");
        dropBanner.classList.remove("hidden");
      },
      dragover: (e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      },
      dragleave: (e) => {
        if (!isFileDrag(e)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) clearDropVisual();
      },
      drop: async (e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        clearDropVisual();
        state.stagedTargetPackId = packId;
        await uploadStagedFiles(await collectDroppedFiles(e.dataTransfer));
      },
    },
  });

  view.appendChild(dropBanner);
  view.appendChild(
    el(
      "div",
      { className: "page-head" },
      el("div", {}, el("div", { className: "page-kicker" }, KIND_LABELS[kind], el("span", { className: "mono", text: slug })), el("h1", { className: "page-title", text: cfg.name }), cfg.description ? el("p", { className: "page-desc", text: cfg.description }) : null),
      el(
        "div",
        { className: "head-actions" },
        btn("导入", () => { state.stagedTargetPackId = packId; state.activeView = "ingest"; renderAll(); }, "btn primary"),
        btn("关联检索", () => openLookup(entry, "related")),
        btn("查手册", () => openLookup(entry, "manual")),
        btn("新建笔记", () => openNoteModal(packId, null)),
        el("button", { className: "icon-btn", type: "button", title: "设置", attrs: { "aria-label": "设置" }, on: { click: () => openPackSettingsModal(entry) } }, svgIcon("moreHorizontal", 16)),
      ),
    ),
  );

  if (kind === "project") view.appendChild(renderMountRow(slug, cfg));
  if (state.stagedBatch && state.activeView === "pack" && state.stagedTargetPackId === packId) {
    view.appendChild(renderStagedReview(state.stagedBatch));
  }

  const fileList = el("div", { className: "file-list" });
  fileList.addEventListener("click", (e) => {
    const actionBtn = e.target.closest("button[data-action]");
    const row = e.target.closest(".file-row[data-asset-idx]");
    if (!row) return;
    const asset = state.filteredAssets[Number(row.dataset.assetIdx)];
    if (!asset) return;
    if (actionBtn) {
      e.stopPropagation();
      const action = actionBtn.dataset.action;
      if (action === "move") {
        openReclassifyModal(asset);
      } else if (action === "delete") {
        openConfirmModal("删除文件", `确定从磁盘和索引中删除 ${asset.relPath} 吗？`, "删除", async () => {
          await apiMutate("DELETE", "/api/assets", { packId: asset.packId, relPath: asset.relPath });
          invalidatePackCache(asset.packId);
          await reloadPack(state.activePackId || packId);
          showToast(`已删除 ${asset.relPath}`, "success");
        });
      }
      return;
    }
    void openInspectAssetModal(asset);
  });
  fileList.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.target.closest("button")) return;
    const row = e.target.closest(".file-row[data-asset-idx]");
    if (!row) return;
    const asset = state.filteredAssets[Number(row.dataset.assetIdx)];
    if (asset) void openInspectAssetModal(asset);
  });

  const segmented = el("div", { className: "segmented" });
  const segButtons = [];
  for (const [key, label] of [["all", "全部"], ["sdk", "SDK"], ["svd", "SVD"], ["example", "例程"], ["note", "笔记"], ["pdf", "PDF"]]) {
    const b = btn(
      label,
      () => {
        if (state.assetCategoryFilter === key) return;
        state.assetCategoryFilter = key;
        for (const sb of segButtons) sb.classList.toggle("active", sb.dataset.cat === key);
        renderFileList(fileList, packId);
      },
      `seg-btn ${state.assetCategoryFilter === key ? "active" : ""}`,
    );
    b.dataset.cat = key;
    segButtons.push(b);
    segmented.appendChild(b);
  }

  renderFileList(fileList, packId);
  const searchInput = el("input", {
    className: "search-input",
    type: "search",
    placeholder: "搜索路径、型号、SDK 或版本",
    value: state.assetSearch,
    on: {
      input: () => {
        state.assetSearch = searchInput.value;
        if (state.searchRafId !== null) return;
        state.searchRafId = requestAnimationFrame(() => {
          state.searchRafId = null;
          if (state.activeView === "pack" && state.activePackId === packId && fileList.isConnected) {
            renderFileList(fileList, packId);
          }
        });
      },
    },
  });

  view.append(el("div", { className: "pack-toolbar" }, segmented, el("div", { className: "search-wrap" }, el("span", { className: "search-icon" }, svgIcon("search", 13)), searchInput)), fileList);
  return view;
}

function runModalOnClose() {
  const fn = state.modalOnClose;
  state.modalOnClose = null;
  if (fn) fn();
}

function showModal(title, bodyNode, footerNodes, opts = {}) {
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

function closeModal(force = false) {
  const root = document.getElementById("modal-root");
  if (root.classList.contains("hidden")) return;
  if (force !== true && state.modalCanClose && !state.modalCanClose()) return;
  state.modalCanClose = null;
  runModalOnClose();
  root.classList.add("hidden");
}

function openCreatePackModal(mode, onCreated, draft) {
  let kind = mode === "project" ? "project" : "chip";
  let slugTouched = false;
  const nameInput = el("input", { className: "input", type: "text", placeholder: mode === "project" ? "如 飞控主板" : "如 STM32F407VG" });
  const slugInput = el("input", { className: "input mono", type: "text", placeholder: mode === "project" ? "如 drone-fc" : "如 stm32f407" });
  const descInput = el("input", { className: "input", type: "text", placeholder: "可选简短说明" });
  const advancedSummary = el("summary", { className: "advanced-summary" });
  const updateSummary = () => {
    const slug = slugInput.value.trim();
    advancedSummary.textContent = slug ? `高级选项 · 标识: ${slug}` : "高级选项 · 标识与简介";
  };
  if (draft) {
    nameInput.value = draft.name || "";
    slugInput.value = generatePackSlug(draft.name || "");
    descInput.value = draft.description || "";
  }
  updateSummary();

  nameInput.addEventListener("input", () => {
    if (!slugTouched) slugInput.value = generatePackSlug(nameInput.value);
    updateSummary();
  });
  slugInput.addEventListener("input", () => {
    slugTouched = slugInput.value.trim().length > 0;
    updateSummary();
  });

  const form = el("div");
  if (mode === "shared" || mode === "any") {
    const choices = mode === "any"
      ? [["chip", "芯片"], ["component", "外设"], ["board", "开发板"], ["project", "私有项目"]]
      : [["chip", "芯片"], ["component", "外设"], ["board", "开发板"]];
    const seg = el("div", { className: "segmented" });
    for (const [val, label] of choices) {
      seg.appendChild(
        el("button", {
          className: `seg-btn ${kind === val ? "active" : ""}`,
          type: "button",
          text: label,
          attrs: { "data-val": val },
          on: { click: () => { kind = val; seg.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.val === kind)); } },
        }),
      );
    }
    form.appendChild(field("类型", seg));
  }
  const advanced = el(
    "details",
    { className: "advanced-fields" },
    advancedSummary,
    el("div", { className: "advanced-body" }, field("标识 (slug)", slugInput), field("简介 (可选)", descInput)),
  );
  if (draft?.description) advanced.open = true;
  form.append(field("名称", nameInput), advanced);

  const submit = async () => {
    const name = nameInput.value.trim();
    const slug = slugInput.value.trim() || generatePackSlug(name);
    const description = descInput.value.trim();
    if (!name) return showToast("请输入名称", "error");
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug)) return showToast("标识需以小写字母或数字开头，仅含 [a-z0-9._-]", "error");
    try {
      await apiMutate("POST", kind === "project" ? "/api/projects" : "/api/shared", kind === "project" ? { slug, name, description } : { kind, slug, name, description });
      const createdId = `${kind}:${slug}`;
      closeModal();
      await refreshOverview();
      showToast(`已创建 ${name}`, "success");
      if (onCreated) onCreated(createdId);
      else await openPackView(createdId);
    } catch (err) {
      showToast(`创建失败：${err.message}`, "error");
    }
  };
  form.addEventListener("keydown", (e) => { if (e.key === "Enter") void submit(); });

  const title = mode === "project" ? "新建私有项目" : mode === "shared" ? "新建公共库" : "新建目标包";
  showModal(title, form, [btn("取消", closeModal, "btn ghost"), btn("创建", () => void submit(), "btn primary")]);
  setTimeout(() => nameInput.focus(), 20);
}

function openPackSettingsModal(entry) {
  const { packId, kind, slug, cfg } = entry;
  const nameInput = el("input", { className: "input", type: "text", value: cfg.name });
  const descInput = el("input", { className: "input", type: "text", value: cfg.description || "" });
  const body = el("div", {}, field("名称", nameInput), field("简介", descInput));

  let wsInput = null;
  if (kind === "project") {
    wsInput = el("input", { className: "input mono", type: "text", value: cfg.workspacePath || "", placeholder: "/Users/.../firmware-repo" });
    const syncWorkspace = async (direction) => {
      const workspaceDir = wsInput.value.trim() || undefined;
      try {
        const res = await apiMutate("POST", `/api/projects/${encodeURIComponent(slug)}/sync-workspace`, { ...(workspaceDir ? { workspaceDir } : {}), direction });
        await reloadPack(packId);
        closeModal();
        showToast(direction === "write" ? `已导出 ${res.configPath || ".embedded-mcp.yaml"}` : "已从工作区同步", "success");
      } catch (err) {
        showToast(`同步失败：${err.message}`, "error");
      }
    };
    body.append(
      el("hr", { className: "settings-divider" }),
      field("本地工作区路径 (.embedded-mcp.yaml)", wsInput),
      el("div", { className: "form-row" }, btn("导出 .embedded-mcp.yaml", () => void syncWorkspace("write"), "btn sm"), btn("从工作区同步", () => void syncWorkspace("read"), "btn sm")),
    );
  }

  body.append(
    el("hr", { className: "settings-divider" }),
    el(
      "div",
      { className: "danger-zone" },
      el("span", { className: "muted", text: `标识 ${packId}` }),
      el(
        "div",
        { className: "form-row" },
        btn("导出 .zip", () => openTransferModal("export", null, packId), "btn sm"),
        btn("重建索引", async () => {
          try {
            const res = await apiMutate("POST", "/api/index", { packId, force: true });
            await reloadPack(packId);
            showToast(`已索引 ${res.symbolsIndexed} 符号 / ${res.registersIndexed} 寄存器`, "success");
          } catch (err) {
            showToast(`重建失败：${err.message}`, "error");
          }
        }, "btn sm"),
        btn(kind === "project" ? "删除项目" : "删除公共包", () => openConfirmModal("删除知识包", `确定永久删除 ${cfg.name} (${packId}) 及其全部文件与索引吗？`, "确认删除", async () => {
          await apiMutate("DELETE", packEndpoint(kind, slug));
          invalidatePackCache(packId);
          state.activePackId = null;
          state.activeView = "ingest";
          await refreshOverview();
          renderAll();
          showToast(`已删除 ${cfg.name}`, "success");
        }), "btn danger sm"),
      ),
    ),
  );

  const saveSettings = async () => {
    const name = nameInput.value.trim();
    if (!name) return showToast("名称不能为空", "error");
    try {
      const payload = kind === "project" ? { name, description: descInput.value, workspacePath: wsInput.value.trim() || null } : { name, description: descInput.value };
      await apiMutate("PATCH", packEndpoint(kind, slug), payload);
      closeModal();
      await reloadPack(packId);
      showToast("已保存设置", "success");
    } catch (err) {
      showToast(`保存失败：${err.message}`, "error");
    }
  };

  showModal(`设置 · ${cfg.name}`, body, [btn("取消", closeModal, "btn ghost"), btn("保存", () => void saveSettings(), "btn primary")]);
}

function openConfirmModal(title, message, confirmLabel, onConfirm) {
  showModal(title, el("p", { text: message, attrs: { style: "margin:0" } }), [
    btn("取消", closeModal, "btn ghost"),
    btn(confirmLabel, async () => { try { await onConfirm(); closeModal(); } catch (err) { showToast(`操作失败：${err.message}`, "error"); } }, "btn danger"),
  ]);
}

function openNoteModal(packId, existingAsset, existingContent = "") {
  const isNew = !existingAsset;
  const relInput = el("input", { className: "input mono", type: "text", value: existingAsset ? existingAsset.relPath.replace(/^notes\//, "") : "board_pinout.md", disabled: !isNew, placeholder: "board_pinout.md" });
  const contentArea = el("textarea", { className: "textarea", rows: 16, value: existingContent || (isNew ? "# 硬件笔记\n\n## 引脚与总线\n\n" : "") });

  showModal(
    isNew ? "新建笔记" : existingAsset.relPath,
    el("div", {}, field("笔记路径 (notes/)", relInput), field("内容", contentArea)),
    [
      btn("关闭", closeModal, "btn ghost"),
      btn("保存", async () => {
        try {
          const relPath = relInput.value.trim();
          await apiMutate("PUT", `/api/packs/${encodeURIComponent(packId)}/notes`, { relPath, content: contentArea.value });
          closeModal();
          await reloadPack(packId);
          showToast(`已保存 ${relPath.replace(/^notes\//, "")}`, "success");
        } catch (err) {
          showToast(`保存失败：${err.message}`, "error");
        }
      }, "btn primary"),
    ],
    { wide: true },
  );
  setTimeout(() => {
    if (isNew) {
      relInput.focus();
    } else {
      contentArea.focus();
      contentArea.setSelectionRange(0, 0);
      contentArea.scrollTop = 0;
    }
  }, 20);
}

const buildInspectSection = (summaryText, rows) =>
  el("details", { className: "inspect-section" }, el("summary", { text: summaryText }), el("table", { className: "review-table" }, el("tbody", {}, rows)));

async function openInspectAssetModal(asset) {
  try {
    const data = await apiJson(`/api/assets/content?packId=${encodeURIComponent(asset.packId)}&relPath=${encodeURIComponent(asset.relPath)}`);
    if (asset.category === "note" && asset.origin === "vault" && !data.isBinary) return openNoteModal(asset.packId, asset, data.content || "");

    const body = el(
      "div",
      {},
      el("div", { className: "inspect-meta" }, el("span", { text: CATEGORY_LABELS[asset.category] || asset.category }), el("span", { className: "mono", text: formatBytes(asset.sizeBytes) }), asset.pdfSubtype ? el("span", { text: PDF_SUBTYPE_LABELS[asset.pdfSubtype] || asset.pdfSubtype }) : null, data.truncated ? el("span", { text: "已截断至 200 KB" }) : null),
    );
    if (asset.metadata) body.appendChild(el("p", { className: "review-path", text: metadataText(asset) }));
    const footer = [btn("关闭", closeModal, "btn primary")];

    if (asset.category === "pdf") {
      body.append(el("pre", { className: "code-block", text: asset.absPath }), el("p", { className: "muted", attrs: { style: "margin:10px 0 0;font-size:12px" }, text: "供内置 PDF 引擎按需分页核对原文。" }));
      footer.unshift(btn("复制路径", () => void copyText(asset.absPath, " PDF 路径")));
    } else if (data.isBinary) {
      body.appendChild(el("p", { className: "muted", text: "二进制文件不支持文本预览。" }));
    } else {
      body.appendChild(el("pre", { className: "preview-block", text: data.content || "" }));
    }

    if (data.symbols?.length > 0) {
      body.appendChild(buildInspectSection(`符号 (${data.symbols.length})`, data.symbols.map((s) => el("tr", {}, el("td", { className: "review-path", text: s.name }), el("td", { className: "review-meta", text: `${s.kind} · L${s.startLine}-${s.endLine}` }), el("td", { className: "review-meta mono", text: s.signature })))));
    }
    if (data.registers?.length > 0) {
      body.appendChild(buildInspectSection(`寄存器 (${data.registers.length})`, data.registers.map((r) => el("tr", {}, el("td", { className: "review-path", text: `${r.peripheral}.${r.registerName}` }), el("td", { className: "review-meta mono", text: r.addressOffset }), el("td", { className: "review-meta", text: `${r.fields?.length || 0} 位域` })))));
    }

    showModal(asset.relPath, body, footer, { wide: true });
  } catch (err) {
    showToast(`读取失败：${err.message}`, "error");
  }
}

function openReclassifyModal(asset) {
  const targetPackSelect = el("select", { className: "select" });
  buildPackSelectOptions(targetPackSelect, asset.packId);
  let targetCategory = asset.category;
  const targetCatSelect = makeSelect(["sdk", "svd", "example", "note", "pdf"].map((cat) => [cat, CATEGORY_LABELS[cat]]), asset.category, (val) => {
    targetCategory = val;
    subtypeGroup.classList.toggle("hidden", val !== "pdf");
  });
  const targetRelInput = el("input", { className: "input mono", type: "text", value: asset.relPath.replace(/^(sdk|svd|examples|notes|pdfs)\//, "") });
  let pdfSubtype = asset.pdfSubtype || "general";
  const subtypeGroup = field("PDF 类型", makeSelect(Object.entries(PDF_SUBTYPE_LABELS), pdfSubtype, (val) => (pdfSubtype = val)));
  subtypeGroup.classList.toggle("hidden", asset.category !== "pdf");

  showModal("移动文件", el("div", {}, field("目标库", targetPackSelect), field("分类", targetCatSelect), field("相对路径", targetRelInput), subtypeGroup), [
    btn("取消", closeModal, "btn ghost"),
    btn("确定", async () => {
      try {
        const targetPackId = targetPackSelect.value;
        const targetRelPath = targetRelInput.value.trim();
        await apiMutate("POST", "/api/assets/reclassify", {
          packId: asset.packId,
          relPath: asset.relPath,
          targetCategory,
          targetPackId,
          ...(targetRelPath ? { targetRelPath } : {}),
          ...(targetCategory === "pdf" ? { pdfSubtype } : {}),
        });
        closeModal();
        invalidatePackCache(asset.packId);
        invalidatePackCache(targetPackId);
        await reloadPack(state.activePackId || targetPackId);
        showToast("文件已移动", "success");
      } catch (err) {
        showToast(`移动失败：${err.message}`, "error");
      }
    }, "btn primary"),
  ]);
}

function openMcpConfigModal() {
  let currentScope = state.activeView === "pack" && state.activePackId?.startsWith("project:") ? state.activePackId : "all";
  let activeTab = "claude";
  let cfgData = null;

  const scopeSelect = makeSelect(
    [["all", "全部 Vault（默认）"], ...allPackEntries().map((item) => [item.packId, `${KIND_LABELS[item.kind]} · ${item.cfg.name}`])],
    currentScope,
    (val) => { currentScope = val; void loadScope(); },
  );
  const tabBar = el("div", { className: "segmented", attrs: { style: "margin-bottom:12px" } });
  const hintLine = el("p", { className: "muted", attrs: { style: "margin:0 0 8px" } });
  const codePre = el("pre", { className: "code-block", text: "加载中..." });
  const copyBtn = el("button", {
    className: "btn primary",
    type: "button",
    text: "复制命令",
    disabled: true,
    on: {
      click: () => {
        if (!cfgData) return;
        const map = {
          claude: [cfgData.claudeCommand || cfgData.cliCommand, " Claude Code 命令"],
          codex: [cfgData.codexCommand || cfgData.cliCommand, " Codex 命令"],
          json: [cfgData.mcpConfigJson, " MCP JSON 配置"],
          yaml: [cfgData.workspaceYaml, " YAML"],
        };
        const [text, label] = map[activeTab] || map.json;
        void copyText(text, label);
      },
    },
  });

  const renderConfigContent = () => {
    if (!cfgData) return;
    const hasYaml = Boolean(cfgData.workspaceYaml);
    const tabs = [
      ["claude", "Claude Code"],
      ["codex", "Codex"],
      ["json", "JSON 配置"],
      ...(hasYaml ? [["yaml", ".embedded-mcp.yaml"]] : []),
    ];
    if (!tabs.some(([k]) => k === activeTab)) activeTab = "claude";
    clearNode(tabBar);
    for (const [key, label] of tabs) {
      tabBar.appendChild(btn(label, () => { activeTab = key; renderConfigContent(); }, `seg-btn ${activeTab === key ? "active" : ""}`));
    }
    const hints = {
      claude: "在终端粘贴执行一次即可把本地资料库接入 Claude Code：",
      codex: "在终端粘贴执行一次即可把本地资料库接入 Codex：",
      json: "适用于支持标准 mcpServers JSON 的客户端：",
      yaml: "放到项目根目录，自动关联当前私有项目与挂载的公共库：",
    };
    hintLine.textContent = hints[activeTab] || "";
    codePre.textContent =
      activeTab === "claude"
        ? (cfgData.claudeCommand || cfgData.cliCommand)
        : activeTab === "codex"
          ? (cfgData.codexCommand || cfgData.cliCommand)
          : activeTab === "yaml" && cfgData.workspaceYaml
            ? cfgData.workspaceYaml
            : cfgData.mcpConfigJson;
    copyBtn.textContent = activeTab === "claude" || activeTab === "codex" ? "复制命令" : "复制配置";
    copyBtn.disabled = false;
  };

  const loadScope = async () => {
    copyBtn.disabled = true;
    codePre.textContent = "加载中...";
    let url = "/api/config";
    if (currentScope.startsWith("project:")) url = `/api/projects/${encodeURIComponent(currentScope.slice("project:".length))}/config`;
    else if (currentScope !== "all") url = `/api/config?packId=${encodeURIComponent(currentScope)}`;
    try {
      cfgData = await apiJson(url);
      renderConfigContent();
    } catch (err) {
      codePre.textContent = `加载失败：${err.message}`;
    }
  };

  showModal("接入 MCP", el("div", {}, field("作用域", scopeSelect), tabBar, hintLine, codePre), [btn("关闭", closeModal, "btn ghost"), copyBtn], { wide: true });
  void loadScope();
}

function discardStagedBundle(bundleId) {
  if (!bundleId) return;
  void fetch(`/api/bundle/${encodeURIComponent(bundleId)}`, { method: "DELETE" }).catch(() => {});
}

function parseContentDispositionFilename(header) {
  if (!header) return null;
  const match = header.match(/filename="([^"]+)"/i);
  return match ? match[1] : null;
}

function openTransferModal(initialTab = "export", preloadedBundle = null, defaultScope = null) {
  let activeTab = initialTab === "import" ? "import" : "export";
  let exportScope = defaultScope || (state.activeView === "pack" && state.activePackId ? state.activePackId : "all");
  let includeShared = true;
  let inspectedBundle = preloadedBundle || null;
  let conflictStrategy = "merge";
  let busy = false;

  const container = el("div");
  const setFooter = (nodes) => {
    const footer = document.getElementById("modal-footer");
    clearNode(footer);
    for (const node of nodes) if (node) footer.appendChild(node);
  };

  const inspectBundleFile = async (file) => {
    if (!file || busy) return;
    busy = true;
    renderContent();
    const form = new FormData();
    form.append("file", file, file.name);
    try {
      const next = await apiJson("/api/bundle/inspect", { method: "POST", body: form });
      if (inspectedBundle?.bundleId) discardStagedBundle(inspectedBundle.bundleId);
      inspectedBundle = next;
    } catch (err) {
      showToast(`校验失败：${err.message}`, "error");
    } finally {
      busy = false;
      renderContent();
    }
  };

  const triggerExportDownload = async () => {
    if (busy) return;
    busy = true;
    renderContent();
    try {
      let url = "/api/export";
      if (exportScope !== "all") {
        const params = new URLSearchParams({ packId: exportScope });
        if (exportScope.startsWith("project:")) params.set("includeShared", includeShared ? "true" : "false");
        url = `/api/export?${params.toString()}`;
      }
      const res = await fetch(url);
      if (!res.ok) {
        const text = await res.text();
        let errMsg = `HTTP ${res.status}`;
        if (text) {
          try { errMsg = JSON.parse(text)?.error || errMsg; } catch { errMsg = text; }
        }
        throw new Error(errMsg);
      }
      const blob = await res.blob();
      const filename = parseContentDispositionFilename(res.headers.get("content-disposition")) || "vault-bundle.zip";
      const blobUrl = URL.createObjectURL(blob);
      const link = el("a", { attrs: { href: blobUrl, download: filename }, className: "hidden" });
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
      busy = false;
      closeModal(true);
      showToast(`已下载 ${filename}`, "success");
    } catch (err) {
      busy = false;
      renderContent();
      showToast(`导出失败：${err.message}`, "error");
    }
  };

  const runBundleImport = async () => {
    if (!inspectedBundle || busy) return;
    busy = true;
    renderContent();
    try {
      const res = await apiMutate("POST", "/api/bundle/import", {
        bundleId: inspectedBundle.bundleId,
        conflictStrategy,
      });
      inspectedBundle = null;
      state.packCache.clear();
      await refreshOverview();
      busy = false;
      closeModal(true);
      const skipNote = res.skippedPacks.length > 0 ? `，跳过 ${res.skippedPacks.length} 个` : "";
      showToast(`已导入 ${res.importedPacks.length} 个知识包（${res.filesImported} 个文件）${skipNote}`, "success");
      if (res.importedPacks.length === 1) await openPackView(res.importedPacks[0]);
      else if (state.activeView === "pack" && state.activePackId) await openPackView(state.activePackId);
      else renderAll();
    } catch (err) {
      busy = false;
      renderContent();
      showToast(`导入失败：${err.message}`, "error");
    }
  };

  const renderContent = () => {
    clearNode(container);
    const tabs = el("div", { className: "segmented modal-tabs" });
    for (const [key, label] of [["export", "导出备份"], ["import", "导入知识包"]]) {
      tabs.appendChild(btn(label, () => {
        if (busy || activeTab === key) return;
        activeTab = key;
        renderContent();
      }, `seg-btn ${activeTab === key ? "active" : ""}`));
    }
    container.appendChild(tabs);

    if (activeTab === "export") {
      const scopeEntries = [
        ["all", "全部资料库"],
        ...allPackEntries().map((item) => [item.packId, `${KIND_LABELS[item.kind]} · ${item.cfg.name} (${item.slug})`]),
      ];
      if (!scopeEntries.some(([v]) => v === exportScope)) exportScope = "all";

      const scopeSelect = makeSelect(scopeEntries, exportScope, (val) => {
        exportScope = val;
        renderContent();
      });
      container.appendChild(field("导出范围", scopeSelect));

      const isProject = exportScope.startsWith("project:");
      if (isProject) {
        const checkbox = el("input", {
          type: "checkbox",
          checked: includeShared,
          on: { change: () => { includeShared = checkbox.checked; renderContent(); } },
        });
        container.appendChild(el("label", { className: "checkbox-row" }, checkbox, "同时包含挂载的公共库"));
      }

      const helperText =
        exportScope === "all"
          ? "打包所有公共库、私有项目与关联本地文件为便携 .zip 备份。"
          : isProject && includeShared
            ? "导出该项目及其挂载的公共芯片/外设/开发板包（自动剔除本机工作区路径）。"
            : isProject
              ? "仅导出该私有项目自身的资料、本地绑定文件与笔记。"
              : "导出该公共知识包用于跨项目或跨设备分享。";
      container.appendChild(el("p", { className: "helper-note", text: helperText }));

      const downloadBtn = el("button", {
        className: "btn primary",
        type: "button",
        text: busy ? "打包中..." : "下载 .zip",
        disabled: busy,
        on: { click: () => void triggerExportDownload() },
      });
      const closeBtn = el("button", { className: "btn ghost", type: "button", text: "关闭", disabled: busy, on: { click: () => closeModal() } });
      setFooter([closeBtn, downloadBtn]);
      return;
    }

    if (!inspectedBundle) {
      const fileInput = el("input", {
        type: "file",
        className: "hidden",
        attrs: { accept: ".zip,application/zip" },
        on: {
          change: () => {
            const file = fileInput.files?.[0];
            fileInput.value = "";
            if (file) void inspectBundleFile(file);
          },
        },
      });
      const dz = el(
        "div",
        {
          className: "dropzone compact",
          on: {
            dragover: (e) => { e.preventDefault(); dz.classList.add("dragover"); },
            dragleave: () => dz.classList.remove("dragover"),
            drop: (e) => {
              e.preventDefault();
              dz.classList.remove("dragover");
              const file = e.dataTransfer?.files?.[0];
              if (file) void inspectBundleFile(file);
            },
          },
        },
        fileInput,
        el("div", { className: "dropzone-icon" }, svgIcon("package", 22)),
        el("div", { className: "dropzone-title", text: busy ? "正在校验知识包..." : "选择或拖入 .zip 知识包" }),
        el("div", { className: "dropzone-hint", text: "支持整库备份、公共库分享包或含挂载公共库的项目包" }),
        el("div", { className: "dropzone-actions" }, el("button", {
          className: "btn",
          type: "button",
          text: "选择 .zip 文件",
          disabled: busy,
          on: { click: () => fileInput.click() },
        })),
      );
      container.appendChild(dz);
      const closeBtn = el("button", { className: "btn ghost", type: "button", text: "关闭", disabled: busy, on: { click: () => closeModal() } });
      setFooter([closeBtn]);
      return;
    }

    const summaryBar = el(
      "div",
      { className: "bundle-summary" },
      el("span", { text: `共 ${inspectedBundle.packs.length} 个知识包 · ${inspectedBundle.totalFiles} 个文件 · ${formatBytes(inspectedBundle.totalBytes)}` }),
      btn("重新选择", () => {
        if (busy) return;
        discardStagedBundle(inspectedBundle.bundleId);
        inspectedBundle = null;
        renderContent();
      }, "btn ghost sm"),
    );
    container.appendChild(summaryBar);

    if (inspectedBundle.warnings?.length > 0) {
      container.appendChild(el("ul", { className: "warn-list" }, inspectedBundle.warnings.map((w) => el("li", { text: w }))));
    }

    if (inspectedBundle.packs.length === 0) {
      container.appendChild(el("div", { className: "empty-state", text: "该知识包中不包含任何知识库条目。" }));
    } else {
      const packList = el("div", { className: "bundle-pack-list" });
      for (const pack of inspectedBundle.packs) {
        packList.appendChild(
          el(
            "div",
            { className: "bundle-pack-row" },
            el(
              "div",
              { className: "bundle-pack-info" },
              el(
                "div",
                { className: "bundle-pack-title" },
                pack.name,
                el("span", { className: "bundle-pack-kind", text: KIND_LABELS[pack.kind] || pack.kind }),
              ),
              el("div", { className: "bundle-pack-sub mono", text: `${pack.packId} · ${pack.fileCount} 文件 · ${formatBytes(pack.totalBytes)}` }),
            ),
            el("span", {
              className: `badge ${pack.conflict ? "conflict" : "new"}`,
              text: pack.conflict ? "已存在" : "新增",
            }),
          ),
        );
      }
      container.appendChild(packList);

      const strategySeg = el("div", { className: "segmented" });
      for (const [val, label] of [["merge", "合并"], ["skip", "跳过已有"], ["overwrite", "覆盖"]]) {
        strategySeg.appendChild(
          btn(label, () => {
            if (busy || conflictStrategy === val) return;
            conflictStrategy = val;
            renderContent();
          }, `seg-btn ${conflictStrategy === val ? "active" : ""}`),
        );
      }
      container.appendChild(field("冲突处理", strategySeg));
    }

    const importBtn = el("button", {
      className: "btn primary",
      type: "button",
      text: busy ? "导入中..." : "开始导入",
      disabled: busy || inspectedBundle.packs.length === 0,
      on: { click: () => void runBundleImport() },
    });
    const cancelBtn = el("button", { className: "btn ghost", type: "button", text: "取消", disabled: busy, on: { click: () => closeModal() } });
    setFooter([cancelBtn, importBtn]);
  };

  showModal("导出 / 导入资料库", container, [], {
    canClose: () => !busy,
    onClose: () => {
      if (inspectedBundle?.bundleId) {
        discardStagedBundle(inspectedBundle.bundleId);
        inspectedBundle = null;
      }
    },
  });
  renderContent();
}

function wireStaticListeners() {
  document.getElementById("btn-toggle-sidebar").addEventListener("click", () => {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    document.getElementById("sidebar").classList.toggle("collapsed", state.sidebarCollapsed);
  });
  document.getElementById("btn-theme").addEventListener("click", () => applyTheme(state.theme === "dark" ? "light" : "dark"));
  document.getElementById("btn-check-update").addEventListener("click", () => openUpdateModal());
  document.getElementById("btn-open-mcp").addEventListener("click", () => openMcpConfigModal());
  document.getElementById("nav-ingest").addEventListener("click", () => { state.activeView = "ingest"; state.activePackId = null; renderAll(); });
  document.getElementById("btn-new-project").addEventListener("click", () => openCreatePackModal("project"));
  document.getElementById("btn-new-shared").addEventListener("click", () => openCreatePackModal("shared"));
  document.getElementById("btn-transfer").addEventListener("click", () => openTransferModal("export"));

  document.getElementById("btn-reindex-all").addEventListener("click", async () => {
    const reindexBtn = document.getElementById("btn-reindex-all");
    reindexBtn.disabled = true;
    reindexBtn.classList.add("spin");
    try {
      const res = await apiMutate("POST", "/api/index", {});
      state.packCache.clear();
      await refreshOverview();
      if (state.activeView === "pack" && state.activePackId) await openPackView(state.activePackId);
      else renderAll();
      showToast(`索引完成：更新 ${res.totalIndexedAssets} 项`, "success");
    } catch (err) {
      showToast(`索引失败：${err.message}`, "error");
    } finally {
      reindexBtn.disabled = false;
      reindexBtn.classList.remove("spin");
    }
  });

  document.getElementById("modal-close").addEventListener("click", closeModal);
  document.getElementById("modal-root").addEventListener("click", (e) => { if (e.target.id === "modal-root") closeModal(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });
}

async function boot() {
  let savedTheme = "light";
  try { savedTheme = localStorage.getItem(THEME_KEY) || "light"; } catch {}
  initStaticIcons();
  applyTheme(savedTheme);
  wireStaticListeners();
  try {
    await refreshOverview();
    renderAll();
    setTimeout(() => { void checkForUpdatesSilent(false); }, 1200);
  } catch (err) {
    showToast(`初始化失败：${err.message}`, "error");
  }
}

void boot();
