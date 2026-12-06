// 验证本次三项修复：
//   1. 侧边栏可从本地添加项目
//   2. 新聊天真正新建会话（后端落盘，出现在最近列表）
//   3. 顶栏 / 侧边栏所有按钮都有响应（不再「点了不动」）
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = process.argv[2] || '9222';
const SHOT = process.argv[3] || 'shot-features.png';

function httpGet(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => res(d));
    }).on('error', rej);
  });
}

(async () => {
  const raw = await httpGet('/json/list');
  const targets = JSON.parse(raw).filter((x) => x.type === 'page' && x.webSocketDebuggerUrl);
  // 排除 DevTools 面板：用户开着开发者工具时，第一个 page 目标可能是
  // devtools:// 页面，表达式会在那儿执行导致断言全部失败。
  const t = targets.find((x) => !/^devtools:\/\//.test(x.url || ''))
            || targets.find((x) => /index\.html/.test(x.url || ''))
            || targets[0];
  if (!t) throw new Error('找不到应用页面目标');
  let u = t.webSocketDebuggerUrl;
  if (!/:\d+\//.test(u)) {
    u = u.replace('ws://localhost', 'ws://127.0.0.1:' + PORT)
         .replace('ws://127.0.0.1/', 'ws://127.0.0.1:' + PORT + '/');
  }
  const ws = new WebSocket(u, { origin: 'http://127.0.0.1:' + PORT, agent: false });
  let id = 0;
  const pend = new Map();
  const send = (m, p) => new Promise((r, j) => {
    const i = ++id;
    pend.set(i, r);
    ws.send(JSON.stringify({ id: i, method: m, params: p || {} }));
    setTimeout(() => { if (pend.has(i)) { pend.delete(i); j(new Error('timeout ' + m)); } }, 20000);
  });
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); }
  });
  await send('Runtime.enable');

  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result?.value;
  };

  const checks = {};

  // ── 0. 状态归零 ────────────────────────────────────────────
  // 各段测试会切换工作区（添加项目、上下文切换），段与段之间会互相污染状态：
  // 上一次跑完上下文切换后工作区停在「此计算机」，
  // 下一轮的新会话断言就用了错误的基准，导致「新会话已分配 id」等断言随机失败。
  // 所以每段测试开始前统一把工作区归位到 NyrCode。
  const NYR_ROOT = 'D:\\program\\java\\NyrCode';
  await evalJs("window.__normPath = function (p) { return String(p || '').split('\\\\').join('/').replace(/\\/+$/, '').toLowerCase(); };");
  const resetWorkspace = async () => {
    const r = await evalJs(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const root = ${JSON.stringify(NYR_ROOT)};
      if (window.__normPath(currentProject && currentProject.root) !== window.__normPath(root)) {
        await selectProject({ name: 'NyrCode', root });
        await sleep(900);
      }
      return {
        root: currentProject && currentProject.root,
        chip: document.getElementById('ctxProjectName').textContent,
      };
    })()`);
    console.log('    工作区归位:', JSON.stringify(r));
  };
  await resetWorkspace();

  // ── 1. 添加本地项目 ────────────────────────────────────────
  console.log('[1] 测试添加本地项目...');
  const before = await evalJs(`(() => {
    const list = (Bridge.projects||[]);
    return { count: list.length, list: list.slice() };
  })()`);
  console.log('    清单(前):', JSON.stringify(before.list));

  // 走真实 UI 路径：打开「添加本地项目」对话框 → 粘贴路径 → 打开此目录。
  // 注意：侧边栏「+」按钮现在会调起系统原生的模态文件夹选择对话框，
  // 那会阻塞渲染进程，自动化里不能点它，所以这里直接调 openProjDialog。
  await evalJs(`openProjDialog('', 'add')`);
  await new Promise((r) => setTimeout(r, 1200));

  const dialogShown = await evalJs(`(() => ({
    visible: !document.getElementById('projModal').hidden,
    title: document.getElementById('projTitle').textContent,
    path: document.getElementById('projPath').textContent,
    dirCount: document.querySelectorAll('#projList .sb-item').length,
    hasJumpInput: !!document.getElementById('projJumpInput'),
  }))()`);
  console.log('    对话框:', JSON.stringify(dialogShown));
  checks['添加项目对话框能打开'] = dialogShown.visible && dialogShown.dirCount > 0;
  checks['对话框标题为「添加本地项目」'] = dialogShown.title === '添加本地项目';
  checks['对话框支持直接输入路径'] = dialogShown.hasJumpInput;

  // 在对话框里粘贴绝对路径直达目标目录，再点「打开此目录」
  const TARGET = 'D:\\program\\java\\short_link-master';
  const navResult = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const target = ${JSON.stringify(TARGET)};
    const inp = document.getElementById('projJumpInput');
    inp.value = target;
    document.getElementById('projJump').click();
    await sleep(1500);
    const at = document.getElementById('projPath').textContent;
    document.getElementById('projOpen').click();
    await sleep(1800);
    return { at };
  })()`);
  console.log('    导航到:', navResult.at);
  checks['路径直达导航正确'] = navResult.at.replace(/[\\/]+$/,'').toLowerCase() === TARGET.toLowerCase();

  const after = await evalJs(`(() => {
    const list = (Bridge.projects||[]);
    const tree = document.getElementById('projectTree').textContent;
    const items = [...document.querySelectorAll('#projectTree .sb-project')].map(b => ({
      label: b.querySelector('span')?.textContent || '',
      title: b.title || '',
    }));
    return { count: list.length, list: list.slice(), inTree: tree.includes('short_link-master'), items };
  })()`);
  console.log('    清单(后):', JSON.stringify(after.list));
  console.log('    侧边栏项:', JSON.stringify(after.items));

  // 持久化断言：清单必须包含该项目。
  // 注意：重复添加同一个项目是幂等的（后端返回 added=false），列表长度不会 +1，
  // 所以不能断言「长度 +1」，只能断言「清单里能看到它」。
  //
  // 清单格式是 [{root, name}]（root 是完整路径，name 是可空的自定义显示名）；
  // 旧版后端只返回字符串数组，这里一并兼容。
  const hasProject = (list, needle) => (list || []).some((p) => {
    const root = (p && typeof p === 'object') ? p.root : String(p);
    return String(root).includes(needle);
  });
  checks['后端项目清单已持久化'] = hasProject(after.list, 'short_link-master');
  checks['新项目出现在侧边栏'] = after.inTree;
  // 侧边栏显示的是目录名而不是完整路径
  checks['侧边栏显示目录名而非完整路径'] =
    after.items.some((i) => i.label === 'short_link-master' && !i.label.includes('\\'));

  // 持久化验证：重新拉一次
  const refetch = await evalJs(`(async () => {
    const l = await Bridge.loadProjects();
    return l;
  })()`);
  checks['刷新后项目仍在（已落盘）'] = hasProject(refetch, 'short_link-master');

  // ── 2. 新聊天新建会话 ──────────────────────────────────────
  console.log('\n[2] 测试新聊天新建会话...');
  // 基准必须是 NyrCode 工作区：会话列表、空会话语义都跟工作区绑定
  await resetWorkspace();
  const beforeSessions = await evalJs(`(async () => {
    const r = await Bridge.loadSessions(currentProject ? currentProject.root : null);
    return { count: (r||[]).length, ids: (r||[]).map(s => s.id) };
  })()`);
  console.log('    会话数(前):', beforeSessions.count);

  await evalJs(`document.getElementById('btnNewChat').click()`);
  await new Promise((r) => setTimeout(r, 2500));

  const afterSessions = await evalJs(`(async () => {
    const r = await Bridge.loadSessions(currentProject ? currentProject.root : null);
    return {
      count: (r||[]).length,
      ids: (r||[]).map(s => s.id),
      currentSessionId: (typeof currentSessionId !== 'undefined') ? currentSessionId : null,
      pendingId: (typeof pendingSession !== 'undefined' && pendingSession) ? pendingSession.id : null,
      pendingCount: document.querySelectorAll('#recentList .sb-pending').length,
      recentText: document.getElementById('recentList').textContent.trim(),
      threadHidden: document.getElementById('thread').hidden,
    };
  })()`);
  console.log('    会话数(后):', afterSessions.count);
  console.log('    当前会话 id:', afterSessions.currentSessionId);
  console.log('    待用空会话:', afterSessions.pendingId);
  console.log('    最近列表:', afterSessions.recentText.replace(/\s+/g, ' ').slice(0, 120));

  // 新版语义：空会话不落盘，所以「会话数」不变。
  // 但前端要补一个「新会话」入口，并且后端要分配好 session id。
  checks['新会话已分配 id'] = !!afterSessions.currentSessionId;
  checks['新会话出现在最近列表'] = afterSessions.recentText.includes('新会话');
  checks['空会话不落盘（会话数不变）'] = afterSessions.count === beforeSessions.count;
  checks['列表里只有一个「新会话」'] = afterSessions.pendingCount === 1;

  // 连点「新会话」不应堆积出多个空会话，也不应跳回上一个
  const repeatReport = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const ids = [];
    const counts = [];
    for (let i = 0; i < 4; i++) {
      document.getElementById('btnNewChat').click();
      await sleep(1000);
      ids.push(currentSessionId);
      counts.push(document.querySelectorAll('#recentList .sb-pending').length);
    }
    const sessions = await Bridge.loadSessions(currentProject ? currentProject.root : null);
    return {
      ids,
      uniqueIds: [...new Set(ids)].length,
      pendingCounts: counts,
      total: (sessions||[]).length,
      emptyTitles: (sessions||[]).filter(s => !s.title || s.title === '新会话').length,
    };
  })()`);
  console.log('    连点4次:', JSON.stringify(repeatReport));
  checks['连点新会话只产生一个空会话'] = repeatReport.uniqueIds === 1 && repeatReport.pendingCounts.every(c => c === 1);
  checks['连点新会话不跳回上一个会话'] = repeatReport.uniqueIds === 1;
  checks['会话列表里没有空条目'] = repeatReport.emptyTitles === 0;

  // ── 3. 按钮响应 ────────────────────────────────────────────
  console.log('\n[3] 测试所有按钮...');
  const btnReport = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const out = [];

    // 收集所有可点控件
    const ids = ['btnToggleSidebar','btnBack','btnForward','btnNotify','btnSearch',
                 'btnAddProject','btnNewChat','btnExpandAll','btnTogglePanel','btnCloseTrace',
                 'railHome','railTasks','railAuto','railMore','railSettings','brandBtn',
                 'btnModel','btnApproval','btnSend','wcMin','wcMax'];
    const missing = [];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) { missing.push(id); continue; }
      // 检查是否绑定了事件：onclick 或 addEventListener 无法直接探测，
      // 改为点击后观察界面是否有可见变化
      out.push(id);
    }
    return { missing, count: out.length };
  })()`);
  console.log('    缺失的控件 id:', JSON.stringify(btnReport.missing));
  checks['所有控件都存在于 DOM'] = btnReport.missing.length === 0;

  // 菜单项全部绑定了 data-action
  const menuReport = await evalJs(`(() => {
    const items = [...document.querySelectorAll('.menu-item')];
    const noAction = items.filter(i => !i.dataset.action).map(i => i.textContent.trim());
    return { total: items.length, noAction };
  })()`);
  console.log('    菜单项总数:', menuReport.total, '未绑定:', JSON.stringify(menuReport.noAction));
  checks['所有菜单项都有动作绑定'] = menuReport.noAction.length === 0 && menuReport.total >= 18;

  // 逐个点击验证有响应（弹出层打开 / 状态变化）
  const clickReport = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const results = [];
    // 快照要覆盖足够多的可观测维度，否则「有响应」会被误判为「无响应」
    const snap = () => ({
      info: !document.getElementById('infoModal').hidden,
      search: !document.getElementById('searchModal').hidden,
      proj: !document.getElementById('projModal').hidden,
      sidebar: document.getElementById('sidebar').classList.contains('collapsed'),
      trace: !document.getElementById('tracePanel').classList.contains('hidden'),
      menuOpen: document.querySelectorAll('.menu.open').length,
      zoom: document.documentElement.style.zoom || '',
      threadHidden: document.getElementById('thread').hidden,
      welcomeHidden: document.getElementById('welcome').hidden,
      msgCount: document.querySelectorAll('#threadScroll .msg').length,
      sessionId: (typeof currentSessionId !== 'undefined') ? String(currentSessionId) : '',
      modelPop: !document.getElementById('modelPop').hidden,
      approvalPop: !document.getElementById('approvalPop').hidden,
      inputValue: document.getElementById('input').value,
      // toast 序号：每弹一次提示就 +1，是最可靠的「有反馈」信号
      toastSeq: (typeof toastSeq !== 'undefined') ? toastSeq : 0,
    });

    // 菜单项：点开后应有菜单展开
    // 跳过三类会破坏测试环境的动作：
    //   quit    —— 真的关闭窗口
    //   reload  —— 刷新页面，CDP 评估会中断
    //   devtools—— 弹出开发者工具窗口
    const SKIP_ACTIONS = new Set(['quit', 'reload', 'devtools']);
    const menuItems = [...document.querySelectorAll('.menu-item[data-action]')]
      .filter((mi) => !SKIP_ACTIONS.has(mi.dataset.action));
    for (const mi of menuItems) {
      const action = mi.dataset.action;
      // 先打开对应菜单
      const menu = mi.closest('.menu');
      menu.querySelector('.menu-trigger').click();
      await sleep(120);
      const beforeSnap = snap();
      mi.click();
      await sleep(320);
      const afterSnap = snap();
      // 是否有可见变化（弹层打开 / 菜单关闭 / 面板切换 / 状态改变）
      const changed = JSON.stringify(beforeSnap) !== JSON.stringify(afterSnap);
      // 或者弹出了提示（toast），也算「有反馈」
      const toasted = afterSnap.toastSeq > beforeSnap.toastSeq;
      results.push({ action, changed, toasted, before: beforeSnap, after: afterSnap });
      // 清理残留弹层
      document.getElementById('infoModal').hidden = true;
      document.getElementById('searchModal').hidden = true;
      document.getElementById('projModal').hidden = true;
      document.getElementById('modelPop').hidden = true;
      document.getElementById('approvalPop').hidden = true;
      document.querySelectorAll('.menu.open').forEach(x => x.classList.remove('open'));
      document.querySelectorAll('#toastWrap .toast').forEach(x => x.remove());
    }
    return results;
  })()`);
  const dead = clickReport.filter((r) => !r.changed && !r.toasted).map((r) => r.action);
  console.log('    点击无响应的菜单项:', JSON.stringify(dead));
  if (dead.length) {
    for (const r of clickReport.filter((x) => !x.changed && !x.toasted)) {
      console.log('      ' + r.action + ' before=' + JSON.stringify(r.before));
      console.log('      ' + ' '.repeat(r.action.length) + ' after=' + JSON.stringify(r.after));
    }
  }
  const noToast = clickReport.filter((r) => !r.toasted).map((r) => r.action);
  console.log('    未弹提示但状态有变化的菜单项:', JSON.stringify(noToast));
  checks['所有菜单项点击都有响应'] = dead.length === 0;

  // ── 上下文切换 ──────────────────────────────────────────────
  // 回归点：弹出层里的条目曾被写死成 HTML，且点击只弹 toast 不切换工作区
  console.log('\n[4] 测试上下文切换...');
  await resetWorkspace();
  const ctxReport = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const home = 'C:\\\\Users\\\\Lenovo';
    const nyrRoot = 'D:\\\\program\\\\java\\\\NyrCode';
    // 按路径匹配条目，不能按显示名：
    // 用户可能把项目重命名过，显示名就不是 'NyrCode' 了，
    // 按名字找会找不到条目，导致「点击切换」这一步静默跳过。
    const norm = (s) => String(s || '').replace(/\\\\/g, '/').replace(/\\/+$/, '').toLowerCase();
    const pickByRoot = (root) => [...document.querySelectorAll('#ctxPopItems .pop-item')]
      .find(b => norm(b.querySelector('.pop-item-sub')?.textContent) === norm(root));

    // 4.1 弹出层能打开，且条目是动态的（不是写死的 HTML）
    document.getElementById('ctxMore').click();
    await sleep(500);
    const items = [...document.querySelectorAll('#ctxPopItems .pop-item')].map(b => ({
      main: b.querySelector('.pop-item-main')?.textContent || '',
      sub: b.querySelector('.pop-item-sub')?.textContent || '',
    }));
    const popOpen = !document.getElementById('ctxPop').hidden;

    // 4.2 切到「此计算机」
    document.getElementById('ctxComputer').click();
    await sleep(2000);
    const afterHome = {
      root: currentProject.root,
      chip: document.getElementById('ctxProjectName').textContent,
    };

    // 4.3 打开弹出层，点 NyrCode，看是否真的切过去了
    document.getElementById('ctxMore').click();
    await sleep(600);
    const nyr = pickByRoot(nyrRoot);
    if (nyr) { nyr.click(); await sleep(2500); }
    const afterNyr = {
      root: currentProject.root,
      chip: document.getElementById('ctxProjectName').textContent,
    };

    // 4.4 切回 NyrCode，保持环境整洁
    // 注意：切回「此计算机」会让后续测试段的工作区基准漂移，
    // 所以这里回到 NyrCode（也是用户日常使用的主工作区）。
    document.getElementById('ctxMore').click();
    await sleep(500);
    const back = pickByRoot(nyrRoot);
    if (back) { back.click(); await sleep(2200); }

    return { popOpen, items, afterHome, afterNyr, clickedNyr: !!nyr };
  })()`);
  console.log('    弹出层条目:', JSON.stringify(ctxReport.items));
  console.log('    切到此计算机:', JSON.stringify(ctxReport.afterHome));
  console.log('    点 NyrCode 后:', JSON.stringify(ctxReport.afterNyr));

  // 路径比较：统一去掉尾部斜杠并把反斜杠换成正斜杠再比小写
  const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

  checks['上下文弹出层能打开'] = ctxReport.popOpen;
  checks['弹出层动态列出可用目录'] =
    ctxReport.items.length >= 2 &&
    ctxReport.items.some((i) => i.main === '此计算机') &&
    ctxReport.items.some((i) => normPath(i.sub) === 'd:/program/java/nyrcode');
  checks['「此计算机」可切换'] =
    normPath(ctxReport.afterHome.root) === 'c:/users/lenovo' &&
    ctxReport.afterHome.chip === '此计算机';
  checks['点弹出层条目能真正切换工作区'] =
    ctxReport.clickedNyr &&
    normPath(ctxReport.afterNyr.root) === 'd:/program/java/nyrcode';
  // chip 显示的是自定义名（用户可能重命名过），
  // 所以只断言「不是「此计算机」」——切换成功了 chip 就该跟着变。
  checks['切换后 chip 显示正确'] =
    !!ctxReport.afterNyr.chip && ctxReport.afterNyr.chip !== '此计算机';

  // 归位：确认上下文段结束后工作区确实回到了 NyrCode
  await resetWorkspace();

  // quit / reload / devtools 未纳入点击测试（会破坏测试环境），
  // 但要确认它们确实绑定了动作，避免又变成「点了不动」
  const skippedBound = await evalJs(`(() => {
    const need = ['quit','reload','devtools'];
    const missing = need.filter(a => {
      const el = document.querySelector('.menu-item[data-action="' + a + '"]');
      return !el || typeof el.onclick !== 'function';
    });
    return missing;
  })()`);
  console.log('    跳过的动作未绑定:', JSON.stringify(skippedBound));
  checks['退出/重载/开发者工具已绑定'] = skippedBound.length === 0;

  // 顶栏 / 侧栏图标按钮
  const iconReport = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const results = [];
    const snap = () => ({
      info: !document.getElementById('infoModal').hidden,
      search: !document.getElementById('searchModal').hidden,
      proj: !document.getElementById('projModal').hidden,
      sidebar: document.getElementById('sidebar').classList.contains('collapsed'),
      trace: !document.getElementById('tracePanel').classList.contains('hidden'),
      threadHidden: document.getElementById('thread').hidden,
      welcomeHidden: document.getElementById('welcome').hidden,
      msgCount: document.querySelectorAll('#threadScroll .msg').length,
      railActive: document.querySelector('.rail-btn.rail-active')?.id || '',
      ctxPop: !document.getElementById('ctxPop').hidden,
      ctxChip: document.getElementById('ctxProjectName').textContent,
      toastSeq: (typeof toastSeq !== 'undefined') ? toastSeq : 0,
    });
    // btnAddProject 会调起系统原生的模态文件夹选择对话框，
    // 该对话框会阻塞渲染进程，自动化点击会导致 evaluate 挂起。
    // 这里跳过它，改由「按钮已绑定」+「IPC 通路可用」两项单独断言。
    const ids = ['btnToggleSidebar','btnNotify','btnSearch',
                 'railHome','railTasks','railAuto','railMore','railSettings','brandBtn',
                 'ctxMore','ctxProject'];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) { results.push({ id, changed: false, missing: true }); continue; }
      const beforeSnap = snap();
      el.click();
      await sleep(300);
      const afterSnap = snap();
      const changed = JSON.stringify(beforeSnap) !== JSON.stringify(afterSnap);
      const toasted = afterSnap.toastSeq > beforeSnap.toastSeq;
      results.push({ id, changed, toasted });
      document.getElementById('infoModal').hidden = true;
      document.getElementById('searchModal').hidden = true;
      document.getElementById('projModal').hidden = true;
      document.getElementById('ctxPop').hidden = true;
      document.querySelectorAll('#toastWrap .toast').forEach(x => x.remove());
    }
    return results;
  })()`);
  const deadIcons = iconReport.filter((r) => !r.changed && !r.toasted).map((r) => r.id);
  console.log('    点击无响应的图标按钮:', JSON.stringify(deadIcons));
  checks['所有图标按钮点击都有响应'] = deadIcons.length === 0;

  // 「添加项目」按钮：调起系统原生模态对话框，不能在自动化里点，
  // 改为断言「按钮已绑定」+「文件管理器 IPC 通路可用」+「对话框里有浏览按钮」
  const pickerReport = await evalJs(`(() => ({
    btnBound: typeof document.getElementById('btnAddProject').onclick === 'function',
    browseBound: typeof document.getElementById('projBrowse').onclick === 'function',
    pickApi: typeof (window.nyrcode && window.nyrcode.pickDirectory),
    rememberApi: typeof (window.nyrcode && window.nyrcode.rememberDirectory),
  }))()`);
  console.log('    文件管理器入口:', JSON.stringify(pickerReport));
  checks['添加项目按钮已绑定'] = pickerReport.btnBound;
  checks['系统文件管理器 IPC 通路可用'] =
    pickerReport.pickApi === 'function' && pickerReport.rememberApi === 'function';
  checks['对话框「浏览…」按钮已绑定'] = pickerReport.browseBound;

  // 前进/后退按钮：先制造导航历史，再验证可点
  const navReport = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const b = document.getElementById('btnBack');
    const f = document.getElementById('btnForward');
    const bound = typeof b.onclick === 'function' && typeof f.onclick === 'function';
    const before = { backDisabled: b.disabled, fwdDisabled: f.disabled };

    // navPush 在点击瞬间记录，所以点完立刻就能看到按钮状态变化。
    // 先点当前项目（建立第 1 个历史点），再点另一个项目（第 2 个历史点）。
    const items = [...document.querySelectorAll('#projectTree .sb-project')];
    const curRoot = (typeof currentProject !== 'undefined' && currentProject) ? currentProject.root : '';
    const norm = (s) => String(s || '').replace(/[\\\\/]+$/,'').toLowerCase();

    // 第一个历史点：点当前项目（若已激活则改点第一个非当前的）
    const first = items.find(it => norm(it.title) !== norm(curRoot)) || items[0];
    if (first) { first.click(); await sleep(700); }

    // 第二个历史点：点另一个项目
    const nowRoot = (typeof currentProject !== 'undefined' && currentProject) ? currentProject.root : '';
    const second = items.find(it => norm(it.title) !== norm(nowRoot));
    if (second) { second.click(); await sleep(700); }

    const afterSwitch = { backDisabled: b.disabled, fwdDisabled: f.disabled };
    const histLen = (typeof navHistory !== 'undefined') ? navHistory.length : 0;

    // 再点一次「后退」，验证它真的能回退并且给出反馈
    let backToast = '未点击';
    if (!b.disabled) {
      const seqBefore = (typeof toastSeq !== 'undefined') ? toastSeq : 0;
      b.click();
      await sleep(700);
      const seqAfter = (typeof toastSeq !== 'undefined') ? toastSeq : 0;
      backToast = (seqAfter > seqBefore) ? '有提示' : '无提示';
    }
    return { bound, before, afterSwitch, backToast, histLen, projectCount: items.length };
  })()`);
  console.log('    前进后退:', JSON.stringify(navReport));
  checks['前进/后退已绑定'] = navReport.bound;
  checks['产生历史后后退按钮可用'] = !navReport.afterSwitch.backDisabled;
  checks['后退有可见反馈'] = navReport.backToast === '有提示';

  // ── 5. 右键菜单：重命名 / 删除 ─────────────────────────────
  console.log('\n[5] 测试右键菜单（重命名/删除）...');
  await resetWorkspace();

  // 5.1 项目条目能弹出右键菜单
  const projMenu = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const proj = document.querySelector('#projectTree .sb-project');
    if (!proj) return { found: false };
    proj.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 200, clientY: 300 }));
    await sleep(300);
    const menu = document.getElementById('ctxMenu');
    return {
      found: true,
      visible: !menu.hidden,
      items: [...menu.querySelectorAll('.ctx-menu-item')].map(x => x.textContent),
      targetKind: (typeof ctxTarget !== 'undefined' && ctxTarget) ? ctxTarget.kind : null,
      targetRoot: (typeof ctxTarget !== 'undefined' && ctxTarget) ? ctxTarget.root : null,
    };
  })()`);
  console.log('    项目右键菜单:', JSON.stringify(projMenu));
  checks['项目条目能弹出右键菜单'] = projMenu.found && projMenu.visible;
  checks['右键菜单含重命名与删除'] =
    projMenu.items && projMenu.items.includes('重命名') && projMenu.items.includes('删除');
  checks['右键菜单命中的是项目'] = projMenu.targetKind === 'project';

  // 5.2 项目重命名：改名 → 落盘 → 侧边栏显示新名 → 改回来
  const projRename = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const proj = document.querySelector('#projectTree .sb-project');
    const root = proj.dataset.root;
    const before = proj.querySelector('span').textContent;
    proj.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 200, clientY: 300 }));
    await sleep(250);
    document.getElementById('ctxMenuRename').click();
    await sleep(400);
    const inp = document.querySelector('.sb-rename-input');
    if (!inp) return { inputAppeared: false };
    const newName = '改名测试-' + Date.now().toString().slice(-6);
    inp.value = newName;
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(1800);
    const list = await Bridge.loadProjects();
    const norm = (s) => String(s || '').replace(/\\\\/g, '/').replace(/\\/+$/, '').toLowerCase();
    const entry = (list || []).find(p => p
      && norm((typeof p === 'object') ? p.root : p) === norm(root));
    const inTree = document.getElementById('projectTree').textContent.includes(newName);

    // 改回去，避免污染后续测试
    await Bridge.renameProject(root, '');
    await sleep(800);
    const restored = await Bridge.loadProjects();
    const restoredEntry = (restored || []).find(p => p
      && norm((typeof p === 'object') ? p.root : p) === norm(root));
    // 名字恢复了，前端的 chip / 侧边栏也要跟着刷回默认名，
    // 否则后续测试段看到的还是改名后的显示名。
    renderProjects();
    renderRecent();
    renderWorkspaceInfo();
    await sleep(400);
    return {
      inputAppeared: true, before, newName,
      savedName: entry ? entry.name : null,
      inTree,
      restoredName: restoredEntry ? restoredEntry.name : null,
      chipNow: document.getElementById('ctxProjectName').textContent,
    };
  })()`);
  console.log('    项目重命名:', JSON.stringify(projRename));
  checks['项目重命名出现输入框'] = projRename.inputAppeared;
  checks['项目重命名已落盘'] = projRename.savedName === projRename.newName;
  checks['侧边栏显示新名字'] = projRename.inTree;
  checks['项目可恢复默认名'] = !projRename.restoredName;

  // 5.3 会话条目能弹出右键菜单
  const sessMenu = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const sess = document.querySelector('#recentList .sb-item[data-session]')
              || document.querySelector('#projectTree .sb-item[data-session]');
    if (!sess) return { found: false };
    sess.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 180, clientY: 320 }));
    await sleep(300);
    const menu = document.getElementById('ctxMenu');
    return {
      found: true,
      visible: !menu.hidden,
      targetKind: (typeof ctxTarget !== 'undefined' && ctxTarget) ? ctxTarget.kind : null,
    };
  })()`);
  console.log('    会话右键菜单:', JSON.stringify(sessMenu));
  checks['会话条目能弹出右键菜单'] = sessMenu.found && sessMenu.visible;
  checks['右键菜单命中的是会话'] = sessMenu.targetKind === 'session';

  // 5.4 会话重命名
  const sessRename = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const sess = document.querySelector('#recentList .sb-item[data-session]')
              || document.querySelector('#projectTree .sb-item[data-session]');
    if (!sess) return { found: false };
    const id = sess.dataset.session;
    sess.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 180, clientY: 320 }));
    await sleep(250);
    document.getElementById('ctxMenuRename').click();
    await sleep(400);
    const inp = document.querySelector('.sb-rename-input');
    if (!inp) return { found: true, inputAppeared: false };
    const newName = '会话改名测试-' + Date.now().toString().slice(-6);
    inp.value = newName;
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(1800);
    const list = await Bridge.loadSessions(currentProject ? currentProject.root : null);
    const s = (list || []).find(x => x.id === id);
    return {
      found: true, inputAppeared: true, id, newName,
      savedTitle: s ? s.title : null,
      inList: document.getElementById('recentList').textContent.includes(newName),
    };
  })()`);
  console.log('    会话重命名:', JSON.stringify(sessRename));
  checks['会话重命名出现输入框'] = sessRename.inputAppeared;
  checks['会话重命名已落盘'] = sessRename.savedTitle === sessRename.newName;
  checks['会话列表显示新标题'] = sessRename.inList;

  // 5.5 删除确认弹窗：先取消，再确认删除
  const sessDelete = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const sess = document.querySelector('#recentList .sb-item[data-session]')
              || document.querySelector('#projectTree .sb-item[data-session]');
    if (!sess) return { found: false };
    const id = sess.dataset.session;
    sess.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 180, clientY: 320 }));
    await sleep(250);
    document.getElementById('ctxMenuDelete').click();
    await sleep(400);
    const modal = document.getElementById('confirmModal');
    const shown = !modal.hidden;
    const title = document.getElementById('confirmTitle').textContent;
    // 先取消 —— 会话应当还在
    document.getElementById('confirmCancel').click();
    await sleep(600);
    const afterCancel = await Bridge.loadSessions(currentProject ? currentProject.root : null);
    const stillThere = (afterCancel || []).some(x => x.id === id);

    // 再确认删除
    const sess2 = document.querySelector('#recentList .sb-item[data-session]');
    sess2.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 180, clientY: 320 }));
    await sleep(250);
    document.getElementById('ctxMenuDelete').click();
    await sleep(400);
    document.getElementById('confirmOk').click();
    await sleep(1800);
    const after = await Bridge.loadSessions(currentProject ? currentProject.root : null);
    const gone = !(after || []).some(x => x.id === id);
    return { found: true, shown, title, stillThere, gone };
  })()`);
  console.log('    会话删除:', JSON.stringify(sessDelete));
  checks['删除前有确认弹窗'] = sessDelete.shown && /删除/.test(sessDelete.title || '');
  checks['取消删除则会话保留'] = sessDelete.stillThere;
  checks['确认后会话被删除'] = sessDelete.gone;

  // 5.6 项目删除：只从清单移除，不动磁盘目录
  const projDelete = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const target = 'D:\\\\program\\\\java\\\\short_link-master';
    // 确保它在清单里
    await Bridge.addProject(target);
    await sleep(400);
    const norm = (s) => String(s || '').replace(/\\\\/g, '/').replace(/\\/+$/, '').toLowerCase();
    const proj = [...document.querySelectorAll('#projectTree .sb-project')]
      .find(b => norm(b.dataset.root) === norm(target));
    if (!proj) return { found: false };
    proj.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 180, clientY: 320 }));
    await sleep(250);
    document.getElementById('ctxMenuDelete').click();
    await sleep(400);
    const modal = document.getElementById('confirmModal');
    const shown = !modal.hidden;
    const body = document.getElementById('confirmBody').textContent;
    document.getElementById('confirmOk').click();
    await sleep(1500);
    const list = await Bridge.loadProjects();
    const removed = !(list || []).some(p => p
      && norm((typeof p === 'object') ? p.root : p) === norm(target));
    // 恢复现场：把它加回去
    await Bridge.addProject(target);
    await sleep(400);
    return { found: true, shown, mentionsNoDelete: /不会删除磁盘/.test(body), removed };
  })()`);
  console.log('    项目删除:', JSON.stringify(projDelete));
  checks['删除项目有确认弹窗'] = projDelete.shown;
  checks['删除项目会说明不动磁盘'] = projDelete.mentionsNoDelete;
  checks['项目已从清单移除'] = projDelete.removed;

  // ── 6. 导出对话落到 D 盘，不落 C 盘 ─────────────────────────
  console.log('\n[6] 测试导出对话落盘位置...');
  const exportReport = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const r = {};

    // 6.1 直接调 IPC 保存接口，验证落盘目录
    const stamp = 'test-' + Date.now().toString().slice(-8);
    const res = await window.nyrcode.saveText('nyrcode-export-' + stamp + '.md', '# 测试导出\\n内容');
    r.ok = !!(res && res.ok);
    r.path = res ? res.path : null;
    r.dir = res ? res.dir : null;

    // 6.2 重名不覆盖
    const res2 = await window.nyrcode.saveText('nyrcode-export-' + stamp + '.md', '第二次');
    r.secondPath = res2 ? res2.path : null;
    r.notOverwritten = !!r.secondPath && r.secondPath !== r.path;

    // 6.3 走真实菜单路径：文件 → 导出对话…
    // 前提：聊天区要有内容（导出的是当前聊天区里的消息）。
    // 前面的测试段可能把会话切换掉了，这里先打开一个历史会话。
    const sess = document.querySelector('#recentList .sb-item[data-session]')
              || document.querySelector('#projectTree .sb-item[data-session]');
    if (sess) { sess.click(); await sleep(2500); }
    r.msgCount = document.querySelectorAll('#threadScroll .msg').length;

    const menu = document.querySelector('.menu[data-menu="file"]');
    menu.querySelector('.menu-trigger').click();
    await sleep(300);
    const item = menu.querySelector('.menu-item[data-action="export-chat"]');
    r.menuItemFound = !!item;
    if (item) { item.click(); await sleep(2000); }
    r.infoTitle = document.getElementById('infoTitle').textContent;
    r.infoBody = document.getElementById('infoBody').textContent.slice(0, 200);
    r.revealBtn = !!document.getElementById('btnRevealExport');
    document.getElementById('infoModal').hidden = true;

    return r;
  })()`);
  console.log('    导出结果:', JSON.stringify(exportReport));
  checks['导出对话能成功落盘'] = exportReport.ok;
  // 关键回归点：路径必须在 D 盘，不能在 C 盘
  checks['导出落在 D 盘（不在 C 盘）'] =
    !!exportReport.path && /^[dD]:[\\/]/.test(exportReport.path);
  checks['导出目录为 NyrCode 专用目录'] =
    !!exportReport.dir && /NyrCode/i.test(exportReport.dir);
  checks['同名导出不覆盖旧文件'] = exportReport.notOverwritten;
  checks['导出成功有反馈提示'] = /导出成功/.test(exportReport.infoTitle || '');
  checks['导出提示含文件路径'] = /D:/.test(exportReport.infoBody || '');
  checks['导出提示有「在文件夹中显示」'] = exportReport.revealBtn;

  // 清理测试产生的导出文件
  for (const p of [exportReport.path, exportReport.secondPath]) {
    if (p) { try { fs.unlinkSync(p); } catch (e) { /* 可能已被清理 */ } }
  }
  console.log('    测试导出文件已清理');

  // ── 7. 会话切换：加载态 + 过期回放保护 ──────────────────────
  // 两个真实缺陷：
  //   a) openSession 先清空再等后端回放，中间几百毫秒是空白 —— 看起来像「点了没反应」。
  //      修复：清空后立刻显示「正在加载会话…」。
  //   b) 后端 replay 不带会话标识时，用户快速切换会话，先点的会话的回放后到，
  //      会覆盖当前会话内容（点开 A 显示 B）。
  //      修复：后端 replay 带 sessionId，前端丢弃 id 不匹配的过期回放。
  console.log('\n[7] 测试会话切换的加载态与过期回放保护...');
  const sessionSwitch = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const r = {};

    const sess = [...document.querySelectorAll('#projectTree .sb-item[data-session]')];
    if (sess.length < 2) return { skip: true, sessCount: sess.length };

    // 7.1 点击后应出现加载态（而不是空白）。
    // 注意：本地回放很快（可能几毫秒），固定 sleep 再采样会错过加载态，
    // 必须用 MutationObserver 捕捉 DOM 变化的那一瞬。
    const seen = { loading: false, loadingText: null };
    const mo = new MutationObserver(() => {
      const ld = document.querySelector('#threadScroll .thread-loading');
      if (ld) { seen.loading = true; seen.loadingText = ld.textContent.trim(); }
    });
    mo.observe(document.getElementById('threadScroll'), { childList: true, subtree: true, characterData: true });
    sess[0].click();
    await sleep(2000);
    mo.disconnect();
    r.loadingShown = seen.loading;
    r.loadingText = seen.loadingText;

    // 7.2 回放完成后应渲染出消息
    r.msgCount = document.querySelectorAll('#threadScroll .msg').length;
    r.loadingGone = !document.querySelector('#threadScroll .thread-loading');

    // 7.3 replay 事件应带 sessionId
    r.replayHasSessionId = await new Promise((resolve) => {
      const orig = Bridge.emit ? Bridge.emit.bind(Bridge) : null;
      if (!orig) return resolve(null);
      let got = null;
      Bridge.emit = (ev, d) => {
        if (ev === 'replay') got = d;
        return orig(ev, d);
      };
      // 重新查询：DOM 可能已被前一步的 renderProjects 重建
      const list = [...document.querySelectorAll('#projectTree .sb-item[data-session]')];
      if (list[1]) list[1].click();
      setTimeout(() => { Bridge.emit = orig; resolve(got ? !!got.sessionId : null); }, 2000);
    });

    // 7.4 快速连续切换，最终应停在最后点击的那个会话
    // 注意：每次点击后 renderProjects() 会重建侧边栏 DOM，旧的节点引用会失效。
    // 所以每次点击前都要重新查询，不能复用旧的 NodeList 引用。
    const pick = (i) => {
      const list = [...document.querySelectorAll('#projectTree .sb-item[data-session]')];
      return list[i] || null;
    };
    pick(0)?.click();
    await sleep(10);
    pick(1)?.click();
    await sleep(10);
    const last = pick(2) || pick(1);
    r.expectedActive = last ? last.dataset.session : null;
    last?.click();
    await sleep(2500);
    r.finalMsgs = document.querySelectorAll('#threadScroll .msg').length;
    // 选择器必须限定到会话条目（data-session）：
    // 项目条目也会带 sb-item-active，用宽泛选择器会取到项目而不是会话。
    r.finalActive = document.querySelector('#projectTree .sb-item[data-session].sb-item-active')?.dataset?.session || null;

    return r;
  })()`);
  console.log('    会话切换结果:', JSON.stringify(sessionSwitch));
  if (!sessionSwitch.skip) {
    checks['打开会话时有加载态'] = sessionSwitch.loadingShown;
    checks['加载态文案正确'] = /正在加载/.test(sessionSwitch.loadingText || '');
    checks['回放后消息正常渲染'] = sessionSwitch.msgCount > 0;
    checks['回放结束后加载态消失'] = sessionSwitch.loadingGone;
    checks['replay 事件带 sessionId'] = sessionSwitch.replayHasSessionId === true;
    checks['快速切换后仍有消息'] = sessionSwitch.finalMsgs > 0;
    checks['快速切换后停在最后点击的会话'] =
      !!sessionSwitch.finalActive && sessionSwitch.finalActive === sessionSwitch.expectedActive;
  }

  // 截图：优先用 Electron 的 capturePage（窗口不可见时会失败），失败则退回 CDP 截图
  if (SHOT) {
    let saved = false;
    try {
      const r = await send('Runtime.evaluate', {
        expression: '(async () => await window.nyrcode.captureWindow())()',
        returnByValue: true, awaitPromise: true,
      });
      const v = r.result?.value;
      const b64 = typeof v === 'string' ? v : (v && (v.data || v.base64 || v.value)) || '';
      if (b64) {
        fs.writeFileSync(SHOT, Buffer.from(b64, 'base64'));
        saved = true;
      }
    } catch (e) {
      console.log('    capturePage 不可用（' + (e.message || '').split('\n')[0] + '），改用 CDP 截图');
    }
    if (!saved) {
      try {
        const r = await send('Page.captureScreenshot', { format: 'png' });
        if (r && r.data) {
          fs.writeFileSync(SHOT, Buffer.from(r.data, 'base64'));
          saved = true;
        }
      } catch (e) { console.log('    CDP 截图失败: ' + e.message); }
    }
    console.log(saved ? '\n截图已保存: ' + SHOT : '\n截图失败');
  }

  console.log('\n===== 功能校验 =====');
  let allOk = true;
  for (const [k, v] of Object.entries(checks)) {
    console.log((v ? '  ✓ ' : '  ✗ ') + k);
    if (!v) allOk = false;
  }
  console.log(allOk ? '\nRESULT: PASS' : '\nRESULT: FAIL');
  process.exit(allOk ? 0 : 1);
})().catch((e) => {
  console.error('FAIL: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
