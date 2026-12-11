const CATEGORY_LABELS = {
  sdk: "SDK 源码/头文件",
  svd: "SVD 寄存器",
  example: "例程",
  note: "板级/文档笔记",
  pdf: "PDF 手册",
  ignore: "忽略",
};

const PDF_SUBTYPE_LABELS = {
  datasheet: "Datasheet (数据手册)",
  reference_manual: "Reference Manual (参考手册)",
  schematic: "Schematic / Pinout (原理图/引脚)",
  errata: "Silicon Errata (勘误表)",
  app_note: "App Note (应用笔记)",
  general: "General PDF (通用文档)",
};

const KIND_LABELS = {
  chip: "公共芯片",
  component: "公共器件",
  project: "私有项目",
};

const MCP_TOOL_SPECS = [
  {
    name: "get_platform_overview",
    label: "get_platform_overview · 平台总览 (L0)",
    desc: "查看当前作用域、已挂载包、外设列表、笔记标题与 PDF 绝对路径目录。",
    fields: [
      { key: "pdfQuery", label: "pdfQuery (可选 PDF 过滤关键词)", type: "text", placeholder: "如 datasheet / errata" },
    ],
  },
  {
    name: "lookup_symbol",
    label: "lookup_symbol · 符号检索 (L1)",
    desc: "精确与 FTS5 检索 C/C++ 函数、结构体、枚举、宏定义及行号定位。",
    fields: [
      { key: "query", label: "query (必填符号名或关键词)", type: "text", placeholder: "如 HAL_SPI_Init", required: true },
      { key: "kind", label: "kind (符号类型)", type: "select", options: ["", "function", "struct", "enum", "typedef", "macro"] },
      { key: "peripheral", label: "peripheral (外设过滤)", type: "text", placeholder: "如 SPI / USART / GPIO" },
      { key: "limit", label: "limit (1-10)", type: "number", placeholder: "5", min: 1, max: 10 },
    ],
  },
  {
    name: "lookup_register",
    label: "lookup_register · 寄存器与位域 (L1)",
    desc: "查询 CMSIS-SVD 外设列表、寄存器偏移表或精确位域定义。",
    fields: [
      { key: "peripheral", label: "peripheral (外设名)", type: "text", placeholder: "如 SPI1" },
      { key: "register", label: "register (精确寄存器名)", type: "text", placeholder: "如 CR1" },
      { key: "query", label: "query (FTS5 位域/描述搜索)", type: "text", placeholder: "如 baud rate" },
      { key: "limit", label: "limit (1-100)", type: "number", placeholder: "20", min: 1, max: 100 },
    ],
  },
  {
    name: "search_examples",
    label: "search_examples · 例程卡片 (L2)",
    desc: "只返回例程摘要卡与 keyFiles 引用，不直接倾倒整份源码。",
    fields: [
      { key: "query", label: "query (关键词)", type: "text", placeholder: "如 SPI_DMA" },
      { key: "peripheral", label: "peripheral (外设)", type: "text", placeholder: "如 SPI" },
      { key: "limit", label: "limit (1-10)", type: "number", placeholder: "5", min: 1, max: 10 },
    ],
  },
  {
    name: "read_source",
    label: "read_source · 源码/笔记切片 (L3)",
    desc: "按行号或符号精确读取文件片段，默认自动剥离冗长版权头。",
    fields: [
      { key: "ref", label: "ref (必填 <packId>:<relPath>)", type: "text", placeholder: "chip:stm32f407:sdk/stm32f4xx_hal_spi.h", required: true },
      { key: "symbol", label: "symbol (可选跳转符号)", type: "text", placeholder: "如 HAL_SPI_TransmitReceive_DMA" },
      { key: "startLine", label: "startLine", type: "number", placeholder: "1", min: 1 },
      { key: "endLine", label: "endLine", type: "number", placeholder: "", min: 1 },
      { key: "maxLines", label: "maxLines (1-150)", type: "number", placeholder: "120", min: 1, max: 150 },
      { key: "stripLicense", label: "stripLicense (自动剥离版权头)", type: "checkbox", defaultValue: true },
    ],
  },
  {
    name: "search_code",
    label: "search_code · 代码正则搜索",
    desc: "在 SDK 与例程文件中检索匹配行并附带上下各 1 行上下文。",
    fields: [
      { key: "pattern", label: "pattern (必填正则或字面量)", type: "text", placeholder: "如 HAL_SPI_\\w+_DMA", required: true },
      { key: "scope", label: "scope", type: "select", options: ["all", "sdk", "example"] },
      { key: "peripheral", label: "peripheral (外设)", type: "text", placeholder: "如 SPI" },
      { key: "limit", label: "limit (1-30)", type: "number", placeholder: "15", min: 1, max: 30 },
    ],
  },
  {
    name: "get_board_notes",
    label: "get_board_notes · 板级与勘误笔记",
    desc: "私有项目笔记优先排序；不填 topic 时返回目录 TOC。",
    fields: [
      { key: "topic", label: "topic (可选主题关键词)", type: "text", placeholder: "如 SPI Clock Glitch" },
      { key: "limit", label: "limit (1-20)", type: "number", placeholder: "8", min: 1, max: 20 },
    ],
  },
];

const state = {
  overview: null,
  activeView: "ingest",
  activePackId: null,
  packAssets: [],
  packExamples: [],
  assetCategoryFilter: "all",
  assetSearch: "",
  stagedBatch: null,
  stagedOverrides: {},
  stagedTargetPackId: "",
  debuggerTool: "get_platform_overview",
  debuggerScopeMode: "all",
  debuggerScopeValue: "",
  debuggerParams: {},
  debuggerResult: null,
  configScope: "all",
  configScopeLoaded: null,
  configData: null,
};

function el(tag, opts = {}, ...children) {
  const node = document.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.id) node.id = opts.id;
  if (opts.type) node.type = opts.type;
  if (opts.value !== undefined) node.value = opts.value;
  if (opts.placeholder) node.placeholder = opts.placeholder;
  if (opts.title) node.title = opts.title;
  if (opts.checked !== undefined) node.checked = Boolean(opts.checked);
  if (opts.disabled) node.disabled = true;
  if (opts.min !== undefined) node.min = String(opts.min);
  if (opts.max !== undefined) node.max = String(opts.max);
  if (opts.multiple) node.multiple = true;
  if (opts.rows !== undefined) node.rows = opts.rows;
  if (opts.text !== undefined) node.textContent = String(opts.text);
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  if (opts.on) {
    for (const [evt, fn] of Object.entries(opts.on)) {
      node.addEventListener(evt, fn);
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes ?? 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function showToast(message, variant = "info") {
  const container = document.getElementById("toast-container");
  const toast = el("div", {
    className: `toast ${variant === "error" ? "error" : variant === "success" ? "success" : ""}`,
    text: message,
  });
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4200);
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

function allPackEntries() {
  const manifest = state.overview?.manifest;
  if (!manifest) return [];
  const list = [];
  for (const [slug, cfg] of Object.entries(manifest.chips)) {
    list.push({ packId: `chip:${slug}`, kind: "chip", slug, cfg });
  }
  for (const [slug, cfg] of Object.entries(manifest.components)) {
    list.push({ packId: `component:${slug}`, kind: "component", slug, cfg });
  }
  for (const [slug, cfg] of Object.entries(manifest.projects)) {
    list.push({ packId: `project:${slug}`, kind: "project", slug, cfg });
  }
  return list;
}

function findPackEntry(packId) {
  return allPackEntries().find((item) => item.packId === packId) || null;
}

function parsePackIdClient(packId) {
  const idx = packId.indexOf(":");
  return {
    kind: packId.slice(0, idx),
    slug: packId.slice(idx + 1),
  };
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制${label}`, "success");
  } catch {
    showToast("剪贴板权限受限，请手动选择复制", "error");
  }
}

async function refreshOverview() {
  state.overview = await apiJson("/api/overview");
  renderTopbar();
  renderSidebar();
}

async function openPackView(packId) {
  const entry = findPackEntry(packId);
  if (!entry) {
    state.activeView = "ingest";
    state.activePackId = null;
    renderAll();
    return;
  }
  state.activeView = "pack";
  state.activePackId = packId;
  state.assetCategoryFilter = "all";
  state.assetSearch = "";
  const data = await apiJson(`/api/packs/${encodeURIComponent(packId)}/assets`);
  state.packAssets = data.assets || [];
  state.packExamples = data.examples || [];
  renderAll();
}

function renderTopbar() {
  if (!state.overview) return;
  const { vaultDir, manifest, stats, pdfCount, dbSizeBytes, schemaTokenEstimate } = state.overview;
  document.getElementById("vault-path-badge").textContent = vaultDir;
  document.getElementById("vault-path-badge").title = `Vault 根目录: ${vaultDir}`;
  document.getElementById("db-size-badge").textContent = `DB ${formatBytes(dbSizeBytes)}`;
  document.getElementById("schema-token-badge").textContent = `Schema ~${schemaTokenEstimate} tok`;

  const sharedCount =
    Object.keys(manifest.chips).length + Object.keys(manifest.components).length;
  const projectCount = Object.keys(manifest.projects).length;

  const counters = [
    ["公共包", sharedCount],
    ["私有项目", projectCount],
    ["符号", stats.symbols],
    ["寄存器", stats.registers],
    ["例程", stats.examples],
    ["笔记", stats.noteSections],
    ["PDF", pdfCount ?? 0],
  ];

  const statsEl = document.getElementById("top-stats");
  clearNode(statsEl);
  for (const [label, val] of counters) {
    statsEl.appendChild(
      el("div", { className: "stat-chip" }, el("strong", { text: val }), el("span", { text: label })),
    );
  }
}

function renderSidebar() {
  if (!state.overview) return;
  const { manifest, stats } = state.overview;

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", state.activeView === btn.dataset.nav);
  });

  const renderBucket = (containerId, kind, entriesMap) => {
    const container = document.getElementById(containerId);
    clearNode(container);
    const entries = Object.values(entriesMap).sort((a, b) => a.slug.localeCompare(b.slug));
    if (entries.length === 0) {
      container.appendChild(el("div", { className: "pack-empty", text: "暂无" }));
      return;
    }
    for (const entry of entries) {
      const packId = `${kind}:${entry.slug}`;
      const packStats = stats.packs?.[packId];
      const active = state.activeView === "pack" && state.activePackId === packId;
      let badgeEl = null;
      if (kind === "project") {
        const mounted = (entry.uses?.chips?.length || 0) + (entry.uses?.components?.length || 0);
        badgeEl = el("span", { className: "badge badge-project", text: `${mounted} 挂载` });
      } else {
        const count = packStats?.assets ?? 0;
        badgeEl = el("span", {
          className: `badge ${kind === "chip" ? "badge-chip" : "badge-component"}`,
          text: `${count}`,
        });
      }
      const btn = el(
        "button",
        {
          className: `pack-item ${active ? "active" : ""}`,
          type: "button",
          on: { click: () => void openPackView(packId) },
        },
        el(
          "div",
          { className: "pack-item-main" },
          el("span", { className: "pack-item-name", text: entry.name }),
          el("span", { className: "pack-item-slug", text: entry.slug }),
        ),
        badgeEl,
      );
      container.appendChild(btn);
    }
  };

  renderBucket("sidebar-chips", "chip", manifest.chips);
  renderBucket("sidebar-components", "component", manifest.components);
  renderBucket("sidebar-projects", "project", manifest.projects);
}

function renderAll() {
  renderTopbar();
  renderSidebar();
  const main = document.getElementById("main-view");
  clearNode(main);

  if (state.activeView === "ingest") {
    main.appendChild(renderIngestView());
  } else if (state.activeView === "pack") {
    main.appendChild(renderPackView());
  } else if (state.activeView === "debugger") {
    main.appendChild(renderDebuggerView());
  } else if (state.activeView === "config") {
    main.appendChild(renderConfigView());
  }
}

async function collectDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer.items || []);
  const hasEntries = items.some((item) => typeof item.webkitGetAsEntry === "function");
  if (!hasEntries) {
    return Array.from(dataTransfer.files || []).map((file) => ({
      file,
      relPath: file.webkitRelativePath || file.name,
    }));
  }

  const out = [];
  const walkEntry = async (entry, prefix) => {
    if (!entry) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push({ file, relPath });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const readBatch = () =>
        new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      let entries = await readBatch();
      while (entries.length > 0) {
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        for (const child of entries) {
          await walkEntry(child, nextPrefix);
        }
        entries = await readBatch();
      }
    }
  };

  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    if (entry) {
      await walkEntry(entry, "");
    }
  }
  return out;
}

async function uploadStagedFiles(fileEntries) {
  if (fileEntries.length === 0) {
    showToast("未检测到有效文件", "error");
    return;
  }
  const form = new FormData();
  for (const { file, relPath } of fileEntries) {
    form.append("files", file, relPath || file.name);
  }
  try {
    const batch = await apiJson("/api/ingest/stage-upload", {
      method: "POST",
      body: form,
    });
    setStagedBatch(batch);
    showToast(
      `已解析 ${batch.items.length} 个有效文件（忽略 ${batch.ignoredItems.length} 个构建/杂项）`,
      "success",
    );
  } catch (err) {
    showToast(`上传解析失败：${err.message}`, "error");
  }
}

function setStagedBatch(batch) {
  state.stagedBatch = batch;
  state.stagedOverrides = {};
  const entries = allPackEntries();
  if (!state.stagedTargetPackId || !findPackEntry(state.stagedTargetPackId)) {
    state.stagedTargetPackId = entries[0]?.packId || "";
  }
  renderAll();
}

function buildPackSelectOptions(selectEl, selectedPackId) {
  clearNode(selectEl);
  const groups = [
    { label: "公共芯片 (Chips)", kind: "chip" },
    { label: "公共器件 (Components)", kind: "component" },
    { label: "私有项目 (Projects)", kind: "project" },
  ];
  const entries = allPackEntries();
  for (const grp of groups) {
    const subset = entries.filter((e) => e.kind === grp.kind);
    if (subset.length === 0) continue;
    const og = document.createElement("optgroup");
    og.label = grp.label;
    for (const item of subset) {
      const opt = el("option", { value: item.packId, text: `${item.cfg.name} (${item.packId})` });
      if (item.packId === selectedPackId) opt.selected = true;
      og.appendChild(opt);
    }
    selectEl.appendChild(og);
  }
  if (entries.length === 0) {
    selectEl.appendChild(el("option", { value: "", text: "请先创建芯片/器件/项目包" }));
  }
}

function renderIngestView() {
  const container = el("div", { className: "view-container" });

  container.appendChild(
    el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "card-header" },
        el(
          "div",
          {},
          el("h1", { className: "card-title", text: "导入与规则自动分类工作台" }),
          el("p", {
            className: "card-desc",
            text: "支持直接拖入单文件、目录或 .zip / .tar.gz / .tgz 压缩包。本地自动解压并按规则分类，确认后再写入目标库并建立增量 SQLite 索引。",
          }),
        ),
      ),
      el(
        "div",
        { className: "scope-explainer" },
        el(
          "div",
          { className: "scope-box" },
          el(
            "div",
            { className: "scope-box-title" },
            el("span", { className: "badge badge-chip", text: "公共资料库" }),
            el("span", { text: "芯片 SDK / SVD / 公共外设器件" }),
          ),
          el("p", {
            text: "存放跨项目复用的 HAL 库、CMSIS-SVD、原厂例程与通用传感器驱动，不绑定单一硬件板卡。",
          }),
        ),
        el(
          "div",
          { className: "scope-box" },
          el(
            "div",
            { className: "scope-box-title" },
            el("span", { className: "badge badge-project", text: "私有项目库" }),
            el("span", { text: "板级引脚 / 原理图 / 私有固件" }),
          ),
          el("p", {
            text: "仅在当前项目作用域可见并按需挂载公共包，确保多项目并行开发零串台、Token 预算不膨胀。",
          }),
        ),
      ),
    ),
  );

  const fileInput = el("input", {
    type: "file",
    multiple: true,
    className: "hidden",
    on: {
      change: () => {
        const files = Array.from(fileInput.files || []).map((f) => ({
          file: f,
          relPath: f.webkitRelativePath || f.name,
        }));
        fileInput.value = "";
        void uploadStagedFiles(files);
      },
    },
  });

  const dirInput = el("input", {
    type: "file",
    multiple: true,
    className: "hidden",
    attrs: { webkitdirectory: "", directory: "" },
    on: {
      change: () => {
        const files = Array.from(dirInput.files || []).map((f) => ({
          file: f,
          relPath: f.webkitRelativePath || f.name,
        }));
        dirInput.value = "";
        void uploadStagedFiles(files);
      },
    },
  });

  const dropzone = el(
    "div",
    {
      className: "dropzone",
      on: {
        dragover: (e) => {
          e.preventDefault();
          dropzone.classList.add("dragover");
        },
        dragleave: () => dropzone.classList.remove("dragover"),
        drop: async (e) => {
          e.preventDefault();
          dropzone.classList.remove("dragover");
          const files = await collectDroppedFiles(e.dataTransfer);
          await uploadStagedFiles(files);
        },
      },
    },
    fileInput,
    dirInput,
    el("div", { className: "dropzone-title", text: "拖拽文件、文件夹或压缩包到此处" }),
    el("div", {
      className: "dropzone-hint",
      text: "支持 .zip / .tar.gz / .tgz / .tar 自动解包（自动跳过 __MACOSX、.git、.o/.elf 构建产物）",
    }),
    el(
      "div",
      { className: "dropzone-actions" },
      el("button", {
        className: "btn btn-primary",
        type: "button",
        text: "选择文件 / 压缩包",
        on: { click: () => fileInput.click() },
      }),
      el("button", {
        className: "btn btn-secondary",
        type: "button",
        text: "选择文件夹",
        on: { click: () => dirInput.click() },
      }),
    ),
  );

  const localPathInput = el("input", {
    className: "input mono",
    type: "text",
    placeholder: "/Users/.../STM32Cube_FW_F4 或 /path/to/bundle.zip",
  });

  const localPathCard = el(
    "div",
    {},
    el("div", { className: "form-label", text: "或直接扫描本机磁盘目录 / 本地压缩包" }),
    el(
      "div",
      { className: "form-group", attrs: { style: "margin-top:6px" } },
      localPathInput,
    ),
    el("button", {
      className: "btn btn-secondary",
      type: "button",
      text: "扫描本地路径并预览分类",
      on: {
        click: async () => {
          const localPath = localPathInput.value.trim();
          if (!localPath) {
            showToast("请输入本地目录或压缩包路径", "error");
            return;
          }
          try {
            const batch = await apiJson("/api/ingest/stage-path", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ localPath }),
            });
            setStagedBatch(batch);
            showToast(`已扫描本地路径：${batch.items.length} 个有效文件`, "success");
          } catch (err) {
            showToast(`扫描失败：${err.message}`, "error");
          }
        },
      },
    }),
  );

  container.appendChild(
    el(
      "div",
      { className: "card" },
      el("div", { className: "ingest-grid" }, dropzone, localPathCard),
    ),
  );

  if (state.stagedBatch) {
    container.appendChild(renderStagedReviewCard(state.stagedBatch));
  }

  return container;
}

function getEffectiveOverride(item) {
  return state.stagedOverrides[item.id] || {
    category: item.category,
    pdfSubtype: item.pdfSubtype || "general",
  };
}

function updateItemOverride(item, patch) {
  const current = getEffectiveOverride(item);
  state.stagedOverrides[item.id] = { ...current, ...patch };
  renderAll();
}

function renderStagedTableRow(item) {
  const effective = getEffectiveOverride(item);
  const catSelect = el(
    "select",
    {
      className: "select select-compact",
      on: {
        change: () =>
          updateItemOverride(item, {
            category: catSelect.value,
            pdfSubtype: catSelect.value === "pdf" ? effective.pdfSubtype || "general" : undefined,
          }),
      },
    },
    ...Object.entries(CATEGORY_LABELS).map(([val, label]) => {
      const opt = el("option", { value: val, text: label });
      if (effective.category === val) opt.selected = true;
      return opt;
    }),
  );

  let subtypeSelect = null;
  if (effective.category === "pdf") {
    subtypeSelect = el(
      "select",
      {
        className: "select select-compact",
        on: {
          change: () => updateItemOverride(item, { pdfSubtype: subtypeSelect.value }),
        },
      },
      ...Object.entries(PDF_SUBTYPE_LABELS).map(([val, label]) => {
        const opt = el("option", { value: val, text: label });
        if ((effective.pdfSubtype || "general") === val) opt.selected = true;
        return opt;
      }),
    );
  }

  const confBadgeClass =
    item.confidence === "high"
      ? "badge-ok"
      : item.confidence === "medium"
        ? "badge-warn"
        : "badge-neutral";

  return el(
    "tr",
    {},
    el(
      "td",
      {},
      el("div", { className: "mono", text: item.relPath }),
      el("div", { className: "sub-text", text: `来源: ${item.sourceName}` }),
    ),
    el(
      "td",
      {},
      el("div", { className: "row-actions" }, catSelect, subtypeSelect),
    ),
    el(
      "td",
      {},
      item.peripheral
        ? el("span", { className: "badge badge-chip mono", text: item.peripheral })
        : el("span", { className: "sub-text", text: "-" }),
    ),
    el(
      "td",
      {},
      el("span", { className: `badge ${confBadgeClass}`, text: item.confidence }),
      " ",
      el("span", { className: "sub-text", text: item.reason }),
    ),
    el("td", { className: "mono", text: formatBytes(item.sizeBytes) }),
  );
}

function renderStagedReviewCard(batch) {
  const card = el("div", { className: "card" });

  const totalBytes = [...batch.items, ...batch.ignoredItems].reduce(
    (sum, item) => sum + item.sizeBytes,
    0,
  );

  card.appendChild(
    el(
      "div",
      { className: "card-header" },
      el(
        "div",
        {},
        el("h2", { className: "card-title", text: "自动分类预览与人工校正" }),
        el("p", {
          className: "card-desc",
          text: "确认或调整每条资源的分类与 PDF 子类型后，选择目标库提交导入。",
        }),
      ),
      el(
        "div",
        { className: "telemetry-bar" },
        el("span", { className: "badge badge-ok", text: `待导入 ${batch.items.length} 项` }),
        el("span", { className: "badge badge-neutral", text: `忽略 ${batch.ignoredItems.length} 项` }),
        el("span", { className: "badge badge-chip", text: `压缩包解压 ${batch.archiveCount} 个` }),
        el("span", { className: "badge badge-neutral mono", text: formatBytes(totalBytes) }),
      ),
    ),
  );

  if (batch.warnings.length > 0) {
    card.appendChild(
      el(
        "div",
        { className: "alert alert-warn" },
        el("strong", { text: "解包提示与告警：" }),
        el(
          "ul",
          {},
          batch.warnings.map((w) => el("li", { text: w })),
        ),
      ),
    );
  }

  if (batch.items.length > 0) {
    card.appendChild(
      el(
        "div",
        { className: "table-wrap" },
        el(
          "table",
          {},
          el(
            "thead",
            {},
            el(
              "tr",
              {},
              el("th", { text: "文件路径" }),
              el("th", { text: "目标分类" }),
              el("th", { text: "外设" }),
              el("th", { text: "分类依据" }),
              el("th", { text: "大小" }),
            ),
          ),
          el(
            "tbody",
            {},
            batch.items.map((item) => renderStagedTableRow(item)),
          ),
        ),
      ),
    );
  } else {
    card.appendChild(
      el("div", {
        className: "alert alert-info",
        text: "当前没有默认纳入的有效文件，请在下方“已忽略文件”中手动调整或补充文件。",
      }),
    );
  }

  if (batch.ignoredItems.length > 0) {
    const details = el(
      "details",
      { className: "details-box" },
      el("summary", {
        text: `已默认忽略 ${batch.ignoredItems.length} 个构建产物 / 杂项（展开可手动改回纳入）`,
      }),
      el(
        "div",
        { className: "table-wrap", attrs: { style: "margin-top:8px" } },
        el(
          "table",
          {},
          el(
            "thead",
            {},
            el(
              "tr",
              {},
              el("th", { text: "文件路径" }),
              el("th", { text: "分类调整" }),
              el("th", { text: "外设" }),
              el("th", { text: "忽略原因" }),
              el("th", { text: "大小" }),
            ),
          ),
          el(
            "tbody",
            {},
            batch.ignoredItems.map((item) => renderStagedTableRow(item)),
          ),
        ),
      ),
    );
    card.appendChild(details);
  }

  const targetSelect = el("select", {
    className: "select",
    on: {
      change: () => {
        state.stagedTargetPackId = targetSelect.value;
      },
    },
  });
  buildPackSelectOptions(targetSelect, state.stagedTargetPackId);
  if (targetSelect.value && !state.stagedTargetPackId) {
    state.stagedTargetPackId = targetSelect.value;
  }

  const commitBtn = el("button", {
    className: "btn btn-primary",
    type: "button",
    text: "确认导入并建立索引",
    disabled: !state.stagedTargetPackId,
    on: {
      click: async () => {
        const packId = targetSelect.value;
        if (!packId) {
          showToast("请先选择或创建一个目标包", "error");
          return;
        }
        const { kind, slug } = parsePackIdClient(packId);
        const overrides = {};
        for (const item of [...batch.items, ...batch.ignoredItems]) {
          const eff = state.stagedOverrides[item.id];
          if (eff) {
            overrides[item.id] = {
              category: eff.category,
              ...(eff.category === "pdf" && eff.pdfSubtype ? { pdfSubtype: eff.pdfSubtype } : {}),
            };
          }
        }
        commitBtn.disabled = true;
        commitBtn.textContent = "导入与索引中...";
        try {
          const res = await apiJson(
            `/api/ingest/batches/${encodeURIComponent(batch.batchId)}/commit`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                packKind: kind,
                packSlug: slug,
                ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
              }),
            },
          );
          state.stagedBatch = null;
          state.stagedOverrides = {};
          await refreshOverview();
          showToast(
            `已导入 ${res.importedCount} 个文件到 ${res.packId}（索引 ${res.indexResult.symbolsIndexed} 符号 / ${res.indexResult.registersIndexed} 寄存器）`,
            "success",
          );
          await openPackView(res.packId);
        } catch (err) {
          commitBtn.disabled = false;
          commitBtn.textContent = "确认导入并建立索引";
          showToast(`导入失败：${err.message}`, "error");
        }
      },
    },
  });

  const discardBtn = el("button", {
    className: "btn btn-secondary",
    type: "button",
    text: "放弃暂存",
    on: {
      click: async () => {
        try {
          await apiJson(`/api/ingest/batches/${encodeURIComponent(batch.batchId)}`, {
            method: "DELETE",
          });
          state.stagedBatch = null;
          state.stagedOverrides = {};
          renderAll();
          showToast("已清空暂存批次", "info");
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), "error");
        }
      },
    },
  });

  card.appendChild(
    el(
      "div",
      { className: "commit-bar" },
      el(
        "div",
        { className: "form-row", attrs: { style: "flex:1" } },
        el(
          "div",
          { className: "form-group" },
          el("label", { className: "form-label", text: "导入目标包" }),
          targetSelect,
        ),
        el("button", {
          className: "btn btn-secondary",
          type: "button",
          text: "+ 新建目标包",
          on: {
            click: () =>
              openCreatePackModal("chip", (createdPackId) => {
                state.stagedTargetPackId = createdPackId;
                renderAll();
              }),
          },
        }),
      ),
      el("div", { className: "row-actions" }, discardBtn, commitBtn),
    ),
  );

  return card;
}

function renderPackView() {
  const entry = findPackEntry(state.activePackId);
  if (!entry) {
    return el("div", { className: "card", text: "未找到选中的知识包。" });
  }
  const { packId, kind, slug, cfg } = entry;
  const container = el("div", { className: "view-container" });

  const kindBadgeClass =
    kind === "chip" ? "badge-chip" : kind === "component" ? "badge-component" : "badge-project";

  container.appendChild(
    el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "card-header" },
        el(
          "div",
          {},
          el(
            "div",
            { className: "row-actions", attrs: { style: "align-items:center;margin-bottom:6px" } },
            el("span", { className: `badge ${kindBadgeClass}`, text: KIND_LABELS[kind] }),
            el("span", { className: "badge badge-neutral mono", text: packId }),
          ),
          el("h1", { className: "card-title", text: cfg.name }),
          el("p", {
            className: "card-desc",
            text: cfg.description || "暂无描述",
          }),
        ),
        el(
          "div",
          { className: "row-actions", attrs: { style: "flex-wrap:wrap" } },
          el("button", {
            className: "btn btn-primary btn-sm",
            type: "button",
            text: "+ 新建笔记",
            on: { click: () => openNoteModal(packId, null) },
          }),
          el("button", {
            className: "btn btn-secondary btn-sm",
            type: "button",
            text: "导入到此包",
            on: {
              click: () => {
                state.stagedTargetPackId = packId;
                state.activeView = "ingest";
                renderAll();
              },
            },
          }),
          el("button", {
            className: "btn btn-secondary btn-sm",
            type: "button",
            text: "编辑信息",
            on: { click: () => openEditPackModal(entry) },
          }),
          el("button", {
            className: "btn btn-secondary btn-sm",
            type: "button",
            text: "重索引此包",
            on: {
              click: async () => {
                try {
                  const res = await apiJson("/api/index", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ packId, force: true }),
                  });
                  await refreshOverview();
                  await openPackView(packId);
                  showToast(
                    `重索引完成：${res.symbolsIndexed} 符号，${res.registersIndexed} 寄存器`,
                    "success",
                  );
                } catch (err) {
                  showToast(`重索引失败：${err.message}`, "error");
                }
              },
            },
          }),
          el("button", {
            className: "btn btn-danger btn-sm",
            type: "button",
            text: "删除包",
            on: { click: () => openDeletePackModal(entry) },
          }),
        ),
      ),
    ),
  );

  if (kind === "project") {
    container.appendChild(renderProjectConfigPanel(slug, cfg));
  }

  const assetsCard = el("div", { className: "card" });
  const catCounts = { all: state.packAssets.length, sdk: 0, svd: 0, example: 0, note: 0, pdf: 0 };
  for (const asset of state.packAssets) {
    if (catCounts[asset.category] !== undefined) {
      catCounts[asset.category] += 1;
    }
  }

  const tabs = el("div", { className: "tabs" });
  const tabDefs = [
    ["all", `全部 (${catCounts.all})`],
    ["sdk", `SDK (${catCounts.sdk})`],
    ["svd", `SVD (${catCounts.svd})`],
    ["example", `例程 (${catCounts.example})`],
    ["note", `笔记 (${catCounts.note})`],
    ["pdf", `PDF (${catCounts.pdf})`],
  ];
  for (const [key, label] of tabDefs) {
    tabs.appendChild(
      el("button", {
        className: `tab-btn ${state.assetCategoryFilter === key ? "active" : ""}`,
        type: "button",
        text: label,
        on: {
          click: () => {
            state.assetCategoryFilter = key;
            renderAll();
          },
        },
      }),
    );
  }

  const searchInput = el("input", {
    className: "input",
    type: "search",
    placeholder: "筛选路径或文件名...",
    value: state.assetSearch,
    attrs: { style: "width:240px" },
    on: {
      input: () => {
        state.assetSearch = searchInput.value;
        renderAssetTableBody(tbody, packId);
      },
    },
  });

  const tbody = el("tbody");
  renderAssetTableBody(tbody, packId);

  assetsCard.appendChild(
    el(
      "div",
      { className: "toolbar" },
      tabs,
      searchInput,
    ),
  );

  assetsCard.appendChild(
    el(
      "div",
      { className: "table-wrap" },
      el(
        "table",
        {},
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", { text: "路径" }),
            el("th", { text: "分类" }),
            el("th", { text: "索引结构 / 子类型" }),
            el("th", { text: "大小" }),
            el("th", { text: "操作" }),
          ),
        ),
        tbody,
      ),
    ),
  );

  if (state.packExamples.length > 0) {
    assetsCard.appendChild(
      el(
        "details",
        { className: "details-box" },
        el("summary", { text: `已生成 ${state.packExamples.length} 张例程 L2 摘要卡` }),
        el(
          "div",
          { className: "table-wrap", attrs: { style: "margin-top:8px" } },
          el(
            "table",
            {},
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                el("th", { text: "例程名称 / 目录" }),
                el("th", { text: "外设" }),
                el("th", { text: "标签" }),
                el("th", { text: "摘要" }),
              ),
            ),
            el(
              "tbody",
              {},
              state.packExamples.map((ex) =>
                el(
                  "tr",
                  {},
                  el(
                    "td",
                    {},
                    el("div", { text: ex.name }),
                    el("div", { className: "sub-text mono", text: ex.relDir }),
                  ),
                  el(
                    "td",
                    {},
                    ex.peripheral
                      ? el("span", { className: "badge badge-chip mono", text: ex.peripheral })
                      : "-",
                  ),
                  el("td", { className: "mono sub-text", text: ex.tags.join(", ") || "-" }),
                  el("td", { text: ex.summary }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  container.appendChild(assetsCard);
  return container;
}

function renderAssetTableBody(tbody, packId) {
  clearNode(tbody);
  const query = state.assetSearch.trim().toLowerCase();
  const filtered = state.packAssets.filter((asset) => {
    if (state.assetCategoryFilter !== "all" && asset.category !== state.assetCategoryFilter) {
      return false;
    }
    if (query && !asset.relPath.toLowerCase().includes(query)) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    tbody.appendChild(
      el(
        "tr",
        {},
        el("td", {
          attrs: { colspan: "5" },
          className: "sub-text",
          text: "当前筛选条件下没有资产文件。",
        }),
      ),
    );
    return;
  }

  for (const asset of filtered) {
    const indexParts = [];
    if (asset.symbolCount > 0) indexParts.push(`${asset.symbolCount} 符号`);
    if (asset.registerCount > 0) indexParts.push(`${asset.registerCount} 寄存器`);
    if (asset.noteSectionCount > 0) indexParts.push(`${asset.noteSectionCount} 章节`);
    if (asset.pdfSubtype) indexParts.push(`[${asset.pdfSubtype}]`);
    if (asset.origin === "local") indexParts.push("workspace 本地绑定");

    const isEditableNote = asset.category === "note" && asset.origin === "vault";
    const isVaultOwned = asset.origin === "vault";

    const actions = el(
      "div",
      { className: "row-actions" },
      el("button", {
        className: "btn btn-secondary btn-sm",
        type: "button",
        text: isEditableNote ? "查看 / 编辑" : "查看",
        on: { click: () => void openInspectAssetModal(asset) },
      }),
    );

    if (isVaultOwned) {
      actions.appendChild(
        el("button", {
          className: "btn btn-secondary btn-sm",
          type: "button",
          text: "移动 / 重分类",
          on: { click: () => openReclassifyModal(asset) },
        }),
      );
      actions.appendChild(
        el("button", {
          className: "btn btn-danger btn-sm",
          type: "button",
          text: "删除",
          on: {
            click: () => {
              openConfirmModal(
                "确认删除资产",
                `确定从磁盘和索引中永久删除 ${asset.packId}:${asset.relPath} 吗？`,
                async () => {
                  await apiJson("/api/assets", {
                    method: "DELETE",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ packId: asset.packId, relPath: asset.relPath }),
                  });
                  await refreshOverview();
                  await openPackView(packId);
                  showToast(`已删除 ${asset.relPath}`, "success");
                },
              );
            },
          },
        }),
      );
    }

    tbody.appendChild(
      el(
        "tr",
        {},
        el(
          "td",
          {},
          el("div", { className: "mono", text: asset.relPath }),
          asset.origin === "local"
            ? el("div", { className: "sub-text mono", text: asset.absPath })
            : null,
        ),
        el(
          "td",
          {},
          el("span", {
            className: `badge badge-cat-${asset.category}`,
            text: asset.category.toUpperCase(),
          }),
        ),
        el("td", { className: "sub-text", text: indexParts.join(" · ") || "-" }),
        el("td", { className: "mono", text: formatBytes(asset.sizeBytes) }),
        el("td", {}, actions),
      ),
    );
  }
}

function renderProjectConfigPanel(slug, project) {
  const manifest = state.overview.manifest;
  const allChips = Object.values(manifest.chips).sort((a, b) => a.slug.localeCompare(b.slug));
  const allComps = Object.values(manifest.components).sort((a, b) => a.slug.localeCompare(b.slug));

  const saveUses = async (nextChips, nextComps) => {
    try {
      await apiJson(`/api/projects/${encodeURIComponent(slug)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uses: { chips: nextChips, components: nextComps } }),
      });
      await refreshOverview();
      renderAll();
      showToast("已更新项目挂载的公共包", "success");
    } catch (err) {
      showToast(`更新挂载失败：${err.message}`, "error");
    }
  };

  const chipPills = el("div", { className: "check-pills" });
  if (allChips.length === 0) {
    chipPills.appendChild(el("span", { className: "sub-text", text: "暂无公共芯片包" }));
  } else {
    for (const chip of allChips) {
      const checked = project.uses.chips.includes(chip.slug);
      const input = el("input", {
        type: "checkbox",
        checked,
        on: {
          change: () => {
            const set = new Set(project.uses.chips);
            if (input.checked) set.add(chip.slug);
            else set.delete(chip.slug);
            void saveUses(Array.from(set), project.uses.components);
          },
        },
      });
      chipPills.appendChild(
        el("label", { className: "check-pill" }, input, el("span", { text: `${chip.name} (${chip.slug})` })),
      );
    }
  }

  const compPills = el("div", { className: "check-pills" });
  if (allComps.length === 0) {
    compPills.appendChild(el("span", { className: "sub-text", text: "暂无公共器件包" }));
  } else {
    for (const comp of allComps) {
      const checked = project.uses.components.includes(comp.slug);
      const input = el("input", {
        type: "checkbox",
        checked,
        on: {
          change: () => {
            const set = new Set(project.uses.components);
            if (input.checked) set.add(comp.slug);
            else set.delete(comp.slug);
            void saveUses(project.uses.chips, Array.from(set));
          },
        },
      });
      compPills.appendChild(
        el("label", { className: "check-pill" }, input, el("span", { text: `${comp.name} (${comp.slug})` })),
      );
    }
  }

  const wsInput = el("input", {
    className: "input mono",
    type: "text",
    value: project.workspacePath || "",
    placeholder: "/Users/.../my-firmware-repo",
  });

  const syncWorkspace = async (direction) => {
    const workspaceDir = wsInput.value.trim() || undefined;
    try {
      const res = await apiJson(
        `/api/projects/${encodeURIComponent(slug)}/sync-workspace`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(workspaceDir ? { workspaceDir } : {}),
            direction,
          }),
        },
      );
      await refreshOverview();
      await openPackView(`project:${slug}`);
      showToast(
        direction === "write"
          ? `已导出 ${res.configPath || ".embedded-mcp.yaml"}`
          : "已从工作区 .embedded-mcp.yaml 同步并重建索引",
        "success",
      );
    } catch (err) {
      showToast(`同步工作区失败：${err.message}`, "error");
    }
  };

  return el(
    "div",
    { className: "card" },
    el(
      "div",
      { className: "card-header" },
      el(
        "div",
        {},
        el("h2", { className: "card-title", text: "项目挂载与工作区联动" }),
        el("p", {
          className: "card-desc",
          text: "仅挂载的公共芯片/器件包与本项目的私有资产会在 MCP 查询中生效。",
        }),
      ),
      el("button", {
        className: "btn btn-primary btn-sm",
        type: "button",
        text: "生成本项目 MCP 配置",
        on: {
          click: () => {
            state.configScope = `project:${slug}`;
            state.activeView = "config";
            renderAll();
          },
        },
      }),
    ),
    el(
      "div",
      { className: "mount-grid" },
      el("div", { className: "mount-group" }, el("div", { className: "mount-group-title", text: "挂载公共芯片 (Chips)" }), chipPills),
      el("div", { className: "mount-group" }, el("div", { className: "mount-group-title", text: "挂载公共器件 (Components)" }), compPills),
    ),
    el(
      "div",
      { className: "form-row", attrs: { style: "margin-top:14px" } },
      el(
        "div",
        { className: "form-group" },
        el("label", { className: "form-label", text: "本地固件工程工作区路径 (workspacePath)" }),
        wsInput,
      ),
      el("button", {
        className: "btn btn-secondary",
        type: "button",
        text: "保存路径",
        on: {
          click: async () => {
            try {
              const trimmed = wsInput.value.trim();
              await apiJson(`/api/projects/${encodeURIComponent(slug)}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ workspacePath: trimmed || null }),
              });
              await refreshOverview();
              await openPackView(`project:${slug}`);
              showToast("工作区路径已更新", "success");
            } catch (err) {
              showToast(`保存失败：${err.message}`, "error");
            }
          },
        },
      }),
      el("button", {
        className: "btn btn-secondary",
        type: "button",
        text: "导出 .embedded-mcp.yaml",
        on: { click: () => void syncWorkspace("write") },
      }),
      el("button", {
        className: "btn btn-secondary",
        type: "button",
        text: "从工作区同步",
        on: { click: () => void syncWorkspace("read") },
      }),
    ),
    renderLocalAssetsDetails(slug, project),
  );
}

function renderLocalAssetsDetails(slug, project) {
  const categories = [
    ["sdk", "SDK 目录/文件"],
    ["svd", "SVD 文件"],
    ["examples", "例程目录"],
    ["notes", "板级笔记"],
    ["pdfs", "PDF 手册"],
  ];
  const inputs = {};
  const fields = el("div", { className: "mount-grid", attrs: { style: "margin-top:8px" } });
  for (const [key, label] of categories) {
    const area = el("textarea", {
      className: "textarea",
      rows: 3,
      attrs: { style: "min-height:66px" },
      value: (project.localAssets?.[key] || []).join("\n"),
      placeholder: "每行一个本地文件或目录绝对路径",
    });
    inputs[key] = area;
    fields.appendChild(
      el("div", { className: "form-group", attrs: { style: "margin-bottom:0" } }, el("label", { className: "form-label", text: label }), area),
    );
  }
  const parseLines = (raw) =>
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

  return el(
    "details",
    { className: "details-box" },
    el("summary", { text: "本地工作区关联路径 (localAssets，按需直连外部固件仓库目录)" }),
    fields,
    el(
      "div",
      { attrs: { style: "margin-top:10px" } },
      el("button", {
        className: "btn btn-secondary btn-sm",
        type: "button",
        text: "保存 localAssets 并重建索引",
        on: {
          click: async () => {
            try {
              const localAssets = {};
              for (const [key] of categories) {
                localAssets[key] = parseLines(inputs[key].value);
              }
              await apiJson(`/api/projects/${encodeURIComponent(slug)}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ localAssets }),
              });
              await refreshOverview();
              await openPackView(`project:${slug}`);
              showToast("已更新 localAssets 并重建项目索引", "success");
            } catch (err) {
              showToast(`保存 localAssets 失败：${err.message}`, "error");
            }
          },
        },
      }),
    ),
  );
}

function renderDebuggerView() {
  const container = el("div", { className: "view-container" });
  const entries = allPackEntries();
  const projects = entries.filter((e) => e.kind === "project");

  const modeSelect = el(
    "select",
    {
      className: "select",
      on: {
        change: () => {
          state.debuggerScopeMode = modeSelect.value;
          if (state.debuggerScopeMode === "project") {
            state.debuggerScopeValue = projects[0]?.slug || "";
          } else if (state.debuggerScopeMode === "pack") {
            state.debuggerScopeValue = entries[0]?.packId || "";
          } else {
            state.debuggerScopeValue = "";
          }
          renderAll();
        },
      },
    },
    ...[
      ["all", "全部 Vault (unscoped)"],
      ["project", "私有项目隔离 (project)"],
      ["pack", "单个知识包 (packId)"],
      ["workspace", "工作区路径 (workspaceDir)"],
    ].map(([val, label]) => {
      const opt = el("option", { value: val, text: label });
      if (state.debuggerScopeMode === val) opt.selected = true;
      return opt;
    }),
  );

  let scopeTargetNode = null;
  if (state.debuggerScopeMode === "project") {
    const sel = el("select", {
      className: "select",
      on: { change: () => { state.debuggerScopeValue = sel.value; } },
    });
    if (projects.length === 0) {
      sel.appendChild(el("option", { value: "", text: "暂无私有项目" }));
    } else {
      for (const p of projects) {
        const opt = el("option", { value: p.slug, text: `${p.cfg.name} (${p.slug})` });
        if (state.debuggerScopeValue === p.slug) opt.selected = true;
        sel.appendChild(opt);
      }
      if (!state.debuggerScopeValue) state.debuggerScopeValue = projects[0].slug;
    }
    scopeTargetNode = sel;
  } else if (state.debuggerScopeMode === "pack") {
    const sel = el("select", {
      className: "select",
      on: { change: () => { state.debuggerScopeValue = sel.value; } },
    });
    buildPackSelectOptions(sel, state.debuggerScopeValue);
    if (!state.debuggerScopeValue && sel.value) state.debuggerScopeValue = sel.value;
    scopeTargetNode = sel;
  } else if (state.debuggerScopeMode === "workspace") {
    const inp = el("input", {
      className: "input mono",
      type: "text",
      value: state.debuggerScopeValue,
      placeholder: "/path/to/workspace",
      on: { input: () => { state.debuggerScopeValue = inp.value; } },
    });
    scopeTargetNode = inp;
  }

  const toolSelect = el(
    "select",
    {
      className: "select",
      on: {
        change: () => {
          state.debuggerTool = toolSelect.value;
          state.debuggerParams = {};
          renderAll();
        },
      },
    },
    ...MCP_TOOL_SPECS.map((spec) => {
      const opt = el("option", { value: spec.name, text: spec.label });
      if (spec.name === state.debuggerTool) opt.selected = true;
      return opt;
    }),
  );

  const spec = MCP_TOOL_SPECS.find((s) => s.name === state.debuggerTool) || MCP_TOOL_SPECS[0];
  const fieldsGrid = el("div", { className: "form-row", attrs: { style: "margin-top:12px" } });

  for (const field of spec.fields) {
    const val = state.debuggerParams[field.key];
    let control;
    if (field.type === "select") {
      control = el(
        "select",
        {
          className: "select",
          on: { change: () => { state.debuggerParams[field.key] = control.value; } },
        },
        ...field.options.map((optVal) => {
          const opt = el("option", { value: optVal, text: optVal || "(默认)" });
          if ((val ?? field.options[0]) === optVal) opt.selected = true;
          return opt;
        }),
      );
    } else if (field.type === "checkbox") {
      const checked = val !== undefined ? Boolean(val) : Boolean(field.defaultValue);
      control = el("input", {
        type: "checkbox",
        checked,
        on: { change: () => { state.debuggerParams[field.key] = control.checked; } },
      });
      fieldsGrid.appendChild(
        el("label", { className: "check-pill" }, control, el("span", { text: field.label })),
      );
      continue;
    } else {
      control = el("input", {
        className: "input mono",
        type: field.type,
        value: val !== undefined ? String(val) : "",
        placeholder: field.placeholder || "",
        min: field.min,
        max: field.max,
        on: { input: () => { state.debuggerParams[field.key] = control.value; } },
      });
    }
    fieldsGrid.appendChild(
      el("div", { className: "form-group" }, el("label", { className: "form-label", text: field.label }), control),
    );
  }

  const runBtn = el("button", {
    className: "btn btn-primary",
    type: "button",
    text: "执行查询",
    on: {
      click: async () => {
        const params = {};
        if (state.debuggerScopeMode === "project" && state.debuggerScopeValue) {
          params.project = state.debuggerScopeValue;
        } else if (state.debuggerScopeMode === "pack" && state.debuggerScopeValue) {
          params.packId = state.debuggerScopeValue;
        } else if (state.debuggerScopeMode === "workspace" && state.debuggerScopeValue.trim()) {
          params.workspaceDir = state.debuggerScopeValue.trim();
        }

        for (const field of spec.fields) {
          const raw = state.debuggerParams[field.key];
          if (field.type === "checkbox") {
            if (raw !== undefined) params[field.key] = Boolean(raw);
          } else if (field.type === "number") {
            if (raw !== undefined && String(raw).trim() !== "") {
              params[field.key] = Number(raw);
            }
          } else if (raw !== undefined && String(raw).trim() !== "") {
            params[field.key] = String(raw).trim();
          }
        }

        runBtn.disabled = true;
        runBtn.textContent = "查询中...";
        try {
          state.debuggerResult = await apiJson("/api/query", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tool: spec.name, params }),
          });
          renderAll();
        } catch (err) {
          showToast(`查询失败：${err.message}`, "error");
          runBtn.disabled = false;
          runBtn.textContent = "执行查询";
        }
      },
    },
  });

  container.appendChild(
    el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "card-header" },
        el(
          "div",
          {},
          el("h1", { className: "card-title", text: "MCP 调试台 (Live Token Simulator)" }),
          el("p", { className: "card-desc", text: spec.desc }),
        ),
        runBtn,
      ),
      el(
        "div",
        { className: "form-row" },
        el("div", { className: "form-group" }, el("label", { className: "form-label", text: "作用域隔离模式" }), modeSelect),
        scopeTargetNode
          ? el("div", { className: "form-group" }, el("label", { className: "form-label", text: "作用域目标" }), scopeTargetNode)
          : null,
        el("div", { className: "form-group" }, el("label", { className: "form-label", text: "MCP 工具" }), toolSelect),
      ),
      fieldsGrid,
    ),
  );

  if (state.debuggerResult) {
    const { text, meta } = state.debuggerResult;
    const telemetry = el(
      "div",
      { className: "telemetry-bar" },
      el("span", { className: "badge badge-chip mono", text: `估算 Token: ${meta.estimatedTokens}` }),
      el("span", {
        className: `badge ${meta.truncated ? "badge-warn" : "badge-ok"}`,
        text: `是否截断: ${meta.truncated ? "是 (预算上限保护)" : "否"}`,
      }),
      meta.strippedHeaderLines !== undefined
        ? el("span", { className: "badge badge-neutral", text: `剥离版权头行数: ${meta.strippedHeaderLines}` })
        : null,
      el("span", { className: "badge badge-neutral", text: `命中数量: ${meta.resultCount}` }),
      el("span", {
        className: "badge badge-project mono",
        text: `生效隔离包 (${meta.scopeMode}): ${meta.allowedPackIds.join(", ") || "无"}`,
      }),
    );

    container.appendChild(
      el(
        "div",
        { className: "card" },
        el(
          "div",
          { className: "card-header" },
          el("h2", { className: "card-title", text: "返回内容与抗膨胀遥测" }),
          el("button", {
            className: "btn btn-secondary btn-sm",
            type: "button",
            text: "复制返回结果",
            on: { click: () => void copyText(text, "查询输出") },
          }),
        ),
        telemetry,
        el("pre", { className: "code-block", text }),
      ),
    );
  }

  return container;
}

async function fetchConfigForScope(scopeValue) {
  state.configScopeLoaded = scopeValue;
  let url = "/api/config";
  if (scopeValue.startsWith("project:")) {
    const slug = scopeValue.slice("project:".length);
    url = `/api/projects/${encodeURIComponent(slug)}/config`;
  } else if (scopeValue !== "all") {
    url = `/api/config?packId=${encodeURIComponent(scopeValue)}`;
  }
  try {
    state.configData = await apiJson(url);
    renderAll();
  } catch (err) {
    state.configData = null;
    showToast(`获取接入配置失败：${err.message}`, "error");
  }
}

function renderConfigView() {
  const container = el("div", { className: "view-container" });
  const entries = allPackEntries();

  const scopeSelect = el(
    "select",
    {
      className: "select",
      on: {
        change: () => {
          state.configScope = scopeSelect.value;
          state.configData = null;
          state.configScopeLoaded = null;
          void fetchConfigForScope(state.configScope);
        },
      },
    },
    el("option", { value: "all", text: "全局 / 按当前工作区自动识别" }),
    ...entries.map((item) => {
      const opt = el("option", {
        value: item.packId,
        text: `${KIND_LABELS[item.kind]}: ${item.cfg.name} (${item.packId})`,
      });
      if (state.configScope === item.packId) opt.selected = true;
      return opt;
    }),
  );

  if (state.configScopeLoaded !== state.configScope) {
    void fetchConfigForScope(state.configScope);
  }

  container.appendChild(
    el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "card-header" },
        el(
          "div",
          {},
          el("h1", { className: "card-title", text: "一键生成 MCP 接入配置" }),
          el("p", {
            className: "card-desc",
            text: "支持 Antigravity、Cursor 与 Claude Desktop。建议为每个私有项目使用独立的 --project 隔离作用域。",
          }),
        ),
      ),
      el(
        "div",
        { className: "form-group" },
        el("label", { className: "form-label", text: "选择接入作用域" }),
        scopeSelect,
      ),
    ),
  );

  if (state.configData) {
    const cfg = state.configData;
    container.appendChild(
      el(
        "div",
        { className: "card" },
        el(
          "div",
          { className: "card-header" },
          el("h2", { className: "card-title", text: "MCP 客户端配置 (mcp_config.json / .cursor/mcp.json)" }),
          el("button", {
            className: "btn btn-primary btn-sm",
            type: "button",
            text: "一键复制 JSON",
            on: { click: () => void copyText(cfg.mcpConfigJson, " MCP JSON 配置") },
          }),
        ),
        el("pre", { className: "code-block", text: cfg.mcpConfigJson }),
      ),
    );

    container.appendChild(
      el(
        "div",
        { className: "card" },
        el(
          "div",
          { className: "card-header" },
          el("h2", { className: "card-title", text: "CLI 直接启动命令" }),
          el("button", {
            className: "btn btn-secondary btn-sm",
            type: "button",
            text: "复制命令",
            on: { click: () => void copyText(cfg.cliCommand, "启动命令") },
          }),
        ),
        el("pre", { className: "code-block", text: cfg.cliCommand }),
      ),
    );

    if (cfg.workspaceYaml) {
      container.appendChild(
        el(
          "div",
          { className: "card" },
          el(
            "div",
            { className: "card-header" },
            el("h2", { className: "card-title", text: "项目工作区绑定文件 (.embedded-mcp.yaml)" }),
            el("button", {
              className: "btn btn-secondary btn-sm",
              type: "button",
              text: "复制 YAML",
              on: { click: () => void copyText(cfg.workspaceYaml, " .embedded-mcp.yaml") },
            }),
          ),
          el("pre", { className: "code-block", text: cfg.workspaceYaml }),
        ),
      );
    }
  }

  container.appendChild(
    el(
      "div",
      { className: "card" },
      el("h2", { className: "card-title", text: "与 pdf-mcp 双 MCP 协同建议" }),
      el("p", {
        className: "card-desc",
        text: "embedded-vault-mcp 不向模型倾倒 PDF 原文，而是通过 get_platform_overview 返回按类型（datasheet / reference_manual / schematic / errata）分类的 PDF 绝对路径。遇到需要精读寄存器时序图或电气特性表时，由 Agent 直接把该 absPath 交给 pdf-mcp 分页检索。",
      }),
    ),
  );

  return container;
}

function showModal(title, bodyNode, footerNodes) {
  const root = document.getElementById("modal-root");
  document.getElementById("modal-title").textContent = title;
  const body = document.getElementById("modal-body");
  const footer = document.getElementById("modal-footer");
  clearNode(body);
  clearNode(footer);
  body.appendChild(bodyNode);
  for (const node of footerNodes) {
    footer.appendChild(node);
  }
  root.classList.remove("hidden");
}

function closeModal() {
  document.getElementById("modal-root").classList.add("hidden");
}

function openCreatePackModal(defaultKind, onCreated) {
  let kind = defaultKind;
  const kindSelect = el(
    "select",
    {
      className: "select",
      on: {
        change: () => {
          kind = kindSelect.value;
          wsGroup.classList.toggle("hidden", kind !== "project");
        },
      },
    },
    ...[
      ["chip", "公共芯片 (chip)"],
      ["component", "公共器件 (component)"],
      ["project", "私有项目 (project)"],
    ].map(([val, label]) => {
      const opt = el("option", { value: val, text: label });
      if (val === kind) opt.selected = true;
      return opt;
    }),
  );

  const slugInput = el("input", { className: "input mono", type: "text", placeholder: "如 stm32f407 / bme280 / drone-fc" });
  const nameInput = el("input", { className: "input", type: "text", placeholder: "如 STM32F407VG / 飞控主板" });
  const descInput = el("input", { className: "input", type: "text", placeholder: "可选说明" });
  const wsInput = el("input", { className: "input mono", type: "text", placeholder: "可选本地工程根目录路径" });

  const wsGroup = el(
    "div",
    { className: `form-group ${kind !== "project" ? "hidden" : ""}` },
    el("label", { className: "form-label", text: "工作区路径 (可选)" }),
    wsInput,
  );

  const form = el(
    "div",
    {},
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "包类型" }), kindSelect),
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "Slug (小写字母/数字/._-)" }), slugInput),
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "显示名称" }), nameInput),
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "描述" }), descInput),
    wsGroup,
  );

  const saveBtn = el("button", {
    className: "btn btn-primary",
    type: "button",
    text: "创建",
    on: {
      click: async () => {
        const slug = slugInput.value.trim();
        const name = nameInput.value.trim();
        const description = descInput.value.trim();
        const workspacePath = wsInput.value.trim();
        try {
          if (kind === "project") {
            await apiJson("/api/projects", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                slug,
                name,
                description,
                ...(workspacePath ? { workspacePath } : {}),
              }),
            });
          } else {
            await apiJson("/api/shared", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ kind, slug, name, description }),
            });
          }
          const createdId = `${kind}:${slug}`;
          closeModal();
          await refreshOverview();
          showToast(`已创建 ${createdId}`, "success");
          if (onCreated) onCreated(createdId);
          else await openPackView(createdId);
        } catch (err) {
          showToast(`创建失败：${err.message}`, "error");
        }
      },
    },
  });

  showModal("新建知识包", form, [
    el("button", { className: "btn btn-secondary", type: "button", text: "取消", on: { click: closeModal } }),
    saveBtn,
  ]);
}

function openEditPackModal(entry) {
  const nameInput = el("input", { className: "input", type: "text", value: entry.cfg.name });
  const descInput = el("input", { className: "input", type: "text", value: entry.cfg.description || "" });

  const form = el(
    "div",
    {},
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "名称" }), nameInput),
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "描述" }), descInput),
  );

  showModal("编辑知识包信息", form, [
    el("button", { className: "btn btn-secondary", type: "button", text: "取消", on: { click: closeModal } }),
    el("button", {
      className: "btn btn-primary",
      type: "button",
      text: "保存",
      on: {
        click: async () => {
          try {
            const url =
              entry.kind === "project"
                ? `/api/projects/${encodeURIComponent(entry.slug)}`
                : `/api/shared/${encodeURIComponent(entry.kind)}/${encodeURIComponent(entry.slug)}`;
            await apiJson(url, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                name: nameInput.value.trim(),
                description: descInput.value,
              }),
            });
            closeModal();
            await refreshOverview();
            await openPackView(entry.packId);
            showToast("已保存包信息", "success");
          } catch (err) {
            showToast(`保存失败：${err.message}`, "error");
          }
        },
      },
    }),
  ]);
}

function openDeletePackModal(entry) {
  openConfirmModal(
    "删除知识包",
    `确定删除 ${entry.packId} 吗？该包磁盘文件与 SQLite 索引将被一并清理。`,
    async () => {
      const url =
        entry.kind === "project"
          ? `/api/projects/${encodeURIComponent(entry.slug)}`
          : `/api/shared/${encodeURIComponent(entry.kind)}/${encodeURIComponent(entry.slug)}`;
      await apiJson(url, { method: "DELETE" });
      state.activePackId = null;
      state.activeView = "ingest";
      await refreshOverview();
      renderAll();
      showToast(`已删除 ${entry.packId}`, "success");
    },
  );
}

function openConfirmModal(title, message, onConfirm) {
  showModal(title, el("p", { text: message }), [
    el("button", { className: "btn btn-secondary", type: "button", text: "取消", on: { click: closeModal } }),
    el("button", {
      className: "btn btn-danger",
      type: "button",
      text: "确认删除",
      on: {
        click: async () => {
          try {
            await onConfirm();
            closeModal();
          } catch (err) {
            showToast(`操作失败：${err.message}`, "error");
          }
        },
      },
    }),
  ]);
}

function openNoteModal(packId, existingAsset, existingContent = "") {
  const isNew = !existingAsset;
  const relInput = el("input", {
    className: "input mono",
    type: "text",
    value: existingAsset ? existingAsset.relPath.replace(/^notes\//, "") : "board_pinout.md",
    disabled: !isNew,
    placeholder: "board_pinout.md 或 pins.csv",
  });
  const contentArea = el("textarea", {
    className: "textarea",
    rows: 16,
    value: existingContent || (isNew ? "# 板级硬件笔记\n\n## 引脚分配\n\n- SPI1: PA5/PA6/PA7\n" : ""),
  });

  const body = el(
    "div",
    {},
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "notes/ 下相对文件名 (.md / .csv / .txt)" }), relInput),
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "笔记内容" }), contentArea),
  );

  showModal(isNew ? `新建笔记 (${packId})` : `编辑笔记 (${existingAsset.relPath})`, body, [
    el("button", { className: "btn btn-secondary", type: "button", text: "关闭", on: { click: closeModal } }),
    el("button", {
      className: "btn btn-primary",
      type: "button",
      text: "保存并重建索引",
      on: {
        click: async () => {
          try {
            const relPath = relInput.value.trim();
            await apiJson(`/api/packs/${encodeURIComponent(packId)}/notes`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ relPath, content: contentArea.value }),
            });
            closeModal();
            await refreshOverview();
            await openPackView(packId);
            showToast(`笔记已保存并索引：notes/${relPath.replace(/^notes\//, "")}`, "success");
          } catch (err) {
            showToast(`保存笔记失败：${err.message}`, "error");
          }
        },
      },
    }),
  ]);
}

async function openInspectAssetModal(asset) {
  try {
    const data = await apiJson(
      `/api/assets/content?packId=${encodeURIComponent(asset.packId)}&relPath=${encodeURIComponent(asset.relPath)}`,
    );

    if (asset.category === "note" && asset.origin === "vault" && !data.isBinary) {
      openNoteModal(asset.packId, asset, data.content || "");
      return;
    }

    const body = el("div");
    body.appendChild(
      el(
        "div",
        { className: "telemetry-bar" },
        el("span", { className: "badge badge-neutral mono", text: `${asset.packId}:${asset.relPath}` }),
        el("span", { className: `badge badge-cat-${asset.category}`, text: asset.category.toUpperCase() }),
        el("span", { className: "badge badge-neutral mono", text: formatBytes(asset.sizeBytes) }),
        data.truncated ? el("span", { className: "badge badge-warn", text: "预览已截断至 200KB" }) : null,
      ),
    );

    if (asset.category === "pdf") {
      body.appendChild(
        el("div", {
          className: "alert alert-info",
          text: `PDF 文档不加载全文到面板，绝对路径：${asset.absPath}（可交给 pdf-mcp 检索）。`,
        }),
      );
    } else if (data.isBinary) {
      body.appendChild(
        el("div", { className: "alert alert-info", text: "二进制文件不支持文本预览。" }),
      );
    } else {
      body.appendChild(el("pre", { className: "preview-block", text: data.content || "" }));
    }

    if (data.symbols?.length > 0) {
      body.appendChild(
        el(
          "details",
          { className: "details-box", attrs: { open: "" } },
          el("summary", { text: `已索引 C/C++ 符号 (${data.symbols.length})` }),
          el(
            "div",
            { className: "table-wrap", attrs: { style: "margin-top:8px" } },
            el(
              "table",
              {},
              el("thead", {}, el("tr", {}, el("th", { text: "名称" }), el("th", { text: "类型" }), el("th", { text: "行号" }), el("th", { text: "签名" }))),
              el(
                "tbody",
                {},
                data.symbols.map((s) =>
                  el("tr", {}, el("td", { className: "mono", text: s.name }), el("td", { text: s.kind }), el("td", { className: "mono", text: `${s.startLine}-${s.endLine}` }), el("td", { className: "mono", text: s.signature })),
                ),
              ),
            ),
          ),
        ),
      );
    }

    if (data.registers?.length > 0) {
      body.appendChild(
        el(
          "details",
          { className: "details-box", attrs: { open: "" } },
          el("summary", { text: `已索引 SVD 寄存器 (${data.registers.length})` }),
          el(
            "div",
            { className: "table-wrap", attrs: { style: "margin-top:8px" } },
            el(
              "table",
              {},
              el("thead", {}, el("tr", {}, el("th", { text: "外设" }), el("th", { text: "寄存器" }), el("th", { text: "偏移" }), el("th", { text: "位域数" }))),
              el(
                "tbody",
                {},
                data.registers.map((r) =>
                  el("tr", {}, el("td", { className: "mono", text: r.peripheral }), el("td", { className: "mono", text: r.registerName }), el("td", { className: "mono", text: r.addressOffset }), el("td", { className: "mono", text: String(r.fields?.length || 0) })),
                ),
              ),
            ),
          ),
        ),
      );
    }

    showModal(`资产详情 · ${asset.relPath}`, body, [
      el("button", { className: "btn btn-primary", type: "button", text: "关闭", on: { click: closeModal } }),
    ]);
  } catch (err) {
    showToast(`加载资产详情失败：${err.message}`, "error");
  }
}

function openReclassifyModal(asset) {
  const targetPackSelect = el("select", { className: "select" });
  buildPackSelectOptions(targetPackSelect, asset.packId);

  const targetCatSelect = el(
    "select",
    {
      className: "select",
      on: {
        change: () => subtypeGroup.classList.toggle("hidden", targetCatSelect.value !== "pdf"),
      },
    },
    ...["sdk", "svd", "example", "note", "pdf"].map((cat) => {
      const opt = el("option", { value: cat, text: CATEGORY_LABELS[cat] });
      if (cat === asset.category) opt.selected = true;
      return opt;
    }),
  );

  const strippedSubRel = asset.relPath.replace(/^(sdk|svd|examples|notes|pdfs)\//, "");
  const targetRelInput = el("input", {
    className: "input mono",
    type: "text",
    value: strippedSubRel,
  });

  const subtypeSelect = el(
    "select",
    { className: "select" },
    ...Object.entries(PDF_SUBTYPE_LABELS).map(([val, label]) => {
      const opt = el("option", { value: val, text: label });
      if ((asset.pdfSubtype || "general") === val) opt.selected = true;
      return opt;
    }),
  );
  const subtypeGroup = el(
    "div",
    { className: `form-group ${asset.category !== "pdf" ? "hidden" : ""}` },
    el("label", { className: "form-label", text: "PDF 子类型" }),
    subtypeSelect,
  );

  const body = el(
    "div",
    {},
    el("div", { className: "alert alert-info mono", text: `当前位置：${asset.packId}:${asset.relPath}` }),
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "目标包（支持在公共库与私有项目之间迁移）" }), targetPackSelect),
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "目标分类" }), targetCatSelect),
    el("div", { className: "form-group" }, el("label", { className: "form-label", text: "分类目录内相对路径" }), targetRelInput),
    subtypeGroup,
  );

  showModal("移动 / 重分类资产", body, [
    el("button", { className: "btn btn-secondary", type: "button", text: "取消", on: { click: closeModal } }),
    el("button", {
      className: "btn btn-primary",
      type: "button",
      text: "执行移动并更新索引",
      on: {
        click: async () => {
          try {
            const targetPackId = targetPackSelect.value;
            const targetCategory = targetCatSelect.value;
            const targetRelPath = targetRelInput.value.trim();
            await apiJson("/api/assets/reclassify", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                packId: asset.packId,
                relPath: asset.relPath,
                targetCategory,
                targetPackId,
                ...(targetRelPath ? { targetRelPath } : {}),
                ...(targetCategory === "pdf" ? { pdfSubtype: subtypeSelect.value } : {}),
              }),
            });
            closeModal();
            await refreshOverview();
            await openPackView(state.activePackId || targetPackId);
            showToast("资产已移动并重新建立索引", "success");
          } catch (err) {
            showToast(`移动失败：${err.message}`, "error");
          }
        },
      },
    }),
  ]);
}

function wireStaticListeners() {
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeView = btn.dataset.nav;
      if (state.activeView !== "pack") {
        state.activePackId = null;
      }
      renderAll();
    });
  });

  document.getElementById("btn-new-chip").addEventListener("click", () => openCreatePackModal("chip"));
  document.getElementById("btn-new-component").addEventListener("click", () => openCreatePackModal("component"));
  document.getElementById("btn-new-project").addEventListener("click", () => openCreatePackModal("project"));

  document.getElementById("btn-reindex-all").addEventListener("click", async () => {
    const btn = document.getElementById("btn-reindex-all");
    btn.disabled = true;
    btn.textContent = "索引中...";
    try {
      const res = await apiJson("/api/index", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      await refreshOverview();
      if (state.activeView === "pack" && state.activePackId) {
        await openPackView(state.activePackId);
      } else {
        renderAll();
      }
      showToast(
        `全库索引完成：${res.packs.length} 个包，新增/更新 ${res.totalIndexedAssets}，跳过 ${res.totalSkippedAssets}`,
        "success",
      );
    } catch (err) {
      showToast(`索引失败：${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "重建全部索引";
    }
  });

  document.getElementById("modal-close").addEventListener("click", closeModal);
  document.getElementById("modal-root").addEventListener("click", (e) => {
    if (e.target.id === "modal-root") closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModal();
  });
}

async function boot() {
  wireStaticListeners();
  try {
    await refreshOverview();
    renderAll();
  } catch (err) {
    showToast(`初始化失败：${err.message}`, "error");
  }
}

void boot();
