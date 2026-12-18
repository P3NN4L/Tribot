// 找到本地 server，并带上调用 /api/* 必需的本地令牌。
// 令牌随 server 每次启动重新生成，写在 data/daemon.json 里；
// 这些脚本以前都是裸调（默认端口还是某一次的 52805），鉴权收紧之后无一例外 401。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** data/daemon.json 里的端口与令牌（TRIBOT_DATA_DIR 优先） */
export function findDaemon() {
  const dirs = [process.env.TRIBOT_DATA_DIR, path.join(repoRoot, 'data')].filter(Boolean);
  for (const dir of dirs) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, 'daemon.json'), 'utf8'));
      if (j?.port && typeof j.token === 'string') return { port: Number(j.port), token: j.token };
    } catch { /* next */ }
  }
  return null;
}

/** 优先级：TRIBOT_URL / BASE（地址）与 TRIBOT_TOKEN（令牌）环境变量 > data/daemon.json > 默认端口 47615（没有令牌） */
export function localServer() {
  const daemon = findDaemon();
  const base = (process.env.TRIBOT_URL || process.env.BASE || `http://127.0.0.1:${daemon?.port ?? 47615}`).replace(/\/+$/, '');
  const token = (process.env.TRIBOT_TOKEN || daemon?.token || '').trim();
  return { base, token, headers: token ? { Authorization: `Bearer ${token}` } : {} };
}

/** 调 /api/*：自动带令牌；失败时把「401 = 令牌不对」说清楚 */
export async function api(pathname, init = {}) {
  const s = localServer();
  const res = await fetch(`${s.base}${pathname}`, {
    ...init,
    headers: {
      ...s.headers,
      ...(init.body != null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    const hint = res.status === 401
      ? '（没有本地令牌，或令牌已失效：server 每次启动都会换令牌，确认 data/daemon.json 是当前这份 server 写的；也可以用 TRIBOT_TOKEN 指定）'
      : '';
    throw new Error(`${init.method ?? 'GET'} ${pathname} → HTTP ${res.status}${hint}`);
  }
  return res;
}

/** 没有令牌就别发了：与其每个请求都 401，不如一开始就说清楚 */
export function requireToken() {
  if (localServer().token) return;
  console.error(`找不到本地令牌：${path.join(process.env.TRIBOT_DATA_DIR || path.join(repoRoot, 'data'), 'daemon.json')} 里没有 token。`);
  console.error('先启动 server（pnpm dev:server），或用 TRIBOT_TOKEN 环境变量指定。');
  process.exit(2);
}
