// 通过 Chrome DevTools Protocol 驱动真实的 Electron 窗口，
// 验证「界面 ↔ 后端」联动：流式输出、Trace 面板、工具卡片、模型切换。
//
// 用法：node test-ui.js <cdpPort> [screenshotPath]

const PORT = process.argv[2] || '9222';
const SHOT = process.argv[3] || '';
const fs = require('fs');
const http = require('http');
const WebSocket = require('ws');

function httpGet(path) {
  return new Promise((resolve, reject) => {
    // 不设置 Host 头：Chrome 会按 Host 头生成 webSocketDebuggerUrl，
    // 设成 localhost 会丢掉端口号。
    http.get({ host: '127.0.0.1', port: PORT, path }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

async function main() {
  // 找到渲染进程的目标页面
  let targets = [];
  for (let i = 0; i < 30; i++) {
    try {
      const raw = await httpGet('/json/list');
      targets = JSON.parse(raw).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (targets.length) break;
    } catch (_) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!targets.length) {
    console.log('FAIL: 没找到 Electron 渲染进程目标');
    process.exit(1);
  }

  const target = targets[0];
  console.log('[cdp] 目标: ' + target.url);

  // CDP 的 WebSocket 端点会校验 Origin，必须改成允许的来源。
  // 同时绕过系统代理（本机 http_proxy 会导致连不上 127.0.0.1）。
  // 补上端口：Chrome 返回的 URL 可能不带端口
  let wsUrl = target.webSocketDebuggerUrl;
  if (!/:\d+\//.test(wsUrl)) {
    wsUrl = wsUrl.replace('ws://localhost', 'ws://127.0.0.1:' + PORT)
                 .replace('ws://127.0.0.1/', 'ws://127.0.0.1:' + PORT + '/');
  }
  console.log('[cdp] wsUrl: ' + wsUrl);
  const ws = new WebSocket(wsUrl, {
    origin: 'http://127.0.0.1:' + PORT,
    agent: false,
  });
  let msgId = 0;
  const pending = new Map();

  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, resolve);
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('CDP 调用超时: ' + method));
      }
    }, 15000);
    const origResolve = pending.get(id);
    pending.set(id, (v) => { clearTimeout(timer); origResolve(v); });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });

  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (!r) throw new Error('CDP 无响应: ' + expr.slice(0, 80));
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      const desc = d.exception?.description || d.text || JSON.stringify(d);
      throw new Error('JS 异常: ' + desc + ' | 表达式: ' + expr.slice(0, 120));
    }
    return r.result?.value;
  };

  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });

  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg.result);
      pending.delete(msg.id);
    }
  });

  await send('Runtime.enable');
  await send('Page.enable');

  const checks = {};

  // ── 1. 后端连接状态 ─────────────────────────────────────────
  await new Promise((r) => setTimeout(r, 3000));
  const conn = await evalJs(`(() => {
    const dot = document.getElementById('connDot');
    return { color: dot ? dot.style.background : '', mock: typeof mockMode !== 'undefined' ? mockMode : null };
  })()`);
  console.log('[cdp] 连接状态: ' + JSON.stringify(conn));
  checks['后端已连接（非模拟模式）'] = conn.mock === false;

  // ── 2. 工作区已加载 ─────────────────────────────────────────
  const ws2 = await evalJs(`(() => {
    const name = document.getElementById('ctxProjectName').textContent;
    const model = document.getElementById('modelName').textContent;
    const projects = document.querySelectorAll('#projectTree .sb-project').length;
    return { name, model, projects };
  })()`);
  console.log('[cdp] 工作区: ' + JSON.stringify(ws2));
  checks['工作区名称已填充'] = !!ws2.name && ws2.name !== 'travel';
  checks['模型名来自后端'] = !!ws2.model;

  // ── 2.5 切到可用模型 ────────────────────────────────────────
  // 后端 provider 列表带 usable 标记（占位 key 的会标 false）。
  // 选一个 usable 的，避免测到上游 403 而非本项目逻辑。
  const picked = await evalJs(`(async () => {
    document.getElementById('btnModel').click();
    const items = [...document.querySelectorAll('#modelList .pop-item')];
    const usable = items.filter((i) => i.dataset.usable === '1');
    const target = usable[0] || items[0];
    if (!target) return { labels: [], now: '', err: '模型列表为空' };
    const chosen = target.textContent.trim();
    target.click();
    await new Promise((r) => setTimeout(r, 2500));
    return {
      chosen,
      total: items.length,
      usableCount: usable.length,
      now: document.getElementById('modelName').textContent,
    };
  })()`);
  console.log('[cdp] 选用模型: ' + JSON.stringify(picked));
  checks['已切换到可用模型'] = !!picked.now && picked.usableCount >= 1;

  // ── 3. 发送消息，验证流式渲染 ───────────────────────────────
  // 先开新会话：否则会复用上一轮遗留的会话（含历史错误消息），
  // 截图拍到的是旧状态，断言与画面对不上。
  await evalJs(`(() => {
    document.getElementById('btnNewChat').click();
    return true;
  })()`);
  await new Promise((r) => setTimeout(r, 1500));

  await evalJs(`(() => {
    const i = document.getElementById('input');
    i.value = '用一句话介绍你自己';
    i.dispatchEvent(new Event('input'));
    document.getElementById('btnSend').click();
    return true;
  })()`);
  console.log('[cdp] 已发送消息，等待流式输出...');

  // 轮询等待回复完成
  // 注意：取「最后一个」助手气泡 —— 上一轮消息可能还在 DOM 里，
  // querySelector 只取第一个会读到历史消息。
  let lastLen = 0, sawGrowth = false, completed = false;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const st = await evalJs(`(() => {
      const bodies = [...document.querySelectorAll('#threadScroll .msg-asst .body')];
      const body = bodies[bodies.length - 1];
      return {
        len: body ? body.textContent.length : 0,
        traceSteps: document.querySelectorAll('#traceList li').length,
        step: (document.getElementById('tcStep')||{}).textContent,
        eta: (document.getElementById('tcEta')||{}).textContent,
        elapsed: (document.getElementById('tcElapsed')||{}).textContent,
        tokIn: (document.getElementById('tokenIn')||{}).textContent,
        tokOut: (document.getElementById('tokenOut')||{}).textContent,
        tools: document.querySelectorAll('#toolList .tool-row').length,
        traceCount: (document.getElementById('traceCount')||{}).textContent,
      };
    })()`);
    if (st.len > lastLen && lastLen > 0) sawGrowth = true;
    if (st.len > 0) sawGrowth = true;
    lastLen = st.len;
    if (st.step === '已完成' || st.step === '出错') { completed = true; break; }
  }

  const final = await evalJs(`(() => {
    const bodies = [...document.querySelectorAll('#threadScroll .msg-asst .body')];
    const body = bodies[bodies.length - 1];
    return {
      reply: body ? body.textContent.slice(0, 120) : '',
      replyCount: bodies.length,
      traceSteps: document.querySelectorAll('#traceList li').length,
      step: (document.getElementById('tcStep')||{}).textContent,
      eta: (document.getElementById('tcEta')||{}).textContent,
      elapsed: (document.getElementById('tcElapsed')||{}).textContent,
      tokIn: (document.getElementById('tokenIn')||{}).textContent,
      tokOut: (document.getElementById('tokenOut')||{}).textContent,
      tokenTotal: (document.getElementById('tokenTotal')||{}).textContent,
      ctxPct: (document.getElementById('tokenCtx')||{}).textContent,
      tools: document.querySelectorAll('#toolList .tool-row').length,
      toolCount: (document.getElementById('toolCount')||{}).textContent,
      traceCount: (document.getElementById('traceCount')||{}).textContent,
      panelVisible: !document.getElementById('tracePanel').classList.contains('hidden'),
    };
  })()`);

  console.log('\n[cdp] 最终状态: ' + JSON.stringify(final, null, 2));

  checks['回复已渲染到聊天区'] = final.reply.length > 0;
  checks['Trace 面板自动展开'] = final.panelVisible;
  checks['Trace 记录了执行步骤'] = final.traceSteps > 0;
  checks['Token 用量已统计'] = final.tokIn !== '0' && final.tokOut !== '0';
  checks['上下文占用已计算'] = /%$/.test(final.ctxPct) && final.ctxPct !== 'NaN%';
  checks['耗时已记录'] = final.elapsed !== '0.0s' && final.elapsed !== '';

  // ── 4. 模型下拉框接真实 provider ───────────────────────────
  const models = await evalJs(`(() => {
    document.getElementById('btnModel').click();
    const items = [...document.querySelectorAll('#modelList .pop-item')];
    return {
      count: items.length,
      texts: items.map((i) => i.textContent.trim()),
      usable: items.map((i) => i.dataset.usable),
      open: !document.getElementById('modelPop').hidden,
    };
  })()`);
  console.log('[cdp] 模型下拉: ' + JSON.stringify(models));
  checks['模型下拉列出后端 provider'] = models.count >= 2 && models.texts.some((t) => t.includes('claude-sonnet'));
  // 凭据不可用的 provider 必须被标为不可用，且点击无效
  checks['占位密钥模型已标记为不可用'] =
    models.usable.includes('0') && models.usable.includes('1');
  const disabledClick = await evalJs(`(() => {
    const item = [...document.querySelectorAll('#modelList .pop-item')].find((i) => i.dataset.usable === '0');
    if (!item) return { skipped: true };
    const before = document.getElementById('modelName').textContent;
    item.click();
    return { skipped: false, changed: document.getElementById('modelName').textContent !== before };
  })()`);
  checks['不可用模型无法被选中'] = disabledClick.skipped || disabledClick.changed === false;

  // 截图
  if (SHOT) {
    // Electron 的 capturePage 比 CDP 的 Page.captureScreenshot 可靠
    try {
      const b64 = await evalJs(`(async () => {
        const r = await window.nyrcode.captureWindow();
        return r || '';
      })()`);
      if (b64) {
        fs.writeFileSync(SHOT, Buffer.from(b64, 'base64'));
        console.log('[cdp] 截图已保存: ' + SHOT);
      } else {
        console.log('[cdp] 截图返回空');
      }
    } catch (e) {
      console.log('[cdp] 截图失败（不影响功能校验）: ' + e.message);
    }
  }

  console.log('\n===== UI 校验 =====');
  let allOk = true;
  for (const [k, v] of Object.entries(checks)) {
    console.log((v ? '  ✓ ' : '  ✗ ') + k);
    if (!v) allOk = false;
  }
  console.log(allOk ? '\nRESULT: PASS' : '\nRESULT: FAIL');
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error('FAIL: ' + (e && e.stack ? e.stack : JSON.stringify(e)));
  process.exit(1);
});
