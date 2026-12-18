// server 独立入口（被 esbuild 打包成 build/server.cjs，由 Electron 主进程或命令行启动）
// R8：启动失败必须显式记录并以非零码退出，主进程据此决定重启/报错，
// 而不是留下一个"窗口在、后端没了"的黑洞。
import { startServer } from '@tribot/server';

const exitAfterStop = (t: { stop: () => Promise<void> }, code: number): void => {
  t.stop().finally(() => process.exit(code));
};

startServer()
  .then((t) => {
    // Electron 主进程经 IPC 让我们自己收尾（停调度、关 MCP 子进程、删 daemon.json）。
    // 直接 kill 的话这些都没机会做，Windows 上还会留下正在跑的命令和 MCP 子进程。
    process.on('message', (m: unknown) => {
      if (m && typeof m === 'object' && (m as { tribot?: unknown }).tribot === 'shutdown') exitAfterStop(t, 0);
    });
    // 主进程没了（被任务管理器结束、崩溃）就跟着退：否则会留下一个还在跑定时任务、
    // 占着端口和数据库的孤儿 server，下次启动时端口顺延，两个 server 同时写同一个库。
    // 查不到进程（ESRCH）才算没了；EPERM 是「存在但没权限发信号」，不能当成退出。
    const parentPid = Number(process.env.TRIBOT_PARENT_PID || 0);
    if (parentPid > 0) {
      const timer = setInterval(() => {
        try {
          process.kill(parentPid, 0);
        } catch (e: any) {
          if (e?.code !== 'ESRCH') return;
          clearInterval(timer);
          console.warn('[TriBot] 主进程已不在，server 自行退出');
          exitAfterStop(t, 0);
        }
      }, 5000);
      timer.unref();
    }
  })
  .catch((e: unknown) => {
    const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
    console.error('[TriBot] server 启动失败：', msg);
    process.exit(1);
  });
