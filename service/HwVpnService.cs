using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;

// Служба HatsuneWin VPN: запускает mihomo в режиме TUN без запроса UAC.
// Команды по named pipe, одна строка на запрос:
//   ping | status | start<TAB><рабочая папка><TAB><config.yaml> | stop
// Ответ: "OK ..." или "ERR ...".
// Служба принимает только mihomo.exe из своей папки и конфиг из папки
// "HatsuneWin VPN\core" — путь не задаётся клиентом произвольно.
namespace HwVpn
{
    public class HwVpnService : ServiceBase
    {
        public const string SvcName = "HatsuneWinVPNService";
        const string PipeName = "HatsuneWinVPN";
        // Своё имя TUN-адаптера. "Mihomo" занимает Clash Verge, поэтому трогать
        // адаптеры с чужими именами нельзя.
        const string TunName = "HatsuneTun";
        static readonly string[] AllowedClients = { "HatsuneWin VPN.exe", "electron.exe" };
        static readonly string CoreExe = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "mihomo.exe");
        static readonly object Gate = new object();
        static Process child;
        static string childLog;
        static volatile bool stopping;

        public HwVpnService()
        {
            ServiceName = SvcName;
            CanStop = true;
        }

        static void Main(string[] args)
        {
            if (args.Length > 0 && args[0] == "--console")
            {
                new HwVpnService().Loop();
                return;
            }
            ServiceBase.Run(new HwVpnService());
        }

        static void Trace(string text)
        {
            try
            {
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "HatsuneWin VPN");
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, "service.log"), DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + text + Environment.NewLine, Encoding.UTF8);
            }
            catch (Exception) { }
        }

        protected override void OnStart(string[] args)
        {
            Trace("start");
            var thread = new Thread(Loop) { IsBackground = true };
            thread.Start();
        }

        protected override void OnStop()
        {
            stopping = true;
            lock (Gate)
            {
                KillChild();
                RemoveTun();
            }
        }

        void Loop()
        {
            var security = new PipeSecurity();
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null), PipeAccessRights.ReadWrite, AccessControlType.Allow));
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));

            while (!stopping)
            {
                using (var pipe = new NamedPipeServerStream(PipeName, PipeDirection.InOut, 4, PipeTransmissionMode.Byte, PipeOptions.None, 4096, 4096, security))
                {
                    try
                    {
                        pipe.WaitForConnection();
                        Trace("connect");
                        string line = ReadLine(pipe);
                        Trace("line: " + line);
                        bool allowed = ClientAllowed(pipe);
                        Trace("allowed: " + allowed);
                        string reply = allowed ? Handle(line) : "ERR denied";
                        Trace("reply: " + reply);
                        byte[] bytes = Encoding.UTF8.GetBytes(reply + "\n");
                        pipe.Write(bytes, 0, bytes.Length);
                        pipe.Flush();
                        pipe.WaitForPipeDrain();
                    }
                    catch (Exception ex)
                    {
                        Trace("exception: " + ex);
                    }
                    finally
                    {
                        try { if (pipe.IsConnected) pipe.Disconnect(); } catch (Exception) { }
                    }
                }
            }
        }

        static string ReadLine(Stream stream)
        {
            // Клиент пишет строку в UTF-8 (Node.js pipe.write). Читаем байты и
            // декодируем как UTF-8: иначе кириллица в пути профиля (например
            // C:\Users\Данил\...) превращается в мусор и служба не находит config.yaml.
            var bytes = new List<byte>(256);
            int b;
            while (bytes.Count < 8192 && (b = stream.ReadByte()) != -1)
            {
                if (b == '\n') break;
                if (b != '\r') bytes.Add((byte)b);
            }
            return Encoding.UTF8.GetString(bytes.ToArray());
        }

        string Handle(string line)
        {
            string[] parts = line.Split('\t');
            switch (parts[0])
            {
                case "ping":
                    return "OK pong";
                case "status":
                    lock (Gate)
                    {
                        bool up = child != null && !child.HasExited;
                        return up ? "OK running " + child.Id : "OK stopped";
                    }
                case "stop":
                case "cleanup":
                    lock (Gate)
                    {
                        KillChild();
                        RemoveTun();
                        return parts[0] == "stop" ? "OK stopped" : "OK cleaned";
                    }
                case "start":
                    if (parts.Length != 3) return "ERR bad request";
                    return StartCore(parts[1], parts[2]);
                default:
                    return "ERR unknown command";
            }
        }

        static string StartCore(string workDir, string configPath)
        {
            string wd, cfg;
            try
            {
                wd = Path.GetFullPath(workDir).TrimEnd('\\');
                cfg = Path.GetFullPath(configPath);
            }
            catch (Exception)
            {
                return "ERR bad path";
            }
            if (!wd.EndsWith("\\HatsuneWin VPN\\core", StringComparison.OrdinalIgnoreCase))
                return "ERR bad work dir";
            if (!string.Equals(Path.GetFileName(cfg), "config.yaml", StringComparison.OrdinalIgnoreCase))
                return "ERR bad config name";
            if (!string.Equals(Path.GetDirectoryName(cfg), wd, StringComparison.OrdinalIgnoreCase))
                return "ERR config outside work dir";
            if (!File.Exists(CoreExe)) return "ERR core missing";
            if (!File.Exists(cfg)) return "ERR config missing";

            lock (Gate)
            {
                KillChild();
                RemoveTun();
                FixStrayForwarding();
                childLog = Path.Combine(wd, "core.log");
                var info = new ProcessStartInfo
                {
                    FileName = CoreExe,
                    Arguments = "-d \"" + wd + "\" -f \"" + cfg + "\"",
                    WorkingDirectory = wd,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                child = new Process { StartInfo = info, EnableRaisingEvents = true };
                child.Start();
                var proc = child;
                proc.OutputDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
                proc.ErrorDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                proc.Exited += (s, e) => Log("ядро остановилось, код " + SafeExit(proc));
                if (!WaitTunUp(proc))
                {
                    Trace("TUN adapter did not come up");
                    KillChild();
                    RemoveTun();
                    return "ERR TUN adapter not ready";
                }
                Trace("TUN adapter is up");
                return "OK started " + child.Id;
            }
        }

        static string RunPs(string command, int timeoutMs)
        {
            try
            {
                var info = new ProcessStartInfo
                {
                    FileName = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"),
                    Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"" + command.Replace("\"", "\\\"") + "\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    RedirectStandardInput = true,
                };
                using (var p = Process.Start(info))
                {
                    p.StandardInput.Close();
                    var output = p.StandardOutput.ReadToEndAsync();
                    var errors = p.StandardError.ReadToEndAsync();
                    if (!p.WaitForExit(timeoutMs))
                    {
                        Trace("powershell timeout");
                        try { p.Kill(); } catch (Exception) { }
                        return "";
                    }
                    if (!output.Wait(3000)) return "";
                    errors.Wait(3000);
                    return output.Result.Trim();
                }
            }
            catch (Exception ex)
            {
                Trace("powershell failed: " + ex.Message);
                return "";
            }
        }

        /// Лечит «застрявший» IPv4 Forwarding на физических интерфейсах.
        /// Он остаётся после ICS / мобильного хотспота. Пока forwarding включён,
        /// Windows обрабатывает исходящие пакеты mihomo как транзитные, заворачивает
        /// их обратно в TUN, и ядро рвёт их с "reject loopback connection":
        /// адаптер поднимается, но интернета нет. Активный ICS не трогаем.
        static void FixStrayForwarding()
        {
            string script =
                "$s = Get-Service -Name SharedAccess -ErrorAction SilentlyContinue; " +
                "if ($s -and $s.Status -eq 'Running') { 'skip: ICS running'; return } " +
                "Get-NetIPInterface -AddressFamily IPv4 -ErrorAction SilentlyContinue | " +
                "Where-Object { $_.Forwarding -eq 'Enabled' -and $_.InterfaceAlias -ne '" + TunName + "' } | " +
                "ForEach-Object { " +
                "try { Set-NetIPInterface -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -Forwarding Disabled -ErrorAction Stop; 'disabled: ' + $_.InterfaceAlias } " +
                "catch { 'failed: ' + $_.InterfaceAlias + ' ' + $_.Exception.Message } }";
            string output = RunPs(script, 30000);
            if (!string.IsNullOrEmpty(output))
                Trace("forwarding: " + output.Replace("\r", "").Replace("\n", "; "));
        }

        /// Только наш адаптер и только когда он реально поднят.
        static bool TunUp()
        {
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (string.Equals(ni.Name, TunName, StringComparison.OrdinalIgnoreCase)
                        && ni.OperationalStatus == OperationalStatus.Up) return true;
                }
            }
            catch (Exception ex)
            {
                Trace("tun check failed: " + ex.Message);
            }
            return false;
        }

        /// Убирает только адаптер HatsuneTun (вместе с маршрутами).
        /// Ядро не удаляет его при принудительной остановке, а оставшийся адаптер
        /// держит маршрут по умолчанию и «ломает» интернет.
        /// Удаляет все узлы устройств с нашим именем, в том числе "призрачные" (Unknown),
        /// которые остаются после остановки. Из-за них mihomo не может создать адаптер заново.
        /// У Wintun-узлов общее имя "Meta Tunnel", поэтому ищем по имени в реестре
        /// и удаляем только GUID-ы с Connection Name = HatsuneTun (Clash Verge не трогаем).
        static void RemoveTun()
        {
            RunPs(
                "$k = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Network\\{4D36E972-E325-11CE-BFC1-08002BE10318}'; " +
                "Get-ChildItem $k -ErrorAction SilentlyContinue | ForEach-Object { " +
                "$c = Join-Path $_.PSPath 'Connection'; " +
                "if ((Get-ItemProperty $c -ErrorAction SilentlyContinue).Name -eq '" + TunName + "') { " +
                "$g = $_.PSChildName; " +
                "pnputil /remove-device ('SWD\\WINTUN\\' + $g) | Out-Null } }",
                30000);
        }

        static bool WaitTunUp(Process proc)
        {
            for (int i = 0; i < 60; i += 1)
            {
                if (proc.HasExited) return false;
                if (TunUp()) return true;
                Thread.Sleep(500);
            }
            return false;
        }

        static int SafeExit(Process proc)
        {
            try { return proc.ExitCode; } catch (Exception) { return -1; }
        }

        static void Log(string text)
        {
            string file = childLog;
            if (string.IsNullOrEmpty(file)) return;
            try
            {
                lock (Gate)
                {
                    File.AppendAllText(file, text + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch (Exception) { }
        }

        static void KillChild()
        {
            if (child == null) return;
            try
            {
                if (!child.HasExited) child.Kill();
                child.WaitForExit(5000);
            }
            catch (Exception) { }
            child = null;
        }

        // ---- проверка клиента: только наше приложение ----

        [DllImport("kernel32.dll")]
        static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);

        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        static bool ClientAllowed(NamedPipeServerStream pipe)
        {
            uint pid;
            if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out pid))
            {
                Trace("pid failed " + Marshal.GetLastWin32Error());
                return false;
            }
            IntPtr process = OpenProcess(0x1000, false, pid);
            if (process == IntPtr.Zero)
            {
                Trace("open failed pid " + pid + " err " + Marshal.GetLastWin32Error());
                return false;
            }
            try
            {
                var name = new StringBuilder(1024);
                uint size = (uint)name.Capacity;
                if (!QueryFullProcessImageName(process, 0, name, ref size))
                {
                    Trace("query failed err " + Marshal.GetLastWin32Error());
                    return false;
                }
                string file = Path.GetFileName(name.ToString());
                Trace("client image: " + file);
                foreach (string allowed in AllowedClients)
                {
                    if (string.Equals(file, allowed, StringComparison.OrdinalIgnoreCase)) return true;
                }
                return false;
            }
            finally
            {
                CloseHandle(process);
            }
        }
    }
}
