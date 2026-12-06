// 通用 CDP 诊断：执行一段 JS 表达式并打印结果
// 用法：node cdp-eval.js <port> <jsFile>
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = process.argv[2] || '9222';
const EXPR_FILE = process.argv[3];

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
  const expr = fs.readFileSync(EXPR_FILE, 'utf8');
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
  await send('Runtime.enable');
  const r = await send('Runtime.evaluate', {
    expression: expr, returnByValue: true, awaitPromise: true,
  });
  if (r.exceptionDetails) {
    console.log('JS 异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    process.exit(1);
  }
  const v = r.result?.value;
  console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  process.exit(0);
})().catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
