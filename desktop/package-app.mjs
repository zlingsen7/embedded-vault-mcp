import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const stageDir = path.join(__dirname, ".stage-app");
const outDir = path.join(rootDir, "release");
const appName = "Embedded Vault";
const appBundlePath = path.join(outDir, `${appName}.app`);
const electronAppPath = path.join(
  __dirname,
  "node_modules",
  "electron",
  "dist",
  "Electron.app"
);

function run(cmd, args, cwd = rootDir) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

if (!fs.existsSync(electronAppPath)) {
  throw new Error(
    `Electron.app not found at ${electronAppPath}. Run npm install in desktop/ first.`
  );
}

console.log("1. Building TypeScript project...");
run("npm", ["run", "build"], rootDir);

console.log("2. Staging production app files...");
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

const rootPkg = JSON.parse(
  fs.readFileSync(path.join(rootDir, "package.json"), "utf-8")
);

const appPkg = {
  name: "embedded-vault",
  productName: appName,
  version: rootPkg.version || "0.1.0",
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
fs.cpSync(path.join(rootDir, "dist"), path.join(stageDir, "dist"), {
  recursive: true,
});
fs.cpSync(path.join(rootDir, "public"), path.join(stageDir, "public"), {
  recursive: true,
});

console.log("3. Installing production dependencies...");
run("npm", ["ci", "--omit=dev", "--ignore-scripts"], stageDir);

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
