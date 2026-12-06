/* NyrCode 桌面客户端 —— 右侧追踪面板逻辑
 *
 * 面板要回答四个问题：
 *   1. 现在到哪一步了？      → 当前步骤卡
 *   2. 完整路径是什么？      → Trace 路径（每一步的动作/耗时）
 *   3. 花了多少 token？      → Token 用量条
 *   4. 还剩多久？            → 预计剩余时间
 *
 * 数据来源：Java 后端推送的增量事件（stream_text / tool_use /
 * tool_result / usage / turn_complete / loop_complete）。
 *
 * 注意：本文件用 IIFE 封装，避免与 app.js / bridge.js 的全局变量冲突。
 */

(function () {
const $ = (id) => document.getElementById(id);

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const fmtDur = (sec) => {
  const s = Number(sec || 0);
  if (s < 60) return s.toFixed(1) + 's';
  return Math.floor(s / 60) + 'm' + Math.round(s % 60) + 's';
};

const state = {
  running: false,
  startedAt: 0,
  finishedAt: 0,   // 运行结束时刻，用于保留最终耗时
  error: null,    // 本轮错误信息；存在时状态显示「出错」而非「已完成」
  turn: 0,
  avgTurnElapsed: 0,   // 后端给出的每轮平均耗时（秒），用于 ETA 估算
  steps: [],        // {title, sub, tag, active, dur}
  tools: [],        // {name, arg, time, status}
  tokenIn: 0,
  tokenOut: 0,
  contextWindow: 128000,
  timer: null,
  // 当前活动步骤的细分计时
  stepStart: 0,
  toolStart: new Map(),
};

// ── 当前步骤卡 ──────────────────────────────────────────────
function setCurrentStep(title, detail) {
  $('tcStep').textContent = title;
  $('tcDetail').textContent = detail || '';
  $('tcSpinner').classList.toggle('idle', !state.running);
}

// ── Trace 路径 ──────────────────────────────────────────────
function addStep(title, sub, tag) {
  // 关闭上一个活动步骤
  for (const s of state.steps) {
    if (s.active) {
      s.active = false;
      if (s.dur == null) s.dur = (Date.now() - state.stepStart) / 1000;
    }
  }
  state.stepStart = Date.now();
  state.steps.push({ title, sub, tag, active: true, dur: null });
  renderSteps();
}

function completeStep() {
  const last = state.steps[state.steps.length - 1];
  if (last && last.active) {
    last.active = false;
    last.dur = (Date.now() - state.stepStart) / 1000;
  }
  renderSteps();
}

function renderSteps() {
  const box = $('traceList');
  $('traceCount').textContent = state.steps.length + ' 步';
  if (state.steps.length === 0) {
    box.innerHTML = '<li class="trace-empty">尚无执行步骤</li>';
    return;
  }
  box.innerHTML = state.steps.map((s) => {
    const dur = s.dur != null ? '<span class="tl-dur">' + fmtDur(s.dur) + '</span>' : '';
    const tag = s.tag ? '<span class="tl-tag">' + escapeHtml(s.tag) + '</span>' : '';
    return '<li class="' + (s.active ? 'tl-active' : '') + '">' +
      '<span class="tl-title">' + escapeHtml(s.title) + '</span>' + tag + dur +
      (s.sub ? '<div class="tl-sub">' + escapeHtml(s.sub) + '</div>' : '') +
      '</li>';
  }).join('');
}

// ── 工具列表 ────────────────────────────────────────────────
function renderTools() {
  const box = $('toolList');
  $('toolCount').textContent = state.tools.length + ' 次';
  if (state.tools.length === 0) {
    box.innerHTML = '<div class="trace-empty">尚未调用工具</div>';
    return;
  }
  box.innerHTML = state.tools.map((t) =>
    '<div class="tool-row ' + (t.status === 'busy' ? 'tr-busy' : t.status === 'error' ? 'tr-error' : '') + '">' +
      '<span class="tr-dot"></span>' +
      '<span class="tr-name">' + escapeHtml(t.name) + '</span>' +
      '<span class="tr-arg">' + escapeHtml(t.arg || '') + '</span>' +
      '<span class="tr-time">' + t.time + '</span>' +
    '</div>'
  ).join('');
}

// ── Token ───────────────────────────────────────────────────
function renderTokens() {
  const total = state.tokenIn + state.tokenOut;
  $('tokenIn').textContent = fmt(state.tokenIn);
  $('tokenOut').textContent = fmt(state.tokenOut);
  $('tokenTotal').textContent = fmt(total);

  // 条形图用「相对上下文窗口」的比例在真实场景下常常小到看不见
  // （几百 token / 128k 窗口 ≈ 0.3%），因此这里用开方压缩动态范围：
  // 0 → 0%，满窗口 → 100%，同时保持相对比例不失真。
  const ratio = Math.min(1, total / state.contextWindow);
  const scale = Math.sqrt(ratio);
  const inRatio = state.tokenIn / (total || 1);
  $('tokIn').style.width = (scale * inRatio * 100).toFixed(1) + '%';
  $('tokOut').style.width = (scale * (1 - inRatio) * 100).toFixed(1) + '%';

  const pct = ratio * 100;
  $('tokenCtx').textContent = (pct >= 10 ? Math.round(pct) : pct.toFixed(1)) + '%';
}

/** 设置上下文窗口大小（由后端按模型给出） */
function setContextWindow(n) {
  const v = Number(n);
  if (!v || v <= 0) return;
  state.contextWindow = v;
  renderTokens();
}

// ── 计时 / 预计剩余 ─────────────────────────────────────────
function elapsed() {
  if (state.running) return (Date.now() - state.startedAt) / 1000;
  // 运行结束后保留最终耗时，而不是归零
  return state.finishedAt ? (state.finishedAt - state.startedAt) / 1000 : 0;
}

/**
 * 预计剩余时间。
 *
 * 依据：后端在每轮结束时给出 avgTurnElapsed（每轮平均耗时）。
 * 一个典型回合 = LLM 生成 + 工具执行 + 结果回填，所以剩余时间按
 * 「当前正在做的事 + 还可能再来一轮」估算。
 */
function estimateEta() {
  if (!state.running) return null;

  const avgTurn = state.avgTurnElapsed;      // 每轮平均耗时（秒）
  if (!avgTurn || avgTurn <= 0) {
    // 还没有任何一轮完成，只能按已完成步骤的平均耗时粗估
    const done = state.steps.filter((s) => s.dur != null);
    if (!done.length) return null;
    const avg = done.reduce((a, s) => a + s.dur, 0) / done.length;
    return avg * 2;
  }

  // 当前还在跑一个动作 → 它自己还要花的时间
  let remaining = 0;
  const active = state.steps.find((s) => s.active);
  if (active) {
    const spent = (Date.now() - state.stepStart) / 1000;
    // 已超过平均每轮耗时，说明这一轮大概率还要一会儿
    remaining = Math.max(0, avgTurn - spent);
  }

  // 可能还有后续轮次：保守按 1 轮算
  return remaining + avgTurn;
}

function renderTiming() {
  $('tcElapsed').textContent = fmtDur(elapsed());
  $('tcTurn').textContent = String(state.turn);

  if (!state.running) {
    $('tcEta').textContent = '—';
    return;
  }
  const eta = estimateEta();
  $('tcEta').textContent = eta == null ? '估算中' : '~' + fmtDur(eta);
}

function startTimer() {
  stopTimer();
  state.timer = setInterval(renderTiming, 100);
}

function stopTimer() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

// ── 面板显隐 ────────────────────────────────────────────────
function showTrace(show) {
  $('tracePanel').classList.toggle('hidden', !show);
}

// ── 生命周期 ────────────────────────────────────────────────
function begin() {
  reset();
  state.running = true;
  state.startedAt = Date.now();
  state.stepStart = Date.now();
  startTimer();
  setCurrentStep('思考中', '正在分析意图…');
}

function end() {
  state.running = false;
  state.finishedAt = Date.now();
  stopTimer();
  completeStep();
  renderTiming();
  setCurrentStep('已完成', '本轮执行结束');
}

function reset() {
  stopTimer();
  state.running = false;
  state.startedAt = 0;
  state.finishedAt = 0;
  state.error = null;
  state.turn = 0;
  state.avgTurnElapsed = 0;
  state.steps = [];
  state.tools = [];
  state.tokenIn = 0;
  state.tokenOut = 0;
  state.toolStart.clear();
  renderSteps();
  renderTools();
  renderTokens();
  renderTiming();
  setCurrentStep('待机中', '等待下一条指令');
}

// ── 后端事件入口 ────────────────────────────────────────────
function onStreamText(text) {
  // 首次收到文本 → 记录一个 LLM 步骤
  if (!state.steps.some((s) => s.tag === 'llm' && s.active)) {
    addStep('模型生成', '流式输出中', 'llm');
    setCurrentStep('生成回复', '正在流式输出…');
  }
}

function onThinking(text) {
  if (!state.steps.some((s) => s.tag === 'think' && s.active)) {
    addStep('深度思考', '推理过程中', 'think');
    setCurrentStep('思考中', '模型正在推理…');
  }
}

function onToolUse(d) {
  addStep('调用工具 · ' + d.toolName, summarizeArgs(d.args), 'tool');
  setCurrentStep('执行工具', d.toolName);
  const t0 = Date.now();
  state.toolStart.set(d.toolId, t0);
  state.tools.push({
    name: d.toolName,
    arg: summarizeArgs(d.args),
    time: fmtDur(0),
    status: 'busy',
  });
  renderTools();
}

function onToolResult(d) {
  completeStep();
  const idx = state.tools.findIndex((t) => t.name === d.toolName && t.status === 'busy');
  if (idx >= 0) {
    const t0 = state.toolStart.get(d.toolId);
    state.tools[idx].status = d.isError ? 'error' : 'ok';
    if (t0) state.tools[idx].time = fmtDur((Date.now() - t0) / 1000);
    state.toolStart.delete(d.toolId);
  }
  renderTools();
  setCurrentStep('执行工具', d.toolName + ' 完成');
}

function onTurn(turn, avgTurnElapsed) {
  state.turn = turn;
  if (avgTurnElapsed > 0) state.avgTurnElapsed = avgTurnElapsed;
  renderTiming();
}

function onUsage(inTok, outTok) {
  state.tokenIn = inTok;
  state.tokenOut = outTok;
  renderTokens();
}

function onLoopComplete(d) {
  end();
  // 出错后仍可能收到 loop_complete（例如上游 403 后 loop 收尾）。
  // 此时不能把「出错」覆盖成「已完成」，否则用户会以为任务成功。
  if (state.error) {
    setCurrentStep('出错', state.error);
    renderTiming();
    return;
  }
  setCurrentStep('已完成', '共 ' + (d.totalTurns || state.turn) + ' 轮，用时 ' + fmtDur(d.elapsed));
}

function onError(msg) {
  state.running = false;
  state.finishedAt = Date.now();
  state.error = msg;
  stopTimer();
  addStep('出错', msg, 'error');
  setCurrentStep('出错', msg);
  renderTiming();
}

function onCompact(msg) {
  addStep('上下文压缩', msg, 'system');
}

function onRetry(reason) {
  addStep('重试', reason, 'system');
}

function summarizeArgs(args) {
  if (!args) return '';
  if (args.command) return String(args.command);
  if (args.file_path) return String(args.file_path);
  if (args.pattern) return String(args.pattern);
  if (args.path) return String(args.path);
  const keys = Object.keys(args);
  if (keys.length === 0) return '';
  return keys.slice(0, 3).map((k) => k + '=' + String(args[k]).slice(0, 40)).join(' ');
}

// ── 导出 ────────────────────────────────────────────────────
window.TracePanel = {
  show: showTrace,
  begin: begin,
  end: end,
  reset: reset,
  state: state,
  setContextWindow: setContextWindow,
  onStreamText: onStreamText,
  onThinking: onThinking,
  onToolUse: onToolUse,
  onToolResult: onToolResult,
  onTurn: onTurn,
  onUsage: onUsage,
  onLoopComplete: onLoopComplete,
  onError: onError,
  onCompact: onCompact,
  onRetry: onRetry,
};

})();
