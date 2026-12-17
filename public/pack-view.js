import {
  CATEGORY_LABELS,
  FILE_LIST_PAGE_SIZE,
  KIND_LABELS,
  METADATA_LABELS,
  PDF_SUBTYPE_LABELS,
  apiJson,
  apiMutate,
  btn,
  buildPackSelectOptions,
  clearNode,
  closeModal,
  copyText,
  dispatchOpenCreatePackModal,
  dispatchOpenPackSettingsModal,
  dispatchRenderAll,
  el,
  field,
  findPackEntry,
  formatBytes,
  invalidatePackCache,
  makeSelect,
  openConfirmModal,
  refreshOverview,
  showModal,
  showToast,
  state,
  svgIcon,
} from "./ui.js";

export function disconnectFileListObserver() {
  if (state.fileListObserver) {
    state.fileListObserver.disconnect();
    state.fileListObserver = null;
  }
}

export function cancelScheduledSearchRender() {
  if (state.searchRafId !== null) {
    cancelAnimationFrame(state.searchRafId);
    state.searchRafId = null;
  }
}

const MAX_PACK_CACHE_ENTRIES = 12;
const INSPECT_PAGE_SIZE = 100;
let inspectAssetReqSeq = 0;

function setPackCacheEntry(packId, entry) {
  state.packCache.delete(packId);
  if (state.packCache.size >= MAX_PACK_CACHE_ENTRIES) {
    const oldest = state.packCache.keys().next().value;
    if (oldest !== undefined) state.packCache.delete(oldest);
  }
  state.packCache.set(packId, entry);
}

function preparePackAssets(assets) {
  for (const asset of assets) {
    asset._searchKey = [asset.relPath, ...Object.values(asset.metadata ?? {})].join(" ").toLowerCase();
  }
  return assets;
}

export async function reloadPack(packId) {
  invalidatePackCache(packId);
  await refreshOverview();
  await openPackView(packId);
}

export async function openPackView(packId) {
  if (!findPackEntry(packId)) {
    state.activeView = "ingest";
    state.activePackId = null;
    state.packLoading = false;
    return dispatchRenderAll();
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
    dispatchRenderAll();
  } else {
    state.packLoading = true;
    state.packAssets = [];
    dispatchRenderAll();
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
    setPackCacheEntry(packId, { etag, assets });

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
    dispatchRenderAll();
  } catch (err) {
    if (state.activeView === "pack" && state.activePackId === packId && state.packFetchSeq === reqSeq) {
      state.packLoading = false;
      if (!cached) dispatchRenderAll();
    }
    showToast(`加载资料包失败：${err.message}`, "error");
  }
}

function categoryIconName(category) {
  if (category === "sdk" || category === "example") return "fileCode";
  if (category === "svd") return "cpu";
  if (category === "note") return "fileText";
  if (category === "pdf") return "bookOpen";
  return "file";
}

function metadataText(asset) {
  return Object.entries(METADATA_LABELS)
    .filter(([key]) => asset.metadata?.[key])
    .map(([key, label]) => `${label} ${asset.metadata[key]}`)
    .join(" · ");
}

export function renderMountRow(slug, project) {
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
      dispatchRenderAll();
    } catch (err) {
      showToast(`更新挂载失败：${err.message}`, "error");
    } finally {
      saving = false;
      setPillsDisabled(false);
    }
  };

  const row = el("div", { className: "mount-row" }, el("span", { className: "mount-label", text: "挂载的公共库" }));
  if (sharedItems.length === 0) {
    row.appendChild(btn("+ 添加芯片/外设/开发板", () => dispatchOpenCreatePackModal("shared"), "btn ghost sm"));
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

export function renderFileList(listEl) {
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
    listEl.appendChild(el("div", {
      className: "empty-state",
      text: state.packAssets.length === 0 ? "当前包暂无资料，可使用 AI 清洗入库或点击右上角「新建笔记」。" : "没有匹配的文件。",
    }));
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
          const source = await apiJson("/api/query", {
            method: "POST",
            signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tool: "vault_read", params }),
          });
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

export function openLookup({ kind, packId, slug, cfg }, action) {
  const related = action === "related";
  const title = related ? "关联检索" : "查手册";
  const input = (label, placeholder) => el("input", {
    className: "input",
    type: "text",
    placeholder,
    attrs: { "aria-label": label, maxlength: "240", autocomplete: "off" },
  });
  const spec = related ? [
    ["query", "函数名、寄存器或示例目录", "HAL_SPI_Init、SPI1.CR1 或 examples/SPI"],
    ["model", "芯片型号", "选填，精确匹配"],
    ["version", "SDK 版本", "选填，如 1.28.2"],
  ] : [
    ["query", "型号、文档号或主题", "如 STM32F407 或 RM0008"],
    ["peripheral", "外设", "如 SPI1"],
    ["register", "寄存器", "如 CR1"],
  ];
  const controls = spec.map(([key, label, hint]) => ({ key, label, node: input(label, hint) }));
  const query = controls[0].node;
  const status = el("div", {
    className: "manual-status",
    attrs: { role: "status" },
    text: kind === "project" ? "仅查当前项目及已挂载的资料包。" : "仅查当前资料包。",
  });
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
      const data = await apiJson("/api/query", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "vault_query", params }),
      });
      if (related) return renderRelatedResults(data, results, status, scope, controller.signal);
      const manuals = data.meta.manuals ?? [];
      status.textContent = manuals.length ? `候选手册 ${manuals.length} 本 · 页码按 PDF 文件从 1 开始${data.meta.truncated ? " · 部分候选已省略" : ""}` : data.text;
      for (const item of manuals) {
        results.appendChild(el("section", { className: "manual-result" },
          el("div", { className: "metadata-line" },
            el("strong", { text: item.ref, title: item.path }),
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
  fields.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) submit.click(); });
  showModal(title + " · " + cfg.name, el("div", {}, fields, status, results),
    [btn("关闭", closeModal, "btn ghost"), submit], { wide: true, onClose: () => controller.abort() });
  query.focus();
}

export function renderPackView() {
  const entry = findPackEntry(state.activePackId);
  if (!entry) return el("div", { className: "empty-state", text: "未找到选中的知识包。" });
  const { packId, kind, slug, cfg } = entry;
  const view = el("div", { className: "pack-view" });

  view.appendChild(
    el(
      "div",
      { className: "page-head" },
      el("div", {},
        el("div", { className: "page-kicker" }, KIND_LABELS[kind], el("span", { className: "mono", text: slug })),
        el("h1", { className: "page-title", text: cfg.name }),
        cfg.description ? el("p", { className: "page-desc", text: cfg.description }) : null),
      el(
        "div",
        { className: "head-actions" },
        btn("关联检索", () => openLookup(entry, "related")),
        btn("查手册", () => openLookup(entry, "manual")),
        btn("新建笔记", () => openNoteModal(packId, null)),
        el("button", {
          className: "icon-btn",
          type: "button",
          title: "设置",
          attrs: { "aria-label": "设置" },
          on: { click: () => dispatchOpenPackSettingsModal(entry) },
        }, svgIcon("moreHorizontal", 16)),
      ),
    ),
  );

  if (kind === "project") view.appendChild(renderMountRow(slug, cfg));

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

  view.append(
    el("div", { className: "pack-toolbar" }, segmented, el("div", { className: "search-wrap" }, el("span", { className: "search-icon" }, svgIcon("search", 13)), searchInput)),
    fileList,
  );
  return view;
}

export function openNoteModal(packId, existingAsset, existingContent = "") {
  const isNew = !existingAsset;
  const relInput = el("input", {
    className: "input mono",
    type: "text",
    value: existingAsset ? existingAsset.relPath.replace(/^notes\//, "") : "board_pinout.md",
    disabled: !isNew,
    placeholder: "board_pinout.md",
  });
  const contentArea = el("textarea", {
    className: "textarea",
    rows: 16,
    value: existingContent || (isNew ? "# 硬件笔记\n\n## 引脚与总线\n\n" : ""),
  });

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

const buildLazyInspectSection = (summaryText, items, renderRow) => {
  const tbody = el("tbody", {});
  const table = el("table", { className: "review-table" }, tbody);
  const moreWrap = el("div", { attrs: { style: "margin-top:8px" } });
  const details = el("details", { className: "inspect-section" }, el("summary", { text: summaryText }), table, moreWrap);
  let rendered = 0;
  const renderMore = () => {
    const end = Math.min(items.length, rendered + INSPECT_PAGE_SIZE);
    const frag = document.createDocumentFragment();
    for (let i = rendered; i < end; i += 1) {
      frag.appendChild(renderRow(items[i]));
    }
    tbody.appendChild(frag);
    rendered = end;
    clearNode(moreWrap);
    if (rendered < items.length) {
      moreWrap.appendChild(
        btn(`加载更多 (${rendered} / ${items.length})`, renderMore, "btn ghost small"),
      );
    }
  };
  details.addEventListener("toggle", () => {
    if (details.open && rendered === 0) renderMore();
  });
  return details;
};

export async function openInspectAssetModal(asset) {
  const reqSeq = ++inspectAssetReqSeq;
  try {
    const data = await apiJson(`/api/assets/content?packId=${encodeURIComponent(asset.packId)}&relPath=${encodeURIComponent(asset.relPath)}`);
    if (reqSeq !== inspectAssetReqSeq) return;
    if (asset.category === "note" && asset.origin === "vault" && !data.isBinary) return openNoteModal(asset.packId, asset, data.content || "");

    const body = el(
      "div",
      {},
      el("div", { className: "inspect-meta" },
        el("span", { text: CATEGORY_LABELS[asset.category] || asset.category }),
        el("span", { className: "mono", text: formatBytes(asset.sizeBytes) }),
        asset.pdfSubtype ? el("span", { text: PDF_SUBTYPE_LABELS[asset.pdfSubtype] || asset.pdfSubtype }) : null,
        data.truncated ? el("span", { text: "已截断至 200 KB" }) : null),
    );
    const metaSummary = asset.metadata ? metadataText(asset) : "";
    if (metaSummary) body.appendChild(el("p", { className: "review-path", text: metaSummary }));
    const footer = [btn("关闭", closeModal, "btn primary")];

    if (asset.category === "pdf") {
      body.append(
        el("pre", { className: "code-block", text: asset.absPath }),
        el("p", { className: "muted", attrs: { style: "margin:10px 0 0;font-size:12px" }, text: "供内置 PDF 引擎按需分页核对原文。" }),
      );
      footer.unshift(btn("复制路径", () => void copyText(asset.absPath, " PDF 路径")));
    } else if (data.isBinary) {
      body.appendChild(el("p", { className: "muted", text: "二进制文件不支持文本预览。" }));
    } else {
      body.appendChild(el("pre", { className: "preview-block", text: data.content || "" }));
    }

    if (data.symbols?.length > 0) {
      body.appendChild(buildLazyInspectSection(
        `符号 (${data.symbols.length})`,
        data.symbols,
        (s) => el("tr", {},
          el("td", { className: "review-path", text: s.name }),
          el("td", { className: "review-meta", text: `${s.kind} · L${s.startLine}-${s.endLine}` }),
          el("td", { className: "review-meta mono", text: s.signature })),
      ));
    }
    if (data.registers?.length > 0) {
      body.appendChild(buildLazyInspectSection(
        `寄存器 (${data.registers.length})`,
        data.registers,
        (r) => el("tr", {},
          el("td", { className: "review-path", text: `${r.peripheral}.${r.registerName}` }),
          el("td", { className: "review-meta mono", text: r.addressOffset }),
          el("td", { className: "review-meta", text: `${r.fields?.length || 0} 位域` })),
      ));
    }

    showModal(asset.relPath, body, footer, { wide: true });
  } catch (err) {
    if (reqSeq !== inspectAssetReqSeq) return;
    showToast(`读取失败：${err.message}`, "error");
  }
}

export function openReclassifyModal(asset) {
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
