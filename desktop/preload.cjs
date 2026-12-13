const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("embeddedVaultDesktop", {
  pickPath: (mode) => ipcRenderer.invoke("vault:pick-path", mode),
});
