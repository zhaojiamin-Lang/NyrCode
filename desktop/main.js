// NyrCode 桌面客户端 —— Electron 主进程
//
// 职责：
//  1. 创建无边框窗口（自绘标题栏，与 Codex 桌面版一致）
//  2. 拉起 NyrCode 后端（java -jar nyrcode.jar --remote=:PORT），转发 WebSocket
//  3. 暴露最小 preload API 给渲染进程

const { app, BrowserWindow, ipcMain, shell, dialog, Menu } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');

const isDev = !app.isPackaged;

let mainWindow = null;
let backendProc = null;
let backendPort = 0;
let startPromise = null;   // 后端启动中的 Promise，用于并发调用去重

// ── 端口探测 ────────────────────────────────────────────────
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// ── 后端进程 ────────────────────────────────────────────────
function locateJar() {
  // 打包后：resources/nyrcode.jar
  const candidates = [
    path.join(process.resourcesPath || '', 'nyrcode.jar'),
    path.join(__dirname, '..', 'build', 'libs', 'nyrcode.jar'),
    path.join(__dirname, '..', '..', 'build', 'libs', 'nyrcode.jar'),
    'D:\\program\\java\\NyrCode\\build\\libs\\nyrcode.jar',
  ];
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c; } catch (_) { /* ignore */ }
  }
  return null;
}

function locateJava() {
  // jar 由 JDK 21 编译，运行时必须 >= 21，否则报 UnsupportedClassVersionError。
  // 注意：不能盲信 JAVA_HOME——本机 JAVA_HOME 指向 JDK 17，会导致启动失败。
  // 因此优先探测已知的 JDK 21 安装位置，再用 JAVA_HOME 兜底。
  const candidates = [];

  if (process.env.NYRCODE_JAVA_HOME) {
    candidates.push(path.join(process.env.NYRCODE_JAVA_HOME, 'bin', 'java.exe'));
  }

  // 本机已知的 JDK 21 安装位置（按优先级）
  candidates.push(
    'C:\\Users\\Lenovo\\.jdks\\ms-21.0.11\\bin\\java.exe',
    'C:\\Program Files\\Java\\jdk-21\\bin\\java.exe',
    'C:\\Program Files\\Eclipse Adoptium\\jdk-21\\bin\\java.exe',
    'D:\\JDK\\JDK-21\\bin\\java.exe',
  );

  const home = process.env.JAVA_HOME;
  if (home) candidates.push(path.join(home, 'bin', 'java.exe'));

  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && javaMajorVersion(c) >= 21) return c;
    } catch (_) { /* ignore */ }
  }
  return 'java'; // 交给 PATH
}

/**
 * 读取 java -version 的主版本号；失败返回 0。
 *
 * 注意：java -version 把版本号写到 **stderr**，不是 stdout，
 * 所以必须合并两个流来解析，否则永远拿不到版本号。
 */
function javaMajorVersion(javaExe) {
  try {
    const { spawnSync } = require('child_process');
    const r = spawnSync(javaExe, ['-version'], { encoding: 'utf8' });
    if (r.error) return 0;
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    const m = out.match(/version "(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  } catch (_) {
    return 0;
  }
}

/**
 * 定位一个全局兜底配置文件。
 *
 * 后端按工作区根目录解析配置（<root>/.nyrcode/config.yaml），
 * 但如果用户打开的项目没有自己的配置，这里提供一个全局回退，
 * 避免「打开一个普通目录就完全不能用」的情况。
 */
function locateGlobalConfig() {
  const candidates = [
    process.env.NYRCODE_CONFIG,
    path.join(app.getPath('home'), '.nyrcode', 'config.yaml'),
    'D:\\program\\java\\NyrCode\\.nyrcode\\config.yaml',
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch (_) { /* ignore */ }
  }
  return null;
}

async function startBackend() {
  // 幂等 + 互斥：
  // app.whenReady() 与 backend:info IPC 都会调用本方法。
  // 之前两者各自 spawn 一个 java 进程，前端拿到的端口指向后启动的那个，
  // 另一个变成孤儿进程常驻（stopBackend 只杀 backendProc 指向的那个）。
  // 这里用 startPromise 保证并发调用共享同一次启动结果。
  if (startPromise) return startPromise;

  startPromise = doStartBackend();
  try {
    return await startPromise;
  } finally {
    startPromise = null;
  }
}

/** 后端进程是否还活着 */
function backendAlive() {
  if (!backendProc || !backendProc.pid || backendProc.exitCode !== null) return false;
  try {
    // 信号 0 只做探活，不真正发信号
    process.kill(backendProc.pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

async function doStartBackend() {
  if (backendAlive() && backendPort) {
    return { ok: true, port: backendPort };
  }

  const jar = locateJar();
  if (!jar) {
    return { ok: false, error: '找不到 nyrcode.jar，请先执行 gradle shadowJar 构建后端。' };
  }
  const port = await findFreePort();
  const java = locateJava();
  const globalConfig = locateGlobalConfig();

  // 后端的工作目录：NyrCode 项目根（jar 所在项目的上级），
  // 这样默认工作区就是项目本身，用户可在界面上切换到其它项目。
  const workDir = locateProjectRoot() || app.getPath('home');

  const args = ['-jar', jar, '--desktop=:' + port];
  if (globalConfig) args.push(globalConfig);

  const proc = spawn(java, args, {
    cwd: workDir,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let ready = false;
  const waitReady = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 60000);
    const onData = (buf) => {
      const text = buf.toString();
      process.stdout.write('[backend] ' + text);
      if (text.includes('Desktop API:')) {
        ready = true;
        clearTimeout(timer);
        resolve(true);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => {
      process.stdout.write('[backend] 进程退出，code=' + code + '\n');
      clearTimeout(timer);
      resolve(false);
    });
  });

  backendProc = proc;
  backendPort = port;
  const ok = await waitReady;
  return ok
    ? { ok: true, port, workDir }
    : { ok: false, error: '后端启动超时或失败。' };
}

/**
 * 定位 NyrCode 项目根目录（jar 位于 <root>/build/libs/nyrcode.jar）。
 */
function locateProjectRoot() {
  const jar = locateJar();
  if (!jar) return null;
  const buildLibs = path.dirname(jar);            // <root>/build/libs
  const build = path.dirname(buildLibs);           // <root>/build
  const root = path.dirname(build);                // <root>
  try {
    if (fs.existsSync(path.join(root, '.nyrcode'))) return root;
  } catch (_) { /* ignore */ }
  return null;
}

function stopBackend() {
  if (backendProc && !backendProc.killed) {
    try { backendProc.kill(); } catch (_) { /* ignore */ }
  }
  backendProc = null;
  backendPort = 0;
}

// ── 窗口 ────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 560,
    frame: false,
    show: false,
    backgroundColor: '#ffffff',
    icon: path.join(__dirname, 'assets', 'icon-256.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile('index.html');
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // 关闭后台节流：窗口被遮挡/失焦时 Chromium 会暂停绘制与定时器，
  // 导致 capturePage() 抓到旧帧（DOM 已更新但画面没重绘）。
  // 关掉之后截图与自动化才拿得到真实界面状态。
  try {
    mainWindow.webContents.setBackgroundThrottling(false);
  } catch (_) { /* ignore */ }

  // 外部链接交给系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

// ── IPC ─────────────────────────────────────────────────────
ipcMain.handle('window:minimize', () => mainWindow?.minimize());
ipcMain.handle('window:toggleMaximize', () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  return mainWindow.isMaximized();
});
ipcMain.handle('window:close', () => mainWindow?.close());
ipcMain.handle('window:isMaximized', () => mainWindow?.isMaximized() ?? false);

ipcMain.handle('backend:port', () => backendPort);
ipcMain.handle('backend:info', async () => {
  if (backendPort) return { ok: true, port: backendPort };
  const r = await startBackend();
  return r.ok ? { ok: true, port: backendPort } : { ok: false, error: r.error };
});

// 记录上次浏览的目录，下次打开文件管理器时从那里开始
let pickerDefaultPath = null;

ipcMain.handle('dialog:pickDirectory', async (_e, title) => {
  const r = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: title || '选择项目目录',
    // 从当前浏览位置开始，用户少点几层
    defaultPath: pickerDefaultPath || undefined,
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:pickDirectory:remember', (_e, path) => {
  pickerDefaultPath = path || null;
  return true;
});

// 截图：供自动化测试与「导出界面」用。
// 窗口最小化或被完全遮挡时 capturePage 会拿不到画面，
// 所以先把窗口恢复出来再截。
ipcMain.handle('window:capture', async () => {
  if (!mainWindow) return null;
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  } catch (e) { /* 忽略：恢复失败也照样尝试截图 */ }
  // 等一帧，让 Chromium 完成绘制，否则可能截到旧帧或空白
  await new Promise((r) => setTimeout(r, 220));
  const img = await mainWindow.webContents.capturePage();
  return img.toPNG().toString('base64');
});

// 开发者工具
ipcMain.handle('window:devtools', () => {
  if (!mainWindow) return false;
  if (mainWindow.webContents.isDevToolsOpened()) {
    mainWindow.webContents.closeDevTools();
  } else {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
  return true;
});

// 打开外部链接
ipcMain.handle('shell:openExternal', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    shell.openExternal(url);
    return true;
  }
  return false;
});

// 在文件管理器中定位到某个文件（导出后一键找到）
ipcMain.handle('shell:showItemInFolder', (_e, target) => {
  try {
    const p = String(target || '');
    if (!p) return false;
    // 文件已不存在时，退回到打开所在目录
    if (fs.existsSync(p)) {
      shell.showItemInFolder(p);
    } else {
      shell.openPath(path.dirname(p));
    }
    return true;
  } catch (e) {
    return false;
  }
});

// 保存文本文件（导出对话）
//
// 默认落到 D 盘，不落 C 盘：Windows 上 app.getPath('downloads') 指的是
// C:\Users\<用户>\Downloads，而本机的 C 盘空间紧张，大文件（导出的对话、
// 日志、模型产物）都该放 D 盘。
//
// 目录优先级：
//   1. D:\NyrCode\exports  —— 专用目录，不跟用户的其它下载文件混在一起
//   2. D:\NyrCode           —— 建不了子目录时的退路
//   3. D:\                  —— 再退路
//   4. app.getPath('downloads') —— 最后的兜底（D 盘不存在时）
function resolveExportDir() {
  const candidates = [];
  const hasD = (() => {
    try { return fs.existsSync('D:\\'); } catch (e) { return false; }
  })();

  if (hasD) {
    candidates.push('D:\\NyrCode\\exports');
    candidates.push('D:\\NyrCode');
    candidates.push('D:\\');
  }
  try {
    candidates.push(app.getPath('downloads'));
  } catch (e) { /* 忽略 */ }

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 真正写一下才敢说这个目录可写（权限不足时 mkdir 成功但写失败）
      const probe = path.join(dir, '.nyrcode-write-probe');
      fs.writeFileSync(probe, '');
      fs.unlinkSync(probe);
      return dir;
    } catch (e) {
      // 这个目录不可写，试下一个
    }
  }
  return app.getPath('downloads');
}

ipcMain.handle('file:saveText', async (_e, name, content) => {
  try {
    const dir = resolveExportDir();
    const safeName = String(name || 'export.md').replace(/[\\/:*?"<>|]/g, '_');
    // 同名文件不覆盖：导出两次在同一秒内会撞名，自动加序号
    const ext = path.extname(safeName);
    const base = path.basename(safeName, ext);
    let target = path.join(dir, safeName);
    let n = 1;
    while (fs.existsSync(target)) {
      target = path.join(dir, `${base}-${n}${ext}`);
      n += 1;
    }
    await fs.promises.writeFile(target, String(content ?? ''), 'utf8');
    return { ok: true, path: target, dir };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
});

// ── 应用生命周期 ────────────────────────────────────────────
app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  createWindow();

  // 后端就绪后通知渲染进程
  const r = await startBackend();
  if (mainWindow) {
    mainWindow.webContents.send('backend:ready', r.ok ? { port: backendPort } : { error: r.error });
  }
});

app.on('window-all-closed', () => {
  stopBackend();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('before-quit', stopBackend);
