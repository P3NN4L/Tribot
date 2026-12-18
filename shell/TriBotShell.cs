using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// TriBot 原生壳：拉起本地 server 子进程 → 用 WebView2 打开它托管的工作台页面。
//
// 鉴权约定（和 Electron 主进程、Python 壳一致）：
//   · server 每次启动生成一个本地令牌，写进 data\daemon.json（和端口、pid 在一起）；
//   · 壳只认「pid 等于自己这个子进程」的那一条——免令牌的 /api/health 任何本机程序都能应答，说明不了身份；
//   · 令牌经 URL 片段（#port=…&token=…）交给页面。片段不进 Referer 和访问日志，页面拿到后立刻从地址栏抹掉。
//     以前是 ?port= 查询参数、不带令牌：/api/* 全部 401，原生壳模式下整个应用用不了。
internal static class TriBotShell
{
    private static Process _server;
    private static int _port;
    private static string _token = "";
    private static bool _closing;

    [STAThread]
    private static void Main()
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        string appDir = Path.Combine(baseDir, "app");
        string node = Path.Combine(baseDir, "runtime", "node.exe");
        if (!File.Exists(node)) node = "node";
        string serverJs = Path.Combine(appDir, "build", "server.cjs");
        if (!File.Exists(serverJs))
        {
            MessageBox.Show("找不到 app\\build\\server.cjs，请检查安装目录。", "TriBot");
            return;
        }
        if (!File.Exists(Path.Combine(appDir, "build", "renderer", "index.html")))
        {
            MessageBox.Show("找不到 app\\build\\renderer\\index.html（工作台页面）。安装包不完整，请重新解压。", "TriBot");
            return;
        }

        int port = FreePort();
        string dataDir = Environment.GetEnvironmentVariable("TRIBOT_DATA_DIR");
        if (string.IsNullOrEmpty(dataDir)) dataDir = Path.Combine(baseDir, "data");
        Directory.CreateDirectory(dataDir);
        string daemonFile = Path.Combine(dataDir, "daemon.json");
        string serverLog = Path.Combine(dataDir, "server.log");

        // server 用到 node:sqlite，需要 Node 22.13 以上。版本不够时它根本起不来，在这里先说清楚
        string nodeVersion = NodeVersion(node);
        if (nodeVersion != null && NodeTooOld(nodeVersion))
        {
            MessageBox.Show("Node 版本太低（" + nodeVersion + "）：需要 22.13 或更新。请替换 runtime\\node.exe。", "TriBot");
            return;
        }

        var log = new StreamWriter(new FileStream(serverLog, FileMode.Append, FileAccess.Write, FileShare.ReadWrite));
        log.AutoFlush = true;

        var psi = new ProcessStartInfo(node, "\"" + serverJs + "\"");
        psi.WorkingDirectory = appDir;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.EnvironmentVariables["TRIBOT_PORT"] = port.ToString();
        psi.EnvironmentVariables["TRIBOT_DATA_DIR"] = dataDir;
        psi.EnvironmentVariables["TRIBOT_PACKAGED"] = "1";
        // .env、旧版的 skills\ 目录、设置页里显示的 .env 路径都以它为准：和 Electron 版一样指向数据目录。
        // 不设的话打包模式下它会退回 %APPDATA%\TriBot，和这里的 data\ 对不上。
        psi.EnvironmentVariables["TRIBOT_ROOT"] = dataDir;
        // 让 server 知道父进程是谁：这个窗口没了它自己退出，不留一个还在跑定时任务的孤儿
        psi.EnvironmentVariables["TRIBOT_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();
        string masterKey = EnsureMasterKey(dataDir);
        if (!string.IsNullOrEmpty(masterKey)) psi.EnvironmentVariables["TRIBOT_MASTER_KEY"] = masterKey;
        try
        {
            _server = Process.Start(psi);
        }
        catch (Exception ex)
        {
            MessageBox.Show("启动本地服务失败：" + ex.Message, "TriBot");
            return;
        }
        if (_server == null) return;

        // server 的输出落进 data\server.log：以前直接丢掉，启动失败时既看不到窗口也看不到原因。
        // 必须一直读管道，否则输出把管道写满之后 server 就卡住了。
        DataReceivedEventHandler append = delegate(object sender, DataReceivedEventArgs e)
        {
            if (e.Data == null) return;
            try { lock (log) { log.WriteLine(e.Data); } } catch { /* 写不进去就算了 */ }
        };
        _server.OutputDataReceived += append;
        _server.ErrorDataReceived += append;
        _server.BeginOutputReadLine();
        _server.BeginErrorReadLine();

        // 等它就绪：daemon.json 里出现「我们这个子进程」写下的端口与令牌
        string token = WaitDaemon(daemonFile, _server.Id, 25);
        if (token == null)
        {
            MessageBox.Show(
                (_server.HasExited
                    ? "本地服务启动后立即退出。"
                    : "本地服务启动超时。")
                + "请确认 runtime\\node.exe 可用，并查看 data 目录权限。\n\n最近的服务输出：\n" + TailFile(serverLog, 600)
                + "\n\n完整输出见 " + serverLog,
                "TriBot");
            StopServer();
            return;
        }
        _token = token;

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        Form form = new Form();
        form.Text = "TriBot";
        form.Width = 1440;
        form.Height = 920;
        form.MinimumSize = new Size(980, 640);
        form.StartPosition = FormStartPosition.CenterScreen;
        form.BackColor = Color.FromArgb(12, 11, 10);
        string iconPath = Path.Combine(baseDir, "icon.ico");
        if (File.Exists(iconPath)) form.Icon = new Icon(iconPath);

        var web = new WebView2();
        web.Dock = DockStyle.Fill;
        form.Controls.Add(web);

        // server 半路没了：页面只会停在「未连接」上，用户看不出发生了什么。说清楚然后关掉
        _server.EnableRaisingEvents = true;
        _server.Exited += delegate
        {
            if (_closing) return;
            Form f = form;
            try
            {
                f.BeginInvoke(new Action(delegate
                {
                    MessageBox.Show(f, "本地服务已停止，TriBot 即将关闭。还没发出去的内容请先复制保存。", "TriBot");
                    _closing = true;
                    f.Close();
                }));
            }
            catch { /* 窗口已经没了 */ }
        };

        form.Load += async delegate
        {
            try
            {
                // WebView2 的缓存建在数据目录里：安装目录可能是只读的，数据目录一定是可写的
                var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(dataDir, "webview-data"));
                await web.EnsureCoreWebView2Async(env);
                var core = web.CoreWebView2;
                var settings = core.Settings;
                settings.AreDevToolsEnabled = false;
                settings.AreDefaultContextMenusEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsPasswordAutosaveEnabled = false;
                settings.IsGeneralAutofillEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;
                settings.IsWebMessageEnabled = false;

                // 页面只许留在本地 server 上。模型输出里要是混进了没被渲染层拦下的链接，
                // 也不能让窗口整个导航去别处。
                core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e)
                {
                    if (!IsLocal(e.Uri)) e.Cancel = true;
                };
                // target=_blank / window.open：不在应用里开新窗口，http(s) 交给系统浏览器
                core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e)
                {
                    e.Handled = true;
                    Uri u;
                    if (Uri.TryCreate(e.Uri, UriKind.Absolute, out u) && (u.Scheme == "http" || u.Scheme == "https"))
                    {
                        var open = new ProcessStartInfo(e.Uri);
                        open.UseShellExecute = true;
                        try { Process.Start(open); } catch { /* 没有默认浏览器就算了 */ }
                    }
                };
                // 网页权限一律不给（定位、摄像头、通知、读剪贴板…）。界面里的「复制」是用户手势下的只写入，不需要权限。
                core.PermissionRequested += delegate(object sender, CoreWebView2PermissionRequestedEventArgs e)
                {
                    e.State = CoreWebView2PermissionState.Deny;
                };

                core.Navigate("http://127.0.0.1:" + _port + "/#port=" + _port + "&token=" + Uri.EscapeDataString(_token));
            }
            catch (Exception ex)
            {
                MessageBox.Show("WebView2 初始化失败：" + ex.Message + "\n请安装 Microsoft Edge WebView2 Runtime。", "TriBot");
            }
        };

        form.FormClosed += delegate
        {
            StopServer();
            try { log.Close(); } catch { /* ignore */ }
        };

        Application.Run(form);
    }

    /** 等到 daemon.json 里出现「pid 等于我们的子进程」的那一条，返回令牌；超时或子进程先退了返回 null */
    private static string WaitDaemon(string daemonFile, int serverPid, int seconds)
    {
        DateTime deadline = DateTime.UtcNow.AddSeconds(seconds);
        while (DateTime.UtcNow < deadline)
        {
            if (_server.HasExited) return null;
            Dictionary<string, object> d = ReadDaemon(daemonFile);
            if (d != null && d.ContainsKey("pid") && d.ContainsKey("port") && d.ContainsKey("token"))
            {
                int pid;
                if (TryToInt(d["pid"], out pid) && pid == serverPid)
                {
                    string token = Convert.ToString(d["token"]);
                    if (token != null && token.Length >= 32)
                    {
                        int port;
                        if (TryToInt(d["port"], out port))
                        {
                            _port = port;
                            return token;
                        }
                    }
                }
            }
            Thread.Sleep(250);
        }
        return null;
    }

    private static Dictionary<string, object> ReadDaemon(string file)
    {
        try
        {
            // server 正在写的时候可能读到半截：解析失败就当这一轮没读到
            return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(file));
        }
        catch
        {
            return null;
        }
    }

    private static bool TryToInt(object value, out int result)
    {
        result = 0;
        if (!(value is int) && !(value is long) && !(value is double) && !(value is decimal)) return false;
        try
        {
            result = Convert.ToInt32(value);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static bool IsLocal(string url)
    {
        Uri u;
        return Uri.TryCreate(url, UriKind.Absolute, out u) && u.Scheme == "http" && u.Host == "127.0.0.1" && u.Port == _port;
    }

    /** 关窗时让 server 自己收尾（停调度、关 MCP 子进程、删 daemon.json），收不完再连子进程一起强杀。
     *  直接 Kill 只结束 node 一个进程，正在跑的命令和 MCP 子进程都会留下来。 */
    private static void StopServer()
    {
        if (_server == null) return;
        _closing = true;
        try
        {
            if (!_server.HasExited)
            {
                if (_token.Length > 0) RequestShutdown();
                if (!_server.WaitForExit(4000)) KillTree(_server.Id);
            }
        }
        catch { /* 已经退了 */ }
    }

    private static void RequestShutdown()
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + _port + "/api/shutdown");
            req.Method = "POST";
            req.Timeout = 1500;
            req.ReadWriteTimeout = 1500;
            req.Headers[HttpRequestHeader.Authorization] = "Bearer " + _token;
            req.ContentLength = 0;
            try { req.GetResponse().Close(); } catch { /* 路由不存在或已经关了：下面还有强杀兜底 */ }
        }
        catch { /* ignore */ }
    }

    private static void KillTree(int pid)
    {
        try
        {
            // .NET Framework 的 Process.Kill 不带「整棵树」，用 taskkill /T
            var psi = new ProcessStartInfo("taskkill", "/PID " + pid + " /T /F");
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            using (Process k = Process.Start(psi))
            {
                if (k != null) k.WaitForExit(5000);
            }
        }
        catch { /* ignore */ }
    }

    /** 问一下 node 的版本号；问不出来返回 null（不拦，交给后面的启动流程） */
    private static string NodeVersion(string node)
    {
        try
        {
            var psi = new ProcessStartInfo(node, "--version");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            using (Process p = Process.Start(psi))
            {
                if (p == null) return null;
                string output = p.StandardOutput.ReadToEnd();
                p.StandardError.ReadToEnd();
                if (!p.WaitForExit(5000)) { try { p.Kill(); } catch { /* ignore */ } return null; }
                return output.Trim();
            }
        }
        catch
        {
            return null;
        }
    }

    private static bool NodeTooOld(string version)
    {
        // 形如 v22.13.0
        string[] parts = version.TrimStart('v', 'V').Split('.');
        int major, minor;
        if (parts.Length < 2 || !int.TryParse(parts[0], out major) || !int.TryParse(parts[1], out minor)) return false;
        return major < 22 || (major == 22 && minor < 13);
    }

    /** 日志文件的末尾一段。用自己的只读句柄：server 还在往里写 */
    private static string TailFile(string path, int chars)
    {
        try
        {
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                byte[] all = new byte[fs.Length];
                int read = 0;
                while (read < all.Length)
                {
                    int n = fs.Read(all, read, all.Length - read);
                    if (n <= 0) break;
                    read += n;
                }
                string text = Encoding.UTF8.GetString(all, 0, read);
                return text.Length <= chars ? text : text.Substring(text.Length - chars);
            }
        }
        catch
        {
            return "（没有读到日志）";
        }
    }

    private static string EnsureMasterKey(string dataDir)
    {
        try
        {
            string file = Path.Combine(dataDir, ".shellkey");
            byte[] key;
            if (File.Exists(file))
            {
                key = ProtectedData.Unprotect(File.ReadAllBytes(file), null, DataProtectionScope.CurrentUser);
            }
            else
            {
                key = new byte[32];
                using (var rng = new RNGCryptoServiceProvider()) rng.GetBytes(key);
                File.WriteAllBytes(file, ProtectedData.Protect(key, null, DataProtectionScope.CurrentUser));
            }
            if (key.Length != 32) return null;
            return Convert.ToBase64String(key);
        }
        catch
        {
            return null;
        }
    }

    private static int FreePort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        int port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }
}
