// ===== TriBot 上下文省 token 实测 =====
// 用真实仓库文件 + 真实 Bot 配置（data/tribot.db 的副本）+ 真实工具 Schema 计算 token 数。
// tokenizer: gpt-tokenizer (cl100k_base)，作为跨模型的统一参照；GLM/DeepSeek 的 tokenizer 略有差异。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encode } from 'gpt-tokenizer';
import { openDb, listBots } from '../packages/core/src/db.js';
import { seedBots } from '../packages/core/src/bots/seed.js';
import { buildSystemPrompt } from '../packages/core/src/engine/memory.js';
import { toolSchemas, MAX_READ_CHARS, MAX_READ_LINES } from '../packages/core/src/tools/index.js';
import { TOOL_OUTPUT_LIMIT, TOOL_OUTPUT_PREVIEW } from '../packages/core/src/engine/compress.js';
import { DEFAULT_SETTINGS } from '../packages/shared/src/index.js';

const root = process.cwd();
const tok = (s: string) => encode(s).length;
const pct = (a: number, b: number) => (b === 0 ? 0 : Math.round((1 - a / b) * 1000) / 10);
const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

// ---- 真实配置：Bot 与技能 ----
// 开的是 data/tribot.db 的「副本」：openDb 会跑迁移，直接开真实的库等于让基准脚本去改用户数据。
// 库不存在（刚 clone 下来）就用内置 Bot 建一个临时库；跑完把临时目录删掉。
const sourceDataDir = process.env.TRIBOT_DATA_DIR ?? path.join(root, 'data');
const sourceDb = path.join(sourceDataDir, 'tribot.db');
const benchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tribot-bench-'));
const dbFile = path.join(benchDir, 'tribot.db');
if (fs.existsSync(sourceDb)) {
  // 只拷库本体和 WAL；-shm 是共享内存索引，SQLite 会自己重建，拷过去反而可能对不上
  for (const suffix of ['', '-wal']) {
    if (fs.existsSync(sourceDb + suffix)) fs.copyFileSync(sourceDb + suffix, dbFile + suffix);
  }
}
const db = openDb(benchDir);
if (!fs.existsSync(sourceDb)) {
  console.warn(`[bench] 没有找到 ${sourceDb}：用内置 Bot 建临时库（技能数为 0）`);
  seedBots(db);
}
process.on('exit', () => { try { fs.rmSync(benchDir, { recursive: true, force: true }); } catch { /* ignore */ } });
const bot = listBots(db)[0];
const skillNames = (db.prepare('SELECT name FROM skills WHERE enabled = 1 LIMIT 30').all() as any[]).map((r) => r.name);
const settings = { ...DEFAULT_SETTINGS, sandbox: 'workspace' as const };
const session = {
  id: 'bench', title: 'bench', type: 'chat' as const,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), meta: {},
};
const systemPrompt = buildSystemPrompt({
  bot, session, settings, skillNames,
  workspaceDir: path.join(root, 'data', 'workspaces', bot.name),
});
const schemas = JSON.stringify(toolSchemas(bot));
const systemTokens = tok(systemPrompt);
const toolTokens = tok(schemas);
const prefixTokens = systemTokens + toolTokens;

// ---- 三道闸的参数：直接取 core 里的常量，免得实现改了这里还在按旧数字算 ----
const READ_LINES = MAX_READ_LINES;
const READ_CHARS = MAX_READ_CHARS;
const READ_BYTES = 200_000;
const SPILL_LIMIT = TOOL_OUTPUT_LIMIT;
const PREVIEW = TOOL_OUTPUT_PREVIEW;

const packed = (text: string) =>
  text.length <= SPILL_LIMIT
    ? text
    : `${text.slice(0, PREVIEW)}\n…〔上下文已压缩〕…\n${text.slice(-300)}`;

// ---- 实验 1：读文件 vs 命令输出 ----
// 每个场景给几个候选：打包产物要构建过才有，没构建过的 clone 上不能直接崩
const artifacts = [
  { key: 'source', candidates: ['packages/core/src/engine/index.ts'], kind: 'read' as const, label: '读源码' },
  { key: 'readme', candidates: ['README.md'], kind: 'read' as const, label: '读文档' },
  { key: 'lockfile', candidates: ['pnpm-lock.yaml', 'packages/server/src/index.ts'], kind: 'read' as const, label: '读 lockfile' },
  {
    key: 'output', candidates: ['packages/app/build/server.cjs', 'packages/app/build/main.cjs', 'packages/app/electron/main.ts'],
    kind: 'output' as const, label: '命令输出（cat 打包产物）',
  },
];
const pick = (candidates: string[]): string | null => candidates.find((c) => fs.existsSync(path.join(root, c))) ?? null;

const rows = artifacts.flatMap((a) => {
  const file = pick(a.candidates);
  if (!file) {
    console.warn(`[bench] 跳过「${a.label}」：候选文件都不存在（${a.candidates.join(', ')}）`);
    return [];
  }
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  const lines = text.split(/\r?\n/);
  const tokens = tok(text);
  // keptTokens = 真正进入模型上下文的部分；gate = 起作用的是哪一道闸
  let keptTokens = 0;
  let gate = '';
  if (a.kind === 'read') {
    if (Buffer.byteLength(text) > READ_BYTES) {
      gate = '直接拒绝（>200KB）';
    } else {
      // 一页真正读回的内容，与 core 的 read_file 一致：最多 READ_LINES 行，且正文不超过 READ_CHARS。
      // 一页连同头尾说明都落在压缩线以下，所以读回来的这一页不会再被压缩一遍。
      const page: string[] = [];
      let used = 0;
      for (const line of lines.slice(0, READ_LINES)) {
        if (used + line.length + 1 > READ_CHARS) {
          if (page.length === 0) page.push(line.slice(0, READ_CHARS));
          break;
        }
        page.push(line);
        used += line.length + 1;
      }
      keptTokens = tok(page.join('\n'));
      gate = `分页，省 ${pct(keptTokens, tokens)}%`;
    }
  } else {
    keptTokens = tok(packed(text));
    gate = `压缩，省 ${pct(keptTokens, tokens)}%`;
  }
  return [{ ...a, file, chars: text.length, lines: lines.length, tokens, keptTokens, gate }];
});
const byKey = (key: string) => rows.find((r) => r.key === key);

// ---- 实验 2：40 条历史 → 摘要 + 最近 16 条 ----
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const history: string[] = [];
for (let i = 0; i < 40; i++) {
  const start = (i * 600) % Math.max(1, readme.length - 600);
  history.push(readme.slice(start, start + 600));
}
const historyTokens = history.reduce((n, m) => n + tok(m), 0);
const summaryText = readme.slice(0, 400);
const compactedTokens = tok(summaryText) + history.slice(-16).reduce((n, m) => n + tok(m), 0);

// ---- 实验 3：稳定前缀 × 30 轮（每轮历史 +180 token，缓存命中按输入价 10% 计） ----
const turns = 30;
let totalNoCache = 0;
let totalWithPrefixCache = 0;
for (let t = 1; t <= turns; t++) {
  const hist = t * 180;
  totalNoCache += prefixTokens + hist;
  totalWithPrefixCache += prefixTokens * 0.1 + hist;
}

// ---- 实验 4：重复调用 ----
const repeatedOutput = readme.slice(0, 3000);
const repeatPerCall = tok(repeatedOutput);
const repeatWaste = repeatPerCall * 6;
const repeatSaved = repeatPerCall * 2;

// ---- 实验 5：综合场景（30 轮 + 3 次大输出） ----
const bigOutputs = ['lockfile', 'output', 'readme'].map(byKey).filter((r): r is NonNullable<typeof r> => !!r);
const bigNaive = bigOutputs.reduce((n, r) => n + r.tokens, 0);
const bigTriBot = bigOutputs.reduce((n, r) => n + r.keptTokens, 0);
const scenarioNaive = totalNoCache + bigNaive + repeatWaste;
const scenarioTriBot = totalWithPrefixCache + bigTriBot + repeatSaved;

// ---- 成本（DeepSeek 高峰价，元/百万 token） ----
const PRICE_IN = 0.5;
const cost = (tokens: number, price = PRICE_IN) => (tokens / 1e6) * price;

// ---- 输出 ----
const out: string[] = [];
out.push(`# TriBot 上下文实测（tokenizer: cl100k_base）\n`);
out.push(`> 环境：本仓库真实文件、${fs.existsSync(sourceDb) ? '真实 Bot' : '内置 Bot'}「${bot.name}」配置、真实工具 Schema（${toolSchemas(bot).length} 个）。`);
out.push(`> 计时口径：token 用 gpt-tokenizer 实测；GLM / DeepSeek 自家 tokenizer 会有 ±10% 差异。\n`);

out.push(`## 0. 固定开销（每轮都要发的前缀）\n`);
out.push(`| 项 | tokens |`);
out.push(`|---|---:|`);
out.push(`| 系统提示（人设 + 环境 + ${skillNames.length} 个技能名） | ${systemTokens} |`);
out.push(`| 工具 Schema（${toolSchemas(bot).length} 个，取自该 Bot 的工具白名单） | ${toolTokens} |`);
out.push(`| **合计** | **${prefixTokens}** |\n`);

out.push(`## 1. 三道闸各挡掉多少\n`);
out.push(`| 场景 | 行数 | 全量 tokens | 进入上下文 | 哪道闸、省多少 |`);
out.push(`|---|---:|---:|---:|---|`);
for (const r of rows) {
  out.push(`| ${r.label} \`${r.file}\` | ${r.lines} | ${k(r.tokens)} | ${k(r.keptTokens)} | ${r.gate} |`);
}
out.push('');
out.push(`> 「进入上下文」= 这一次调用之后模型实际拿到的部分。`);
out.push(`> 读文件走分页：read_file 一次返回一页——最多 ${READ_LINES} 行、正文不超过 ${READ_CHARS} 字符，装不下的留给下一页；`);
out.push(`> 一页连同头尾说明都落在压缩线（${SPILL_LIMIT} 字符）以下，不会再被压一次。超过 200KB 的文件直接拒绝。`);
out.push(`> 命令输出走压缩：超过 ${SPILL_LIMIT} 字符时全文落盘，只回填头 ${PREVIEW} + 尾 300 字符，需要细节再 expand_output 读回。\n`);

out.push(`## 2. 长对话：摘要压缩\n`);
out.push(`| | tokens |`);
out.push(`|---|---:|`);
out.push(`| 40 条历史全量 | ${k(historyTokens)} |`);
out.push(`| 400 字摘要 + 最近 16 条 | ${k(compactedTokens)} |`);
out.push(`| **省** | **${pct(compactedTokens, historyTokens)}%** |\n`);

out.push(`## 3. 稳定前缀 × 30 轮：缓存收益\n`);
out.push(`| | tokens |`);
out.push(`|---|---:|`);
out.push(`| 无缓存 | ${k(totalNoCache)} |`);
out.push(`| 前缀命中（按 10% 计价） | ${k(Math.round(totalWithPrefixCache))} |`);
out.push(`| **省** | **${pct(totalWithPrefixCache, totalNoCache)}%** |\n`);

out.push(`## 4. 重复调用提醒\n`);
out.push(`| | tokens |`);
out.push(`|---|---:|`);
out.push(`| 6 次同参数调用（每次 3000 字符输出） | ${k(repeatWaste)} |`);
out.push(`| 提醒后保守少跑 2 次 | 省 ${k(repeatSaved)} (${pct(repeatSaved, repeatWaste)}%) |\n`);

out.push(`## 5. 综合场景：30 轮对话 + 3 次大输出 + 6 次重复调用\n`);
out.push(`| | tokens | 折合 ¥（高峰价） |`);
out.push(`|---|---:|---:|`);
out.push(`| 不用任何机制 | ${k(scenarioNaive)} | ¥${cost(scenarioNaive).toFixed(3)} |`);
out.push(`| TriBot（压缩 + 摘要 + 缓存定价 + 去重） | ${k(Math.round(scenarioTriBot))} | ¥${cost(scenarioTriBot).toFixed(3)} |`);
out.push(`| **合计省** | **${k(Math.round(scenarioNaive - scenarioTriBot))}（${pct(scenarioTriBot, scenarioNaive)}%）** | **¥${cost(scenarioNaive - scenarioTriBot).toFixed(3)}** |\n`);

out.push(`## 6. 放大到 1000 次操作\n`);
out.push(`| 操作 | 省下 tokens / 千次 | 折合 ¥ |`);
out.push(`|---|---:|---:|`);
for (const [key, label] of [['lockfile', '读 lockfile（分页）'], ['output', 'cat 打包产物（压缩）']] as const) {
  const r = byKey(key);
  if (!r) continue;
  const saved = (r.tokens - r.keptTokens) * 1000;
  out.push(`| ${label} | ${k(Math.round(saved))} | ¥${cost(saved).toFixed(2)} |`);
}
out.push(`| 30 轮会话（前缀缓存） | ${k(Math.round((totalNoCache - totalWithPrefixCache) * 1000))} | ¥${cost((totalNoCache - totalWithPrefixCache) * 1000).toFixed(2)} |`);
out.push('');

fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
fs.writeFileSync(path.join(root, 'docs', 'token-benchmark.md'), out.join('\n'), 'utf8');
fs.writeFileSync(
  path.join(root, 'docs', 'token-benchmark.json'),
  JSON.stringify({
    systemTokens, toolTokens, prefixTokens, rows,
    historyTokens, compactedTokens, turns, totalNoCache, totalWithPrefixCache,
    repeatWaste, repeatSaved, scenarioNaive, scenarioTriBot,
  }, null, 2),
  'utf8',
);
console.log(out.join('\n'));
