const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("studioApi", {
  getBootstrap: () => ipcRenderer.invoke("studio:getBootstrap"),
  startServer: () => ipcRenderer.invoke("studio:startServer"),
  stopServer: () => ipcRenderer.invoke("studio:stopServer"),
  restartServer: () => ipcRenderer.invoke("studio:restartServer"),
  saveSettings: (settings) => ipcRenderer.invoke("studio:saveSettings", settings),
  rotateProxy: () => ipcRenderer.invoke("studio:rotateProxy"),
  probeProxies: () => ipcRenderer.invoke("studio:probeProxies"),
  checkPublicIp: () => ipcRenderer.invoke("studio:checkPublicIp"),
  getWarpStatus: () => ipcRenderer.invoke("studio:getWarpStatus"),
  rotateWarp: () => ipcRenderer.invoke("studio:rotateWarp"),
  saveOpenCodeConfig: (text) => ipcRenderer.invoke("studio:saveOpenCodeConfig", text),
  saveAgentsMd: (payload) => ipcRenderer.invoke("studio:saveAgentsMd", payload),
  pickAgentsFile: () => ipcRenderer.invoke("studio:pickAgentsFile"),
  openExternalUrl: (url) => ipcRenderer.invoke("studio:openExternalUrl", url),
  pickCliPath: () => ipcRenderer.invoke("studio:pickCliPath"),
  onServerStatus: (cb) => ipcRenderer.on("studio:serverStatus", (_ev, data) => cb(data)),
  onProxyState: (cb) => ipcRenderer.on("studio:proxyState", (_ev, data) => cb(data)),
  onIpUpdated: (cb) => ipcRenderer.on("studio:ipUpdated", (_ev, data) => cb(data)),
  onAutoRotated: (cb) => ipcRenderer.on("studio:autoRotated", (_ev, data) => cb(data)),
  onLog: (cb) => ipcRenderer.on("studio:log", (_ev, line) => cb(line)),
});
