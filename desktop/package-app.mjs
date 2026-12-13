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
if (!windows && process.platform !== "darwin") throw new Error("Build on Windows or macOS.");
if (windows && process.arch !== "x64") throw new Error("Use x64 Node.js for the Windows build.");
const require = createRequire(import.meta.url);
const electron = require("electron");

function run(cmd, args, cwd = rootDir) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

// Use the current npm CLI so Windows never needs to spawn a .cmd shim.
const npm = (args, cwd) => run(process.execPath, [process.env.npm_execpath, ...args], cwd);

console.log("1. Building TypeScript project...");
npm(["run", "build"], rootDir);

console.log("2. Staging production app files...");
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

const rootPkg = JSON.parse(
  fs.readFileSync(path.join(rootDir, "package.json"), "utf-8")
);

const appPkg = {
  name: "embedded-vault",
  productName: appName,
  version: rootPkg.version,
  author: "zlingsen7",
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
fs.cpSync(path.join(rootDir, "dist"), path.join(stageDir, "dist"), {
  recursive: true,
  filter: file => fs.statSync(file).isDirectory() || file.endsWith(".js"),
});
fs.cpSync(path.join(rootDir, "public"), path.join(stageDir, "public"), {
  recursive: true,
});

console.log("3. Installing production dependencies...");
npm(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stageDir);

if (windows) {
  const { build, Platform, Arch } = await import("electron-builder");
  const base = `Embedded-Vault-${appPkg.version}-windows-x64`;
  await build({
    projectDir: stageDir,
    targets: Platform.WINDOWS.createTarget(["nsis", "zip"], Arch.x64),
    publish: "never",
    config: {
      appId: "com.embeddedvault.desktop",
      productName: appName,
      electronVersion: require("electron/package.json").version,
      electronDist: path.dirname(electron),
      directories: { output: outDir },
      // The index worker and MCP stdio process need real filesystem paths.
      asar: false,
      npmRebuild: false,
      files: ["dist/**", "public/**", "main.cjs", "preload.cjs", "package.json"],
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
  const sums = [base + "-Setup.exe", base + ".zip"].map(name => {
    const data = fs.readFileSync(path.join(outDir, name));
    return createHash("sha256").update(data).digest("hex") + "  " + name;
  });
  fs.writeFileSync(path.join(outDir, base + "-SHA256SUMS.txt"), sums.join("\n") + "\n");
  fs.rmSync(stageDir, { recursive: true, force: true });
  console.log(sums.join("\n"));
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
