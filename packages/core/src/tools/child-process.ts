import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';

// ===== 子进程环境 =====
// server 进程自己持有主密钥（TRIBOT_MASTER_KEY）、各家 API Key 和本地令牌。
// 模型跑的命令、MCP server、解析文档用的 Python 都是「别人写的代码」——它们不该继承这些。

/** 名字像密钥的环境变量：即使不是 TRIBOT_ 前缀也不往下传 */
const SECRETISH = /(API_?KEY|_TOKEN$|TOKEN_|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|ACCESS_?KEY|SESSION_?KEY|AUTH_?KEY)/i;

/** 这几个是 server 自己的命根子，任何配置（包括 mcp.json 里显式写的 env）都不允许覆盖回来 */
const SERVER_OWN = /^(TRIBOT_MASTER_KEY|TRIBOT_TOKEN|TRIBOT_.*_API_KEY)$/;

/** 传给子进程的环境：剔除 TriBot 的密钥与令牌，其余原样保留（PATH、HOME、代理、语言运行时设置等都要能用） */
export function childEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^TRIBOT_/i.test(k) || SECRETISH.test(k)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (SERVER_OWN.test(k) || /^TRIBOT_/i.test(k)) continue;
    env[k] = String(v);
  }
  return env;
}

/** 进程组：POSIX 下让子进程自成一组，之后才能整组结束；Windows 由 taskkill /T 负责进程树 */
export const TREE_SPAWN_OPTIONS: Pick<SpawnOptions, 'detached' | 'windowsHide'> = {
  detached: process.platform !== 'win32',
  windowsHide: true,
};

/**
 * 结束整棵进程树。
 * Windows 上 kill() 只结束直接子进程（cmd.exe），`pnpm dev`、MCP server 这类孙进程会变成孤儿继续占着端口；
 * spawn 自带的 timeout 也有同样的问题，所以长命令的超时与「停止」都走这里。
 */
export function killTree(child: ChildProcess | null | undefined): void {
  if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  } catch {
    /* 已经退出 */
  }
}

export interface CapturedResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
}

/** 跑一个「收集输出」的子进程：不阻塞事件循环，超时/取消时结束整棵进程树，输出有上限 */
export function runCaptured(
  command: string,
  args: string[],
  opts: { timeoutMs: number; maxBytes?: number; signal?: AbortSignal; cwd?: string; env?: Record<string, string> },
): Promise<CapturedResult> {
  const maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess | null = null;
    const result: CapturedResult = { code: null, stdout: '', stderr: '', timedOut: false, aborted: false };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      result.aborted = true;
      killTree(child);
      // 进程树被强杀后管道可能延迟关闭，这里兜底直接收尾
      setTimeout(finish, 200);
    };
    const timer = setTimeout(() => {
      result.timedOut = true;
      killTree(child);
      setTimeout(finish, 200);
    }, opts.timeoutMs);
    const collect = (bucket: 'stdout' | 'stderr') => (d: Buffer) => {
      if (result[bucket].length >= maxBytes) return;
      result[bucket] += d.toString();
    };
    try {
      child = spawn(command, args, {
        ...TREE_SPAWN_OPTIONS,
        cwd: opts.cwd,
        env: childEnv(opts.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e: any) {
      result.spawnError = String(e?.message ?? e);
      finish();
      return;
    }
    child.stdout?.on('data', collect('stdout'));
    child.stderr?.on('data', collect('stderr'));
    child.on('error', (e) => { result.spawnError = String(e?.message ?? e); });
    child.on('close', (code) => { result.code = code; finish(); });
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
}
