<p align="center">
  <img src="docs/images/embedded-vault.png" width="92" alt="Embedded Vault 图标">
</p>

<h1 align="center">Embedded Vault MCP</h1>

<p align="center"><strong>给嵌入式工程师的本地资料库</strong></p>
<p align="center">查寄存器、读驱动、找示例，直接定位到源码行和手册页。</p>

<p align="center">
  <a href="https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.2.0/Embedded-Vault-0.2.0-windows-x64-Setup.exe"><strong>下载 Windows 安装版</strong></a>
  &nbsp; · &nbsp;
  <a href="https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.2.0/Embedded-Vault-0.2.0-windows-x64.zip">Windows 免安装版</a>
  &nbsp; · &nbsp;
  <a href="https://github.com/zlingsen7/embedded-vault-mcp/releases">全部版本</a>
</p>

---

**Embedded Vault** 让你在同一个项目里检索厂商 SDK、SVD 寄存器描述、示例工程、PDF 手册和板级笔记。桌面端可以离线使用，也可以通过 MCP 让外部 AI 助手查阅指定项目的资料，回答时附上源码行号和手册出处。

## 从一个寄存器查起

调试 SPI 时，怎么从寄存器反查示例？打开「关联检索」，输入 `SPI1.CR1`，把关联深度选为「最多 3 跳」。在这份演示工程里，可以一路追溯到示例入口。

**`main` → `StartTransfer` → `SpiWrite` → `SPI1.CR1`**

点「查看源码」可以核对具体哪一行访问了寄存器。接入 PDF-MCP 后，还能看到同一份资料中对应的手册章节、页码和正文摘录。

<p align="center">
  <img src="docs/images/multihop.png" width="620" alt="关联检索结果展示 SPI1.CR1 的 SVD 定义、驱动源码、示例调用路径和已核对的 PDF 页码">
</p>

> 图中使用自制示例和演示手册。关联路径来自静态源码分析，实际执行顺序取决于程序运行时的条件。

## 你可以用它做什么

| 手头的问题 | 在资料库里怎么查 |
| --- | --- |
| 这个 HAL 函数怎么用？ | 输入完整函数名，如 `HAL_SPI_Init`，查看定义、调用它的示例和上下文。 |
| 寄存器里的某一位代表什么？ | 用外设名和寄存器名定位 SVD 定义，查看位域、偏移和访问属性。 |
| 同一套 SDK 存了好几版，怎么只查指定版本？ | 在「关联检索」中填写已确认的芯片型号和 SDK 版本，例如 `1.28.2`。 |
| 两块板用了同款芯片，怎样分开管理引脚表？ | 两个项目共用一份芯片资料，各自保存原理图、引脚表和调试记录。 |
| 换电脑或把资料交给同事？ | 导出单个芯片包、带公共库的项目或整个资料库，生成可重新导入的 ZIP。 |

## 第一次使用

**1. 安装并打开应用。** Windows x64 版已包含运行环境，无需另装 Node.js。免安装版请完整解压，再打开 `Embedded Vault.exe`。使用 Apple 芯片的 Mac 可下载 [macOS arm64 旧版 v0.1.0](https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.1.0)，功能与 Windows v0.2.0 有差异。

**2. 建一个公共库。** 点击侧栏「公共库」旁的 **＋**，为芯片或器件建包，例如 `STM32F407`。这里的「公共」指本机多个项目可以共用，资料不会自动公开到网上。

**3. 导入自己的资料。** 打开「导入资料」，拖入文件、目录或压缩包。检查分类、版本和冲突，选择目标包，点击「确认导入」。完成索引后就可以查手册或查关联。

**4. 按项目组织资料。** 在「私有项目」里为当前板卡新建项目，在「挂载的公共库」中选中它用到的芯片和器件。引脚表和调试记录放在项目里，换板时可以继续复用公共资料。

> Windows 版本尚未进行代码签名。请从本仓库的 [正式发布页](https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.2.0) 下载，可用 [SHA-256 校验文件](https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.2.0/Embedded-Vault-0.2.0-windows-x64-SHA256SUMS.txt) 核对下载内容。

## 导入时核对版本和冲突

SDK 压缩包的文件名有时和内部版本号对不上。导入 STM32Cube 或 ESP-IDF 时，可以点「查看依据与修正」，对照发布清单、版本文件和目录名，确认厂商、系列、型号及版本。只有确认过的标签才会用于筛选。

同路径、同内容的文件会跳过写入。遇到同名但内容不同的文件，可以改名、跳过或明确选择替换。

<details>
<summary>查看示例 · 压缩包写着 1.27.0，发布清单却标明 1.28.2</summary>

![SDK 版本核对界面，列出两个候选版本及各自来源](docs/images/sdk-evidence.png)

</details>

## 查手册和页码

打开「查手册」，输入型号或文档号，再填入外设和寄存器，例如 `STM32F407`、`SPI1`、`CR1`。只导入 PDF 就能查找候选手册、复制文件路径。要查正文和页码，需要另外安装本地 **PDF-MCP**。

**只有核对过正文的结果才会标注页码。** 页码从 PDF 文件第 1 页开始计算，可能与纸面印刷页码不同。

<details>
<summary>查看手册定位示例和连接方法</summary>

![演示手册的查询结果，包含修订版、章节、PDF 第 2 页和正文摘录](docs/images/manual-lookup.png)

应用默认查找用户目录下的 `.local/bin/pdf-mcp`，Windows 对应 `.local\bin\pdf-mcp.exe`。如果安装在其他位置，可将环境变量 `EMB_PDF_MCP` 设为可执行文件的绝对路径，再重启应用和 MCP 服务。

已经用 `uvx` 缓存过 PDF-MCP 的用户也可以将该变量设为 `uvx`，应用会以离线模式启动。设为 `off` 则只查手册目录。

</details>

## 让 AI 助手查当前项目

在项目页面点击右上角的 **接入 MCP**，确认「作用域」选中当前私有项目，选择 **mcpServers JSON** 并点击「复制配置」。把配置添加到支持本地 MCP 的客户端，重新连接后可以试试下面几个问题。

> 在当前项目里查找 `HAL_SPI_TransmitReceive_DMA` 的定义和调用示例。请列出文件名和行号，并区分示例代码与驱动实现。

> 帮我查 `SPI1.CR1` 的位域和参考手册章节。如果找不到正文，就列出候选手册，不要猜页码。

> 把这次确认过的 SPI 引脚分配和排查步骤保存为当前项目的调试笔记。

选择项目范围后，助手通过这个 MCP 服务只能查询该项目及其挂载的公共库。公共资料只读，写入仅限项目笔记。**使用云端 AI 时，客户端可能将检索结果发送给模型服务商**，请按资料的保密要求选择客户端和模型。

## 资料存在哪里

Windows 默认保存在 `%USERPROFILE%\.embedded-vault`，macOS 默认保存在 `~/.embedded-vault`。安装版和免安装版共用同一用户目录，资料不会跟着免安装程序一起移动。

- **原始文件**保留在资料目录中，SQLite 保存可重建的检索索引。直接在应用外修改文件后，请点「刷新索引」。
- **备份或迁移**时，点击侧栏底部的「导出 / 导入资料库」。项目导出包可能包含本地绑定的文件，分享前请检查内容。
- **移动免安装目录**后，请重新复制 MCP 配置，让客户端使用新的程序路径。
