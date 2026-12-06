// 直接连后端 WebSocket，验证前端使用的这条链路是否正常
const WebSocket = require('ws');
const PORT = process.argv[2] || '63283';

const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws', { agent: false });
let got = [];

ws.on('open', () => {
  console.log('[ws] 已连接后端 ws://127.0.0.1:' + PORT + '/ws');
});
ws.on('message', (d) => {
  const m = JSON.parse(d.toString());
  got.push(m.type);
  if (m.type === 'ready') {
    console.log('[ready] cwd=' + m.data.cwd);
    console.log('[ready] workspaces=' + JSON.stringify((m.data.workspaces || []).map(w => w.name + '/' + w.model)));
    console.log('[ready] providers=' + JSON.stringify((m.data.workspaces || [])[0]?.providers || []));
  }
  if (m.type === 'workspace_info') {
    console.log('[workspace_info] provider=' + m.data.provider + ' model=' + m.data.model);
    console.log('[workspace_info] contextWindow=' + m.data.contextWindow + ' tools=' + m.data.toolCount);
  }
});
ws.on('error', (e) => { console.log('[error]', e.message); process.exit(1); });
setTimeout(() => {
  console.log('\n收到事件: ' + got.join(', '));
  process.exit(0);
}, 6000);
