#!/usr/bin/env node
// ===== TriBot CLI（tb）：与桌面 App 共用同一个本地 server =====
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const cmd = args[0] || 'help';

// ---------- 端口与令牌发现：--port > TRIBOT_PORT > data/daemon.json > 47615 ----------
function daemonCandidates() {
  const candidates = [];
  if (process.env.TRIBOT_DATA_DIR) candidates.push(path.join(process.env.TRIBOT_DATA_DIR, 'daemon.json'));
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    candidates.push(path.join(dir, 'data', 'daemon.json'));
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return candidates;
}

/** 端口与令牌必须出自同一份 daemon.json。以前是分开找的：目录里有两份时会拼出「A 的端口 + B 的令牌」 */
function findDaemon() {
  for (const f of daemonCandidates()) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j?.port && typeof j.token === 'string') return { port: Number(j.port), token: j.token };
    } catch { /* next */ }
  }
  return null;
}

const daemon = findDaemon();
const pIdx = args.indexOf('--port');
const PORT = pIdx >= 0 && args[pIdx + 1]
  ? Number(args[pIdx + 1])
  : process.env.TRIBOT_PORT
    ? Number(process.env.TRIBOT_PORT)
    : (daemon?.port ?? 47615);
// /api/* 一律要带本地令牌：TRIBOT_TOKEN > daemon.json 里的 token
const TOKEN = (process.env.TRIBOT_TOKEN || daemon?.token || '').trim();
const BASE = `http://127.0.0.1:${PORT}`;
const AUTH = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};
const NO_TOKEN = '本地令牌缺失或失效：/api/* 需要 daemon.json 里的 token（或用 TRIBOT_TOKEN 指定）。令牌随 server 每次启动重新生成，确认 server 是当前这一份。';
const UNREACHABLE = `连不上 server（${BASE}）。先启动：pnpm dev 或 pnpm dev:server；端口不对就用 --port 指定`;

async function j(pathname, init) {
  const hasBody = init?.body != null;
  let res;
  try {
    res = await fetch(`${BASE}${pathname}`, {
      ...init,
      // 只在真的有请求体时才声明 JSON：没有请求体的 POST（比如 stop）带上它会被 server 当成「空 JSON」拒掉（400）
      headers: { ...AUTH, ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...(init?.headers ?? {}) },
    });
  } catch {
    throw new Error(UNREACHABLE);
  }
  if (!res.ok) {
    if (res.status === 401) throw new Error(NO_TOKEN);
    throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return res.json();
}

async function requireServer() {
  try {
    // 用要令牌的 /api/status 探活：/api/health 免令牌，通了不代表后面的命令能用
    await j('/api/status');
  } catch (e) {
    console.error(e?.message ?? String(e));
    process.exit(1);
  }
}

// ---------- 命令 ----------
const commands = {
  async help() {
    console.log(`TriBot CLI
用法：tb <命令> [参数]

  chat                交互聊天（Ctrl+C 退出）
  ask "问题"          单次提问（--bot 总管 --mode auto --model <id> --compare "a,b"）
  bots                列出 Bot 团队
  quota               三家配额/余额一览
  sessions            列出会话
  skills              列出已安装技能
  routines            列出定时任务
  status              server 状态（版本、端口、已配置的 Key、数据目录）
  stop                让 server 自己收尾后退出

端口发现顺序：--port > TRIBOT_PORT > data/daemon.json > 47615
令牌：/api/* 一律要带本地令牌。TRIBOT_TOKEN > data/daemon.json 里的 token`);
  },

  async status() {
    // 版本、已配置的 Key、数据目录都在要令牌的 /api/status 里；/api/health 只剩 ok / version / port
    const s = await j('/api/status');
    console.log(`server OK  v${s.version}  http://127.0.0.1:${s.port}`);
    const ids = [...['glm', 'minimax', 'deepseek'].filter((id) => id in s.keys), ...Object.keys(s.keys).filter((id) => !['glm', 'minimax', 'deepseek'].includes(id))];
    console.log(`keys: ${ids.map((id) => `${id}=${s.keys[id] ? '✅' : '—'}`).join('  ')}`);
    console.log(`数据目录：${s.dataDir}`);
  },

  /** 让 server 自己收尾后退出（停调度、关 MCP 子进程、删 daemon.json）。按 pid 直接杀这些都来不及做 */
  async stop() {
    await j('/api/shutdown', { method: 'POST' });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(800) });
        await new Promise((r) => setTimeout(r, 250));
      } catch {
        console.log(`server 已停止（${BASE}）`);
        return;
      }
    }
    console.log(`已发出关停请求，但 8 秒内 ${BASE} 仍在应答：请确认它是不是当前这份 server。`);
  },

  async bots() {
    const { bots } = await j('/api/bots');
    for (const b of bots) console.log(`${b.emoji} ${b.name.padEnd(6)} ${b.role}${b.builtin ? '（内置）' : ''}`);
  },

  async quota() {
    const { providers } = await j('/api/quota');
    for (const p of providers) {
      const bits = [`${p.provider.padEnd(8)}`, `5h:${fmt(p.meter.window5hTokens)}`, `周:${fmt(p.meter.weeklyTokens)}`];
      if (p.meter.window5hLimit) bits.push(`限额:${fmt(p.meter.window5hLimit)}/5h`);
      if (p.balance) bits.push(`余额:¥${p.balance.amount}`);
      if (p.deepseekPeriod) bits.push(p.deepseekPeriod === 'peak' ? '⛔高峰' : '🟢低谷');
      bits.push(p.remote?.ok ? '远程✓' : `远程✗(${p.remote?.detail ?? '—'})`);
      console.log(bits.join('  '));
    }
    console.log('\n（5h/周用量为本地自计量；订阅限额可在 App 设置里填写）');
  },

  async sessions() {
    const { sessions } = await j('/api/sessions');
    for (const s of sessions.slice(0, 30)) console.log(`${s.id.slice(0, 8)}  ${s.title}`);
  },

  async skills() {
    const { skills } = await j('/api/skills');
    if (skills.length === 0) return console.log('（无技能，把 SKILL.md 技能包放进 data/skills/ 再在 App 里扫描）');
    for (const s of skills) console.log(`${s.enabled ? '✅' : '⬜'} ${s.name.padEnd(24)} ${s.description.slice(0, 50)}`);
  },

  async routines() {
    const { routines } = await j('/api/routines');
    for (const r of routines) console.log(`${r.enabled ? '✅' : '⬜'} ${r.schedule.padEnd(12)} ${r.name}`);
  },

  async ask() {
    await requireServer();
    const text = args.filter((a) => !a.startsWith('--')).slice(1).join(' ');
    if (!text) return console.log('用法：tb ask "你的问题"');
    const opts = parseOpts();
    const { session } = await j('/api/sessions', { method: 'POST', body: JSON.stringify({ title: text.slice(0, 18) }) });
    await streamChat(session.id, text, opts);
  },

  async chat() {
    await requireServer();
    const { bots } = await j('/api/bots');
    const { sessions } = await j('/api/sessions');
    const session = sessions[0] ?? (await j('/api/sessions', { method: 'POST', body: '{}' })).session;
    console.log(`进入会话「${session.title}」（Bot：${bots.map((b) => b.name).join('/')}，输入 /bot 名字 切换，Ctrl+C 退出）`);
    let botId = bots[0]?.id;
    let mode = 'auto';
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '你> ' });
    rl.prompt();
    rl.on('line', async (line) => {
      const text = line.trim();
      if (!text) return;
      if (text === '/exit' || text === '/quit') process.exit(0);
      const m = /^\/bot\s+(\S+)/.exec(text);
      if (m) {
        const b = bots.find((x) => x.name.includes(m[1]));
        if (b) { botId = b.id; console.log(`→ 已切换到 ${b.emoji} ${b.name}`); }
        else console.log(`没有叫 "${m[1]}" 的 Bot`);
        rl.prompt();
        return;
      }
      const mo = /^\/mode\s+(\S+)/.exec(text);
      if (mo) { mode = mo[1]; console.log(`→ 模式 ${mode}`); rl.prompt(); return; }
      rl.pause();
      await streamChat(session.id, text, { botId, mode });
      rl.resume();
      rl.prompt();
    });
  },
};

function parseOpts() {
  const get = (k) => {
    const i = args.indexOf(`--${k}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  return {
    bot: get('bot'),
    mode: get('mode'),
    model: get('model'),
    compare: get('compare'),
  };
}

function fmt(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

async function streamChat(sessionId, content, opts = {}) {
  const { bots } = await j('/api/bots');
  const botId = opts.bot ? bots.find((b) => b.name.includes(opts.bot))?.id : bots[0]?.id;
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId, content, botId,
      mode: opts.mode,
      model: opts.mode === 'manual' ? opts.model : undefined,
      compareModels: opts.compare ? opts.compare.split(',').map((s) => s.trim()) : undefined,
    }),
  });
  if (!res.ok || !res.body) throw new Error(res.status === 401 ? NO_TOKEN : `HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let channel = 'answer';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      let e;
      try { e = JSON.parse(line.slice(5)); } catch { continue; }
      if (e.type === 'route') {
        console.log(`\n⟦${e.model}${e.degraded ? ' ·降级' : ''}⟧ ${e.reason}`);
      } else if (e.type === 'token') {
        if (e.channel === 'reasoning') {
          if (channel !== 'reasoning') { process.stdout.write('\n[思考] '); channel = 'reasoning'; }
        } else if (channel !== 'answer') { process.stdout.write('\n[回答] '); channel = 'answer'; }
        process.stdout.write(e.text);
      } else if (e.type === 'tool_call') {
        if (channel !== 'tool') { process.stdout.write('\n'); channel = 'tool'; }
        process.stdout.write(`\n⚙️ ${e.tool} ${JSON.stringify(e.args).slice(0, 100)}`);
      } else if (e.type === 'approval_request') {
        process.stdout.write(`\n🔔 需要审批：${e.approval.reason}（在 App 里批准，等待中…）`);
      } else if (e.type === 'error') {
        process.stdout.write(`\n❌ ${e.message}`);
      } else if (e.type === 'done') {
        process.stdout.write('\n\n');
      }
    }
  }
}

const fn = commands[cmd];
if (!fn) {
  console.log(`未知命令：${cmd}`);
  void commands.help();
} else {
  fn().catch((e) => {
    console.error(`出错了：${e.message}`);
    process.exit(1);
  });
}
