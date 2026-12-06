// 截取当前运行中的 Electron 窗口画面
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = process.argv[2] || '9222';
const OUT = process.argv[3] || 'shot-live.png';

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
  const r = await send('Runtime.evaluate', {
    expression: '(async () => await window.nyrcode.captureWindow())()',
    returnByValue: true,
    awaitPromise: true,
  });
  const b64 = r.result.value;
  if (b64) {
    fs.writeFileSync(OUT, Buffer.from(b64, 'base64'));
    console.log('已保存 ' + OUT);
  } else {
    console.log('截图返回空');
  }
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
