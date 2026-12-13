// launcher.cs — DSH 飞行记录仪看板 原生 GUI 启动器
// 编译：csc.exe /target:winexe /optimize+ /nologo /out:dsh-launcher.exe launcher.cs
// 作用：探测 127.0.0.1:4399；未监听则静默拉起 node server.mjs；然后用 Edge 应用窗口打开看板。
// 纯 Windows GUI 子系统，绝不分配控制台窗口。
using System;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Windows.Forms;

static class Launcher
{
    const string Host = "127.0.0.1";
    const int Port = 4399;
    const int StartTimeoutMs = 10000;

    [STAThread]
    static int Main()
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        bool listening = false;
        string openMode = "未打开";

        try
        {
            string serverPath = Path.Combine(baseDir, "server.mjs");
            string logOut = Path.Combine(baseDir, "server.log");
            string logErr = Path.Combine(baseDir, "server.log.err");

            try
            {
                listening = IsListening();
                if (!listening)
                {
                    string nodePath = FindNode();
                    if (nodePath == null)
                    {
                        Error("未找到 node.exe，请先安装 Node.js 并加入 PATH。");
                        return 1;
                    }
                    if (!File.Exists(serverPath))
                    {
                        Error("未找到 server.mjs：\n" + serverPath);
                        return 1;
                    }

                    var psi = new ProcessStartInfo
                    {
                        FileName = nodePath,
                        Arguments = "\"" + serverPath + "\" --port " + Port,
                        WorkingDirectory = baseDir,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                        StandardOutputEncoding = System.Text.Encoding.UTF8,
                        StandardErrorEncoding = System.Text.Encoding.UTF8
                    };

                    using (var stdout = new FileStream(logOut, FileMode.Create, FileAccess.Write, FileShare.Read))
                    using (var stderr = new FileStream(logErr, FileMode.Create, FileAccess.Write, FileShare.Read))
                    using (var proc = new Process())
                    {
                        proc.StartInfo = psi;
                        proc.OutputDataReceived += (s, e) => { if (e.Data != null) lock (stdout) { var b = System.Text.Encoding.UTF8.GetBytes(e.Data + "\n"); stdout.Write(b, 0, b.Length); stdout.Flush(); } };
                        proc.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (stderr) { var b = System.Text.Encoding.UTF8.GetBytes(e.Data + "\n"); stderr.Write(b, 0, b.Length); stderr.Flush(); } };
                        try { proc.Start(); }
                        catch (Exception ex)
                        {
                            Error("启动 node 失败：" + ex.Message);
                            return 1;
                        }
                        proc.BeginOutputReadLine();
                        proc.BeginErrorReadLine();

                        var sw = Stopwatch.StartNew();
                        while (sw.ElapsedMilliseconds < StartTimeoutMs)
                        {
                            if (proc.HasExited)
                            {
                                Error("监控服务进程已退出（代码 " + proc.ExitCode + "），请查看日志：\n" + logErr);
                                return 1;
                            }
                            if (IsListening()) break;
                            System.Threading.Thread.Sleep(200);
                        }
                        if (!IsListening())
                        {
                            Error("服务未在 10 秒内监听端口 " + Port + "，请查看日志：\n" + logErr);
                            return 1;
                        }
                        listening = true;
                        // 不 Kill、不 Dispose 阻塞子进程：Process.Dispose 不会终止子进程，重定向流在父进程退出后关闭。
                    }
                }
            }
            catch (Exception ex)
            {
                Error("启动器发生错误：" + ex.Message);
                return 1;
            }

            string url = "http://" + Host + ":" + Port + "/";
            bool opened = false;

            string edgePath = FindEdge();
            if (edgePath != null)
            {
                try
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = edgePath,
                        Arguments = "--app=" + url + " --new-window",
                        WorkingDirectory = Path.GetDirectoryName(edgePath),
                        UseShellExecute = false
                    });
                    openMode = "msedge.exe --app=" + url + " --new-window";
                    opened = true;
                }
                catch (Exception ex)
                {
                    openMode = "msedge.exe 启动失败(" + ex.Message + ")";
                }
            }

            if (!opened)
            {
                try
                {
                    Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
                    openMode = "默认浏览器打开 " + url;
                    opened = true;
                }
                catch (Exception ex)
                {
                    openMode = "默认浏览器打开失败(" + ex.Message + ")";
                }
            }

            if (!opened)
            {
                try
                {
                    Process.Start(new ProcessStartInfo { FileName = "explorer.exe", Arguments = url, UseShellExecute = true });
                    openMode = "explorer.exe 打开 " + url;
                    opened = true;
                }
                catch (Exception ex)
                {
                    openMode += "；explorer.exe 打开失败(" + ex.Message + ")";
                }
            }

            if (!opened)
            {
                Error("无法打开看板：" + openMode);
                return 1;
            }

            return 0;
        }
        finally
        {
            AppendLog(baseDir, listening, openMode);
        }
    }

    static bool IsListening()
    {
        try
        {
            using (var tcp = new TcpClient())
            {
                var ar = tcp.BeginConnect(Host, Port, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(200)) return false;
                tcp.EndConnect(ar);
                return true;
            }
        }
        catch { return false; }
    }

    static string FindNode()
    {
        string local = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "node.exe");
        if (File.Exists(local)) return local;

        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string raw in pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string dir = raw.Trim().Trim('"');
            if (dir.Length == 0) continue;
            try
            {
                string cand = Path.Combine(Environment.ExpandEnvironmentVariables(dir), "node.exe");
                if (File.Exists(cand)) return cand;
            }
            catch { }
        }
        return null;
    }

    static string FindEdge()
    {
        string[] candidates =
        {
            @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            @"C:\Program Files\Microsoft\Edge\Application\msedge.exe"
        };
        foreach (string cand in candidates)
        {
            if (File.Exists(cand)) return cand;
        }

        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string raw in pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string dir = raw.Trim().Trim('"');
            if (dir.Length == 0) continue;
            try
            {
                string cand = Path.Combine(Environment.ExpandEnvironmentVariables(dir), "msedge.exe");
                if (File.Exists(cand)) return cand;
            }
            catch { }
        }
        return null;
    }

    static void AppendLog(string baseDir, bool listening, string openMode)
    {
        try
        {
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")
                + " | 4399已监听=" + (listening ? "是" : "否")
                + " | 打开方式=" + (openMode ?? "未打开").Replace("\r", " ").Replace("\n", " ")
                + Environment.NewLine;
            File.AppendAllText(Path.Combine(baseDir, "launcher.log"), line, new UTF8Encoding(false));
        }
        catch { }
    }

    static void Error(string msg)
    {
        MessageBox.Show(msg, "DSH 飞行记录仪看板 - 启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}
