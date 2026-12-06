/* NyrCode 桌面客户端 —— 主交互逻辑
 *
 * 数据流：
 *   输入 → Bridge.send('user_message') → Java 后端 → 增量事件
 *        → 聊天区渲染 + TracePanel 更新
 *
 * 后端未就绪时自动退回本地模拟模式，保证界面始终可用。
 */

const $ = (id) => document.getElementById(id);

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// 用户主目录 —— 「此计算机」上下文对应的根目录
const HOME_ROOT = 'C:\\Users\\Lenovo';

// ── 轻提示 ────────────────────────────────────────────────────
// 任何操作都给出可见反馈，避免出现「点了不动」的情况。
// kind: '' | 'ok' | 'warn' | 'err'
let toastSeq = 0;
function toast(msg, kind) {
  const wrap = $('toastWrap');
  if (!wrap || !msg) return;
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' toast-' + kind : '');
  el.textContent = msg;
  el.dataset.seq = String(++toastSeq);
  wrap.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 220);
  }, 2400);
}

// ── 状态 ────────────────────────────────────────────────────
let currentProject = null;   // 当前项目 {name, root, ...}
let currentSessionId = null;
let expanded = true;
let mockMode = false;        // 后端不可用时的模拟模式
let streaming = false;
let streamEl = null;         // 当前正在流式输出的 assistant 元素
let streamText = '';
let expectClear = false;     // 已主动开新聊天，等待后端回推的 clear（届时跳过清空）
let awaitingReplay = false;  // 已点开会话，等待后端回推的 replay
let replayGuardTimer = null; // 回放超时兜底定时器
let pendingToolEls = new Map();

// ── 侧边栏右键菜单（重命名 / 删除）─────────────────────────────
// 项目与会话都支持右键操作：
//   项目 → 重命名显示名 / 从清单移除（不动磁盘目录）
//   会话 → 重命名标题 / 删除会话数据

/**
 * 取某个项目在清单里的自定义显示名。
 * 没重命名过（或后端是旧版只返回字符串数组）时返回 null，表示跟随目录名。
 */
function customProjectName(root) {
  if (!root) return null;
  const key = String(root).replace(/[\\/]+$/, '').toLowerCase();
  for (const p of Bridge.projects || []) {
    if (!p || typeof p !== 'object') continue;
    const rk = String(p.root || '').replace(/[\\/]+$/, '').toLowerCase();
    if (rk === key && p.name) return p.name;
  }
  return null;
}

/** 当前右键命中的目标：{kind:'project'|'session', root, id, label} */
let ctxTarget = null;

/** 打开右键菜单并定位到鼠标位置 */
function openCtxMenu(target, x, y) {
  const menu = $('ctxMenu');
  if (!menu) return;
  ctxTarget = target;
  menu.hidden = false;
  // 先显示再测量，避免贴边溢出视口
  const rect = menu.getBoundingClientRect();
  const maxX = window.innerWidth - rect.width - 6;
  const maxY = window.innerHeight - rect.height - 6;
  menu.style.left = Math.max(6, Math.min(x, maxX)) + 'px';
  menu.style.top = Math.max(6, Math.min(y, maxY)) + 'px';
}

/** 关闭右键菜单 */
function closeCtxMenu() {
  const menu = $('ctxMenu');
  if (menu) menu.hidden = true;
  ctxTarget = null;
}

/**
 * 让一个侧边栏条目支持右键菜单。
 * @param el      条目元素
 * @param target  {kind, root, id, label}
 */
function attachCtxMenu(el, target) {
  // 把元素本身带进 target：重命名时直接在原位就地编辑，
  // 不用再按选择器反查（侧边栏里同名会话可能出现在两个位置）。
  const t = Object.assign({ el }, target);
  el.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    openCtxMenu(t, e.clientX, e.clientY);
  };
}

/**
 * 内联重命名：把条目里的文字换成输入框。
 * 回车确认，Esc 取消，失焦也确认（与常见桌面应用一致）。
 */
function inlineRename(el, current, onCommit) {
  if (!el) return;
  const span = el.querySelector('span');
  if (!span) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'sb-rename-input';
  input.value = current || '';
  span.style.display = 'none';
  el.insertBefore(input, span);
  input.focus();
  input.select();

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    const val = input.value.trim();
    input.remove();
    span.style.display = '';
    if (commit && val && val !== current) onCommit(val);
    else renderProjects(), renderRecent();
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  input.onblur = () => finish(true);
}

/** 项目重命名：改的是侧边栏显示名 */
async function renameProject(root, currentName, el) {
  if (!el) { toast('找不到该项目条目', 'err'); return; }
  inlineRename(el, currentName, async (name) => {
    const r = await Bridge.renameProject(root, name);
    if (r && r.ok) {
      toast('已重命名为：' + name, 'ok');
      // 当前工作区的 chip 也要跟着变。
      // 注意：清空名字（恢复默认）时不能简单赋空串 ——
      // 那会让 chip 变成空白。应该回退到目录名。
      if (currentProject && currentProject.root === root) {
        currentProject = Object.assign({}, currentProject, {
          name: name || defaultProjectName(root),
        });
      }
      renderProjects();
      renderRecent();
      renderWorkspaceInfo();
    } else {
      toast('重命名失败：' + ((r && r.error) || '后端未就绪'), 'err');
      renderProjects();
      renderRecent();
    }
  });
}

/** 项目的默认显示名 = 目录名 */
function defaultProjectName(root) {
  return String(root || '').split(/[\\/]/).filter(Boolean).pop() || String(root || '');
}

/** 会话重命名：改的是会话显示标题 */
async function renameSessionItem(id, currentName, el) {
  if (!el) { toast('找不到该会话条目', 'err'); return; }
  inlineRename(el, currentName, async (name) => {
    const root = currentProject ? currentProject.root : null;
    const r = await Bridge.renameSession(root, id, name);
    if (r && r.ok) {
      toast('已重命名为：' + name, 'ok');
      currentSessions = (r.items || currentSessions).map((s) =>
        s.id === id ? Object.assign({}, s, { title: name }) : s);
      renderProjects();
      renderRecent();
    } else {
      toast('重命名失败：' + ((r && r.error) || '后端未就绪'), 'err');
    }
  });
}

/** 打开删除确认弹窗 */
function askConfirm(title, body, onOk) {
  const modal = $('confirmModal');
  if (!modal) { onOk(); return; }
  $('confirmTitle').textContent = title;
  $('confirmBody').innerHTML = body;
  modal.hidden = false;
  const ok = $('confirmOk');
  const cancel = $('confirmCancel');
  const close = () => {
    modal.hidden = true;
    ok.onclick = null;
    cancel.onclick = null;
  };
  ok.onclick = () => { close(); onOk(); };
  cancel.onclick = () => close();
}

/** 删除项目：只从清单移除，不删磁盘目录 */
async function deleteProject(root, label) {
  const r = await Bridge.removeProject(root);
  if (r && r.ok) {
    toast(r.removed ? ('已从列表移除：' + label) : ('项目不在列表中：' + label), r.removed ? 'ok' : 'warn');
    await Bridge.loadProjects();
    renderProjects();
    renderRecent();
    // 移除的正是当前项目 → 退回欢迎页，避免界面指向一个已被移出的目录
    if (currentProject && currentProject.root === root) {
      currentProject = null;
      currentSessionId = null;
      pendingSession = null;
      $('thread').hidden = true;
      $('threadScroll').innerHTML = '';
      $('welcome').hidden = false;
      renderWorkspaceInfo();
      renderProjects();
      renderRecent();
    }
  } else {
    toast('移除失败：' + ((r && r.error) || '后端未就绪'), 'err');
  }
}

/** 删除会话：删掉会话数据，代码文件不受影响 */
async function deleteSessionItem(id, label) {
  const root = currentProject ? currentProject.root : null;
  const r = await Bridge.deleteSession(root, id);
  if (r && r.ok) {
    toast('已删除会话：' + label, 'ok');
    currentSessions = currentSessions.filter((s) => s.id !== id);
    if (pendingSession && pendingSession.id === id) pendingSession = null;
    // 删掉的正是当前打开的会话 → 回到欢迎页
    if (currentSessionId === id) {
      currentSessionId = null;
      $('thread').hidden = true;
      $('threadScroll').innerHTML = '';
      $('welcome').hidden = false;
    }
    renderProjects();
    renderRecent();
  } else {
    toast('删除失败：' + ((r && r.error) || '后端未就绪'), 'err');
  }
}

// ── 侧边栏渲染 ────────────────────────────────────────────────
function renderProjects() {
  const box = $('projectTree');
  box.innerHTML = '';

  // 项目列表 = 已打开的工作区 + 用户添加的项目 + 最近打开过的目录
  const seen = new Set();
  const list = [];
  const push = (root, name, extra) => {
    if (!root || seen.has(root)) return;
    seen.add(root);
    // 注意顺序：extra（工作区对象）自带 name/root 字段，
    // 必须放在最后覆盖回去，否则工作区的目录名会盖掉用户自定义的显示名。
    list.push(Object.assign({ root }, extra || {}, { root, name: name || root }));
  };

  // 用户自定义过的显示名优先于目录名 —— 无论这个项目来自
  // 工作区列表、项目清单还是最近列表，展示的名字应该一致。
  const customNames = new Map();
  for (const p of Bridge.projects || []) {
    if (!p || typeof p !== 'object' || !p.name) continue;
    customNames.set(String(p.root || '').replace(/[\\/]+$/, '').toLowerCase(), p.name);
  }
  const displayName = (root, fallback) =>
    customNames.get(String(root || '').replace(/[\\/]+$/, '').toLowerCase()) || fallback;

  for (const w of Bridge.workspaces || []) push(w.root, displayName(w.root, w.name), w);
  // 用户通过「添加本地项目」加入的清单（后端持久化，重启仍在）。
  // 后端返回的是 [{root, name}]：name 是用户右键重命名后的自定义显示名，
  // 为空表示跟随目录名。旧版后端只返回字符串数组，这里一并兼容。
  for (const p of Bridge.projects || []) {
    const root = (p && typeof p === 'object') ? p.root : String(p);
    const custom = (p && typeof p === 'object') ? p.name : null;
    const dirName = String(root).split(/[\\/]/).filter(Boolean).pop() || String(root);
    push(root, custom || dirName);
  }
  for (const r of Bridge.recent || []) {
    const dirName = String(r).split(/[\\/]/).filter(Boolean).pop() || String(r);
    push(r, displayName(r, dirName));
  }
  if (mockMode) list.push(...MOCK_PROJECTS);

  if (!list.length) {
    box.innerHTML = '<div class="trace-empty">暂无项目，点「项目」右侧的 + 添加</div>';
    return;
  }

  for (const p of list) {
    const head = document.createElement('button');
    head.className = 'sb-item sb-project' +
      (currentProject && p.root === currentProject.root ? ' sb-item-active' : '');
    head.title = p.root || '';
    head.dataset.root = p.root || '';
    head.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M1.5 4.2a1 1 0 0 1 1-1h3.2l1.5 1.8h6.3a1 1 0 0 1 1 1v6.8a1 1 0 0 1-1 1H2.5a1 1 0 0 1-1-1Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>' +
      '<span>' + escapeHtml(p.name || p.root) + '</span>';
    head.onclick = () => selectProject(p);
    attachCtxMenu(head, { kind: 'project', root: p.root, label: p.name || p.root });
    box.appendChild(head);

    if (expanded && currentProject && p.root === currentProject.root) {
      // 待用空会话排在最前面（它是用户刚刚点的「新会话」）
      if (pendingSession) {
        const pend = document.createElement('button');
        pend.className = 'sb-item sb-child sb-pending' +
          (pendingSession.id === currentSessionId ? ' sb-item-active' : '');
        pend.dataset.session = pendingSession.id || '';
        pend.innerHTML = '<span>新会话</span>';
        pend.title = pendingSession.id;
        pend.onclick = () => {
          currentSessionId = pendingSession.id;
          renderProjects();
          renderRecent();
        };
        attachCtxMenu(pend, { kind: 'session', id: pendingSession.id, label: '新会话' });
        box.appendChild(pend);
      }
      for (const s of currentSessions) {
        const item = document.createElement('button');
        item.className = 'sb-item sb-child' + (s.id === currentSessionId ? ' sb-item-active' : '');
        item.dataset.session = s.id || '';
        item.innerHTML = '<span>' + escapeHtml(s.title || s.id) + '</span>';
        item.onclick = () => openSession(s);
        attachCtxMenu(item, { kind: 'session', id: s.id, label: s.title || s.id });
        box.appendChild(item);
      }
    }
  }
}

function renderRecent() {
  const box = $('recentList');
  box.innerHTML = '';
  // 真实模式用后端返回的会话；后端没数据时才退回 mock
  const items = (currentSessions.length) ? currentSessions : (mockMode ? MOCK_RECENT : []);
  // 「待用空会话」：用户点了「新会话」但还没发过消息。
  // 它没有落盘，所以不在后端列表里 —— 这里在前端补一个入口，
  // 否则用户点完「新会话」会看到一个空白的会话列表。
  if (pendingSession) {
    const pending = document.createElement('button');
    pending.className = 'sb-item sb-pending' + (pendingSession.id === currentSessionId ? ' sb-item-active' : '');
    pending.innerHTML = '<span>新会话</span>';
    pending.title = pendingSession.id;
    pending.onclick = () => {
      currentSessionId = pendingSession.id;
      currentSessions = currentSessions.filter((s) => s.id !== pendingSession.id);
      // 空会话没有落盘文件，resume 拿不到内容，
      // 但仍要通知后端切换当前会话，保证后续发消息落在同一个会话里
      if (!mockMode) Bridge.send('resume_session', { sessionId: pendingSession.id });
      renderProjects();
      renderRecent();
    };
    box.appendChild(pending);
  }
  if (!items.length && !pendingSession) {
    box.innerHTML = '<div class="trace-empty">暂无会话</div>';
    return;
  }
  for (const s of items) {
    const item = document.createElement('button');
    item.className = 'sb-item' + (s.id === currentSessionId ? ' sb-item-active' : '');
    item.dataset.session = s.id || '';
    item.innerHTML = '<span>' + escapeHtml(s.title || s.id) + '</span>';
    item.onclick = () => openSession(s);
    attachCtxMenu(item, { kind: 'session', id: s.id, label: s.title || s.id });
    box.appendChild(item);
  }
}

function renderWorkspaceInfo() {
  const info = currentProject;
  if (!info) return;
  // 当前工作区是用户主目录时，chip 显示「此计算机」而不是目录名（Lenovo）
  const isHome = String(info.root || '').replace(/[\\/]+$/, '').toLowerCase()
    === HOME_ROOT.replace(/[\\/]+$/, '').toLowerCase();
  // 用户重命名过就显示自定义名 —— 后端回推的 name 永远是目录名
  const custom = customProjectName(info.root);
  const displayName = isHome ? '此计算机' : (custom || info.name || info.root);
  $('ctxProjectName').textContent = displayName;
  $('ctxProject').title = info.root || '';
  $('welcomeTitle').textContent = '你想让我们在 ' + displayName + ' 中构建什么？';
  if (info.model) {
    $('modelName').textContent = info.model;
    $('modelEffort').textContent = info.thinking ? '深度' : '轻度';
  }
  if (info.permissionMode) {
    $('approvalLabel').textContent = modeLabel(info.permissionMode);
  }
  renderModelList(info.providers || []);
  if (info.contextWindow) {
    TracePanel.setContextWindow(info.contextWindow);
  }
}

/**
 * 渲染模型下拉列表。
 * 数据来自后端该工作区可用的 provider（来自项目自己的 .nyrcode/config.yaml）。
 */
function renderModelList(providers) {
  const box = $('modelList');
  if (!box) return;
  box.innerHTML = '';
  if (!providers.length) {
    box.innerHTML = '<div class="pop-item" style="color:var(--text-faint)">该项目未配置模型</div>';
    return;
  }
  for (const p of providers) {
    const item = document.createElement('button');
    // 凭据不可用（占位 key）的 provider 标灰并给出提示，
    // 避免用户选了之后才发现上游返回 403。
    const usable = p.usable !== false;
    item.className = 'pop-item' + (p.current ? ' pop-item-active' : '') + (usable ? '' : ' pop-item-disabled');
    item.dataset.provider = p.name;
    item.dataset.usable = usable ? '1' : '0';
    item.title = usable ? '' : '该模型未配置有效密钥，使用会被上游拒绝';
    item.innerHTML =
      '<span class="pop-item-main">' + escapeHtml(p.model || p.name) + '</span>' +
      '<span class="pop-item-sub">' + escapeHtml(p.thinking ? '深度' : '轻度') + (usable ? '' : ' · 未配置密钥') + '</span>';
    item.onclick = () => {
      if (!usable) return;
      document.querySelectorAll('#modelList .pop-item').forEach((x) => x.classList.remove('pop-item-active'));
      item.classList.add('pop-item-active');
      $('modelName').textContent = p.model || p.name;
      $('modelEffort').textContent = p.thinking ? '深度' : '轻度';
      $('modelPop').hidden = true;
      Bridge.send('select_provider', { name: p.name });
    };
    box.appendChild(item);
  }
}

function modeLabel(mode) {
  switch ((mode || '').toUpperCase()) {
    case 'DEFAULT': return '请求批准';
    case 'ACCEPT_EDITS': return '自动接受';
    case 'PLAN': return '计划模式';
    case 'BYPASS': return '完全放开';
    default: return '请求批准';
  }
}

// ── 会话数据 ──────────────────────────────────────────────────
let currentSessions = [];
// 待用空会话：用户点了「新会话」但还没发过任何消息。
// 它没有落盘（后端只在真正收到消息时才写文件），所以不出现在后端会话列表里，
// 由前端在列表顶部补一个「新会话」入口。
let pendingSession = null;

const MOCK_PROJECTS = [
  {
    name: 'NyrCode', root: 'D:\\program\\java\\NyrCode',
    sessions: [
      { id: 's1', title: '设计RAG与记忆模块方案' },
      { id: 's2', title: 'MVP' },
    ],
  },
];

const MOCK_RECENT = [
  { id: 's1', title: '设计RAG与记忆模块方案' },
  { id: 's2', title: 'MVP' },
];

// ── 视图切换 ──────────────────────────────────────────────────
async function selectProject(p) {
  currentProject = p;
  currentSessionId = null;
  pendingSession = null;      // 切换项目 → 待用空会话作废
  $('thread').hidden = true;
  $('threadScroll').innerHTML = '';
  $('welcome').hidden = false;
  renderWorkspaceInfo();
  // 导航历史在点击瞬间就记录，不等后端会话列表返回，
  // 否则前进/后退按钮的可用状态会滞后于用户的实际点击。
  navPush({ kind: 'project', payload: p });

  if (!mockMode) {
    Bridge.send('open_workspace', { root: p.root });
    currentSessions = await Bridge.loadSessions(p.root);
  } else {
    currentSessions = p.sessions || [];
  }
  renderProjects();
  renderRecent();
  TracePanel.reset();
}
async function openSession(s) {
  currentSessionId = s.id;
  // 打开历史会话 → 待用的空会话不再是「当前」，收起来
  if (pendingSession && pendingSession.id !== s.id) pendingSession = null;
  $('welcome').hidden = true;
  $('thread').hidden = false;
  // 先清空再等后端 replay 回填，中间有个几百毫秒的空窗，
  // 用户看到的是一片空白（像是「点了没反应」）。这里给个加载态。
  $('threadScroll').innerHTML = '<div class="thread-loading">正在加载会话…</div>';

  if (!mockMode) {
    awaitingReplay = true;
    Bridge.send('resume_session', { sessionId: s.id });
    // 兜底：若 resume 失败或后端不回放，awaitingReplay 会永久为 true，
    // 之后所有 clear 都被跳过 —— 新聊天时旧消息清不掉。用定时器兜底复位。
    clearTimeout(replayGuardTimer);
    replayGuardTimer = setTimeout(() => {
      if (!awaitingReplay) return;
      awaitingReplay = false;
      // 超时没等到回放：撤掉加载态，别让界面一直卡在「正在加载会话…」
      const ld = document.querySelector('#threadScroll .thread-loading');
      if (ld) {
        $('threadScroll').innerHTML =
          '<div class="thread-loading thread-loading-error">会话加载失败，请重试</div>';
      }
    }, 15000);
  } else {
    $('threadScroll').innerHTML =
      '<div class="msg msg-user"><div class="bubble">' + escapeHtml(s.title || s.id) + '</div></div>' +
      '<div class="msg msg-asst"><div class="body"><p>（模拟数据）恢复会话 <strong>' +
      escapeHtml(s.title || s.id) + '</strong>。</p></div></div>';
  }
  renderProjects();
  renderRecent();
  navPush({ kind: 'session', payload: s });
}

// ── 输入框 ────────────────────────────────────────────────────
const input = $('input');
const sendBtn = $('btnSend');

function syncInput() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 220) + 'px';
  sendBtn.disabled = input.value.trim().length === 0 || streaming;
}

input.addEventListener('input', syncInput);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});

function send() {
  const text = input.value.trim();
  if (!text || streaming) return;
  input.value = '';
  syncInput();

  // 开始新的一轮，之前的 clear 预期作废
  expectClear = false;

  $('welcome').hidden = true;
  $('thread').hidden = false;
  const scroll = $('threadScroll');

  const u = document.createElement('div');
  u.className = 'msg msg-user';
  u.innerHTML = '<div class="bubble">' + escapeHtml(text) + '</div>';
  scroll.appendChild(u);

  streamEl = document.createElement('div');
  streamEl.className = 'msg msg-asst';
  streamEl.innerHTML = '<div class="body"></div>';
  scroll.appendChild(streamEl);
  streamText = '';
  scroll.parentElement.scrollTop = scroll.parentElement.scrollHeight;

  TracePanel.show(true);
  TracePanel.begin();

  if (mockMode) {
    mockReply(text);
  } else {
    Bridge.send('user_message', { content: text });
    armStallGuard();
  }
}

/**
 * 上游卡死守护。
 *
 * 背景：上游 API 偶发不返回（网络抖动、限流、连接挂起）时，
 * 后端既不报错也不推任何事件 —— 前端会一直停在「执行中」，
 * 用户和自动化测试都只能干等，看不出发生了什么。
 *
 * 这里加一个超时守护：超过阈值仍没有任何后端事件，
 * 就给出明确提示并允许用户重试，而不是无限期沉默。
 */
let stallGuardTimer = null;
const STALL_TIMEOUT_MS = 90000;   // 90 秒无任何事件即判定为卡住

function armStallGuard() {
  clearTimeout(stallGuardTimer);
  stallGuardTimer = setTimeout(() => {
    if (!streaming) return;                 // 已经结束，不打扰
    const body = streamEl && streamEl.isConnected ? streamEl.querySelector('.body') : null;
    if (body && !body.textContent.trim()) {
      body.innerHTML = '<p class="err-line">等待模型响应超时（90 秒无响应），'
        + '可能是网络波动或上游限流。请检查网络后重试。</p>';
      streamEl.classList.add('msg-error');
    }
    streaming = false;
    syncInput();
    TracePanel.onError('等待模型响应超时');
  }, STALL_TIMEOUT_MS);
}

function clearStallGuard() {
  clearTimeout(stallGuardTimer);
  stallGuardTimer = null;
}

// 任何后端事件到达都说明上游没卡死，解除守护。
// 集中挂在一个地方，避免每种事件都要记得调 clearStallGuard()。
const STALL_WATCHED = ['stream_text', 'thinking_text', 'tool_use', 'tool_result',
  'usage', 'turn_complete', 'loop_complete', 'error', 'stream_end', 'thinking_complete'];
for (const ev of STALL_WATCHED) {
  Bridge.on(ev, () => clearStallGuard());
}

sendBtn.onclick = send;

/** 模拟模式下的假回复 */
function mockReply(text) {
  streaming = true;
  syncInput();
  const reply = '（模拟模式）后端未连接，无法真正调用模型。\n\n你输入的是：' + text;
  let i = 0;
  const timer = setInterval(() => {
    if (i >= reply.length) {
      clearInterval(timer);
      streaming = false;
      syncInput();
      TracePanel.end();
      return;
    }
    const chunk = reply.slice(i, i + 6);
    i += 6;
    streamText += chunk;
    streamEl.querySelector('.body').textContent = streamText;
    $('threadScroll').parentElement.scrollTop = $('threadScroll').parentElement.scrollHeight;
  }, 30);
}

// ── 后端事件处理 ──────────────────────────────────────────────
Bridge.on('status', (d) => {
  if (d.connected) {
    mockMode = false;
    setConnDot(true);
  } else {
    mockMode = true;
    setConnDot(false);
  }
});

Bridge.on('ready', async (d) => {
  Bridge.providers = d.providers || [];
  Bridge.workspaces = d.workspaces || [];
  Bridge.recent = d.recent || [];
  Bridge.projects = d.projects || [];
  renderProjects();
  renderRecent();

  // 后端已把默认工作区打开，这里同步前端状态即可。
  // 注意要走 selectProject —— 它会顺带加载该工作区的会话列表，
  // 否则侧边栏「最近」在客户端重载后会是空的。
  if (Bridge.workspaces.length) {
    const w = Bridge.workspaces[0];
    await selectProject({ name: w.name, root: w.root });
  } else if (Bridge.recent.length) {
    await selectProject({ name: Bridge.recent[0].split(/[\\/]/).filter(Boolean).pop(), root: Bridge.recent[0] });
  } else if (d.cwd) {
    await selectProject({ name: d.cwd.split(/[\\/]/).filter(Boolean).pop(), root: d.cwd });
  }
});

Bridge.on('workspace_info', (d) => {
  currentProject = Object.assign({}, currentProject, d);
  // 后端回推的 name 是目录名；用户重命名过就沿用自定义名，
  // 否则重命名会被这次回推冲掉。
  const custom = customProjectName(d.root);
  if (custom) currentProject.name = custom;
  // 同步到工作区列表，侧边栏才能显示真实项目名与模型
  const idx = Bridge.workspaces.findIndex((w) => w.root === d.root);
  if (idx >= 0) Bridge.workspaces[idx] = Object.assign({}, Bridge.workspaces[idx], d);
  else Bridge.workspaces.push(Object.assign({}, d));
  renderWorkspaceInfo();
  renderProjects();
});

Bridge.on('sessions', (d) => {
  currentSessions = d.items || [];
  renderProjects();
  renderRecent();
});

Bridge.on('clear', () => {
  // 用户主动开新聊天时本地已清空，无需再清一次
  if (expectClear) {
    expectClear = false;
    return;
  }
  // 正在等某个会话的回放时，clear 紧挨着 replay 到达（后端成对发送）。
  // 这时不要清空，否则「正在加载会话…」的提示会先被抹掉又立刻空白一瞬。
  if (awaitingReplay) {
    return;
  }
  // 若正在流式输出，说明 clear 与 user_message 撞上了顺序问题。
  // 此时不要清空正在渲染的气泡，否则用户看到的是「消息发出去没反应」。
  if (streaming) {
    console.warn('[app] 收到 clear，但当前正在流式输出，忽略本次清空');
    return;
  }
  $('threadScroll').innerHTML = '';
  streamEl = null;
  streamText = '';
});

Bridge.on('replay', (d) => {
  // 后端回放会带 sessionId。用户快速切换会话时，先点的那个会话的回放
  // 可能后到 —— 不丢弃的话会覆盖掉当前会话的内容（点开 A 却显示 B）。
  //
  // 注意：无论丢弃与否都要复位 awaitingReplay。
  // 忘记复位的话，一旦有过一次过期回放，awaitingReplay 会永久为 true，
  // 之后所有 clear 事件都会被跳过 —— 新聊天时旧消息清不掉。
  awaitingReplay = false;
  clearTimeout(replayGuardTimer);
  if (d.sessionId && currentSessionId && d.sessionId !== currentSessionId) {
    console.warn('[app] 丢弃过期回放', d.sessionId, '当前', currentSessionId);
    return;
  }
  const scroll = $('threadScroll');
  scroll.innerHTML = '';
  for (const m of d.messages || []) {
    if (m.role === 'user') {
      const u = document.createElement('div');
      u.className = 'msg msg-user';
      u.innerHTML = '<div class="bubble">' + escapeHtml(m.content) + '</div>';
      scroll.appendChild(u);
    } else {
      const a = document.createElement('div');
      a.className = 'msg msg-asst';
      a.innerHTML = '<div class="body"><p>' + escapeHtml(m.content) + '</p></div>';
      scroll.appendChild(a);
    }
  }
  streamEl = null;
});

Bridge.on('stream_text', (d) => {
  // 正式回复开始 → 结束思考块，下一轮思考会重新开一个
  thinkingEl = null;
  thinkingText = '';
  if (!streamEl) {
    streamEl = document.createElement('div');
    streamEl.className = 'msg msg-asst';
    streamEl.innerHTML = '<div class="body"></div>';
    $('threadScroll').appendChild(streamEl);
  }
  streamText += d.text;
  streamEl.querySelector('.body').textContent = streamText;
  const sc = $('threadScroll').parentElement;
  sc.scrollTop = sc.scrollHeight;
  TracePanel.onStreamText(d.text);
});

Bridge.on('thinking_text', (d) => {
  TracePanel.onThinking(d.text);
  appendThinking(d.text);
});

/**
 * 渲染「深度思考」块。
 * 模型的 thinking 内容通常较长，做成可折叠的，避免淹没主回复。
 */
let thinkingEl = null;
let thinkingText = '';

function appendThinking(text) {
  if (!thinkingEl) {
    thinkingEl = document.createElement('div');
    // 默认折叠：思考过程通常很长，折叠起来不淹没主回复
    thinkingEl.className = 'think-card collapsed';
    thinkingEl.innerHTML =
      '<button class="think-head">' +
        '<svg viewBox="0 0 16 16" width="12" height="12" class="think-caret"><polyline points="4,6 8,10 12,6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        '<span>深度思考</span>' +
      '</button>' +
      '<div class="think-body"></div>';
    $('threadScroll').appendChild(thinkingEl);
    thinkingEl.querySelector('.think-head').onclick = () => {
      thinkingEl.classList.toggle('collapsed');
    };
  }
  thinkingText += text;
  thinkingEl.querySelector('.think-body').textContent = thinkingText;
  const sc = $('threadScroll').parentElement;
  sc.scrollTop = sc.scrollHeight;
}

Bridge.on('tool_use', (d) => {
  TracePanel.onToolUse(d);
  appendToolCard(d);
});

Bridge.on('tool_result', (d) => {
  TracePanel.onToolResult(d);
  updateToolCard(d);
});

Bridge.on('permission_request', (d) => {
  appendPermissionCard(d);
});

Bridge.on('ask_user', (d) => {
  appendAskUserCard(d);
});

Bridge.on('turn_complete', (d) => {
  TracePanel.onTurn(d.turn, d.avgTurnElapsed);
});

Bridge.on('usage', (d) => {
  TracePanel.onUsage(d.inputTokens, d.outputTokens);
});

Bridge.on('loop_complete', (d) => {
  streaming = false;
  syncInput();
  TracePanel.onLoopComplete(d);
  const sc = $('threadScroll').parentElement;
  sc.scrollTop = sc.scrollHeight;
  // 这一轮结束后会话已经有真实内容了（落盘了），
  // 它不再是「待用空会话」——重新拉列表，让它以普通会话的身份出现。
  refreshSessions();
});

/** 重新拉取当前工作区的会话列表，并同步「待用空会话」状态 */
async function refreshSessions() {
  if (mockMode) return;
  const root = currentProject ? currentProject.root : null;
  const items = await Bridge.loadSessions(root);
  if (pendingSession && items.some((s) => s.id === pendingSession.id)) {
    pendingSession = null;      // 已有真实内容 → 转正
  }
  currentSessions = items;
  renderProjects();
  renderRecent();
}

Bridge.on('error', (d) => {
  streaming = false;
  syncInput();
  TracePanel.onError(d.message);
  const msg = d.message || '未知错误';
  // 优先写入当前流式气泡，让用户在同一段对话里直接看到失败原因；
  // 若流式气泡不存在（例如出错发生在发送前），再新建一个气泡。
  const target = streamEl && streamEl.isConnected
    ? streamEl.querySelector('.body')
    : null;
  if (target) {
    target.innerHTML = '<p class="err-line">' + escapeHtml(msg) + '</p>';
    streamEl.classList.add('msg-error');
  } else {
    const el = document.createElement('div');
    el.className = 'msg msg-asst msg-error';
    el.innerHTML = '<div class="body"><p class="err-line">' + escapeHtml(msg) + '</p></div>';
    $('threadScroll').appendChild(el);
  }
  const sc = $('threadScroll').parentElement;
  sc.scrollTop = sc.scrollHeight;
});

Bridge.on('compact', (d) => TracePanel.onCompact(d.message));
Bridge.on('retry', (d) => TracePanel.onRetry(d.reason));

function setConnDot(ok) {
  let dot = $('connDot');
  if (!dot) {
    dot = document.createElement('span');
    dot.id = 'connDot';
    dot.style.cssText = 'display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px;';
    $('sbConn').appendChild(dot);
  }
  dot.style.background = ok ? '#6f9e5a' : '#c4564f';
}

// ── 工具卡片 / 权限卡片 ───────────────────────────────────────
function appendToolCard(d) {
  const el = document.createElement('div');
  el.className = 'tool-card';
  el.dataset.toolId = d.toolId;
  const argPreview = d.args && (d.args.command || d.args.file_path || d.args.pattern || d.args.path);
  el.innerHTML =
    '<div class="tool-card-head">' +
      '<span class="tname">' + escapeHtml(d.toolName) + '</span>' +
      (argPreview ? '<span style="color:var(--text-faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
        escapeHtml(String(argPreview)) + '</span>' : '') +
      '<span class="tstat">运行中</span>' +
    '</div>';
  $('threadScroll').appendChild(el);
  pendingToolEls.set(d.toolId, el);
}

function updateToolCard(d) {
  const el = pendingToolEls.get(d.toolId);
  if (!el) return;
  const stat = el.querySelector('.tstat');
  stat.textContent = (d.isError ? '✗ ' : '✓ ') + Number(d.elapsed).toFixed(1) + 's';
  stat.style.color = d.isError ? '#c4564f' : '#6f9e5a';

  if (d.output) {
    const body = document.createElement('div');
    body.className = 'tool-card-body';
    const out = String(d.output);
    body.textContent = out.length > 3000 ? out.slice(0, 3000) + '\n... (已截断)' : out;
    el.appendChild(body);
  }
  pendingToolEls.delete(d.toolId);
}

function appendPermissionCard(d) {
  const el = document.createElement('div');
  el.className = 'perm-card';
  el.innerHTML =
    '<div class="ptitle">需要授权：' + escapeHtml(d.toolName) + '</div>' +
    '<div class="pdesc">' + escapeHtml(d.description) + '</div>' +
    '<div class="pacts">' +
      '<button class="p-allow" data-r="allow">允许</button>' +
      '<button data-r="allowAlways">始终允许</button>' +
      '<button data-r="deny">拒绝</button>' +
    '</div>';
  el.querySelectorAll('.pacts button').forEach((b) => {
    b.onclick = () => {
      Bridge.send('permission_response', { id: d.id, response: b.dataset.r });
      el.querySelector('.pacts').innerHTML =
        '<span style="color:var(--text-faint);font-size:12px">已处理：' + b.textContent + '</span>';
    };
  });
  $('threadScroll').appendChild(el);
  $('threadScroll').parentElement.scrollTop = $('threadScroll').parentElement.scrollHeight;
}

function appendAskUserCard(d) {
  const el = document.createElement('div');
  el.className = 'perm-card';
  let html = '<div class="ptitle">NyrCode 有问题要问你</div>';
  (d.questions || []).forEach((q, qi) => {
    html += '<div class="pdesc">' + escapeHtml(q.question) + '</div>';
    (q.options || []).forEach((o) => {
      html += '<label style="display:block;margin:3px 0;cursor:pointer;font-size:12.5px">' +
        '<input type="radio" name="ask_' + d.id + '_' + qi + '" value="' + escapeHtml(o.label) + '"> ' +
        escapeHtml(o.label) + '</label>';
    });
  });
  html += '<div class="pacts"><button class="p-allow">提交</button></div>';
  el.innerHTML = html;
  el.querySelector('.pacts button').onclick = () => {
    const answers = {};
    (d.questions || []).forEach((q, qi) => {
      const sel = el.querySelector('input[name="ask_' + d.id + '_' + qi + '"]:checked');
      answers['question_' + qi] = sel ? sel.value : '';
    });
    Bridge.send('ask_user_response', { id: d.id, answers });
    el.querySelector('.pacts').innerHTML = '<span style="color:var(--text-faint);font-size:12px">已提交</span>';
  };
  $('threadScroll').appendChild(el);
}

// ── 菜单 / 弹出层 ─────────────────────────────────────────────
const menubar = $('menubar');
menubar.addEventListener('click', (e) => {
  const trigger = e.target.closest('.menu-trigger');
  if (!trigger) return;
  const menu = trigger.parentElement;
  const wasOpen = menu.classList.contains('open');
  menubar.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
  if (!wasOpen) menu.classList.add('open');
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.menu')) {
    menubar.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
  }
});

function setupPop(popId, anchorId, onPick) {
  const pop = $(popId);
  const anchor = $(anchorId);
  anchor.onclick = (e) => {
    e.stopPropagation();
    const wasHidden = pop.hidden;
    document.querySelectorAll('.pop').forEach((p) => (p.hidden = true));
    if (wasHidden) {
      const r = anchor.getBoundingClientRect();
      pop.hidden = false;
      pop.style.left = Math.max(8, r.left) + 'px';
      pop.style.top = (r.top - pop.offsetHeight - 6) + 'px';
    }
  };
  pop.querySelectorAll('.pop-item').forEach((it) => {
    it.onclick = () => {
      pop.hidden = true;
      onPick(it);
    };
  });
}

setupPop('modelPop', 'btnModel', (it) => {
  const model = it.dataset.model;
  if (!model) return;
  $('modelName').textContent = model;
  $('modelEffort').textContent = it.querySelector('.pop-item-sub').textContent;
  document.querySelectorAll('#modelPop .pop-item').forEach((p) => p.classList.remove('pop-item-active'));
  it.classList.add('pop-item-active');
});

setupPop('approvalPop', 'btnApproval', (it) => {
  $('approvalLabel').textContent = it.dataset.mode;
  const map = { '请求批准': 'DEFAULT', '自动接受': 'ACCEPT_EDITS', '计划模式': 'PLAN' };
  Bridge.send('set_permission_mode', { mode: map[it.dataset.mode] || 'DEFAULT' });
});

// ── 上下文切换 ────────────────────────────────────────────────
// 弹出层动态列出「此计算机」+ 所有可用工作目录（已打开的工作区 /
// 用户添加的项目 / 最近打开过的目录），点哪个就切到哪个。

/** 收集所有可切换的工作目录，按「此计算机 → 项目 → 最近」去重 */
function collectCtxRoots() {
  const seen = new Set();
  const out = [];
  const push = (root, name) => {
    if (!root) return;
    const key = String(root).replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ root, name: name || (String(root).split(/[\\/]/).filter(Boolean).pop() || root) });
  };

  push(HOME_ROOT, '此计算机');
  for (const w of Bridge.workspaces || []) push(w.root, customProjectName(w.root) || w.name);
  // 项目清单现在是 [{root, name}]，name 为空表示跟随目录名
  for (const p of Bridge.projects || []) {
    const root = (p && typeof p === 'object') ? p.root : String(p);
    const custom = (p && typeof p === 'object') ? p.name : null;
    push(root, custom || null);
  }
  for (const r of Bridge.recent || []) push(r, customProjectName(r) || null);
  return out;
}

/** 渲染上下文弹出层的条目 */
function renderCtxPop() {
  const box = $('ctxPopItems');
  if (!box) return;
  box.innerHTML = '';
  const curRoot = currentProject ? String(currentProject.root).replace(/[\\/]+$/, '').toLowerCase() : '';
  const roots = collectCtxRoots();
  if (!roots.length) {
    box.innerHTML = '<div class="pop-item" style="color:var(--text-faint)">暂无可用目录</div>';
    return;
  }
  for (const r of roots) {
    const item = document.createElement('button');
    const key = String(r.root).replace(/[\\/]+$/, '').toLowerCase();
    item.className = 'pop-item' + (key === curRoot ? ' pop-item-active' : '');
    item.innerHTML = '<span class="pop-item-main">' + escapeHtml(r.name) + '</span>' +
      '<span class="pop-item-sub">' + escapeHtml(r.root) + '</span>';
    item.onclick = () => {
      $('ctxPop').hidden = true;
      switchCtx(r);
    };
    box.appendChild(item);
  }
}

/** 切换工作目录 */
async function switchCtx(r) {
  if (!r || !r.root) return;
  const curRoot = currentProject ? String(currentProject.root).replace(/[\\/]+$/, '').toLowerCase() : '';
  const key = String(r.root).replace(/[\\/]+$/, '').toLowerCase();
  if (key === curRoot) {
    toast('当前上下文已是：' + r.name);
    return;
  }
  await selectProject({ name: r.name, root: r.root });
  toast('上下文已切换到：' + r.name, 'ok');
}

// 打开上下文弹出层
function openCtxPop() {
  const pop = $('ctxPop');
  const wasHidden = pop.hidden;
  document.querySelectorAll('.pop').forEach((p) => (p.hidden = true));
  if (!wasHidden) return;
  renderCtxPop();
  const r = $('ctxMore').getBoundingClientRect();
  pop.hidden = false;
  pop.style.left = Math.max(8, r.left - 60) + 'px';
  pop.style.top = (r.top - pop.offsetHeight - 6) + 'px';
}

// 「…」按钮打开上下文弹出层
$('ctxMore').onclick = (e) => {
  e.stopPropagation();
  openCtxPop();
};

// 「此计算机」chip：直接切到主目录
$('ctxComputer').onclick = (e) => {
  e.stopPropagation();
  switchCtx({ name: '此计算机', root: HOME_ROOT });
};

// 「项目」chip：打开上下文弹出层，便于切换到别的目录
$('ctxProject').onclick = (e) => {
  e.stopPropagation();
  openCtxPop();
};

document.addEventListener('click', (e) => {
  if (!e.target.closest('.pop') && !e.target.closest('#btnModel') &&
      !e.target.closest('#btnApproval') && !e.target.closest('#ctxMore') &&
      !e.target.closest('#ctxProject') && !e.target.closest('#ctxComputer')) {
    document.querySelectorAll('.pop').forEach((p) => (p.hidden = true));
  }
});

// ── 右键菜单动作 ──────────────────────────────────────────────
$('ctxMenuRename').onclick = (e) => {
  e.stopPropagation();
  const t = ctxTarget;
  closeCtxMenu();
  if (!t) return;
  if (t.kind === 'project') renameProject(t.root, t.label, t.el);
  else if (t.kind === 'session') renameSessionItem(t.id, t.label, t.el);
};

$('ctxMenuDelete').onclick = (e) => {
  e.stopPropagation();
  const t = ctxTarget;
  closeCtxMenu();
  if (!t) return;
  if (t.kind === 'project') {
    askConfirm(
      '从列表移除项目',
      '将 <b>' + escapeHtml(t.label) + '</b> 从项目列表移除？<br>' +
      '<span style="color:var(--text-faint)">只移除列表项，不会删除磁盘上的目录。</span>',
      () => deleteProject(t.root, t.label));
  } else if (t.kind === 'session') {
    askConfirm(
      '删除会话',
      '删除会话 <b>' + escapeHtml(t.label) + '</b>？<br>' +
      '<span style="color:var(--text-faint)">会话记录将被永久删除，无法恢复。</span>',
      () => deleteSessionItem(t.id, t.label));
  }
};

// 点击别处 / Esc 关闭右键菜单
document.addEventListener('click', (e) => {
  if (!e.target.closest('#ctxMenu')) closeCtxMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeCtxMenu();
});

// ── 其他按钮 ──────────────────────────────────────────────────
// 注：新聊天的实现在下方 startNewChat()，这里不再重复绑定。

// ── 打开 / 添加项目对话框 ─────────────────────────────────────
// 一个对话框承担两种模式：
//   mode = 'open' → 打开目录作为当前工作区
//   mode = 'add'  → 把目录写入后端项目清单（持久化，重启仍在）
let projCursor = '';
let projMode = 'open';

async function openProjDialog(startPath, mode) {
  projMode = mode || 'open';
  $('projTitle').textContent = projMode === 'add' ? '添加本地项目' : '打开项目';
  $('projModal').hidden = false;
  const data = await Bridge.http('/api/browse?path=' + encodeURIComponent(startPath || ''));
  if (!data || data.error) {
    $('projPath').textContent = '无法读取目录：' + (data?.error || '后端未就绪');
    $('projList').innerHTML = '';
    return;
  }
  projCursor = data.path;
  $('projPath').textContent = data.path;
  // 同步路径输入框，方便直接粘贴绝对路径
  if (document.activeElement !== $('projJumpInput')) {
    $('projJumpInput').value = data.path || '';
  }
  const list = $('projList');
  list.innerHTML = '';
  if (!data.dirs.length) {
    list.innerHTML = '<div class="trace-empty">此目录下没有子目录</div>';
    return;
  }
  for (const d of data.dirs) {
    const item = document.createElement('button');
    item.className = 'sb-item';
    item.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M1.5 4.2a1 1 0 0 1 1-1h3.2l1.5 1.8h6.3a1 1 0 0 1 1 1v6.8a1 1 0 0 1-1 1H2.5a1 1 0 0 1-1-1Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>' +
      '<span>' + escapeHtml(d.name) + '</span>';
    item.onclick = () => openProjDialog(d.path, projMode);
    list.appendChild(item);
  }
}

// 路径直达：输入绝对路径后回车或点「转到」
async function jumpToPath(p) {
  const raw = (p || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) {
    toast('请输入目录路径', 'warn');
    return;
  }
  const data = await Bridge.http('/api/browse?path=' + encodeURIComponent(raw));
  if (!data || data.error) {
    toast('无法打开该路径：' + (data?.error || '后端未就绪'), 'err');
    return;
  }
  await openProjDialog(data.path, projMode);
}
$('projJump').onclick = () => jumpToPath($('projJumpInput').value);
$('projJumpInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    jumpToPath($('projJumpInput').value);
  }
});

// 浏览…：调起系统文件管理器选目录。
// 选中后直接完成当前模式的操作（add 就加入清单，open 就打开为工作区）。
// 也供侧边栏「+」按钮直接调用。
async function browseDirectory(mode) {
  const m = mode || projMode || 'open';
  // 让文件管理器从当前浏览位置开始，少点几层
  window.nyrcode?.rememberDirectory?.(projCursor || '');
  const title = m === 'add' ? '选择要添加的项目目录' : '选择要打开的项目目录';
  let root = null;
  try {
    root = await window.nyrcode?.pickDirectory?.(title);
  } catch (e) {
    toast('无法打开文件管理器：' + (e?.message || '未知错误'), 'err');
    return null;
  }
  if (!root) return null;                   // 用户取消
  const name = root.split(/[\\/]/).filter(Boolean).pop() || root;
  $('projModal').hidden = true;
  if (m === 'add') {
    const r = await Bridge.addProject(root);
    if (r && r.ok) {
      await Bridge.loadProjects();
      renderProjects();
      toast(r.added === false ? ('该项目已在列表中：' + name) : ('已添加项目：' + name),
            r.added === false ? 'warn' : 'ok');
    } else {
      toast('添加失败：' + ((r && r.error) || '后端未就绪'), 'err');
    }
    return root;
  }
  await selectProject({ name, root });
  toast('已打开项目：' + name, 'ok');
  return root;
}
$('projBrowse').onclick = () => browseDirectory(projMode);

$('projClose').onclick = () => { $('projModal').hidden = true; };
$('projModal').onclick = (e) => { if (e.target === $('projModal')) $('projModal').hidden = true; };
$('projUp').onclick = () => {
  const p = projCursor.replace(/[\\/]+$/, '');
  const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  const parent = idx > 0 ? p.slice(0, idx) : '';
  openProjDialog(parent, projMode);
};
$('projOpen').onclick = async () => {
  const root = projCursor;
  if (!root) return;
  $('projModal').hidden = true;
  const name = root.split(/[\\/]/).filter(Boolean).pop() || root;
  if (projMode === 'add') {
    // 写入后端清单，持久化，重启后仍在
    const r = await Bridge.addProject(root);
    if (r && r.ok) {
      await Bridge.loadProjects();
      renderProjects();
      if (r.added === false) {
        toast('该项目已在列表中：' + name, 'warn');
      } else {
        toast('已添加项目：' + name, 'ok');
      }
    } else {
      toast('添加失败：' + ((r && r.error) || '后端未就绪'), 'err');
    }
    return;
  }
  await selectProject({ name, root });
  toast('已打开项目：' + name, 'ok');
};

// 侧边栏「项目」标题右侧的 + 按钮
// 直接调起系统文件管理器选目录；取消时退回自绘对话框（还能浏览子目录）。
$('btnAddProject').onclick = async () => {
  closeMenus();
  const picked = await browseDirectory('add');
  if (!picked) {
    // 用户在文件管理器里点了取消 —— 打开自绘对话框作为备选路径
    openProjDialog('', 'add');
  }
};

// ── 新聊天：真正开一个新会话 ─────────────────────────────────
function startNewChat() {
  currentSessionId = null;
  clearStallGuard();
  $('thread').hidden = true;
  $('threadScroll').innerHTML = '';
  $('welcome').hidden = false;
  streamEl = null;
  streamText = '';
  streaming = false;
  renderProjects();
  renderRecent();
  TracePanel.reset();
  // 本地已经清空过会话，后端回推的 clear 不需要再清一次，
  // 置位标志让 clear 处理器跳过（避免误清正在渲染的新内容）
  expectClear = true;
  Bridge.send('new_session', {});
  input.focus();
}
$('btnNewChat').onclick = startNewChat;

// 后端建好新会话后回传 id 与列表：切换到新会话并刷新侧边栏。
//
// 后端会「复用」空的待用会话（用户连点新会话不会产生一串空条目），
// 所以这里的 id 可能是之前就存在的那个空会话 —— 标记为 pending，
// 在列表顶部显示一个「新会话」入口。用户发出第一条消息后
// 它就变成真实会话，由 stream_text / turn_complete 流程收敛为普通条目。
Bridge.on('session_created', (d) => {
  if (d.sessionId) currentSessionId = d.sessionId;
  if (d.items) currentSessions = d.items;
  // 新建的空会话不落在后端列表里，前端补一个「新会话」入口
  pendingSession = d.sessionId ? { id: d.sessionId } : null;
  renderProjects();
  renderRecent();
});

// ── 通用信息框 ────────────────────────────────────────────────
function showInfo(title, html) {
  $('infoTitle').textContent = title;
  $('infoBody').innerHTML = html;
  $('infoModal').hidden = false;
}
$('infoClose').onclick = () => { $('infoModal').hidden = true; };
$('infoOk').onclick = () => { $('infoModal').hidden = true; };
$('infoModal').onclick = (e) => { if (e.target === $('infoModal')) $('infoModal').hidden = true; };

// ── 搜索会话 ──────────────────────────────────────────────────
$('btnSearch').onclick = () => {
  $('searchModal').hidden = false;
  $('searchInput').value = '';
  renderSearchResults('');
  $('searchInput').focus();
};
$('searchClose').onclick = () => { $('searchModal').hidden = true; };
$('searchModal').onclick = (e) => { if (e.target === $('searchModal')) $('searchModal').hidden = true; };
$('searchInput').addEventListener('input', (e) => renderSearchResults(e.target.value));

function renderSearchResults(q) {
  const box = $('searchResults');
  box.innerHTML = '';
  const kw = (q || '').trim().toLowerCase();
  const all = currentSessions.length ? currentSessions : (mockMode ? MOCK_RECENT : []);
  const hits = kw
    ? all.filter((s) => String(s.title || s.id).toLowerCase().includes(kw))
    : all;
  if (!hits.length) {
    box.innerHTML = '<div class="search-empty">' + (kw ? '没有匹配的会话' : '暂无会话') + '</div>';
    return;
  }
  for (const s of hits) {
    const b = document.createElement('button');
    b.className = 'search-hit';
    b.innerHTML = escapeHtml(s.title || s.id) +
      '<span class="search-hit-sub">' + escapeHtml(s.id) + '</span>';
    b.onclick = async () => {
      $('searchModal').hidden = true;
      await openSession(s);
    };
    box.appendChild(b);
  }
}

// ── 导出对话 ──────────────────────────────────────────────────
async function exportChat() {
  const bodies = [...document.querySelectorAll('#threadScroll .msg')];
  const lines = [];
  for (const m of bodies) {
    if (m.classList.contains('msg-user')) {
      lines.push('## 我\n' + (m.querySelector('.bubble')?.textContent || ''));
    } else {
      lines.push('## NyrCode\n' + (m.querySelector('.body')?.textContent || ''));
    }
  }
  if (!lines.length) {
    showInfo('导出对话', '当前没有可导出的对话内容。');
    return;
  }
  const text = lines.join('\n\n');
  // 时间戳用本地时间：toISOString() 是 UTC，跟文件实际创建时间会差一个时区偏移，
  // 用户看到文件名上的时间会跟资源管理器里的对不上。
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` +
    `-${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`;
  const name = 'nyrcode-chat-' + stamp + '.md';
  try {
    // 通过 Electron 的下载能力保存；失败时退回剪贴板
    const r = await window.nyrcode?.saveText?.(name, text);
    if (r && r.ok) {
      showInfo('导出成功',
        '已保存到：<br><code style="word-break:break-all">' + escapeHtml(r.path) + '</code>' +
        '<div class="info-actions">' +
        '<button class="modal-btn" id="btnRevealExport">在文件夹中显示</button>' +
        '</div>');
      // 一键在文件管理器里定位到导出的文件
      const reveal = $('btnRevealExport');
      if (reveal) {
        reveal.onclick = () => {
          window.nyrcode?.showItemInFolder?.(r.path);
          $('infoModal').hidden = true;
        };
      }
      toast('已导出到 ' + (r.dir || ''), 'ok');
    } else {
      await navigator.clipboard.writeText(text);
      showInfo('已复制到剪贴板',
        '无法写入文件：' + ((r && r.error) || '未知错误') +
        '\n对话内容已复制到剪贴板。');
    }
  } catch (_) {
    try {
      await navigator.clipboard.writeText(text);
      showInfo('已复制到剪贴板', '对话内容已复制到剪贴板。');
    } catch (e2) {
      showInfo('导出失败', String(e2 && e2.message || e2));
    }
  }
}

// ── 通知面板 ──────────────────────────────────────────────────
$('btnNotify').onclick = () => {
  const items = [];
  if (Bridge.connected) {
    items.push('<h4>后端连接</h4>已连接到 NyrCode 后端（端口 ' + (Bridge.port || '-') + '）。');
  } else {
    items.push('<h4>后端连接</h4>当前未连接到后端，界面处于模拟模式。');
  }
  items.push('<h4>待办事项</h4>暂无新的通知。');
  items.push('<h4>提示</h4>点击「项目」右侧的 + 可添加本地项目目录。');
  showInfo('通知', items.join('\n'));
  toast(Bridge.connected ? '通知：后端已连接' : '通知：后端未连接', Bridge.connected ? 'ok' : 'warn');
};

// ── 视图缩放 ──────────────────────────────────────────────────
let zoomLevel = 1;
function setZoom(z) {
  zoomLevel = Math.min(2, Math.max(0.5, z));
  document.documentElement.style.zoom = zoomLevel;
}
function zoomBy(d) {
  setZoom(zoomLevel + d);
}

// ── 菜单动作 ──────────────────────────────────────────────────
function closeMenus() {
  document.querySelectorAll('.menu.open').forEach((x) => x.classList.remove('open'));
}

const MENU_ACTIONS = {
  'new-chat': () => { startNewChat(); toast('已新建会话', 'ok'); },
  'open-project': async () => {
    closeMenus();
    const picked = await browseDirectory('open');
    if (!picked) openProjDialog('', 'open');
  },
  'add-project': async () => {
    closeMenus();
    const picked = await browseDirectory('add');
    if (!picked) openProjDialog('', 'add');
  },
  'export-chat': () => { closeMenus(); exportChat(); },
  'settings': () => {
    closeMenus();
    const rows = [];
    if (currentProject) {
      rows.push('<h4>当前项目</h4>' + escapeHtml(currentProject.root || ''));
      rows.push('<h4>模型</h4>' + escapeHtml(currentProject.model || '-') +
        '（上下文 ' + (currentProject.contextWindow || '-') + '）');
      rows.push('<h4>审批模式</h4>' + escapeHtml(currentProject.permissionMode || '-'));
      rows.push('<h4>工具数量</h4>' + (currentProject.toolCount || 0));
    } else {
      rows.push('尚未打开项目。');
    }
    rows.push('<h4>后端端口</h4>' + (Bridge.port || '-'));
    showInfo('设置', rows.join('\n'));
  },
  'quit': () => window.nyrcode?.close(),

  // 编辑类动作：作用于输入框，并给出明确反馈（否则看起来「点了不动」）
  //
  // 注意：document.execCommand('undo') 在没有撤销栈时**返回 true**，
  // 但内容并没有变化。所以不能只看返回值，要比对执行前后的内容 ——
  // 否则「没有可撤销的操作」这个提示永远不触发。
  'undo': () => {
    input.focus();
    const before = input.value;
    document.execCommand('undo');
    if (input.value === before) toast('没有可撤销的操作', 'warn');
  },
  'redo': () => {
    input.focus();
    const before = input.value;
    document.execCommand('redo');
    if (input.value === before) toast('没有可重做的操作', 'warn');
  },
  'cut': () => {
    input.focus();
    const before = input.value;
    document.execCommand('cut');
    if (input.value === before) toast('没有可剪切的内容', 'warn');
  },
  'copy': () => {
    input.focus();
    // 复制成功与否取决于有没有选中文本，内容不变是正常的，
    // 所以复制不能靠「内容变没变」判断 —— 用选区判断。
    const s = input.selectionStart ?? 0;
    const e = input.selectionEnd ?? 0;
    if (s === e) { toast('没有可复制的内容', 'warn'); return; }
    document.execCommand('copy');
    toast('已复制', 'ok');
  },
  'paste': () => {
    input.focus();
    navigator.clipboard?.readText?.().then((t) => {
      if (!t) { toast('剪贴板是空的', 'warn'); return; }
      // 插到当前光标处
      const s = input.selectionStart ?? input.value.length;
      const e = input.selectionEnd ?? s;
      input.value = input.value.slice(0, s) + t + input.value.slice(e);
      input.selectionStart = input.selectionEnd = s + t.length;
      syncInput();
      toast('已粘贴 ' + t.length + ' 个字符', 'ok');
    }).catch(() => toast('无法读取剪贴板', 'warn'));
  },
  'select-all': () => {
    input.focus();
    input.select();
    toast('已全选输入框内容');
  },

  'reload': () => window.location.reload(),
  'zoom-in': () => { zoomBy(0.1); toast('缩放：' + Math.round(zoomLevel * 100) + '%'); },
  'zoom-out': () => { zoomBy(-0.1); toast('缩放：' + Math.round(zoomLevel * 100) + '%'); },
  'zoom-reset': () => { setZoom(1); toast('缩放：100%'); },
  'toggle-sidebar': () => {
    $('sidebar').classList.toggle('collapsed');
    toast($('sidebar').classList.contains('collapsed') ? '已隐藏侧边栏' : '已显示侧边栏');
  },
  'toggle-trace': () => {
    const show = $('tracePanel').classList.contains('hidden');
    TracePanel.show(show);
    toast(show ? '已展开执行追踪面板' : '已收起执行追踪面板');
  },
  'devtools': () => window.nyrcode?.openDevTools?.(),

  'docs': () => showInfo('NyrCode 文档', [
    '<h4>项目</h4>本仓库是一个可运行的 AI 编程助手，支持终端（TUI）、远程服务（--remote）与桌面客户端三种形态。',
    '<h4>桌面客户端</h4>通过 <code>desktop/verify.sh</code> 可一键跑通端到端验证。',
    '<h4>配置</h4>每个项目目录可用自己的 <code>.nyrcode/config.yaml</code>，也可放在 <code>~/.nyrcode/config.yaml</code>。',
  ].join('\n')),
  'shortcuts': () => showInfo('快捷键', [
    '<h4>通用</h4>',
    '<kbd>Ctrl</kbd> + <kbd>N</kbd>  新建聊天',
    '<kbd>Ctrl</kbd> + <kbd>,</kbd>  打开设置',
    '<kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>F</kbd>  搜索会话',
    '<kbd>Esc</kbd>  关闭当前弹层',
    '<h4>输入框</h4>',
    '<kbd>Enter</kbd>  发送消息',
    '<kbd>Shift</kbd> + <kbd>Enter</kbd>  换行',
  ].join('\n')),
  'about': () => showInfo('关于 NyrCode', [
    '<h4>NyrCode</h4>版本 1.0.0 · 桌面客户端',
    '<h4>组成</h4>Electron 壳层 + Java 后端（Javalin HTTP/WebSocket）',
    '<h4>能力</h4>流式输出 · 工具调用 · 执行追踪 · 多项目 · 多模型',
  ].join('\n')),
};

// 菜单项按 data-action 绑定，避免依赖菜单文字
document.querySelectorAll('.menu-item[data-action]').forEach((m) => {
  m.onclick = () => {
    const fn = MENU_ACTIONS[m.dataset.action];
    if (fn) fn();
  };
});

// ── 前进/后退导航 ─────────────────────────────────────────────
// 记录用户访问过的「项目/会话」，像浏览器一样前进后退。
const navHistory = [];
let navIndex = -1;

/** 导航条目的唯一标识：项目用路径，会话用 id */
function navKey(e) {
  if (!e) return '';
  if (e.kind === 'project') return 'project:' + (e.payload?.root || '');
  if (e.kind === 'session') return 'session:' + (e.payload?.id || '');
  return JSON.stringify(e);
}

function navPush(entry) {
  // 按内容比较而不是对象引用，否则重复访问同一项目会被当成新条目
  if (navIndex >= 0 && navKey(navHistory[navIndex]) === navKey(entry)) return;
  navHistory.splice(navIndex + 1);
  navHistory.push(entry);
  navIndex = navHistory.length - 1;
  updateNavButtons();
}

function navGo(delta) {
  const next = navIndex + delta;
  if (next < 0 || next >= navHistory.length) {
    toast(delta < 0 ? '已经是最早的记录了' : '已经是最新的记录了', 'warn');
    return;
  }
  navIndex = next;
  const e = navHistory[next];
  if (e.kind === 'project') selectProject(e.payload);
  else if (e.kind === 'session') openSession(e.payload);
  updateNavButtons();
  toast((delta < 0 ? '后退到：' : '前进到：') +
    (e.kind === 'project' ? (e.payload?.name || e.payload?.root || '') : (e.payload?.title || e.payload?.id || '')));
}

function updateNavButtons() {
  $('btnBack').disabled = navIndex <= 0;
  $('btnForward').disabled = navIndex < 0 || navIndex >= navHistory.length - 1;
}

$('btnBack').onclick = () => navGo(-1);
$('btnForward').onclick = () => navGo(1);

// ── 左侧图标栏 ────────────────────────────────────────────────
const RAIL_VIEWS = {
  railHome: () => {
    // 回到首页视图：清掉当前对话，回到欢迎页
    $('thread').hidden = true;
    $('threadScroll').innerHTML = '';
    $('welcome').hidden = false;
    streamEl = null;
    streaming = false;
    TracePanel.reset();
    setRailActive('railHome');
    toast('已回到首页');
  },
  railTasks: () => {
    const rows = currentSessions.length
      ? currentSessions.map((s) => escapeHtml(s.title || s.id)).join('\n')
      : '暂无任务记录。';
    showInfo('任务', '<h4>会话任务</h4>' + rows);
    setRailActive('railTasks');
    toast('已打开任务列表');
  },
  railAuto: () => {
    showInfo('自动化', [
      '<h4>自动化</h4>暂未配置定时任务。',
      '<h4>说明</h4>自动化用于定时执行提示词并把结果写入项目。',
    ].join('\n'));
    setRailActive('railAuto');
    toast('已打开自动化面板');
  },
  railMore: () => {
    showInfo('更多', [
      '<h4>项目</h4>点击侧边栏「项目」右侧的 + 添加本地项目目录。',
      '<h4>模型</h4>点击输入框下方的模型按钮切换。',
      '<h4>执行追踪</h4>右侧面板显示当前步骤、Token 用量、工具调用与 Trace 路径。',
    ].join('\n'));
    setRailActive('railMore');
    toast('已打开更多面板');
  },
  railSettings: () => {
    MENU_ACTIONS['settings']();
    setRailActive('railSettings');
  },
};

function setRailActive(id) {
  document.querySelectorAll('.rail-btn').forEach((b) => b.classList.remove('rail-active'));
  const el = $(id);
  if (el) el.classList.add('rail-active');
}

for (const [id, fn] of Object.entries(RAIL_VIEWS)) {
  const el = $(id);
  if (el) el.onclick = fn;
}

// ── 品牌下拉 ──────────────────────────────────────────────────
$('brandBtn').onclick = (e) => {
  e.stopPropagation();
  const rows = [];
  rows.push('<h4>当前工作区</h4>' + escapeHtml(currentProject ? (currentProject.root || '') : '未打开'));
  rows.push('<h4>可执行动作</h4>· 新建聊天\n· 添加本地项目\n· 搜索会话\n· 设置');
  showInfo('NyrCode', rows.join('\n'));
};

$('btnExpandAll').onclick = () => {
  expanded = !expanded;
  $('btnExpandAll').textContent = expanded ? '收起显示' : '展开显示';
  renderProjects();
  toast(expanded ? '已展开项目列表' : '已折叠项目列表');
};

$('btnToggleSidebar').onclick = () => {
  $('sidebar').classList.toggle('collapsed');
  toast($('sidebar').classList.contains('collapsed') ? '已隐藏侧边栏' : '已显示侧边栏');
};
$('btnTogglePanel').onclick = () => {
  const show = $('tracePanel').classList.contains('hidden');
  TracePanel.show(show);
  toast(show ? '已展开执行追踪面板' : '已收起执行追踪面板');
};
$('btnCloseTrace').onclick = () => {
  TracePanel.show(false);
  toast('已关闭执行追踪面板');
};
$('wcMin').onclick = () => window.nyrcode?.minimize();
$('wcMax').onclick = () => window.nyrcode?.toggleMaximize();
$('wcClose').onclick = () => window.nyrcode?.close();

// ── 键盘快捷键 ────────────────────────────────────────────────
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    startNewChat();
  } else if (mod && e.key === ',') {
    e.preventDefault();
    MENU_ACTIONS['settings']();
  } else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    $('btnSearch').click();
  } else if (e.key === 'Escape') {
    document.querySelectorAll('.pop').forEach((p) => (p.hidden = true));
    closeMenus();
    closeCtxMenu();
    $('projModal').hidden = true;
    $('infoModal').hidden = true;
    $('searchModal').hidden = true;
    $('confirmModal').hidden = true;
  }
});

// ── 启动 ──────────────────────────────────────────────────────
renderProjects();
renderRecent();
syncInput();
updateNavButtons();
input.focus();

Bridge.connect().then(async (ok) => {
  if (!ok) {
    mockMode = true;
    setConnDot(false);
    await selectProject(MOCK_PROJECTS[0]);
    return;
  }
  await Bridge.loadProjects();
  renderProjects();
});
