/* NyrCode 桌面客户端 —— 后端桥接层
 *
 * 负责：
 *   1. 与 Java 后端建立 WebSocket 连接
 *   2. 把后端增量事件分发给 UI（聊天区 + 追踪面板）
 *   3. 提供项目/会话/模型的查询接口
 *
 * 事件来源：Java 侧 com.nyrcode.desktop.DesktopServer
 */

(function () {
const $ = (id) => document.getElementById(id);

const Bridge = {
  ws: null,
  connected: false,
  port: null,
  retryCount: 0,     // 重连次数，用于指数退避
  providers: [],
  workspaces: [],
  recent: [],         // 最近打开过的项目目录
  projects: [],       // 用户添加的本地项目（后端持久化）
  current: null,       // 当前工作区信息
  sessions: [],
  // 事件回调表：type → handler[]
  handlers: {},

  on(type, fn) {
    (this.handlers[type] = this.handlers[type] || []).push(fn);
    return this;
  },

  emit(type, data) {
    (this.handlers[type] || []).forEach((fn) => {
      try { fn(data); } catch (e) { console.error('[bridge] handler error', type, e); }
    });
  },

  // ── 连接 ────────────────────────────────────────────────────
  async connect() {
    const info = await window.nyrcode?.backendInfo?.();
    if (!info || !info.ok) {
      this.emit('status', { connected: false, error: info?.error || '后端未就绪' });
      return false;
    }
    this.port = info.port;
    this.open();
    return true;
  },

  open() {
    if (this.ws) {
      try { this.ws.onclose = null; this.ws.close(); } catch (e) { /* ignore */ }
      this.ws = null;
    }
    const url = 'ws://127.0.0.1:' + this.port + '/ws';
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.connected = true;
      this.retryCount = 0;
      this.emit('status', { connected: true });
    };

    ws.onclose = () => {
      // 只有当前连接才处理回调，避免旧连接的关闭事件污染新连接的状态
      if (this.ws !== ws) return;
      this.connected = false;
      this.emit('status', { connected: false, error: '连接断开' });
      // 指数退避重连，避免后端尚未就绪时疯狂重试打满 CPU
      const delay = Math.min(1000 * Math.pow(2, this.retryCount || 0), 10000);
      this.retryCount = (this.retryCount || 0) + 1;
      setTimeout(() => {
        if (this.ws === ws) this.open();
      }, delay);
    };

    ws.onerror = () => { /* onclose 会接手 */ };

    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch (e) { return; }
      this.emit(msg.type, msg.data || {});
    };
  },

  send(type, data) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type, data: data || {} }));
    return true;
  },

  // ── HTTP 查询 ───────────────────────────────────────────────
  async http(path, opts) {
    try {
      const res = await fetch('http://127.0.0.1:' + this.port + path, opts || {});
      return await res.json();
    } catch (e) {
      return null;
    }
  },

  async loadProviders() {
    const p = await this.http('/api/providers');
    if (p) this.providers = p;
    return this.providers;
  },

  async loadWorkspaces() {
    const w = await this.http('/api/workspaces');
    if (w) this.workspaces = w;
    return this.workspaces;
  },

  async loadSessions(root) {
    const q = root ? '/api/sessions?root=' + encodeURIComponent(root) : '/api/sessions';
    const r = await this.http(q);
    this.sessions = (r && r.items) || (Array.isArray(r) ? r : []);
    return this.sessions;
  },

  /** 读取用户添加的本地项目清单 */
  async loadProjects() {
    const r = await this.http('/api/projects');
    this.projects = (r && r.items) || [];
    return this.projects;
  },

  /** 添加一个本地项目目录（后端持久化到 .nyrcode/projects.json） */
  async addProject(root) {
    const r = await this.http('/api/projects?root=' + encodeURIComponent(root), { method: 'POST' });
    if (r && r.items) this.projects = r.items;
    return r || { ok: false, error: '后端未就绪' };
  },

  /** 从项目清单移除一个目录（只动清单，不删磁盘目录） */
  async removeProject(root) {
    const r = await this.http('/api/projects?root=' + encodeURIComponent(root), { method: 'DELETE' });
    if (r && r.items) this.projects = r.items;
    return r || { ok: false, error: '后端未就绪' };
  },

  /** 重命名项目 —— 改的是侧边栏显示名，不动磁盘目录 */
  async renameProject(root, name) {
    const r = await this.http('/api/projects?root=' + encodeURIComponent(root)
      + '&name=' + encodeURIComponent(name || ''), { method: 'PATCH' });
    if (r && r.items) this.projects = r.items;
    return r || { ok: false, error: '后端未就绪' };
  },

  /** 重命名会话 —— 改的是显示标题，不动会话内容 */
  async renameSession(root, id, title) {
    const q = '/api/sessions?root=' + encodeURIComponent(root || '')
      + '&id=' + encodeURIComponent(id)
      + '&title=' + encodeURIComponent(title || '');
    const r = await this.http(q, { method: 'PATCH' });
    if (r && r.items) this.sessions = r.items;
    return r || { ok: false, error: '后端未就绪' };
  },

  /** 删除会话 —— 只删会话数据，不动工作目录里的代码文件 */
  async deleteSession(root, id) {
    const q = '/api/sessions?root=' + encodeURIComponent(root || '')
      + '&id=' + encodeURIComponent(id);
    const r = await this.http(q, { method: 'DELETE' });
    if (r && r.items) this.sessions = r.items;
    return r || { ok: false, error: '后端未就绪' };
  },
};

window.Bridge = Bridge;
})();
