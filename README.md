# Embedded Vault MCP

Local embedded firmware knowledge vault, offline maintenance web panel, and anti-bloat stdio MCP server for MCU SDKs, CMSIS-SVD register maps, example trees, board notes, and PDF path catalogs.

## Requirements

- Node.js `>= 22.5.0` (uses built-in `node:sqlite` FTS5 and native `FormData` parsing)
- npm

## Setup

Install dependencies and compile the TypeScript build:

```sh
npm install
npm run build
```

Run the test suite to verify SQLite FTS5 indexing, archive ingestion, stdio MCP isolation, and the panel HTTP API:

```sh
npm test
```

Optionally expose `emb-vault` and `emb-vault-mcp` on your `PATH`:

```sh
npm link
```

## Shared and private vault model

All knowledge lives in one local vault directory (default `~/.embedded-vault`, override with `--vault <dir>` or `EMB_VAULT_DIR`):

```text
<vault>/
  vault.yaml
  .index/vault.db
  shared/
    chips/<slug>/          # sdk/, svd/, examples/, notes/, pdfs/
    components/<slug>/     # sdk/, svd/, examples/, notes/, pdfs/
  projects/<slug>/         # private board notes, schematics, project code
```

- **Shared packs (`chip:<slug>`, `component:<slug>`)** store reusable chip HAL headers, CMSIS-SVD files, vendor examples, silicon errata, and external component drivers.
- **Private projects (`project:<slug>`)** store board-specific pinouts, schematics, and firmware code. Each project mounts only the shared chips and components listed in its `uses` block.
- **Scope isolation & lock.** When the MCP server starts with `--project <slug>`, `--workspace <dir>` (with `.embedded-mcp.yaml`), or `--pack <packId>`, scope is pinned: queries see only in-scope packs, and per-call arguments cannot switch projects, switch workspaces, or access unmounted packs (narrowing to an already-mounted `packId` remains allowed).

## Web maintenance panel

Start the local web workbench (bound to `127.0.0.1` by default):

```sh
emb-vault panel --vault ~/.embedded-vault --port 4173
```

Without `npm link`, run the compiled binary directly:

```sh
node dist/cli.js panel --vault ~/.embedded-vault --port 4173
```

Open `http://127.0.0.1:4173` in a browser. The UI uses zero external CDNs and runs fully offline.

1. **Create projects and shared packs.** Add private `project` entries and shared `chip` or `component` packs in the sidebar (`私有项目` / `公共库`).
2. **Import and classify.** Drag and drop files, folders, or archives (`.zip`, `.tar.gz`, `.tgz`, `.tar`), or scan a local disk path. The staging table extracts supported archives safely, skips OS and build junk (`__MACOSX/`, `.git/`, `.o`, `.elf`), classifies files (`sdk`, `svd`, `example`, `note`, `pdf`, `ignore`), and lets you adjust any row before committing to SQLite. Archives using `.rar`, `.7z`, `.bz2`, and `.xz` emit a warning to repackage.
3. **Maintain assets and notes.** Filter pack files by category, inspect indexed C/C++ symbols and SVD register bit fields, edit Markdown, CSV, or TXT notes inline in `notes/`, move files between shared and private packs, mount shared packs onto a private project, or manage metadata and `.embedded-mcp.yaml` sync in pack settings.
4. **Export and import portable `.zip` bundles.** Click the package icon in the sidebar footer (`导出 / 导入资料库`) or `导出 .zip` in pack settings to back up the full vault, share a single chip/component pack, or export a private project with its mounted shared packs. Dropping an exported `.zip` bundle into the **导入资料** dropzone opens the bundle preview directly with `合并`, `跳过已有`, or `覆盖` conflict handling.
5. **Generate client config.** Click **接入 MCP** in the titlebar to copy scoped `mcpServers` JSON or `.embedded-mcp.yaml` configs.

## CLI commands

```text
emb-vault panel   [--vault <dir>] [--port 4173] [--host 127.0.0.1]
emb-vault index   [--vault <dir>] [--pack <packId>] [--force]
emb-vault status  [--vault <dir>]
emb-vault export  [--vault <dir>] [--pack <packId>] [--no-shared] [-o|--out <file.zip>]
emb-vault import  <file.zip> [--vault <dir>] [--conflict merge|skip|overwrite]
emb-vault mcp     [--vault <dir>] [--project <slug>] [--workspace <dir>] [--pack <packId>]
emb-vault-mcp     [--vault <dir>] [--project <slug>] [--workspace <dir>] [--pack <packId>]
```

- `emb-vault index` hashes file contents with SHA-256 and re-indexes only changed, new, or deleted assets unless `--force` is passed.
- `emb-vault status` prints pack counts and indexed totals from `vault.db`.
- `emb-vault export` writes a portable `.zip` bundle (full vault, `--pack chip:<slug>`/`component:<slug>`, or `--pack project:<slug>` including mounted shared packs unless `--no-shared` is passed).
- `emb-vault import` validates and imports a `.zip` bundle with `--conflict merge|skip|overwrite` (default `merge`) and re-indexes every imported pack.
- `emb-vault mcp` and `emb-vault-mcp` run the stdio JSON-RPC MCP server.

## MCP tools and token budgets

The server exposes 8 tools (7 read-only tools and 1 guarded private note writer) with a measured `tools/list` schema footprint of 1,207 tokens (1,418 tokens including server instructions):

| Tool | Purpose | Budget / safety guard |
| --- | --- | --- |
| `get_platform_overview` | Mounted packs, peripherals, note outline, PDF paths | 3,800 chars; collapses PDFs when count > 15 |
| `lookup_symbol` | Exact and FTS5 C/C++ function, struct, enum, macro search | 4,800 chars; max 10 results with line refs |
| `lookup_register` | CMSIS-SVD peripherals, register offsets, bit-field tables | 4,000 chars; table or bit-field view |
| `search_examples` | L2 example cards with summary, tags, and `keyFiles` refs | 3,200 chars; never dumps raw example source |
| `read_source` | Bounded line-numbered source or note slice | 6,800 chars; max 150 lines; strips license headers |
| `search_code` | Regex or literal line search across SDK and example files | 4,000 chars; skips files > 2 MB; 1-line context |
| `get_board_notes` | Note section search or full TOC | 4,800 chars; private project notes rank first |
| `save_project_note` | Write or append a note in the active private project's `notes/` | 256 KB max; allowlisted text extensions; non-empty content |

### MCP security red lines

- **Pinned scope lock.** Servers pinned via `--project`, `--workspace`, or `--pack` reject cross-project, cross-workspace, and out-of-scope `packId` overrides on both read and write tools.
- **Read-only shared packs.** Shared `chip:*` and `component:*` packs cannot be modified via MCP; `save_project_note` writes only to existing private `project:*` packs and never auto-creates projects.
- **Strict `notes/` jail.** `save_project_note` rejects `..` traversal, symlinks, absolute paths, and null bytes, restricts extensions to `.md`, `.markdown`, `.txt`, `.csv`, `.tsv`, `.yaml`, and `.yml`, forbids empty content, and caps files at 256 KB.
- **No agent deletion.** MCP tools cannot delete vault files, packs, or notes.

## MCP client configuration

Add the server to Antigravity (`mcp_config.json`), Cursor (`.cursor/mcp.json`), or Claude Desktop (`claude_desktop_config.json`), or copy the generated JSON from the **接入 MCP** modal in the panel:

```json
{
  "mcpServers": {
    "embedded-vault": {
      "command": "node",
      "args": [
        "/abs/path/to/embedded-vault-mcp/dist/mcp-bin.js",
        "--vault",
        "/abs/path/to/.embedded-vault",
        "--project",
        "drone-fc"
      ]
    }
  }
}
```

To share workspace-scoped configuration across machines or a repository, place `.embedded-mcp.yaml` at the firmware project root (or export it from the panel) and pass `--workspace <dir>` instead of `--project`:

```yaml
project: drone-fc
name: Drone Flight Controller
uses:
  chips:
    - stm32f407
  components:
    - mpu6050
local_assets:
  sdk:
    - drivers
  notes:
    - docs/pinout.md
```

## Pairing with `pdf-mcp`

`embedded-vault-mcp` does not extract or stream raw PDF text into tool responses. Instead, it classifies PDFs (`datasheet`, `reference_manual`, `schematic`, `errata`, `app_note`, `general`) and prints their exact filesystem `absPath` in `get_platform_overview`. When an agent needs electrical tables, timing diagrams, or schematic pages, it reads the `absPath` from `get_platform_overview` and passes that path directly to `pdf-mcp`.
