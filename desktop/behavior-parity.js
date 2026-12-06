// 行为等价性验证：用同一组命令分别跑旧版 jar 和新版 jar，对比输出是否一致。
// 目的：确认做桌面客户端的过程中，终端核心逻辑的行为没有改变。
//
// 用法：node behavior-parity.js <旧jar> <新jar>
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const JAVA = 'C:\\Users\\Lenovo\\.jdks\\ms-21.0.11\\bin\\java.exe';
const OLD_JAR = process.argv[2];
const NEW_JAR = process.argv[3];

// 需要覆盖的终端行为（都不需要真实网络 —— 配置解析与错误路径都是纯本地的）
const CASES = [
  { name: '无配置文件时的报错', args: ['--print', 'hello'], cwd: null },
  { name: '不存在的配置文件', args: ['/nonexistent/path/config.yaml'], cwd: null },
  { name: '未知参数被当作配置路径', args: ['--bogus-flag'], cwd: null },
  { name: 'help 参数', args: ['--help'], cwd: null },
];

// 真实配置：验证配置解析、provider 识别、权限模式等纯本地逻辑
const CFG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nyrcfg-'));
const CFG = path.join(CFG_DIR, 'config.yaml');
fs.writeFileSync(CFG, [
  'providers:',
  '  - name: deepseek',
  '    protocol: openai-compat',
  '    base_url: https://api.deepseek.com',
  '    api_key: sk-real-looking-key-1234567890',
  '    model: deepseek-chat',
  '    thinking: true',
  '  - name: placeholder-provider',
  '    protocol: openai-compat',
  '    base_url: https://example.invalid',
  '    api_key: your-api-key-here',
  '    model: some-model',
  'permission_mode: default',
  '',
].join('\n'), 'utf8');

CASES.push(
  { name: '指定有效配置文件 + print', args: [CFG, '--print', 'x'], cwd: CFG_DIR },
  { name: '指定有效配置文件 + 未知参数', args: [CFG, '--zzz'], cwd: CFG_DIR },
);

/**
 * 远程模式：终端版的另一个核心入口。
 * 启动 --remote 服务并打一个纯本地的 HTTP 请求，对比两版的行为。
 */
async function remoteCase(jar, port) {
  const cwd = CFG_DIR;
  const child = require('child_process').spawn(JAVA, ['-jar', jar, CFG, '--remote=' + port], {
    cwd, env: { ...process.env, NO_PROXY: '*' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  try {
    // 等服务起来
    let up = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/').catch(() => null);
        if (res) { up = true; break; }
      } catch (e) { /* 还没起来 */ }
    }
    if (!up) {
      return { code: -2, out: 'remote did not start: ' + stderr.slice(0, 200) };
    }
    const res = await fetch('http://127.0.0.1:' + port + '/');
    const body = await res.text();
    return { code: res.status, out: body.trim().replace(/[A-Za-z]:\\[^\s"']+/g, '<PATH>') };
  } finally {
    child.kill();
  }
}

function runCase(jar, c) {
  const cwd = c.cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'nyrparity-'));
  try {
    const out = execFileSync(JAVA, ['-jar', jar, ...c.args], {
      cwd, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, NO_PROXY: '*' },
    });
    return { code: 0, out: (out || '').trim() };
  } catch (e) {
    const out = ((e.stdout || '') + (e.stderr || '')).trim();
    // 归一化：去掉路径、端口、时间、对象哈希等不稳定部分
    const norm = out
      .replace(/[A-Za-z]:\\[^\s"']+/g, '<PATH>')
      .replace(/\/tmp\/[^\s"']+/g, '<PATH>')
      .replace(/C:\\Users\\[^\\]+\\AppData[^\s"']*/g, '<TMP>')
      .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s"']*/g, '<TIME>')
      .replace(/:\d{4,5}/g, ':<PORT>')
      .replace(/\b\d+ms\b/g, '<MS>')
      // Java 对象默认 toString 带 identity hashCode（@1a2b3c），每次运行都不同
      .replace(/@[0-9a-f]{4,}/g, '@<HASH>');
    return { code: e.status ?? -1, out: norm };
  }
}

function snapshot(jar) {
  const out = {};
  for (const c of CASES) {
    out[c.name] = runCase(jar, c);
  }
  return out;
}

async function snapshotAsync(jar, port) {
  const out = await snapshot(jar);
  out['远程模式启动与根路由'] = await remoteCase(jar, port);
  return out;
}

console.log('旧版:', OLD_JAR);
console.log('新版:', NEW_JAR);
console.log('');

(async () => {
  const a = await snapshotAsync(OLD_JAR, 19881);
  const b = await snapshotAsync(NEW_JAR, 19882);

  let same = 0, diff = 0;
  for (const c of CASES.concat([{ name: '远程模式启动与根路由' }])) {
    const x = a[c.name], y = b[c.name];
    const isSame = x.code === y.code && x.out === y.out;
    if (isSame) { same++; console.log('  ✓ 一致  ' + c.name + '  (exit=' + x.code + ')'); }
    else {
      diff++;
      console.log('  ✗ 不一致 ' + c.name);
      console.log('      旧: exit=' + x.code + ' | ' + String(x.out).slice(0, 300).replace(/\n/g, ' ⏎ '));
      console.log('      新: exit=' + y.code + ' | ' + String(y.out).slice(0, 300).replace(/\n/g, ' ⏎ '));
    }
  }
  console.log('');
  console.log('一致 ' + same + ' / 不一致 ' + diff);
  console.log(diff === 0 ? 'PARITY: PASS' : 'PARITY: DIFF');
  process.exit(diff === 0 ? 0 : 1);
})().catch((e) => {
  console.log('ERROR: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
