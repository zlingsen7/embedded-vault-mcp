import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

const args = new Set(process.argv.slice(2));
const bundleNode = args.has("--bundle-node");
const skipRust = args.has("--skip-rust");
const requireInstaller = args.has("--installer");
const skipInstaller = args.has("--no-installer");

const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
const envVersion = (process.env.RELEASE_VERSION ?? "").trim().replace(/^v/i, "");
const version = envVersion || rootPkg.version || "0.3.4";
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`Invalid release version "${version}"`);
}
if (bundleNode && (process.platform !== "win32" || process.arch !== "x64")) {
  throw new Error(
    `--bundle-node requires win32/x64 host (got ${process.platform}/${process.arch})`,
  );
}
const variantName = bundleNode
  ? "Embedded-Vault-standalone-win-x64"
  : "Embedded-Vault-lite-win-x64";
const artifactBase = bundleNode
  ? `Embedded-Vault-${version}-standalone-win-x64`
  : `Embedded-Vault-${version}-lite-win-x64`;
const setupBaseName = `${artifactBase}-Setup`;
const releaseDir = path.join(REPO_ROOT, "release");
const outDir = path.join(releaseDir, variantName);
const zipPath = path.join(releaseDir, `${artifactBase}.zip`);
const setupPath = path.join(releaseDir, `${setupBaseName}.exe`);

function copyFileEnsured(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Required packaging input missing: ${src}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDirRecursive(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Required packaging directory missing: ${srcDir}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function collectFilesForZip(rootDir, prefix) {
  const zipEntries = {};
  let fileCount = 0;
  let totalBytes = 0;

  function walk(currentDir, relPrefix) {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const absPath = path.join(currentDir, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(absPath, relPosix);
      } else if (entry.isFile()) {
        const buf = fs.readFileSync(absPath);
        zipEntries[`${prefix}/${relPosix}`] = new Uint8Array(
          buf.buffer,
          buf.byteOffset,
          buf.byteLength,
        );
        fileCount += 1;
        totalBytes += buf.byteLength;
      }
    }
  }

  walk(rootDir, "");
  return { zipEntries, fileCount, totalBytes };
}

async function bundleBackend(stageDir) {
  const distOut = path.join(stageDir, "dist");
  fs.mkdirSync(distOut, { recursive: true });

  const esbuild = await import("esbuild");
  await esbuild.build({
    absWorkingDir: REPO_ROOT,
    entryPoints: {
      cli: "src/cli.ts",
      "mcp-bin": "src/mcp-bin.ts",
      "panel/index_worker": "src/panel/index_worker.ts",
    },
    bundle: true,
    splitting: true,
    platform: "node",
    target: "node22",
    format: "esm",
    minify: true,
    external: ["node:sqlite", "pdfjs-dist/legacy/build/pdf.mjs"],
    banner: {
      js: 'import { createRequire as __embCreateRequire } from "node:module"; const require = __embCreateRequire(import.meta.url);',
    },
    outdir: distOut,
    outExtension: { ".js": ".js" },
  });

  const expectedOutputs = [
    path.join(distOut, "cli.js"),
    path.join(distOut, "mcp-bin.js"),
    path.join(distOut, "panel", "index_worker.js"),
  ];
  for (const outPath of expectedOutputs) {
    if (!fs.existsSync(outPath)) {
      throw new Error(`Expected esbuild output missing: ${outPath}`);
    }
  }
}

function stagePrunedPdfJs(stageDir) {
  const srcPdfJs = path.join(REPO_ROOT, "node_modules", "pdfjs-dist");
  const dstPdfJs = path.join(stageDir, "node_modules", "pdfjs-dist");

  copyFileEnsured(
    path.join(srcPdfJs, "legacy", "build", "pdf.min.mjs"),
    path.join(dstPdfJs, "legacy", "build", "pdf.mjs"),
  );
  copyFileEnsured(
    path.join(srcPdfJs, "legacy", "build", "pdf.worker.min.mjs"),
    path.join(dstPdfJs, "legacy", "build", "pdf.worker.mjs"),
  );
  copyDirRecursive(path.join(srcPdfJs, "cmaps"), path.join(dstPdfJs, "cmaps"));
  copyDirRecursive(
    path.join(srcPdfJs, "standard_fonts"),
    path.join(dstPdfJs, "standard_fonts"),
  );
  fs.writeFileSync(
    path.join(dstPdfJs, "package.json"),
    `${JSON.stringify({ name: "pdfjs-dist", type: "module" }, null, 2)}\n`,
    "utf8",
  );
}

function buildAndCopyRustShell(stageDir) {
  const desktopLiteDir = path.join(REPO_ROOT, "desktop-lite");
  execFileSync("cargo", ["build", "--release", "--locked"], {
    cwd: desktopLiteDir,
    stdio: "inherit",
  });
  const builtExe = path.join(
    desktopLiteDir,
    "target",
    "release",
    "embedded-vault-desktop.exe",
  );
  copyFileEnsured(builtExe, path.join(stageDir, "Embedded Vault.exe"));
}

function isValidExecutableFile(filePath) {
  if (!filePath || !/\.exe$/i.test(filePath)) return false;
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  return Boolean(stat && stat.isFile());
}

function findIsccExe() {
  if (process.platform !== "win32") return null;
  const candidates = [
    process.env.ISCC_PATH,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs", "Inno Setup 6", "ISCC.exe")
      : null,
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (isValidExecutableFile(candidate)) return candidate;
  }
  try {
    const found = execFileSync("where.exe", ["ISCC.exe"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((p) => p && isValidExecutableFile(p) && path.dirname(p).toLowerCase() !== process.cwd().toLowerCase());
    if (found) return found;
  } catch {
    // ISCC not on PATH.
  }
  return null;
}

function buildWindowsInstaller(stageDir) {
  const iscc = findIsccExe();
  if (!iscc) {
    if (requireInstaller) {
      throw new Error("Inno Setup 6 (ISCC.exe) not found. Install JRSoftware.InnoSetup or set ISCC_PATH.");
    }
    return null;
  }
  const issPath = path.join(REPO_ROOT, "desktop-lite", "installer.iss");
  execFileSync(
    iscc,
    [
      "/Q",
      `/DAppVersion=${version}`,
      `/DSourceDir=${stageDir}`,
      `/DOutputDir=${releaseDir}`,
      `/DOutputBaseFilename=${setupBaseName}`,
      issPath,
    ],
    { cwd: REPO_ROOT, stdio: "inherit" },
  );
  if (!fs.existsSync(setupPath)) {
    throw new Error(`Expected installer output missing: ${setupPath}`);
  }
  return setupPath;
}

async function main() {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  await bundleBackend(outDir);

  fs.writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify(
      {
        name: "embedded-vault",
        version,
        type: "module",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  copyDirRecursive(path.join(REPO_ROOT, "public"), path.join(outDir, "public"));
  copyFileEnsured(
    path.join(REPO_ROOT, "skills", "embedded-vault-clean", "SKILL.md"),
    path.join(outDir, "skills", "embedded-vault-clean", "SKILL.md"),
  );
  stagePrunedPdfJs(outDir);

  if (bundleNode) {
    const nodeName = process.platform === "win32" ? "node.exe" : path.basename(process.execPath);
    copyFileEnsured(process.execPath, path.join(outDir, "runtime", nodeName));
  }

  if (!skipRust) {
    buildAndCopyRustShell(outDir);
  }

  const { zipEntries, fileCount, totalBytes } = collectFilesForZip(outDir, variantName);
  const zipped = zipSync(zipEntries, { level: 9 });
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.writeFileSync(zipPath, zipped);

  let builtSetup = null;
  if (!skipRust && !skipInstaller) {
    builtSetup = buildWindowsInstaller(outDir);
  }

  const checksumFiles = [zipPath, ...(builtSetup ? [builtSetup] : [])];
  const sumsPath = path.join(releaseDir, `${artifactBase}-SHA256SUMS.txt`);
  const sumLines = checksumFiles.map((filePath) => {
    const digest = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    return `${digest}  ${path.basename(filePath)}`;
  });
  fs.writeFileSync(sumsPath, `${sumLines.join("\n")}\n`, "utf8");

  const uncompressedMb = (totalBytes / (1024 * 1024)).toFixed(2);
  const zippedMb = (zipped.byteLength / (1024 * 1024)).toFixed(2);
  console.log(`Packaged ${variantName}:`);
  console.log(`- Stage dir:    ${outDir}`);
  console.log(`- Zip archive:  ${zipPath}`);
  console.log(`- File count:   ${fileCount}`);
  console.log(`- Uncompressed: ${uncompressedMb} MB (${totalBytes} bytes)`);
  console.log(`- Zipped (L9):  ${zippedMb} MB (${zipped.byteLength} bytes)`);
  if (builtSetup) {
    const setupBytes = fs.statSync(builtSetup).size;
    console.log(`- Setup.exe:    ${builtSetup}`);
    console.log(`- Setup size:   ${(setupBytes / (1024 * 1024)).toFixed(2)} MB (${setupBytes} bytes)`);
  }
  console.log(`- SHA256SUMS:   ${sumsPath}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
