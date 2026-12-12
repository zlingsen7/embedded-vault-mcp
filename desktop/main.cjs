const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, Menu, dialog, shell } = require("electron");

let mainWindow = null;
let serverHandle = null;

function isPortAvailable(port, host) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once("error", () => resolve(false));
    tester.once("listening", () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, host);
  });
}

async function resolveAppRoot() {
  // When packaged, main.cjs sits next to dist/ and public/ inside Resources/app.
  // In dev (cd desktop && npm start), dist/ sits in the parent directory.
  const fs = require("node:fs");
  const localDist = path.join(__dirname, "dist", "panel", "server.js");
  if (fs.existsSync(localDist)) {
    return __dirname;
  }
  return path.resolve(__dirname, "..");
}

async function startBackend() {
  const rootDir = await resolveAppRoot();
  const serverModuleUrl = pathToFileURL(
    path.join(rootDir, "dist", "panel", "server.js")
  ).href;
  const { startPanelServer } = await import(serverModuleUrl);

  const vaultDir =
    process.env.EMB_VAULT_DIR || path.join(os.homedir(), ".embedded-vault");
  const host = "127.0.0.1";
  const preferredPort = 4173;
  const port = (await isPortAvailable(preferredPort, host)) ? preferredPort : 0;

  serverHandle = await startPanelServer({
    vaultDir,
    host,
    port,
    publicDir: path.join(rootDir, "public"),
  });

  return serverHandle.url;
}

function buildAppMenu() {
  const isMac = process.platform === "darwin";
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          },
        ]
      : []),
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac ? [{ type: "separator" }, { role: "front" }] : [{ role: "close" }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1340,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "Embedded Vault",
    backgroundColor: "#f8fafc",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadURL(url);

  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (targetUrl.startsWith("http://127.0.0.1")) {
      return { action: "allow" };
    }
    shell.openExternal(targetUrl);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  buildAppMenu();
  try {
    const url = await startBackend();
    createWindow(url);

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0 && serverHandle) {
        createWindow(serverHandle.url);
      }
    });
  } catch (err) {
    dialog.showErrorBox(
      "Embedded Vault 启动失败",
      err instanceof Error ? err.stack || err.message : String(err)
    );
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", async () => {
  if (serverHandle) {
    try {
      await serverHandle.close();
    } catch {
      // ignore close errors on exit
    }
    serverHandle = null;
  }
});
