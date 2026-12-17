import {
  DISMISSED_UPDATE_KEY,
  KIND_LABELS,
  allPackEntries,
  apiJson,
  apiMutate,
  btn,
  clearNode,
  closeModal,
  copyText,
  dispatchOpenPackView,
  dispatchReloadPack,
  dispatchRenderAll,
  el,
  field,
  formatBytes,
  generatePackSlug,
  invalidatePackCache,
  makeSelect,
  openConfirmModal,
  packEndpoint,
  refreshOverview,
  showModal,
  showToast,
  state,
  svgIcon,
} from "./ui.js";

function getDismissedUpdateVersion() {
  try { return localStorage.getItem(DISMISSED_UPDATE_KEY) || ""; } catch { return ""; }
}

function dismissUpdateVersion(version) {
  try { localStorage.setItem(DISMISSED_UPDATE_KEY, version || ""); } catch {}
}

export function renderUpdateButton() {
  const node = document.getElementById("btn-check-update");
  if (!node) return;
  const current = state.updateInfo?.currentVersion || state.overview?.appVersion || "0.3.3";
  const hasUpdate = Boolean(state.updateInfo?.hasUpdate && state.updateInfo?.latestVersion);
  node.className = hasUpdate ? "btn update-pill sm" : "btn ghost sm";
  node.textContent = hasUpdate ? `新版本 v${state.updateInfo.latestVersion}` : `v${current}`;
  node.title = hasUpdate
    ? `发现 GitHub 新版本 v${state.updateInfo.latestVersion}，点击查看更新`
    : `当前版本 v${current}，点击检查 GitHub 更新`;
}

export function renderUpdateBanner() {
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
      btn("稍后", () => { dismissUpdateVersion(info.latestVersion); dispatchRenderAll(); }, "btn ghost sm"),
    ),
  );
}

export async function checkForUpdatesSilent(force = false) {
  if (state.updateChecking) return state.updateInfo;
  state.updateChecking = true;
  try {
    const info = await apiJson(`/api/update/check${force ? "?force=1" : ""}`);
    state.updateInfo = info;
    renderUpdateButton();
    if (info.hasUpdate && getDismissedUpdateVersion() !== info.latestVersion) {
      dispatchRenderAll();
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
      showToast(
        res.willRestart
          ? `已下载 v${res.latestVersion}，应用即将自动退出并静默更新后重启`
          : `已下载 v${res.latestVersion} 并启动静默更新程序`,
        "success",
      );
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

export function openUpdateModal(opts = {}) {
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
  let restarting = false;
  let pollTimer = null;
  let pollController = null;
  let polling = false;
  let lastUpdatedAt = "";
  let modalOpen = true;

  const stopPolling = () => {
    polling = false;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (pollController) {
      pollController.abort();
      pollController = null;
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
      pollController = new AbortController();
      const prog = await apiJson("/api/update/progress", { signal: pollController.signal });
      if (modalOpen && prog && prog.updatedAt !== lastUpdatedAt) {
        lastUpdatedAt = prog.updatedAt || "";
        renderProgress(prog);
      }
    } catch {}
  };
  const schedulePoll = () => {
    if (!polling || !modalOpen) return;
    pollTimer = setTimeout(async () => {
      await pollOnce();
      schedulePoll();
    }, 200);
  };

  const startDownload = async () => {
    if (busy || restarting) return;
    busy = true;
    renderModalBody();
    renderProgress({ phase: "downloading", downloadedBytes: 0, totalBytes: state.updateInfo?.assetSizeBytes ?? null, percent: 0, message: "正在连接 GitHub 下载安装包..." });
    stopPolling();
    polling = true;
    schedulePoll();
    try {
      const res = await triggerApplyUpdate();
      if (res?.willRestart) {
        restarting = true;
      }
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
    const current = info?.currentVersion || state.overview?.appVersion || "0.3.3";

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
      disabled: busy || restarting,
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
        text: restarting
          ? "正在重启更新..."
          : busy
            ? "正在下载更新..."
            : (info.canAutoInstall ? "一键下载并安装" : "打开 GitHub 下载页"),
        disabled: busy || restarting,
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

export function openCreatePackModal(mode) {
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
  if (mode === "shared") {
    const seg = el("div", { className: "segmented" });
    for (const [val, label] of [["chip", "芯片"], ["component", "外设"], ["board", "开发板"]]) {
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
      await dispatchOpenPackView(createdId);
    } catch (err) {
      showToast(`创建失败：${err.message}`, "error");
    }
  };
  form.addEventListener("keydown", (e) => { if (e.key === "Enter") void submit(); });

  const title = mode === "project" ? "新建私有项目" : "新建公共库";
  showModal(title, form, [btn("取消", closeModal, "btn ghost"), btn("创建", () => void submit(), "btn primary")]);
  setTimeout(() => nameInput.focus(), 20);
}

export function openPackSettingsModal(entry) {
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
        await dispatchReloadPack(packId);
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
        btn("导出 .zip", () => openTransferModal("export", packId), "btn sm"),
        btn("重建索引", async () => {
          try {
            const res = await apiMutate("POST", "/api/index", { packId, force: true });
            await dispatchReloadPack(packId);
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
          dispatchRenderAll();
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
      await dispatchReloadPack(packId);
      showToast("已保存设置", "success");
    } catch (err) {
      showToast(`保存失败：${err.message}`, "error");
    }
  };

  showModal(`设置 · ${cfg.name}`, body, [btn("取消", closeModal, "btn ghost"), btn("保存", () => void saveSettings(), "btn primary")]);
}

export function openMcpConfigModal() {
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

export function openTransferModal(initialTab = "export", defaultScope = null) {
  let activeTab = initialTab === "import" ? "import" : "export";
  let exportScope = defaultScope || (state.activeView === "pack" && state.activePackId ? state.activePackId : "all");
  let includeShared = true;
  let inspectedBundle = null;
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
      if (res.importedPacks.length === 1) await dispatchOpenPackView(res.importedPacks[0]);
      else if (state.activeView === "pack" && state.activePackId) await dispatchOpenPackView(state.activePackId);
      else dispatchRenderAll();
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
