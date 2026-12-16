<p align="center">
  <img src="docs/images/embedded-vault.png" width="92" alt="Embedded Vault 图标">
</p>

<h1 align="center">Embedded Vault MCP</h1>

<p align="center"><strong>先让 AI 替你清洗芯片、外设和开发板资料，做项目时再直接调用 MCP 查库</strong></p>

---

## 为什么改成两步流程？

厂商和网盘里的嵌入式资料通常很乱：几百页 PDF 手册、多层压缩包、原理图、例程、SDK 和编译垃圾混在一起。人工建库、手动分类、手动核对版本太费劲。

现在的用法非常简单，**全程零 API Key 配置**，直接复用你手头的 **Claude Code / Codex**：

```
原始杂乱资料（芯片手册 / 外设模块 / 开发板包 / SDK / SVD / 原理图）
        │
        ▼  ① 丢进文件夹，对 Claude Code / Codex 说一句“帮我清洗入库”
AI 自动拆包 · 过滤垃圾 · 读 PDF 提炼知识卡片 · 自动分芯片/外设/开发板入库
        │
        ▼  ② 开新项目时，挂上需要的芯片/外设/开发板，接入 MCP
写代码时 AI 优先查清洗好的精华卡片，再按需精准核对源码行号和寄存器定义
```

---

## 3 步快速上手

### 第 1 步：初始化（只做一次）

在项目目录下运行：

```bash
npm install
npm run setup
```

这一条命令会自动帮你做好 3 件事：
1. 创建本地资料库 `~/.embedded-vault` 以及 **待整理收件箱** `~/.embedded-vault/inbox`；
2. 自动把 **AI 资料清洗技能（`embedded-vault-clean`）** 安装到 Claude Code（`~/.claude/skills/`）和 Codex（`~/.codex/skills/`）；
3. 直接打印出接入 MCP 的一键命令。

### 第 2 步：把资料全部扔给 AI 清洗并入库

把你手头的芯片 Datasheet/参考手册、外设传感器资料、开发板压缩包、SDK、SVD **统统丢进 `~/.embedded-vault/inbox`**（或者直接保留在你电脑任意文件夹里，不用提前整理！）。

然后打开 **Claude Code** 或 **Codex**，直接说：

> 帮我把 `C:\Users\你的用户名\.embedded-vault\inbox`（或 `D:\我的STM32资料`）里的芯片、外设和开发板资料全部清洗整理并入库。

AI 会自动完成：
- 安全解压 `.zip` / `.tar.gz`（含嵌套压缩包），过滤 `Debug/`、`Release/`、`.o`、`.elf` 等编译垃圾；
- 自动区分 **芯片（`chip`）**、**外设/模块（`component`）** 和 **开发板（`board`）** 并建包；
- 使用内置 PDF 解析工具（**无需额外安装 `pdf-mcp`**）读取手册目录和关键章节，提炼出干净的 Markdown 知识卡片（概览、引脚/时钟/接线、外设驱动要点、手册章节页码索引、勘误坑点），同时保留原始 SDK 源码、SVD 和 PDF 供核对；
- 自动写入本地库并重建 SQLite 检索索引。

### 第 3 步：做项目时接入 MCP

在终端执行 `npm run mcp-config`（或运行 `npm run setup` 时打印的那条命令），复制对应客户端的一键接入命令执行一次即可：

- **Claude Code**：`claude mcp add embedded-vault -- node "<路径>/dist/mcp-bin.js" --vault "<资料库路径>"`
- **Codex**：`codex mcp add embedded-vault -- node "<路径>/dist/mcp-bin.js" --vault "<资料库路径>"`

如果想把某个项目限定在特定芯片/外设/开发板范围内，先建项目挂载再用 `--project` 生成命令：

```bash
node dist/cli.js project create smart-car --name "智能小车" --chips stm32f407 --components mpu6050 --boards explorer-f407
node dist/cli.js mcp-config --project smart-car
```

接入后，写嵌入式代码时就可以直接问 AI：
> 查一下这个项目里开发板的 SPI 引脚分配，以及 `HAL_SPI_TransmitReceive_DMA` 的定义和例程。
> 帮我查 `SPI1.CR1` 的位域定义和对应的参考手册页码。
> 把这次调通的引脚和排查坑点记到当前项目的笔记里。

---

## 可选：打开可视化面板查看资料库

如果你更习惯用界面浏览已经入库的芯片、外设、开发板和清洗好的知识卡片，或者一键复制 MCP 命令，可以启动本地面板：

```bash
npm run panel
```

浏览器打开提示的地址即可查看全部资料包、阅读 AI 清洗好的卡片、管理项目挂载和一键复制 Claude Code / Codex 的 MCP 命令。

---

## 常用命令行速查（主要供 AI 技能自动调用）

| 命令 | 作用 |
| --- | --- |
| `npm run setup` | 初始化资料库与收件箱，自动安装 Claude Code / Codex 清洗技能 |
| `node dist/cli.js scan <路径>` | 扫描并安全解压杂乱资料目录/压缩包，输出清单 |
| `node dist/cli.js extract-pdf <文件.pdf>` | 内置读取 PDF 页数、目录书签、正文页范围（`--pages`）或关键词搜索（`--search`） |
| `node dist/cli.js ingest <plan.json>` | 按 AI 生成的清单一次性建包、写知识卡片、复制源码/SVD/PDF 并刷新索引 |
| `node dist/cli.js pack list` | 查看库里现有的芯片、外设、开发板和项目 |
| `node dist/cli.js project create/mount` | 创建项目并挂载对应的芯片、外设、开发板 |
| `node dist/cli.js mcp-config` | 打印 Claude Code / Codex / JSON 的 MCP 接入配置 |
| `node dist/cli.js status` | 查看资料库路径、收件箱路径和索引统计 |
| `node dist/cli.js export` / `import` | 打包导出整个库或单个资料包（`.zip`），方便换电脑或分享给同事 |

---

## 资料存在哪里？

- Windows 默认：`%USERPROFILE%\.embedded-vault`（待整理收件箱在 `inbox\`）
- macOS / Linux 默认：`~/.embedded-vault`（待整理收件箱在 `inbox/`）
- 所有 AI 清洗好的 Markdown 知识卡片和保留的原始资料都明文保存在本地文件夹里，SQLite 索引可随时重建；支持一键导出 `.zip` 备份或交给同事。
