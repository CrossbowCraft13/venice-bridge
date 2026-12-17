const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bridgeApi", {
  getState: () => ipcRenderer.invoke("bridge:getState"),
  openChat: () => ipcRenderer.invoke("bridge:openChat"),
  signIn: () => ipcRenderer.invoke("bridge:signIn"),
  openBrowser: () => ipcRenderer.invoke("bridge:openBrowser"),
  refreshModels: () => ipcRenderer.invoke("bridge:refreshModels"),
  copyCurl: () => ipcRenderer.invoke("bridge:copyCurl"),
  onState: (cb) => ipcRenderer.on("bridge:state", (_e, s) => cb(s)),
  onLog: (cb) => ipcRenderer.on("bridge:log", (_e, line) => cb(line)),
  // built-in chat (opencode agent, auto-connected to this bridge)
  chatSend: (text, model, opts) => ipcRenderer.invoke("chat:send", text, model, opts),
  pickFiles: () => ipcRenderer.invoke("chat:pickFiles"),
  chatStop: () => ipcRenderer.invoke("chat:stop"),
  chatState: () => ipcRenderer.invoke("chat:state"),
  chatModels: () => ipcRenderer.invoke("chat:models"),
  // projects & chats
  chatProjects: () => ipcRenderer.invoke("chat:projects"),
  createProject: (name, dir) => ipcRenderer.invoke("chat:createProject", name, dir),
  deleteProject: (id) => ipcRenderer.invoke("chat:deleteProject", id),
  createChat: (projectId) => ipcRenderer.invoke("chat:createChat", projectId),
  deleteChat: (projectId, chatId) => ipcRenderer.invoke("chat:deleteChat", projectId, chatId),
  selectChat: (projectId, chatId) => ipcRenderer.invoke("chat:select", projectId, chatId),
  onChatStore: (cb) => ipcRenderer.on("chat:store", (_e, s) => cb(s)),
  onChatChunk: (cb) => ipcRenderer.on("chat:chunk", (_e, p) => cb(p)),
  onChatErr: (cb) => ipcRenderer.on("chat:err", (_e, p) => cb(p)),
  onChatDone: (cb) => ipcRenderer.on("chat:done", (_e, p) => cb(p)),
  onChatStarted: (cb) => ipcRenderer.on("chat:started", (_e, p) => cb(p)),
});
