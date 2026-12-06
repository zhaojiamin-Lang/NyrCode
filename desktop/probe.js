// 通用探针：连接 CDP，执行传入的表达式并打印结果
const http = require('http');
const WebSocket = require('ws');

const PORT = process.argv[2] || '9222';
const EXPR = process.argv[3] || '1';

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
  // 排除 DevTools 面板本身：用户开着开发者工具时，
  // /json/list 里第一个 page 目标可能是 devtools:// 页面，
  // 表达式会在那儿执行，报 "Bridge is not defined" 之类的无关错误。
  const app = targets.find((x) => !/^devtools:\/\//.test(x.url || ''))
             || targets.find((x) => /index\.html/.test(x.url || ''))
             || targets[0];
  if (!app) { console.log('NO_TARGET'); process.exit(1); }
  let u = app.webSocketDebuggerUrl;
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
    expression: EXPR, returnByValue: true, awaitPromise: true,
  });
  if (!r) {
    console.log('NO_RESULT（页面可能在重载中）');
  } else if (r.exceptionDetails) {
    console.log('EXCEPTION:', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  } else {
    console.log(JSON.stringify(r.result?.value, null, 2));
  }
  ws.close();
  process.exit(0);
})().catch((e) => {
  console.log('ERROR: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
