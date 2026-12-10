const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bridgeApi", {
  getState: () => ipcRenderer.invoke("bridge:getState"),
  signIn: () => ipcRenderer.invoke("bridge:signIn"),
  openBrowser: () => ipcRenderer.invoke("bridge:openBrowser"),
  refreshModels: () => ipcRenderer.invoke("bridge:refreshModels"),
  copyCurl: () => ipcRenderer.invoke("bridge:copyCurl"),
  onState: (cb) => ipcRenderer.on("bridge:state", (_e, s) => cb(s)),
  onLog: (cb) => ipcRenderer.on("bridge:log", (_e, line) => cb(line)),
});
