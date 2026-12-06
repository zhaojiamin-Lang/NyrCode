// 桌面后端端到端测试：连接 → 打开工作区 → 流式对话 → 工具调用 → 切换模型
// Node 18+ 内置 WebSocket（WHATWG API），无需额外依赖

const PORT = process.argv[2] || '18899';
const ROOT = process.argv[3] || 'D:\\program\\java\\NyrCode';

const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws');

const seen = [];
const toolUses = [];
const permReqs = [];
let usage = null;
let loop = null;
let streamChars = 0;
let wsInfo = null;
let step = 0;
let originProvider = null;   // 切换前的 provider，结束时切回，避免污染后续测试
let targetProvider = null;   // 用于验证切换的目标 provider

ws.addEventListener('open', () => console.log('[ws] connected'));

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  const { type, data } = msg;
  seen.push(type);

  switch (type) {
    case 'ready':
      console.log('[ready] cwd=' + data.cwd);
      ws.send(JSON.stringify({ type: 'open_workspace', data: { root: ROOT } }));
      break;

    case 'workspace_info':
      wsInfo = data;
      console.log('[workspace_info] model=' + data.model + ' provider=' + data.provider +
        ' providers=[' + (data.providers || []).map((p) => p.name + (p.current ? '*' : '')).join(',') + ']' +
        ' ctxWin=' + data.contextWindow + ' tools=' + data.toolCount +
        ' permMode=' + data.permissionMode + (data.error ? ' ERROR=' + data.error : ''));

      // 第 1 步：验证工具确实被调用（让 Agent 读一个文件）
      if (step === 0) {
        if (data.error) { console.log('FAIL: workspace error'); process.exit(1); }
        step = 1;
        // 记住原始 provider，结束时切回去（避免污染后续 UI 测试）
        originProvider = data.provider;
        // 切换目标：优先挑一个凭据可用的其它 provider，验证切换确实生效。
        // 全部不可用时，就切到任意另一个 provider，仅验证切换动作本身。
        const ps = data.providers || [];
        targetProvider = ps.find((p) => p.usable !== false && p.name !== originProvider)?.name
          || ps.find((p) => p.name !== originProvider)?.name
          || originProvider;
        console.log('[test] 发送「读取 build.gradle.kts 的前 5 行」以触发工具调用');
        ws.send(JSON.stringify({
          type: 'user_message',
          data: { content: '用 ReadFile 工具读取 build.gradle.kts，只看前 5 行，然后告诉我项目用了什么构建工具。' }
        }));
      }
      // 第 2 步：切换模型
      else if (step === 2) {
        step = 3;
        console.log('[test] 切换模型到 ' + targetProvider);
        ws.send(JSON.stringify({ type: 'select_provider', data: { name: targetProvider } }));
      }
      break;

    case 'stream_text':
      streamChars += (data.text || '').length;
      break;

    case 'tool_use':
      toolUses.push(data.toolName);
      console.log('[tool_use] ' + data.toolName + ' args=' + JSON.stringify(data.args).slice(0, 100));
      break;

    case 'tool_result':
      console.log('[tool_result] ' + data.toolName + ' err=' + data.isError + ' ' + data.elapsed + 's out=' +
        String(data.output || '').replace(/\s+/g, ' ').slice(0, 90));
      break;

    case 'permission_request':
      permReqs.push(data.toolName);
      console.log('[permission_request] ' + data.toolName + ' → 自动允许');
      ws.send(JSON.stringify({ type: 'permission_response', data: { id: data.id, response: 'allow' } }));
      break;

    case 'turn_complete':
      console.log('[turn_complete] turn=' + data.turn + ' elapsed=' + data.elapsed.toFixed(2) +
        ' avgTurn=' + (data.avgTurnElapsed || 0).toFixed(2));
      break;

    case 'usage':
      usage = data;
      console.log('[usage] in=' + data.inputTokens + ' out=' + data.outputTokens);
      break;

    case 'loop_complete':
      loop = data;
      console.log('[loop_complete] turns=' + data.totalTurns + ' elapsed=' + data.elapsed.toFixed(2));
      // 第一轮对话结束 → 触发模型切换
      if (step === 1) {
        step = 2;
        ws.send(JSON.stringify({ type: 'select_provider', data: { name: targetProvider } }));
      }
      break;

    case 'error':
      console.log('[error] ' + data.message);
      break;
  }
});

ws.addEventListener('close', () => console.log('[ws] closed'));

setTimeout(() => {
  console.log('\n===== 汇总 =====');
  const uniq = [...new Set(seen)];
  console.log('事件类型: ' + uniq.join(', '));
  console.log('stream_text 帧数: ' + seen.filter((t) => t === 'stream_text').length + '，字符数: ' + streamChars);
  console.log('工具调用: ' + (toolUses.length ? toolUses.join(', ') : '(无)'));
  console.log('权限请求: ' + (permReqs.length ? permReqs.join(', ') : '(无)'));
  console.log('usage: ' + (usage ? 'in=' + usage.inputTokens + ' out=' + usage.outputTokens : '(无)'));
  console.log('loop_complete: ' + (loop ? 'turns=' + loop.totalTurns : '(无)'));
  console.log('最终模型: ' + (wsInfo ? wsInfo.provider + '/' + wsInfo.model : '(无)'));
  console.log('原始模型: ' + (originProvider || '(未记录)'));

  const checks = {
    '流式输出有内容': streamChars > 0,
    '工具被真实调用': toolUses.length > 0,
    'token 用量上报': usage !== null,
    'loop 正常结束': loop !== null,
    '工具数 > 0': wsInfo && wsInfo.toolCount > 0,
    '模型切换生效': wsInfo && wsInfo.provider === targetProvider,
  };
  console.log('');
  let allOk = true;
  for (const [k, v] of Object.entries(checks)) {
    console.log((v ? '  ✓ ' : '  ✗ ') + k);
    if (!v) allOk = false;
  }

  // 切回原始 provider，避免污染同一后端上的后续 UI 测试
  if (originProvider && targetProvider && originProvider !== targetProvider) {
    try {
      ws.send(JSON.stringify({ type: 'select_provider', data: { name: originProvider } }));
      console.log('[cleanup] 已切回原 provider: ' + originProvider);
    } catch (e) { /* ignore */ }
  }

  console.log(allOk ? '\nRESULT: PASS' : '\nRESULT: FAIL');
  // 给切回 provider 留出时间再退出
  setTimeout(() => process.exit(allOk ? 0 : 1), 800);
}, 75000);
