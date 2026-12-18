"""TriBot 原生壳（macOS / Linux 源码版）：Python + 系统 WebView，不使用 Electron。
macOS 是 WKWebView，Linux 是 WebKitGTK；Windows 用的是同目录下的 C# 壳（TriBotShell.cs）。

布局（源码包解压后）：
  tribot_shell.py
  app/build/server.cjs, app/build/renderer, app/assets ...
  runtime/node            可选：随包带的 Node 运行时；没有就用 PATH 上的 node
  data/                   首次运行创建

鉴权约定（和 Electron 主进程、C# 壳一致）：
  · server 每次启动生成一个本地令牌，写进 data/daemon.json（和端口、pid 在一起）；
  · 壳只认「pid 等于自己这个子进程」的那一条——免令牌的 /api/health 任何本机程序都能应答，说明不了身份；
  · 令牌经 URL 片段（#port=…&token=…）交给页面。片段不进 Referer 和访问日志，页面拿到后立刻从地址栏抹掉。
    以前是 ?port= 查询参数、不带令牌：/api/* 全部 401，原生壳模式下整个应用用不了。
"""
from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from urllib.parse import quote

import webview

# server 用到 node:sqlite：从这个版本起才不需要 --experimental-sqlite
MIN_NODE = (22, 13)


def base_dir() -> Path:
    """壳自己所在的目录：源码包里 tribot_shell.py 和 app/ 是并排的；app/ 在别处时用 TRIBOT_APP_DIR 指定。
    以前取的是上一级目录——照着源码包里的说明直接 python tribot_shell.py，会报「找不到服务端」。"""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def _no_window() -> int:
    """Windows 上从图形界面启动时，别为了一行版本号闪一个黑框"""
    return subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0


def find_node(base: Path) -> str:
    """先找随包带的运行时（runtime/node 或 runtime/node.exe），再找 PATH 上的 node"""
    for name in ("node.exe", "node"):
        bundled = base / "runtime" / name
        if bundled.is_file():
            return str(bundled)
    import shutil
    node = shutil.which("node")
    if not node:
        raise RuntimeError(
            "找不到 Node：请安装 Node.js %d.%d 或更新版本，或把 node 可执行文件放到 runtime/ 目录" % MIN_NODE
        )
    return node


def check_node_version(node: str) -> None:
    """版本不够时 server 根本起不来，报出来的错还很难懂：在这里先说清楚"""
    try:
        out = subprocess.run(
            [node, "--version"], capture_output=True, text=True, timeout=10, creationflags=_no_window()
        ).stdout.strip()
        parts = out.lstrip("v").split(".")
        version = (int(parts[0]), int(parts[1]))
    except Exception:
        return  # 问不出来就不拦，交给后面的启动流程
    if version < MIN_NODE:
        raise RuntimeError(
            f"Node 版本太低（{out or '未知'}）：需要 {MIN_NODE[0]}.{MIN_NODE[1]} 或更新，server 用到 node:sqlite"
        )


def server_log_tail(log_path: Path, limit: int = 400) -> str:
    """日志文件的末尾几行。用自己的只读句柄：server 还在往里写，不能去动它的文件位置"""
    size = log_path.stat().st_size
    with open(log_path, "rb") as f:
        f.seek(max(0, size - limit * 4))
        return f.read().decode("utf-8", errors="replace").strip()[-limit:]


def free_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_daemon(daemon_file: Path, proc: subprocess.Popen, timeout: float = 25.0):
    """等到 daemon.json 里出现「pid 等于我们这个子进程」的那一条，返回 {port, token}；超时或它先退了返回 None"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            return None
        try:
            # server 正在写的时候可能读到半截：解析失败就当这一轮没读到
            d = json.loads(daemon_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            d = None
        if isinstance(d, dict) and d.get("pid") == proc.pid:
            token, port = d.get("token"), d.get("port")
            if isinstance(token, str) and len(token) >= 32 and isinstance(port, int):
                return {"port": port, "token": token}
        time.sleep(0.25)
    return None


def request_shutdown(port: int, token: str) -> None:
    """让 server 自己收尾（停调度、关 MCP 子进程、删 daemon.json）。直接杀进程的话这些都来不及做"""
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/shutdown",
        method="POST",
        headers={"Authorization": f"Bearer {token}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=2) as r:
            r.read()
    except Exception:
        pass


def kill_tree(proc: subprocess.Popen) -> None:
    """连子进程一起结束（正在跑的命令、MCP server）。proc.kill() / terminate() 只结束 node 自己"""
    if proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            creationflags=subprocess.CREATE_NO_WINDOW,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        # POSIX：子进程是自成一组启动的（start_new_session），整组一起结束
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def stop_server(proc: subprocess.Popen, daemon: dict | None) -> None:
    if proc.poll() is not None:
        return
    if daemon:
        request_shutdown(daemon["port"], daemon["token"])
    try:
        proc.wait(timeout=4)
    except subprocess.TimeoutExpired:
        kill_tree(proc)


def main() -> None:
    base = base_dir()
    app_dir = Path(os.environ.get("TRIBOT_APP_DIR") or (base / "app"))
    server = app_dir / "build" / "server.cjs"
    if not server.exists():
        raise RuntimeError(f"找不到服务端：{server}")
    if not (app_dir / "build" / "renderer" / "index.html").exists():
        raise RuntimeError("找不到工作台页面：app/build/renderer/index.html（安装包不完整）")
    node = find_node(base)
    check_node_version(node)
    port = free_port()
    data_dir = Path(os.environ.get("TRIBOT_DATA_DIR") or (base / "data"))
    data_dir.mkdir(parents=True, exist_ok=True)
    daemon_file = data_dir / "daemon.json"

    env = os.environ.copy()
    env.update({
        "TRIBOT_PORT": str(port),
        "TRIBOT_DATA_DIR": str(data_dir),
        "TRIBOT_PACKAGED": "1",
        # .env、旧版的 skills/ 目录、设置页里显示的 .env 路径都以它为准：和 Electron 版一样指向数据目录。
        # 不设的话打包模式下它会退回一个 Windows 风格的 %APPDATA%\TriBot——在 macOS / Linux 上是用户主目录下一个莫名的文件夹。
        "TRIBOT_ROOT": str(data_dir),
        # 让 server 知道父进程是谁：这个窗口没了它自己退出，不留一个还在跑定时任务的孤儿
        "TRIBOT_PARENT_PID": str(os.getpid()),
    })
    creation = _no_window()
    # server 的输出落进数据目录的 server.log：以前直接丢掉，启动失败时既看不到窗口也看不到原因
    server_log_path = data_dir / "server.log"
    server_log = open(server_log_path, "ab")

    def log_tail(limit: int = 400) -> str:
        try:
            return server_log_tail(server_log_path, limit)
        except Exception:
            return ""

    proc = subprocess.Popen(
        [node, str(server)],
        cwd=str(app_dir),
        env=env,
        stdout=server_log,
        stderr=server_log,
        creationflags=creation,
        # POSIX 上让 server 自成一组，之后能整组结束（Windows 不认这个参数）
        **({} if os.name == "nt" else {"start_new_session": True}),
    )
    daemon = None
    try:
        daemon = wait_daemon(daemon_file, proc)
        if not daemon:
            proc.poll()
            detail = log_tail()
            raise RuntimeError(
                "本地服务启动超时或启动后立即退出"
                + ("：\n" + detail if detail else "")
                + f"\n（完整输出见 {server_log_path}）"
            )
        # 外链由渲染层拦下、交给系统浏览器（pywebview 默认也是这样处理 target=_blank），窗口不会导航去别处
        url = f"http://127.0.0.1:{daemon['port']}/#port={daemon['port']}&token={quote(daemon['token'])}"
        webview.create_window(
            "TriBot",
            url,
            width=1440,
            height=920,
            min_size=(980, 640),
            background_color="#0c0b0a",
        )
        # 不用无痕模式：页面的 localStorage（会话偏好、打开的标签、主题）要留到下次启动；缓存放进数据目录
        webview.start(private_mode=False, storage_path=str(data_dir / "webview-data"))
    finally:
        try:
            stop_server(proc, daemon)
        finally:
            server_log.close()


if __name__ == "__main__":
    main()
