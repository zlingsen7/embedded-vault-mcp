---
name: embedded-vault-clean
description: 清洗和整理嵌入式原始资料（芯片手册、外设模块资料、开发板资料包、SDK、SVD、例程、原理图），自动去噪提炼为结构化 Markdown 知识卡片并一键入库到 Embedded Vault，供后续做项目时通过 MCP 精准检索。当用户要求“清洗资料”、“整理芯片/外设/开发板资料”、“把手册/压缩包扔进资料库”、“处理 inbox 里的嵌入式资料”时激活。
---

# Embedded Vault · AI 资料清洗与入库工作流

你的任务是帮嵌入式工程师把**杂乱的原始资料**（厂商网盘包、芯片 Datasheet/Reference Manual、外设模块文档、开发板原理图/例程、SDK、SVD）清洗、归类、提炼成高密度且可溯源的本地知识库，并一次性写入 Embedded Vault。

> **重要原则**：用户不想折腾复杂的软件配置、slug 命名或手动分类。由你主动完成拆包、识别、读手册、写卡片和入库，最后用简明清晰的中文向用户汇报结果。

## 工具入口

- **CLI 入口**：`node "{{CLI_BIN}}"`
- **默认资料库**：`{{VAULT_DIR}}`
- **默认待整理收件箱**：`{{INBOX_DIR}}`

（如果上面占位符尚未替换，请先在项目根目录执行 `npm run setup`，或改用 `node dist/cli.js`。）

---

## 标准执行步骤（5 步走完）

### 第 1 步：一键扫描与安全拆包

如果用户指定了目录或压缩包路径，扫指定路径；如果用户没给路径，默认扫描收件箱 `{{INBOX_DIR}}`：

```bash
node "{{CLI_BIN}}" scan "<用户指定的路径或收件箱>" --vault "{{VAULT_DIR}}"
```

- 该命令会自动安全解压 `.zip` / `.tar` / `.tar.gz` / `.tgz`（含嵌套压缩包）到临时目录，自动过滤编译产物（`Debug/`, `Release/`, `.o`, `.elf`, `.hex`, `node_modules` 等），并输出分组清单（PDF、SVD、SDK 目录、例程目录、文本说明和自动识别线索）。
- 也可以先查一下库里已有哪些包，避免重复建名：
  ```bash
  node "{{CLI_BIN}}" pack list --vault "{{VAULT_DIR}}"
  ```

### 第 2 步：划分资产角色（芯片 / 外设 / 开发板）

把扫描结果拆分成清晰的共享资料包（`slug` 统一用小写字母、数字、短横线，例如 `stm32f407`、`mpu6050`、`alientek-explorer-f407`）：

1. **`chip`（主控芯片）**：MCU / SoC / DSP（如 `stm32f407`、`esp32s3`、`gd32f303`、`ch32v307`）。包含该芯片的 Datasheet、Reference Manual、Errata、SDK 源码、SVD 文件。
2. **`component`（外设 / 传感器 / 通信模块 / 电源芯片）**：独立器件或模块（如 `mpu6050`、`w25q128`、`ssd1306`、`sx1262`、`ina226`）。包含器件手册、通信协议、独立驱动代码。
3. **`board`（开发板 / 核心板 / 评估板）**：把芯片和板载外设组合在一起的硬件板卡（如 `alientek-explorer-f407`、`esp32s3-devkitc`）。包含板级原理图、引脚分配表、跳线说明、板级例程。

> 一份厂商开发板压缩包里往往混着主控芯片文档 + 多个外设模块文档 + 开发板原理图和例程。**请主动拆分归位**：芯片文档归 `chip`，独立外设归 `component`，板级引脚图与板级例程归 `board`；如果某份资料本身很单一，直接建对应的单个包即可。

### 第 3 步：读取并“榨干”PDF 手册和零散说明

使用内置的 `extract-pdf` 命令阅读每一份重要 PDF（无需额外安装 `pdf-mcp`）：

```bash
# 1. 看总页数、书签目录和前几页概览
node "{{CLI_BIN}}" extract-pdf "<pdf绝对路径>"

# 2. 按关键词精准搜索页码（如引脚、时钟、I2C 地址、寄存器、勘误）
node "{{CLI_BIN}}" extract-pdf "<pdf绝对路径>" --search "Pinout" --limit 15
node "{{CLI_BIN}}" extract-pdf "<pdf绝对路径>" --search "SPI_CR1" --limit 10

# 3. 精准读取关键页码范围
node "{{CLI_BIN}}" extract-pdf "<pdf绝对路径>" --pages "1-4,25-28"
```

**阅读与溯源铁律**：
- **严禁猜测**：绝对不要编造引脚号、寄存器偏移、I2C 地址、供电电压或 PDF 页码。所有参数必须来自你实际读到的手册正文、SVD、源码或原理图文档。
- **标明出处**：在清洗后的知识卡片里，关键规格与章节尽量注明出处，例如 `[STM32F407VG_DS.pdf p.45]` 或 `[RM0090.pdf p.860]`。
- **处理扫描版 PDF**：如果 `extract-pdf` 提示 `likelyScanned`（无文本层），不要瞎编内容，请在卡片里明确标注「该手册为扫描版，未能提取文字层，已保留原始 PDF 路径备查」。
- **合理控量**：几百上千页的 Reference Manual 不必逐页通读——先提取完整目录做成 `03-manual-index.md` 速查表，再重点读概览、时钟/供电、常用外设章节即可。

### 第 4 步：撰写标准化清洗知识卡片

为每个识别出的资料包编写简洁、高密度的 Markdown 卡片（放在 `notes` 中，做项目时 MCP 会第一时间检索到它们）：

#### 芯片包 (`kind: "chip"`) 推荐卡片
- `00-overview.md`：型号、内核/架构、主频、Flash/RAM、封装变体、供电范围、已入库 SDK/SVD/手册清单。
- `01-pins-and-clock.md`：启动模式引脚（BOOT0/1 等）、调试接口（SWD/JTAG）、电源与参考电压引脚、主时钟/PLL 要点。
- `02-peripherals-and-drivers.md`：常用外设汇总（UART/SPI/I2C/CAN/ADC/TIM/DMA 等）、SDK 初始化套路、关键驱动头文件与例程入口。
- `03-manual-index.md`：各 PDF 手册的文档号、版本、以及整理好的**章节 → PDF 页码速查表**。
- `04-errata-and-gotchas.md`（如有勘误或已知坑）：硅片勘误要点、高频踩坑与规避方法。

#### 外设器件包 (`kind: "component"`) 推荐卡片
- `00-overview.md`：器件功能、工作电压、逻辑电平（是否 5V 耐压）、通信接口（I2C 地址 / SPI 模式与最高速率 / UART 波特率）。
- `01-pins-and-wiring.md`：完整引脚定义表、上拉电阻/去耦电容/片选/复位接线要求。
- `02-registers-and-protocol.md`：核心寄存器/命令帧/读写时序、初始化序列、常见数据换算公式。
- `03-driver-and-gotchas.md`：参考驱动源码位置、例程清单、常见通信失败排查要点。

#### 开发板包 (`kind: "board"`) 推荐卡片
- `00-overview.md`：开发板名称、主控芯片（标注对应的 `chip:<slug>`）、板载外设清单（标注对应的 `component:<slug>`）、供电与烧录调试方式。
- `01-pinmap.md`：完整板级引脚分配表（LED / 按键 / 调试串口 / SPI / I2C / Flash / 屏幕 / 排针 → MCU 具体引脚与复用冲突说明）。
- `02-examples-and-bringup.md`：已入库例程清单、拨码开关/跳线帽配置、上电调试注意事项。

> 按实际资料内容裁剪卡片即可，没有对应信息就不必硬写空卡片。

### 第 5 步：生成入库清单并一键执行 `ingest`

把整理结果写成一个临时 JSON 文件（例如 `<临时目录>/ingest-plan.json`），结构如下：

```json
{
  "version": 1,
  "packs": [
    {
      "kind": "chip",
      "slug": "stm32f407",
      "name": "STM32F407VG",
      "description": "ARM Cortex-M4 168MHz, 1MB Flash, 192KB RAM",
      "notes": [
        { "relPath": "00-overview.md", "content": "# STM32F407VG 概览\n..." },
        { "relPath": "03-manual-index.md", "content": "# 手册页码索引\n..." }
      ],
      "files": [
        {
          "source": "/abs/path/to/STM32F407.svd",
          "category": "svd"
        },
        {
          "source": "/abs/path/to/RM0090.pdf",
          "category": "pdf",
          "pdfSubtype": "reference_manual",
          "metadata": {
            "vendor": "ST",
            "series": "STM32F4",
            "model": "STM32F407"
          }
        },
        {
          "source": "/abs/path/to/Drivers",
          "category": "sdk",
          "targetRel": "STM32CubeF4_1.28.2/Drivers",
          "metadata": {
            "vendor": "ST",
            "series": "STM32F4",
            "sdk": "STM32CubeF4",
            "version": "1.28.2"
          }
        }
      ]
    },
    {
      "kind": "component",
      "slug": "mpu6050",
      "name": "MPU6050 六轴 IMU",
      "description": "I2C 3轴加速度+3轴陀螺仪，地址 0x68/0x69",
      "notes": [
        { "relPath": "00-overview.md", "content": "# MPU6050 概览\n..." }
      ],
      "files": [
        { "source": "/abs/path/to/MPU-6000-Datasheet.pdf", "category": "pdf", "pdfSubtype": "datasheet" }
      ]
    },
    {
      "kind": "board",
      "slug": "explorer-f407",
      "name": "STM32F407 探索者开发板",
      "description": "主控 STM32F407ZGT6，板载 W25Q128/LED/串口/LCD",
      "notes": [
        { "relPath": "00-overview.md", "content": "# 探索者 F407 概览\n..." },
        { "relPath": "01-pinmap.md", "content": "# 引脚分配表\n..." }
      ],
      "files": [
        { "source": "/abs/path/to/Board_Schematic.pdf", "category": "pdf", "pdfSubtype": "schematic" },
        { "source": "/abs/path/to/Examples", "category": "example" }
      ]
    }
  ],
  "projects": [
    {
      "slug": "smart-car",
      "name": "智能小车",
      "description": "可选：项目简介",
      "uses": {
        "chips": ["stm32f407"],
        "components": ["mpu6050"],
        "boards": ["explorer-f407"]
      },
      "workspacePath": "/abs/path/to/workspace",
      "syncWorkspace": true
    }
  ],
  "archiveInbox": false,
  "archiveSources": []
}
```

然后执行一键入库（自动建包、写入清洗笔记、过滤垃圾并复制原始源码/SVD/例程/PDF、写入已确认元数据、刷新 SQLite 全文索引）：

```bash
node "{{CLI_BIN}}" ingest "<plan.json路径>" --vault "{{VAULT_DIR}}"
```

**注意事项**：
- **收件箱归档开关**：模板默认 `"archiveInbox": false`（避免整理外部目录时误动收件箱）；**仅当本次整理的是收件箱 `{{INBOX_DIR}}`** 时，才把 `"archiveInbox": true`（或追加 `--archive-inbox`），或用 `"archiveSources": ["/abs/path/in/inbox/..."]` 仅归档指定条目。入库无冲突成功后会自动把已处理的收件箱资料移动到 `{{INBOX_DIR}}/_done/YYYY-MM-DD/`，保留原件不删除。
- **`projects` 字段说明**：如果不需要建项目可留空数组 `"projects": []`；若需建项目或更新挂载，每个条目支持 `slug`（必填）、`name`（必填）、`description`（可选）、`uses`（可选，含 `chips` / `components` / `boards` 字符串数组）、`workspacePath`（可选，本地代码工作区目录）、`syncWorkspace`（可选布尔值，为 `true` 时将 `.embedded-mcp.yaml` 同步到工作区）。
- 如果原始文件需要覆盖已有同名旧文件，可在对应 file 条目加 `"replace": true`；默认不覆盖冲突文件以保证安全。
- `notes` 里的 `content` 如果太长，也可以先写成 `.md` 文件再用 `"sourceFile": "/abs/path/to/file.md"` 引用。
- 如果用户同时说明了当前正在做的项目（例如“我准备用这些做一个智能小车项目”），可以顺手在 `projects` 里建好项目并挂载对应的 `chips` / `components` / `boards`，再用 `node "{{CLI_BIN}}" mcp-config --vault "{{VAULT_DIR}}" --project <slug>` 输出一条可直接执行的 MCP 接入命令给用户！

---

## 完成后如何向用户汇报

用简洁直观的中文总结：
1. **已入库资料包**：列出本次新建/更新了哪些芯片、外设、开发板，以及每个包生成的清洗卡片名称。
2. **保留的原始资料**：说明保留了哪些 SDK、SVD、例程、PDF，过滤掉了多少垃圾/编译产物。
3. **需要留意的异常**：如有扫描版 PDF、缺原理图、未解压的 `.rar/.7z`（提示用户先手动解压一次）等，明确提醒。
4. **下一步提示**：告诉用户接下来开项目时怎么挂载这些库，或直接给出对应的 `claude mcp add` / `codex mcp add` 命令。
