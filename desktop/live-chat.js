// 在运行中的客户端里发一条消息，验证端到端链路
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = process.argv[2] || '9222';
const OUT = process.argv[3] || 'shot-chat.png';
const QUESTION = process.argv[4] || '用一句话介绍你自己';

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
  const t = JSON.parse(raw).filter((x) => x.type === 'page' && x.webSocketDebuggerUrl)[0];
  let u = t.webSocketDebuggerUrl;
  if (!/:\d+\//.test(u)) {
    u = u.replace('ws://localhost', 'ws://127.0.0.1:' + PORT)
         .replace('ws://127.0.0.1/', 'ws://127.0.0.1:' + PORT + '/');
  }
  const ws = new WebSocket(u, { origin: 'http://127.0.0.1:' + PORT, agent: false });
  let id = 0;
  const pend = new Map();
  const send = (m, p) => new Promise((r) => {
    const i = ++id;
    pend.set(i, r);
    ws.send(JSON.stringify({ id: i, method: m, params: p || {} }));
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

  // 发消息
  await evalJs(`(() => {
    const i = document.getElementById('input');
    i.value = ${JSON.stringify(QUESTION)};
    i.dispatchEvent(new Event('input'));
    document.getElementById('btnSend').click();
    return true;
  })()`);
  console.log('已发送: ' + QUESTION);

  // 等待完成
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const step = await evalJs(`(document.getElementById('tcStep')||{}).textContent`);
    if (step === '已完成' || step === '出错') { console.log('状态: ' + step); break; }
  }

  const st = await evalJs(`(() => {
    const bodies = [...document.querySelectorAll('#threadScroll .msg-asst .body')];
    const last = bodies[bodies.length - 1];
    return {
      reply: last ? last.textContent.slice(0, 200) : '',
      step: (document.getElementById('tcStep')||{}).textContent,
      elapsed: (document.getElementById('tcElapsed')||{}).textContent,
      tokIn: (document.getElementById('tokenIn')||{}).textContent,
      tokOut: (document.getElementById('tokenOut')||{}).textContent,
      traceSteps: document.querySelectorAll('#traceList li').length,
    };
  })()`);
  console.log(JSON.stringify(st, null, 2));

  const r = await send('Runtime.evaluate', {
    expression: '(async () => await window.nyrcode.captureWindow())()',
    returnByValue: true, awaitPromise: true,
  });
  if (r.result.value) {
    fs.writeFileSync(OUT, Buffer.from(r.result.value, 'base64'));
    console.log('已保存 ' + OUT);
  }
  process.exit(0);
})().catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
