// 检查客户端与后端的连接状态（通过 CDP 读取前端真实状态）
const http = require('http');
const WebSocket = require('ws');

const PORT = process.argv[2] || '9223';

function httpGet(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

(async () => {
  const raw = await httpGet('/json/list');
  const target = JSON.parse(raw).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)[0];
  let wsUrl = target.webSocketDebuggerUrl;
  if (!/:\d+\//.test(wsUrl)) {
    wsUrl = wsUrl.replace('ws://localhost', 'ws://127.0.0.1:' + PORT)
                 .replace('ws://127.0.0.1/', 'ws://127.0.0.1:' + PORT + '/');
  }
  const ws = new WebSocket(wsUrl, { origin: 'http://127.0.0.1:' + PORT, agent: false });
  let id = 0;
  const pending = new Map();
  const send = (method, params) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
    setTimeout(() => reject(new Error('timeout ' + method)), 10000);
  });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  });
  await send('Runtime.enable');
  const r = await send('Runtime.evaluate', {
    expression: `(() => {
      const dot = document.getElementById('connDot');
      const info = window.Bridge ? {
        connected: Bridge.connected,
        port: Bridge.port,
        wsState: Bridge.ws ? Bridge.ws.readyState : null,
        providers: (Bridge.providers||[]).map(p=>p.name),
        workspaces: (Bridge.workspaces||[]).map(w=>w.root),
      } : null;
      return {
        connDotColor: dot ? dot.style.background : '(无)',
        mockMode: typeof mockMode !== 'undefined' ? mockMode : null,
        projectName: (document.getElementById('ctxProjectName')||{}).textContent,
        modelName: (document.getElementById('modelName')||{}).textContent,
        bridge: info,
      };
    })()`,
    returnByValue: true,
  });
  console.log(JSON.stringify(r.result.value, null, 2));
  process.exit(0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
