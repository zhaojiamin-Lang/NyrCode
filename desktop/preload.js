// NyrCode 桌面客户端 —— preload 桥接
//
// 渲染进程只拿到这些最小能力：窗口控制 + 后端端口 + 目录选择。
// 不暴露 Node 本身。

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nyrcode', {
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),

  backendPort: () => ipcRenderer.invoke('backend:port'),
  backendInfo: () => ipcRenderer.invoke('backend:info'),
  // 调起系统文件管理器选择目录。title 可指定窗口标题。
  pickDirectory: (title) => ipcRenderer.invoke('dialog:pickDirectory', title),
  // 记住上次浏览位置，下次打开文件管理器从那里开始
  rememberDirectory: (path) => ipcRenderer.invoke('dialog:pickDirectory:remember', path),
  captureWindow: () => ipcRenderer.invoke('window:capture'),

  // 保存文本（导出对话用）。默认落到 D 盘，不落 C 盘。
  saveText: (name, content) => ipcRenderer.invoke('file:saveText', name, content),
  // 在文件管理器中定位到某个文件
  showItemInFolder: (path) => ipcRenderer.invoke('shell:showItemInFolder', path),
  // 打开开发者工具
  openDevTools: () => ipcRenderer.invoke('window:devtools'),
  // 打开外部链接（文档、快捷键说明等）
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  onBackendReady: (cb) => {
    ipcRenderer.on('backend:ready', (_e, payload) => cb(payload));
  },
});
