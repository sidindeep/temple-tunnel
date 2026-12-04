using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using TimeoutException = System.TimeoutException;

namespace TempleTunnel {
    internal sealed class ServiceHost : ServiceBase {
        private const int MaxFrame = 128 * 1024;
        private const PipeAccessRights ClientAccess = PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        private readonly SecurityIdentifier owner;
        private readonly object gate = new object();
        private readonly object workerInput = new object();
        private Process worker;
        private Task server;
        private SafeFileHandle job;
        private NamedPipeServerStream pipe;
        private volatile bool stopping;

        private ServiceHost(string name, SecurityIdentifier owner) {
            ServiceName = name;
            this.owner = owner;
            CanStop = true;
            CanShutdown = true;
            CanHandlePowerEvent = true;
            AutoLog = false;
        }

        public static int Main(string[] args) {
            try {
                if (args.Length == 1 && args[0] == "current-user-sid") {
                    using (var identity = WindowsIdentity.GetCurrent()) {
                        Console.WriteLine(identity.User.Value);
                    }
                    return 0;
                }
                if (args.Length == 1 && (args[0] == "protect-session" || args[0] == "unprotect-session")) {
                    var entropy = Utf8.GetBytes("Temple Tunnel service session v1");
                    byte[] input = Convert.FromBase64String(Utf8.GetString(ReadFrame(Console.OpenStandardInput(), MaxFrame * 2)));
                    byte[] output = args[0] == "protect-session"
                        ? ProtectedData.Protect(input, entropy, DataProtectionScope.CurrentUser)
                        : ProtectedData.Unprotect(input, entropy, DataProtectionScope.CurrentUser);
                    WriteFrame(Console.OpenStandardOutput(), Utf8.GetBytes(Convert.ToBase64String(output)));
                    return 0;
                }
                if (args.Length == 1 && args[0] == "is-elevated") {
                    using (var identity = WindowsIdentity.GetCurrent()) {
                        Console.WriteLine(new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)
                            ? "yes" : "no");
                    }
                    return 0;
                }
                if (args.Length == 1 && args[0] == "launch-elevated-desktop") {
                    string desktop = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,
                        @"..\..\Temple Tunnel.exe"));
                    return RunElevated(desktop, "", false);
                }
                if (args.Length == 2 && Regex.IsMatch(args[1], @"\ATempleTunnelService(?:-[a-f0-9]{12})?\z")) {
                    if (args[0] == "status") {
                        Console.WriteLine(Native.QueryStatus(args[1]));
                        return 0;
                    }
                    if (args[0] == "start-elevated") return StartElevated(args[1]);
                    if (args[0] == "stop-elevated") return StopElevated(args[1]);
                }
                if (args.Length != 3 || !Regex.IsMatch(args[1], @"\ATempleTunnelService(?:-[a-f0-9]{12})?\z")) return 64;
                if (args[0] == "serve") {
                    if (!Regex.IsMatch(args[2], @"\AS-1-5-21-(?:[0-9]+-){3}[0-9]+\z")) return 64;
                    ServiceBase.Run(new ServiceHost(args[1], new SecurityIdentifier(args[2])));
                    return 0;
                }
                if (args[0] == "request") return Request(args[1], args[2]);
                return 64;
            } catch {
                Console.Error.WriteLine("Temple Tunnel service unavailable.");
                return 1;
            }
        }

        protected override void OnStart(string[] args) {
            try {
                string root = AppDomain.CurrentDomain.BaseDirectory;
                string data = Directory.CreateDirectory(Path.Combine(root, "runtime")).FullName;
                string systemRoot = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
                var start = new ProcessStartInfo(Path.Combine(root, "node.exe"), @"src\windows-service\worker.js") {
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    WorkingDirectory = root
                };
                start.EnvironmentVariables.Clear();
                start.EnvironmentVariables["SystemRoot"] = systemRoot;
                start.EnvironmentVariables["windir"] = systemRoot;
                start.EnvironmentVariables["PATH"] = Environment.SystemDirectory;
                start.EnvironmentVariables["TEMP"] = data;
                start.EnvironmentVariables["TMP"] = data;
                job = Native.CreateWorkerJob();
                worker = Process.Start(start);
                if (!Native.AssignProcessToJobObject(job, worker.Handle)) throw new Win32Exception();
                worker.ErrorDataReceived += delegate { };
                worker.BeginErrorReadLine();
                byte[] ready = Within(() => ReadFrame(worker.StandardOutput.BaseStream), 20000);
                if (Utf8.GetString(ready) != "{\"version\":1,\"ready\":true}") throw new IOException("Worker did not start.");
                pipe = CreatePipe();
                server = Task.Factory.StartNew(Serve, CancellationToken.None,
                    TaskCreationOptions.LongRunning, TaskScheduler.Default);
            } catch {
                StopWorker();
                throw new InvalidOperationException("Temple Tunnel could not initialize its service worker.");
            }
        }

        private NamedPipeServerStream CreatePipe() {
            var acl = new PipeSecurity();
            acl.SetAccessRuleProtection(true, false);
            var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            acl.AddAccessRule(new PipeAccessRule(system, PipeAccessRights.FullControl, AccessControlType.Allow));
            acl.AddAccessRule(new PipeAccessRule(owner, ClientAccess, AccessControlType.Allow));
            return Native.CreateLocalPipe(ServiceName, acl.GetSecurityDescriptorBinaryForm());
        }

        private void Serve() {
            try {
                Task exit = Task.Run(() => worker.WaitForExit());
                while (!stopping) {
                    var current = pipe;
                    Task wait = Task.Factory.FromAsync(current.BeginWaitForConnection, current.EndWaitForConnection, null);
                    if (Task.WaitAny(wait, exit) == 1) throw new IOException("Worker exited.");
                    wait.GetAwaiter().GetResult();
                    try {
                        byte[] request = Within(() => ReadFrame(current), 3000);
                        SecurityIdentifier client = null;
                        current.RunAsClient(delegate {
                            using (var identity = WindowsIdentity.GetCurrent(true)) {
                                if (identity != null) client = identity.User;
                            }
                        });
                        byte[] response = Utf8.GetBytes("{\"version\":1,\"ok\":false,\"error\":\"unauthorized\"}");
                        if (owner.Equals(client)) {
                            try {
                                response = Within(() => {
                                    lock (workerInput) WriteFrame(worker.StandardInput.BaseStream, request);
                                    return ReadFrame(worker.StandardOutput.BaseStream);
                                }, 85000);
                            } catch { throw new WorkerUnavailable(); }
                        }
                        try {
                            Within(() => {
                                WriteFrame(current, response);
                                current.WaitForPipeDrain();
                                return true;
                            }, 3000);
                        }
                        catch (TimeoutException) { ResetPipe(current); }
                    } catch (IOException) {
                        // A client may close while a response is in flight.
                    } catch (UnauthorizedAccessException) {
                        // The client must be identifiable even after pipe ACL validation.
                    } catch (TimeoutException) {
                        ResetPipe(current);
                    } finally {
                        if (current.IsConnected) {
                            try { current.Disconnect(); } catch (IOException) { }
                        }
                    }
                }
            } catch {
                if (!stopping) {
                    ExitCode = 1;
                    ThreadPool.QueueUserWorkItem(delegate { try { Stop(); } catch { } });
                }
            }
        }

        private void ResetPipe(NamedPipeServerStream current) {
            lock (gate) {
                current.Dispose();
                if (!stopping) pipe = CreatePipe();
            }
        }

        protected override void OnStop() { StopWorker(); }
        protected override void OnShutdown() { StopWorker(); }

        protected override bool OnPowerEvent(PowerBroadcastStatus status) {
            string notification;
            switch (status) {
                case PowerBroadcastStatus.Suspend: notification = "\0suspend"; break;
                case PowerBroadcastStatus.ResumeAutomatic:
                case PowerBroadcastStatus.ResumeSuspend:
                case PowerBroadcastStatus.ResumeCritical: notification = "\0resume"; break;
                default: return true;
            }
            lock (workerInput) {
                if (!stopping && worker != null) {
                    try {
                        if (!worker.HasExited) WriteFrame(worker.StandardInput.BaseStream, Utf8.GetBytes(notification));
                    } catch (IOException) { }
                      catch (InvalidOperationException) { }
                }
            }
            return true;
        }

        private void StopWorker() {
            lock (gate) {
                if (stopping) return;
                stopping = true;
                if (pipe != null) pipe.Dispose();
            }
            try {
                if (worker != null) {
                    try {
                        lock (workerInput) {
                            if (!worker.HasExited && ExitCode == 0) WriteFrame(worker.StandardInput.BaseStream, new byte[] { 0 });
                            worker.StandardInput.Close();
                        }
                    } catch (IOException) { }
                    if (!worker.WaitForExit(7000) && job != null) job.Dispose();
                }
                if (server != null) server.Wait(1000);
            } finally {
                if (job != null) job.Dispose();
                if (worker != null) {
                    try { if (!worker.HasExited) worker.Kill(); } catch (InvalidOperationException) { }
                    worker.Dispose();
                }
            }
        }

        private sealed class WorkerUnavailable : Exception { }

        private static T Within<T>(Func<T> operation, int timeoutMs) {
            Task<T> task = Task.Run(operation);
            int completed = Task.WaitAny(new Task[] { task }, timeoutMs);
            if (completed < 0) throw new TimeoutException();
            return task.GetAwaiter().GetResult();
        }

        private static byte[] ReadFrame(Stream stream, int maximum = MaxFrame) {
            byte[] chunk = new byte[4096];
            using (var output = new MemoryStream()) {
                while (true) {
                    int count = stream.Read(chunk, 0, chunk.Length);
                    if (count == 0) throw new EndOfStreamException();
                    int newline = Array.IndexOf(chunk, (byte)'\n', 0, count);
                    int length = newline < 0 ? count : newline;
                    if (output.Length + length > maximum) throw new IOException("Frame too large.");
                    if (Array.IndexOf(chunk, (byte)'\r', 0, length) >= 0) throw new IOException("Invalid frame delimiter.");
                    if (Array.IndexOf(chunk, (byte)0, 0, length) >= 0) throw new IOException("Invalid control byte.");
                    output.Write(chunk, 0, length);
                    if (newline >= 0) {
                        if (newline != count - 1) throw new IOException("One request per connection.");
                        return output.ToArray();
                    }
                }
            }
        }

        private static void WriteFrame(Stream stream, byte[] payload) {
            stream.Write(payload, 0, payload.Length);
            stream.WriteByte((byte)'\n');
            stream.Flush();
        }

        private static int StartElevated(string name) {
            if (Native.QueryStatus(name) != "stopped") return 1;
            return RunElevated(Path.Combine(Environment.SystemDirectory, "sc.exe"), "start " + name, true);
        }

        private static int StopElevated(string name) {
            string status = Native.QueryStatus(name);
            if (status == "stopped") return 0;
            if (status == "running") {
                int result = RunElevated(Path.Combine(Environment.SystemDirectory, "sc.exe"), "stop " + name, true);
                if (result != 0) return result;
            } else if (status != "stopping") return 1;
            using (var service = new ServiceController(name)) {
                service.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(30));
            }
            return 0;
        }

        private static int RunElevated(string executable, string arguments, bool wait) {
            var start = new ProcessStartInfo(executable, arguments) {
                UseShellExecute = true,
                Verb = "runas",
                WindowStyle = ProcessWindowStyle.Hidden
            };
            try {
                using (var process = Process.Start(start)) {
                    if (!wait) return 0;
                    if (!process.WaitForExit(20000)) return 1;
                    return process.ExitCode == 0 ? 0 : 1;
                }
            } catch (Win32Exception error) {
                if (error.NativeErrorCode == 1223) return 2; // UAC cancelled
                throw;
            }
        }

        private static int Request(string name, string stdin) {
            if (stdin != "-") return 64;
            string stage = "input";
            try {
                byte[] request = ReadFrame(Console.OpenStandardInput());
                stage = "connect";
                using (var client = new NamedPipeClientStream(".", name, ClientAccess,
                    PipeOptions.Asynchronous, TokenImpersonationLevel.Identification, HandleInheritability.None)) {
                    client.Connect(3000);
                    stage = "identity";
                    uint pid;
                    if (!Native.GetNamedPipeServerProcessId(client.SafePipeHandle, out pid) || pid != Native.RunningServicePid(name))
                        throw new UnauthorizedAccessException();
                    stage = "exchange";
                    WriteFrame(client, request);
                    byte[] response = Within(() => ReadFrame(client), 90000);
                    WriteFrame(Console.OpenStandardOutput(), response);
                    return 0;
                }
            } catch (Exception error) {
                Console.Error.WriteLine("Temple Tunnel service " + stage + " failed (" + error.HResult.ToString("X8") + ").");
                return 1;
            }
        }
    }

    internal static class Native {
        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
        [StructLayout(LayoutKind.Sequential)]
        private struct ServiceStatus {
            public uint Type, State, Controls, ExitCode, ServiceExitCode, Checkpoint, WaitHint, ProcessId, Flags;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafePipeHandle CreateNamedPipe(string name, uint access, uint mode,
            uint instances, uint outBuffer, uint inBuffer, uint timeout, ref SecurityAttributes security);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr OpenSCManager(string machine, string database, uint access);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr OpenService(IntPtr scm, string name, uint access);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool QueryServiceStatusEx(IntPtr service, int level, out ServiceStatus status, int size, out int used);
        [DllImport("advapi32.dll")] private static extern bool CloseServiceHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, byte[] data, uint length);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

        public static NamedPipeServerStream CreateLocalPipe(string name, byte[] descriptor) {
            var pin = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
            try {
                var attributes = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = pin.AddrOfPinnedObject() };
                const uint duplex = 3, firstInstance = 0x80000, overlapped = 0x40000000, rejectRemoteClients = 8;
                SafePipeHandle handle = CreateNamedPipe(@"\\.\pipe\" + name, duplex | firstInstance | overlapped,
                    rejectRemoteClients, 1, 4096, 4096, 0, ref attributes);
                if (handle.IsInvalid) { handle.Dispose(); throw new Win32Exception(); }
                try { return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle); }
                catch { handle.Dispose(); throw; }
            } finally { pin.Free(); }
        }

        public static uint RunningServicePid(string name) {
            ServiceStatus status = ReadStatus(name);
            return status.State == 4 ? status.ProcessId : 0;
        }

        public static string QueryStatus(string name) {
            switch (ReadStatus(name).State) {
                case 0: return "missing";
                case 1: return "stopped";
                case 2: return "starting";
                case 3: return "stopping";
                case 4: return "running";
                default: return "unavailable";
            }
        }

        private static ServiceStatus ReadStatus(string name) {
            IntPtr scm = OpenSCManager(null, null, 1);
            if (scm == IntPtr.Zero) throw new Win32Exception();
            try {
                IntPtr service = OpenService(scm, name, 4);
                if (service == IntPtr.Zero) {
                    int error = Marshal.GetLastWin32Error();
                    if (error == 1060) return new ServiceStatus(); // service absent
                    throw new Win32Exception(error);
                }
                try {
                    ServiceStatus status;
                    int used;
                    if (!QueryServiceStatusEx(service, 0, out status, Marshal.SizeOf(typeof(ServiceStatus)), out used))
                        throw new Win32Exception();
                    return status;
                } finally { CloseServiceHandle(service); }
            } finally { CloseServiceHandle(scm); }
        }

        public static SafeFileHandle CreateWorkerJob() {
            SafeFileHandle job = CreateJobObject(IntPtr.Zero, null);
            try {
                byte[] limits = new byte[144]; // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64.
                BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
                if (job.IsInvalid || !SetInformationJobObject(job, 9, limits, (uint)limits.Length)) throw new Win32Exception();
                return job;
            } catch { job.Dispose(); throw; }
        }
    }
}
