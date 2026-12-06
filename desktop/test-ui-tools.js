// 通过 CDP 验证「工具调用」场景：
// Trace 面板应记录工具调用、工具参数、工具耗时，聊天区应显示工具卡片。

const PORT = process.argv[2] || '9222';
const SHOT = process.argv[3] || '';
const fs = require('fs');
const http = require('http');
const WebSocket = require('ws');

function httpGet(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

async function main() {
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

  // 排除 DevTools 面板：用户开着开发者工具时，第一个 page 目标可能是
  // devtools:// 页面，表达式会在那儿执行导致断言全失败。
  const target = targets.find((t) => !/^devtools:\/\//.test(t.url || ''))
                 || targets.find((t) => /index\.html/.test(t.url || ''))
                 || targets[0];
  let wsUrl = target.webSocketDebuggerUrl;
  if (!/:\d+\//.test(wsUrl)) {
    wsUrl = wsUrl.replace('ws://localhost', 'ws://127.0.0.1:' + PORT)
                 .replace('ws://127.0.0.1/', 'ws://127.0.0.1:' + PORT + '/');
  }
  const ws = new WebSocket(wsUrl, { origin: 'http://127.0.0.1:' + PORT, agent: false });
  let msgId = 0;
  const pending = new Map();

  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++msgId;
    const timer = setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error('超时: ' + method)); }
    }, 20000);
    pending.set(id, (v) => { clearTimeout(timer); resolve(v); });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });

  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (!r) throw new Error('CDP 无响应');
    if (r.exceptionDetails) {
      throw new Error('JS 异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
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

  // 清空会话，从头开始
  await evalJs(`(() => {
    document.getElementById('btnNewChat').click();
    return true;
  })()`);
  await new Promise((r) => setTimeout(r, 1500));

  // 切到可用模型：后端 provider 列表带 usable 标记（占位 key 的为 false）
  const picked = await evalJs(`(async () => {
    document.getElementById('btnModel').click();
    const items = [...document.querySelectorAll('#modelList .pop-item')];
    const usable = items.filter((i) => i.dataset.usable === '1');
    const target = usable[0] || items[0];
    if (!target) return { chosen: '', now: '', usableCount: 0 };
    const chosen = target.textContent.trim();
    target.click();
    await new Promise((r) => setTimeout(r, 2500));
    return { chosen, now: document.getElementById('modelName').textContent, usableCount: usable.length };
  })()`);
  console.log('[cdp] 选用模型: ' + JSON.stringify(picked));
  if (!picked.usableCount) {
    console.log('FAIL: 没有凭据可用的模型，无法验证工具调用');
    process.exit(1);
  }

  // 发送一个必然触发工具调用的请求
  await evalJs(`(() => {
    const i = document.getElementById('input');
    i.value = '请用 Glob 工具查找项目里所有 build.gradle.kts 文件，然后列出它们';
    i.dispatchEvent(new Event('input'));
    document.getElementById('btnSend').click();
    return true;
  })()`);
  console.log('[cdp] 已发送触发工具调用的请求，等待执行...');

  // 等待完成
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const step = await evalJs(`(document.getElementById('tcStep')||{}).textContent`);
    if (step === '已完成' || step === '出错') break;
  }

  const st = await evalJs(`(() => {
    const toolCards = [...document.querySelectorAll('#threadScroll .tool-card')];
    const traceRows = [...document.querySelectorAll('#traceList li')];
    const toolRows  = [...document.querySelectorAll('#toolList .tool-row')];
    const bodies    = [...document.querySelectorAll('#threadScroll .msg-asst .body')];
    const lastBody  = bodies[bodies.length - 1];
    return {
      step: (document.getElementById('tcStep')||{}).textContent,
      elapsed: (document.getElementById('tcElapsed')||{}).textContent,
      traceRows: traceRows.map(r => r.textContent.replace(/\\s+/g,' ').trim()),
      toolRows: toolRows.map(r => r.textContent.replace(/\\s+/g,' ').trim()),
      toolCards: toolCards.map(c => c.textContent.replace(/\\s+/g,' ').trim().slice(0,150)),
      toolCount: (document.getElementById('toolCount')||{}).textContent,
      traceCount: (document.getElementById('traceCount')||{}).textContent,
      tokIn: (document.getElementById('tokenIn')||{}).textContent,
      tokOut: (document.getElementById('tokenOut')||{}).textContent,
      reply: lastBody ? lastBody.textContent.slice(0,150) : '',
    };
  })()`);

  console.log('\n[cdp] 状态: ' + JSON.stringify(st, null, 2));

  // 失败诊断：区分「上游没响应」与「代码 bug」
  // 上游偶发不返回时，后端一个事件都不推，特征是：
  //   step 停在「待机中」、token 为 0、没有任何 trace 行、聊天区没有消息。
  // 这不是被测代码的问题，重跑一次通常就好。
  if (st.step !== '已完成' && st.step !== '出错') {
    const upstreamSilent = st.tokIn === '0' && st.toolCards.length === 0
      && st.traceRows.length <= 1 && st.reply === '';
    console.log('');
    if (upstreamSilent) {
      console.log('[诊断] 后端未收到任何响应 —— 判定为上游 API 偶发无响应（非代码问题），建议重跑');
    } else {
      console.log('[诊断] 已收到部分事件但未完成 —— 可能是执行超时或逻辑异常');
    }
  }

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

  const checks = {
    '工具卡片已渲染到聊天区': st.toolCards.length > 0,
    '工具卡片含工具名': st.toolCards.some((c) => /Glob|ReadFile|Bash/.test(c)),
    'Trace 路径含工具步骤': st.traceRows.some((r) => /调用工具/.test(r)),
    '工具列表已填充': st.toolRows.length > 0,
    '工具次数已统计': st.toolCount !== '0 次',
    'Token 已统计': st.tokIn !== '0',
    '执行已完成': st.step === '已完成',
    '耗时已记录': st.elapsed !== '0.0s',
  };

  console.log('\n===== 工具调用场景校验 =====');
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
