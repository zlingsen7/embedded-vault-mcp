import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const stageDir = path.join(__dirname, ".stage-app");
const outDir = path.join(rootDir, "release");
const appName = "Embedded Vault";
const appBundlePath = path.join(outDir, `${appName}.app`);
const windows = process.platform === "win32";
const linux = process.platform === "linux";
if (!windows && !linux && process.platform !== "darwin") {
  throw new Error("Build on Windows, Linux, or macOS.");
}
if ((windows || linux) && process.arch !== "x64") {
  throw new Error(`Use x64 Node.js for the ${windows ? "Windows" : "Linux"} build.`);
}
const require = createRequire(import.meta.url);
const electron = require("electron");

function run(cmd, args, cwd = rootDir) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

// Use the current npm CLI when invoked via npm so Windows avoids spawning a .cmd shim.
const npm = (args, cwd) => (
  process.env.npm_execpath
    ? run(process.execPath, [process.env.npm_execpath, ...args], cwd)
    : run(windows ? "npm.cmd" : "npm", args, cwd)
);

console.log("1. Building TypeScript project...");
npm(["run", "build"], rootDir);

console.log("2. Staging production app files...");
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

const rootPkg = JSON.parse(
  fs.readFileSync(path.join(rootDir, "package.json"), "utf-8")
);
const tagVersion = (process.env.RELEASE_VERSION || "").trim().replace(/^v/, "");
const version = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tagVersion)
  ? tagVersion
  : rootPkg.version;

const appPkg = {
  name: "embedded-vault",
  productName: appName,
  version,
  author: "zlingsen7 <zlingsen7@users.noreply.github.com>",
  homepage: "https://github.com/zlingsen7/embedded-vault-mcp",
  description: rootPkg.description,
  main: "main.cjs",
  type: "module",
  dependencies: rootPkg.dependencies || {},
};

fs.writeFileSync(
  path.join(stageDir, "package.json"),
  JSON.stringify(appPkg, null, 2) + "\n"
);
fs.copyFileSync(
  path.join(rootDir, "package-lock.json"),
  path.join(stageDir, "package-lock.json")
);
fs.copyFileSync(
  path.join(__dirname, "main.cjs"),
  path.join(stageDir, "main.cjs")
);
fs.copyFileSync(
  path.join(__dirname, "preload.cjs"),
  path.join(stageDir, "preload.cjs")
);
if (fs.existsSync(path.join(__dirname, "icon.png"))) {
  fs.copyFileSync(
    path.join(__dirname, "icon.png"),
    path.join(stageDir, "icon.png")
  );
}
fs.cpSync(path.join(rootDir, "dist"), path.join(stageDir, "dist"), {
  recursive: true,
  filter: file => fs.statSync(file).isDirectory() || file.endsWith(".js"),
});
fs.cpSync(path.join(rootDir, "public"), path.join(stageDir, "public"), {
  recursive: true,
});

console.log("3. Installing production dependencies...");
npm(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stageDir);

function writeChecksums(base, names) {
  const sums = names.map(name => {
    const data = fs.readFileSync(path.join(outDir, name));
    return createHash("sha256").update(data).digest("hex") + "  " + name;
  });
  fs.writeFileSync(path.join(outDir, base + "-SHA256SUMS.txt"), sums.join("\n") + "\n");
  console.log(sums.join("\n"));
}

const commonBuilderConfig = {
  appId: "com.embeddedvault.desktop",
  productName: appName,
  electronVersion: require("electron/package.json").version,
  electronDist: path.dirname(electron),
  directories: { output: outDir },
  // The index worker and MCP stdio process need real filesystem paths.
  asar: false,
  npmRebuild: false,
  files: ["dist/**", "public/**", "main.cjs", "preload.cjs", "icon.png", "package.json"],
};

if (windows) {
  const { build, Platform, Arch } = await import("electron-builder");
  const base = `Embedded-Vault-${appPkg.version}-windows-x64`;
  await build({
    projectDir: stageDir,
    targets: Platform.WINDOWS.createTarget(["nsis", "zip"], Arch.x64),
    publish: "never",
    config: {
      ...commonBuilderConfig,
      win: { icon: path.join(__dirname, "icon.ico"), artifactName: base + ".${ext}" },
      nsis: {
        artifactName: base + "-Setup.exe",
        oneClick: false,
        perMachine: false,
        allowToChangeInstallationDirectory: true,
        runAfterFinish: false,
      },
    },
  });
  writeChecksums(base, [base + "-Setup.exe", base + ".zip"]);
  fs.rmSync(stageDir, { recursive: true, force: true });
} else if (linux) {
  const { build, Platform, Arch } = await import("electron-builder");
  const base = `Embedded-Vault-${appPkg.version}-linux-x64`;
  await build({
    projectDir: stageDir,
    targets: Platform.LINUX.createTarget(["AppImage", "deb", "tar.gz"], Arch.x64),
    publish: "never",
    config: {
      ...commonBuilderConfig,
      linux: {
        icon: path.join(__dirname, "icon.png"),
        category: "Development",
        executableName: "embedded-vault",
        maintainer: "zlingsen7 <zlingsen7@users.noreply.github.com>",
        artifactName: base + ".${ext}",
      },
    },
  });
  writeChecksums(base, [base + ".AppImage", base + ".deb", base + ".tar.gz"]);
  fs.rmSync(stageDir, { recursive: true, force: true });
} else {
  packageMac();
}

function packageMac() {
  const electronAppPath = path.resolve(path.dirname(electron), "../..");
  console.log("4. Assembling macOS .app bundle...");
  fs.mkdirSync(outDir, { recursive: true });
  fs.rmSync(appBundlePath, { recursive: true, force: true });
  run("ditto", [electronAppPath, appBundlePath]);

  const contentsDir = path.join(appBundlePath, "Contents");
  const resourcesDir = path.join(contentsDir, "Resources");
  const appResourcesDir = path.join(resourcesDir, "app");
  const infoPlist = path.join(contentsDir, "Info.plist");

  // Copy staged app into Contents/Resources/app
  fs.rmSync(path.join(resourcesDir, "default_app.asar"), { force: true });
  run("ditto", [stageDir, appResourcesDir]);

  // Copy custom icon
  fs.copyFileSync(
    path.join(__dirname, "icon.icns"),
    path.join(resourcesDir, "icon.icns")
  );

  // Update Info.plist metadata
  const plistUpdates = [
    ["Set :CFBundleName", appName],
    ["Set :CFBundleDisplayName", appName],
    ["Set :CFBundleIdentifier", "com.embeddedvault.desktop"],
    ["Set :CFBundleVersion", appPkg.version],
    ["Set :CFBundleShortVersionString", appPkg.version],
    ["Set :CFBundleIconFile", "icon.icns"],
  ];

  for (const [cmd, val] of plistUpdates) {
    try {
      run("/usr/libexec/PlistBuddy", ["-c", `${cmd} "${val}"`, infoPlist]);
    } catch {
      const key = cmd.replace(/^Set :/, "");
      run("/usr/libexec/PlistBuddy", ["-c", `Add :${key} string "${val}"`, infoPlist]);
    }
  }

  console.log("5. Ad-hoc signing .app bundle...");
  run("codesign", ["--force", "--deep", "--sign", "-", appBundlePath]);

  fs.rmSync(stageDir, { recursive: true, force: true });
  console.log(`Done! Packaged macOS app at:\n  ${appBundlePath}`);
}
