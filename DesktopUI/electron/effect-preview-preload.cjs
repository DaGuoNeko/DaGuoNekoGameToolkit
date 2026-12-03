const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("effectPreview", {
  input: () => ipcRenderer.invoke("effect-preview:input"),
  result: value => ipcRenderer.invoke("effect-preview:result", value),
});
