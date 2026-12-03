const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { BrowserWindow, ipcMain, nativeImage, session } = require("electron");

class PreviewWindow {
  constructor(directory) { this.directory = directory; this.busy = false; }
  async render(payload) {
    if (this.busy) throw Error("PREVIEW_BUSY：已有效果图正在渲染，请稍后重试");
    this.busy = true;
    const url = pathToFileURL(path.join(this.directory, "effect-preview.html")).href;
    const script = pathToFileURL(path.join(this.directory, "effect-preview.js")).href;
    let window, timer;
    try {
      const isolated = session.fromPartition("effect-preview");
      isolated.setPermissionRequestHandler((_, __, callback) => callback(false));
      isolated.webRequest.onBeforeRequest((request, callback) => callback({ cancel: ![url, script].includes(request.url) && !request.url.startsWith("data:image/png;base64,") }));
      window = new BrowserWindow({ show: false, width: payload.width, height: payload.height,
        webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
          backgroundThrottling: false, preload: path.join(this.directory, "effect-preview-preload.cjs") } });
      const sender = event => event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && event.senderFrame.url === url;
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", event => event.preventDefault());
      return await new Promise((resolve, reject) => {
        ipcMain.handle("effect-preview:input", event => {
          if (!sender(event)) throw Error("非法效果图来源");
          return payload;
        });
        ipcMain.handle("effect-preview:result", (event, value) => {
          if (!sender(event)) throw Error("非法效果图来源");
          if (value?.error) { reject(Error(String(value.error).slice(0, 512))); return; }
          if (typeof value?.dataUrl !== "string" || value.dataUrl.length > 12 * 1024 * 1024 || !value.dataUrl.startsWith("data:image/png;base64,")) {
            reject(Error("效果图结果无效或过大")); return;
          }
          const png = nativeImage.createFromDataURL(value.dataUrl), size = png.getSize();
          if (png.isEmpty() || size.width !== payload.width || size.height !== payload.height) reject(Error("效果图尺寸无效"));
          else resolve(value);
        });
        window.webContents.once("render-process-gone", () => reject(Error("效果图渲染进程已退出")));
        window.once("closed", () => reject(Error("效果图窗口已关闭")));
        timer = setTimeout(() => reject(Error("效果图渲染超时")), 20000);
        window.loadURL(url).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      ipcMain.removeHandler("effect-preview:input"); ipcMain.removeHandler("effect-preview:result");
      if (window && !window.isDestroyed()) window.destroy();
      this.busy = false;
    }
  }
}

module.exports = { PreviewWindow };
