// 用 CDP 的 Page.captureScreenshot 截图（与 capturePage 交叉验证）
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = process.argv[2] || '9222';
const OUT = process.argv[3] || 'shot-cdp.png';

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
  await send('Page.enable');
  await send('Runtime.enable');

  // 强制重绘，确保抓到最新帧
  await send('Runtime.evaluate', {
    expression: '(() => { window.scrollTo(0,0); document.body.style.opacity="0.999"; void document.body.offsetHeight; document.body.style.opacity=""; return true; })()',
    returnByValue: true,
  });
  await new Promise((r) => setTimeout(r, 800));

  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  if (r && r.data) {
    fs.writeFileSync(OUT, Buffer.from(r.data, 'base64'));
    console.log('已保存 ' + OUT);
  } else {
    console.log('CDP 截图失败');
  }
  process.exit(0);
})().catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
