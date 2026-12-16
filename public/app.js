import {
  THEME_KEY,
  apiMutate,
  applyTheme,
  btn,
  clearNode,
  closeModal,
  copyText,
  el,
  findPackEntry,
  refreshOverview,
  registerUiHandlers,
  showToast,
  state,
  svgIcon,
} from "./ui.js";
import {
  cancelScheduledSearchRender,
  disconnectFileListObserver,
  openPackView,
  reloadPack,
  renderPackView,
} from "./pack-view.js";
import {
  checkForUpdatesSilent,
  openCreatePackModal,
  openMcpConfigModal,
  openPackSettingsModal,
  openTransferModal,
  openUpdateModal,
  renderUpdateBanner,
  renderUpdateButton,
} from "./modals.js";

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
  crumb.appendChild(el("span", {
    text: "Embedded Vault MCP",
    attrs: { style: "cursor:pointer" },
    on: { click: () => { state.activeView = "ingest"; state.activePackId = null; renderAll(); } },
  }));
  const entry = state.activeView === "pack" && state.activePackId ? findPackEntry(state.activePackId) : null;
  crumb.append("/", el("span", { className: "breadcrumb-strong", text: entry ? entry.cfg.name : "AI 整理 & 总览" }));
  renderUpdateButton();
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

  return view;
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
  registerUiHandlers({
    renderAll,
    renderChrome: () => {
      renderTitlebar();
      renderSidebar();
    },
    openPackView,
    reloadPack,
    openCreatePackModal,
    openPackSettingsModal,
  });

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
