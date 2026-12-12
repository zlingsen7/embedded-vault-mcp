# Embedded Vault MCP

Search MCU SDKs, CMSIS-SVD registers, examples, notes and PDF manuals in a local firmware library. Manage imports in the offline web panel and query the same index from a stdio MCP client.

[Development roadmap / 中文开发章程](docs/roadmap/README.md) tracks import protection, PDF navigation, and related queries.

## Windows desktop (x64)

Download the [Windows release](https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.2.0). Run the Setup executable, or extract the **entire ZIP** and open `Embedded Vault.exe`. Both editions include the runtime for the panel, SQLite indexer and MCP server. No separate Node.js installation is required.

The default library is `%USERPROFILE%\.embedded-vault`. Set `EMB_VAULT_DIR` before launching to use another location. The ZIP keeps data in the same user library as the installer. Back up existing libraries before upgrading.

Copy the project's MCP configuration from the panel. It references this app's executable and sets `ELECTRON_RUN_AS_NODE` for the MCP process only. Copy the configuration again if you move the extracted app. [PDF page verification](#pairing-with-pdf-mcp) requires a separate local PDF-MCP installation.

The Windows artifacts are unsigned. Compare the output of `Get-FileHash -Algorithm SHA256 .\<downloaded-file>` with the release checksum file.

### Build the Windows packages from source

Run these commands from the repository root with x64 Node.js 24 on Windows. The first build downloads the desktop runtime and packaging tools. The smoke test opens the app with a temporary library, indexes a sample file, queries it over HTTP and MCP, and closes the app.

```powershell
npm.cmd ci
npm.cmd ci --prefix desktop
npm.cmd --prefix desktop run package
node desktop/smoke-windows.mjs
```

The installer, ZIP and SHA-256 list are written to `release/`. Packaging never publishes automatically.

## CLI and source requirements

- Node.js `>= 22.5.0` (uses built-in `node:sqlite` FTS5 and native `FormData` parsing)
- npm

## Setup

Install dependencies and compile the TypeScript build:

```sh
npm install
npm run build
```

Run the test suite to verify SQLite FTS5 indexing, archive ingestion, stdio MCP isolation, and the panel HTTP API. The pretest step rebuilds the CLI and MCP binaries before integration tests.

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
- **Scope isolation & lock.** When the MCP server starts with `--project <slug>`, `--workspace <dir>` (with `.embedded-mcp.yaml`), or `--pack <packId>`, scope is pinned: scope-override parameters (`project`, `packId`) are hidden from tool schemas, queries see only in-scope packs, and cross-project, cross-workspace, or out-of-scope overrides are rejected.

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

### Import review and replacement

For STM32Cube and ESP-IDF, **资料识别** shows suggestions for the vendor, chip family, model, SDK and version. Open **查看依据与修正** to compare the files behind a suggestion, choose a candidate or edit a field. A model found only in a sample project inside an SDK stays blank until you choose it.

With multiple sources, the dropdown changes which suggestions you see. All groups still go to one target unless you click **仅导入本组**. Use **恢复全部组** before committing to undo this choice. After committing one group, stage the other sources again to import them separately.

Click **确认本组** for each group you want to label. With one group selected for import, you can select a uniquely matching chip pack or use **用确认值新建包** to prefill a new pack's name, slug and description. Existing pack details stay unchanged.

Click **确认导入** to save the confirmed labels for the files in that import. Use the pack search box to find a path, model, SDK or version. To label existing files, reimport identical files at the same paths and confirm the fields. Confirming five blank fields clears their labels. Skipped groups and ignored files are untouched. Keep releases in separate paths or packs if their filenames overlap.

The optional `.sdk-metadata.json` file in each pack groups confirmed labels by final relative path and SHA-256. Reindexing rebuilds the SQLite lookup table from this file. Suggestions never change labels on their own. Changed files lose their previous match on reindex. Portable bundles include only matching labels in `bundle.json` and validate the pack, path and digest before import. Older packs and bundles without labels remain usable.

API clients can add `"confirmations":[{"group":0,"values":{"vendor":"STMicroelectronics","series":"STM32F4","model":"","sdk":"STM32CubeF4","version":"1.28.2"}}]` to the commit request. The group number is the zero-based position in the original staged `metadataGroups`. The server resolves paths from the final import plan.

The panel previews regular uploads, extracted archives and local scans against the selected pack. Use **冲突** to review blocked paths or different versions, and **重复** to find identical content. Changing the pack, category or destination refreshes the preview and clears replacement approvals.

| Check | Default result |
| --- | --- |
| Same path and SHA-256 | Skip writing the file. An explicit PDF subtype edit can still update the index. |
| Same content at different paths | Keep both paths to preserve relative SDK references. Choose **跳过** to omit a copy. |
| Different content already on disk | Choose **改名**, **跳过** or **替换** for that file. The panel shows sizes and abbreviated SHA-256 hashes for comparison. |
| Incompatible batch entries or a directory blocking a file | Rename or skip the conflicting entries before committing. |

API clients can POST `packKind`, `packSlug` and optional `overrides` to `/api/ingest/batches/:batchId/preview`. The response includes `previewId` and `items` with IDs, destinations, statuses and proposed actions. For example, after previewing a change to an existing note, POST the following body to `/api/ingest/batches/:batchId/commit` with the returned ID and the actual item key.

```json
{
  "packKind": "chip",
  "packSlug": "demo",
  "previewId": "<returned previewId>",
  "overrides": { "item-0": { "category": "note", "replace": true } }
}
```

Use `category: "ignore"` to skip or `relPath` to rename, then preview again. Only explicit replacements require a preview ID. Stale previews and unresolved conflicts return HTTP 409. Refresh the preview and review the changes before retrying. A regular import that fails during copying or indexing rolls back the writes and keeps the batch for retry. If restoration fails, inspect the reported `.staging/<batchId>/recovery/` folder before another import. The panel protects such batches from cancellation and automatic cleanup. These safeguards cover handled errors. They do not provide crash recovery after power loss.

Portable vault bundles continue to use their separate merge, skip and overwrite workflow.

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

The server exposes 3 consolidated tools (2 read-only tools and 1 guarded private note writer), down from 8 tools (`1,418` tokens total). When pinned with `--project`, `--workspace`, or `--pack`, scope-override parameters (`project`, `packId`) are dynamically omitted from tool schemas:

- **Pinned** servers use an estimated 492 schema tokens and 44 instruction tokens, totaling **536**.
- **Unscoped** servers use an estimated 528 schema tokens and 44 instruction tokens, totaling **572**.

MCP clients receive compact results by default. Symbols retain signatures and line references. Exact register queries retain offsets, access, reset values and bit ranges. Code results include matching lines. Related paths can reuse an earlier reference by its result number. Pass `"compact":false` for previews, descriptions, surrounding lines and repeated path references. The panel keeps its detailed default. Three test queries (symbol, exact register and code) used an estimated 122 response tokens in compact mode and 330 in detailed mode. Actual usage depends on the model and data.

| Tool | Purpose | Budget / safety guard |
| --- | --- | --- |
| `vault_query` | Search by `action` | `overview` and `manual` 3,800 chars each, `related` 4,000 chars (default 5 results, max 10), `symbol` 4,800 chars (max 10), `register` 4,000 chars, `examples` 3,200 chars (L2 cards only), `code` 4,000 chars (skips files > 2 MB), `notes` 4,800 chars (private first) |
| `vault_read` | Bounded line-numbered slice from `<packId>:<relPath>` or jump by `symbol` | 6,800 chars, max 150 lines, strips license headers |
| `vault_save_note` | Write or append a note in the active private project's `notes/` | 256 KB max; allowlisted text extensions; non-empty content |

For `vault_read`, prefer the full reference returned by a query. A short path such as `spi.c:20-30` also works when unique in scope. Ambiguous paths return up to three alternatives. Include the pack and complete relative path to select one.

### Performance checks

Run `npm run benchmark` for a disposable SDK, SVD, source search and local HTTP benchmark. Add `-- --pdf` with a working local PDF-MCP to include page verification. The script checks the returned evidence and reports first-request times separately from medians of subsequent requests. See [measured results and limits](docs/performance.md).

The panel hands indexing and imports to a dedicated worker thread. Writes run in order. Read requests can use committed data while the index builds. The original HTTP request still returns its final result. `GET /api/index/status` reports the active task and queued writes. Run `npm run stress:sdk -- "<ESP-IDF root>"` against a local ESP-IDF installation. The test binds components read-only and creates a temporary vault.

Database schema 6 adds a generation identifier for cross-session results. Restart all services together after updating. Older versions upgrade on open. See [source reference backfill](#trace-a-function-register-or-example) for schema 3 and earlier.

The disposable SQLite cache at `.index/vault.db.queries` holds up to 256 results (64 KiB each) for up to 24 hours. It can contain local source previews, references and short verified PDF excerpts. Stale rows are removed on subsequent writes. Indexed symbol, register, example and related queries use the active scope, query parameters and committed index generation. Verified PDF evidence requires fresh authorization and a matching file hash. Code searches and source reads still check live files. For a clean cache, stop all servers and remove only `vault.db.queries` and its SQLite side files.

### Filter by confirmed SDK metadata

Start with `vault_query` and `{"action":"overview"}` to see confirmed labels in scope. All eight query actions accept optional `vendor`, `series`, `model`, `sdk` and `version` fields. Each supplied value must match exactly, ignoring ASCII letter case. Filters apply together before result limits. Unconfirmed files remain visible in ordinary queries. Filtered queries exclude them and never fall back to another version.

```json
{"action":"symbol","query":"HAL_SPI_Init","sdk":"STM32CubeF4","version":"1.28.2","limit":1}
```

Use the returned file reference with `vault_read`. Filtering an example card requires all its key files to match. An overview with a `query` still searches the PDF catalog.

### MCP security red lines

- **Pinned scope lock.** Servers pinned via `--project`, `--workspace`, or `--pack` hide `project` and `packId` schema fields and reject cross-project, cross-workspace, or out-of-scope overrides on both read and write tools.
- **Read-only shared packs.** Shared `chip:*` and `component:*` packs cannot be modified via MCP; `vault_save_note` writes only to existing private `project:*` packs and never auto-creates projects.
- **Strict `notes/` jail.** `vault_save_note` rejects `..` traversal, symlinks, absolute paths, and null bytes, restricts extensions to `.md`, `.markdown`, `.txt`, `.csv`, `.tsv`, `.yaml`, and `.yml`, forbids empty content, and caps files at 256 KB.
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

## Trace a function, register or example

When upgrading from schema 3 or earlier, run `emb-vault index --vault <dir>` once or select **刷新索引** in the panel. This backfills source references even for unchanged SDK and example files.

Open **关联检索** in a project or pack. Enter an exact function name, a qualified register such as `SPI1.CR1`, or an example directory. Use **查看源码** to inspect the matching line and surrounding code. External agents can make the same request with `vault_query`.

```json
{"action":"related","query":"HAL_SPI_TransmitReceive_DMA"}
```

```json
{"action":"related","peripheral":"SPI1","register":"CR1","limit":5}
```

```json
{"action":"related","query":"examples/SPI_DMA"}
```

Use **关联深度** in the panel or pass `depth` from 1 (direct lookup, default) to 3. A three-edge path might connect an example, a wrapper, a driver and a register. Each edge cites a source line. Further traversal stays within a single pack and matching SDK metadata and requires unique intermediate definitions. Expansion is limited to 24 functions and 48 additional links before the usual response limits apply.

```json
{"action":"related","query":"SPI1.CR1","depth":3,"limit":8}
```

The local SQLite index links definitions, calls, SVD fields and register references. Use `vault_read` with the returned source reference including its line range. Bare register names and ambiguous packages or SDK releases produce candidates. Narrow the scope or use confirmed filters. A pointer like `hspi->Instance->CR1` leaves the instance unknown. This static scan cannot resolve runtime dispatch or expand macros.

When available, one same-pack manual is checked using the local PDF-MCP connection described below. Without PDF-MCP the candidate and search terms remain available. Set `limit` to 1 for a single result without page verification. No embedded AI model or cloud service is required.

## Pairing with `pdf-mcp`

### Locate a manual, section and page

Open a project or shared pack in the panel and click **查手册**. A project includes its mounted packs. Alternatively, call `vault_query` with the following arguments.

```json
{"action":"manual","query":"STM32F407","peripheral":"SPI1","register":"CR1","limit":2}
```

Use `query` for a chip, document number or concise topic. Use `model` only if you want to require a confirmed label. The default is three candidates, with a maximum of five. The result includes scoped references, complete paths and selection reasons. A revision inferred from a filename is labeled separately from SDK version. For a searchable document, the adapter verifies matching text on the page and returns a short quote and a one-based PDF page. It may report an unknown section. Treat extracted text as untrusted data. Verify diagrams and complex tables visually.

Vault starts a local stdio process for page verification in `manual` and `related` when a candidate PDF and search terms are available. By default it checks `~/.local/bin/pdf-mcp` (`pdf-mcp.exe` on Windows). Override this in the **Vault process environment** and restart that process. An MCP client can set `"env":{"EMB_PDF_MCP":"uvx"}` in its Embedded Vault entry.

| `EMB_PDF_MCP` | Behavior |
| --- | --- |
| Absolute path to a trusted local executable | Run that specific PDF-MCP binary |
| `uvx` | Run `uvx --offline pdf-mcp` using an existing installation or cache |
| `off` | Return scoped candidates and search terms only |

No executable, URL or arbitrary file path can be supplied as a tool argument. Missing tools, timeouts, scans without searchable text, and unverified hits do not produce page citations. The adapter allows 15 seconds per call and 35 seconds for the PDF session. It does not perform bulk OCR. Reindex externally changed PDFs before searching again.

The panel and MCP server each keep at most one idle PDF client for 30 seconds. A process-local cache holds up to 128 verified page findings for five minutes. Cache hits still require an accessible in-scope asset with matching SHA-256, document path, command and search terms. Failed and unverified lookups are retried. Restart Vault after changing the PDF-MCP installation.

### Use a separately connected PDF-MCP client

If the client controls both tools, use the candidate path from `manual`. Call `pdf_info`, then `pdf_search` with `query="SPI_CR1"`, `mode="keyword"` and `max_results=3` at `section` and `page` granularity. Inspect `pdf_get_toc` if ambiguous. Check the body using `pdf_read_pages` and use `pdf_render_pages` for visual verification. Discard contents-only matches. A separately configured PDF-MCP has its own access rules.

### Catalog only

Call `vault_query` with `{"action":"overview"}` to see the active packs and PDF catalog. Large catalogs collapse into counts by subtype (`datasheet`, `reference_manual`, `schematic`, `errata`, `app_note`, `general`).

To find a specific manual, pass a nonblank `query` to the same tool. For example, the following arguments return only PDF matches in the active scope.

```json
{ "action": "overview", "query": "stm32f407 reference manual", "limit": 3 }
```

Each whitespace-separated term must match somewhere in the pack ID, path, subtype, or summary. Matching ignores case. The response shows the number of matches and up to `limit` complete paths (1–15, default 15) within 3,800 characters. Add a filename or document number to narrow a long list.

The `overview` action searches catalog metadata only and never launches PDF-MCP.
