using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

// SCM and authenticated local transport only. VPN decisions live in runtime.js.
class TempleService : ServiceBase {
  const string NameId = "TempleTunnelService", PipeId = "TempleTunnel.Service.v1";
  const string ConfigKey = @"SYSTEM\CurrentControlSet\Services\TempleTunnelService\Parameters";
  const int MaxLine = 4 * 1024 * 1024;
  static readonly Encoding Utf8 = new UTF8Encoding(false, true);
  static readonly object InputLock = new object();
  readonly ConcurrentDictionary<string, ClientChannel> clients = new ConcurrentDictionary<string, ClientChannel>();
  readonly List<NamedPipeServerStream> pipes = new List<NamedPipeServerStream>();
  Process worker;
  StreamWriter workerInput;
  IntPtr job;
  volatile bool stopping;
  string owner, pipeName;
  bool consoleMode;
  static string operationStage = "command";
  static void InstallStage(string stage) {
    operationStage = stage;
    Console.Out.WriteLine("Temple service: stage=" + stage); Console.Out.Flush();
  }
  static string FailureDetails(Exception error) {
    string details = "stage=" + operationStage + "; type=" + error.GetType().Name
      + "; hresult=0x" + error.HResult.ToString("X8");
    for (Exception cause = error; cause != null; cause = cause.InnerException) {
      var native = cause as Win32Exception;
      if (native != null) { details += "; win32=" + native.NativeErrorCode; break; }
    }
    // Exception messages/stack traces can contain personal paths or worker data.
    return details;
  }
  static JavaScriptSerializer Json() { return new JavaScriptSerializer { MaxJsonLength = MaxLine, RecursionLimit = 80 }; }
  sealed class ClientChannel : IDisposable {
    readonly NamedPipeServerStream pipe;
    readonly BlockingCollection<string> messages = new BlockingCollection<string>(32);
    int bytes;
    public ClientChannel(NamedPipeServerStream stream) {
      pipe = stream;
      ThreadPool.QueueUserWorkItem(delegate {
        try {
          foreach (string message in messages.GetConsumingEnumerable()) {
            byte[] data = Utf8.GetBytes(message + "\n");
            Interlocked.Add(ref bytes, -data.Length);
            var write = pipe.WriteAsync(data, 0, data.Length);
            if (!write.Wait(3000)) break;
          }
        } catch { } finally { Dispose(); }
      });
    }
    public void Send(string message) {
      if (Interlocked.Add(ref bytes, Utf8.GetByteCount(message) + 1) > MaxLine * 2) { Dispose(); return; }
      try { if (!messages.TryAdd(message)) Dispose(); } catch (InvalidOperationException) { }
    }
    public void Dispose() { messages.CompleteAdding(); pipe.Dispose(); }
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out uint pid);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool QueryServiceStatusEx(IntPtr service, int level, byte[] buffer, int size, out int required);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr OpenSCManager(string machine, string database, uint access);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr OpenService(IntPtr manager, string name, uint access);
  [DllImport("advapi32.dll")] static extern bool CloseServiceHandle(IntPtr handle);
  TempleService() { ServiceName = NameId; CanShutdown = true; CanHandlePowerEvent = true; AutoLog = false; }

  static int Main(string[] args) {
    try {
      if (args.Length != 0) { Console.InputEncoding = Utf8; Console.OutputEncoding = Utf8; }
      if (args.Length == 1 && (args[0] == "--protect" || args[0] == "--unprotect")) {
        string encoded = ReadLine(Console.In, 16 * 1024 * 1024);
        byte[] input = Convert.FromBase64String(encoded);
        byte[] output = args[0] == "--protect"
          ? ProtectedData.Protect(input, null, DataProtectionScope.CurrentUser)
          : ProtectedData.Unprotect(input, null, DataProtectionScope.CurrentUser);
        Console.Out.Write(Convert.ToBase64String(output)); return 0;
      }
      if (args.Length == 1 && args[0] == "--status") { Console.Out.WriteLine(Json().Serialize(QueryStatus())); return 0; }
      if (args.Length == 1 && args[0] == "--client") {
        try { return Client(PipeId, ServicePid()); }
        catch (Exception error) {
          string state = "unreachable";
          var fault = error as ServiceFault;
          if (fault != null) state = fault.State;
          else if (error is UnauthorizedAccessException) state = "access-denied";
          else if (error is System.TimeoutException) state = "pipe-timeout";
          else if (error is Win32Exception && ((Win32Exception)error).NativeErrorCode == 5) state = "access-denied";
          Console.Out.WriteLine(Json().Serialize(new { @event = "service:status", data = new { state = state } }));
          return 1;
        }
      }
      if (args.Length == 1 && args[0] == "--start") { StartInstalled(); return 0; }
      if (args.Length == 1 && args[0] == "--request-start") return RequestElevatedControl("--start");
      if (args.Length == 1 && args[0] == "--request-stop") return RequestElevatedControl("--stop");
      // Explicit isolated console mode for development checks. Never installed.
      if (args.Length == 3 && args[0] == "--client-test") return Client(args[1], uint.Parse(args[2]));
      if (args.Length == 3 && args[0] == "--ready-test") {
        uint pid = uint.Parse(args[2]);
        WaitRuntimeReady(args[1], () => new ServiceSnapshot { state = "running", pid = pid }); return 0;
      }
      if (args.Length == 6 && args[0] == "--console") {
        var host = new TempleService(); host.consoleMode = true;
        host.StartWorker(args[1], args[2], args[3], args[4], args[5], WindowsIdentity.GetCurrent().User.Value,
          args[2].IndexOf(".asar", StringComparison.OrdinalIgnoreCase) >= 0);
        Console.Out.WriteLine("ready:" + Process.GetCurrentProcess().Id); Console.Out.Flush();
        Console.In.ReadLine(); host.StopWorker(); return 0;
      }
      if (args.Length == 2 && args[0] == "--install") { Install(args[1]); return 0; }
      if (args.Length == 1 && args[0] == "--stop") { StopInstalled(); return 0; }
      if (args.Length == 1 && args[0] == "--uninstall") {
        StopInstalled(); if (Exists()) Sc("delete", NameId); return 0;
      }
      if (args.Length != 0) return 64;
      ServiceBase.Run(new TempleService()); return 0;
    } catch (Exception error) {
      Console.Error.WriteLine("Temple service failed: " + FailureDetails(error));
      if (operationStage == "start-service" || operationStage == "runtime-ready") {
        try { Console.Error.WriteLine("SCM: " + Json().Serialize(QueryStatus())); } catch { }
      }
      return 1;
    }
  }
  static string Quote(string value) {
    var result = new StringBuilder("\""); int slashes = 0;
    foreach (char c in value) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); }
      else { result.Append('\\', slashes); result.Append(c); }
      slashes = 0;
    }
    result.Append('\\', slashes * 2); return result.Append('"').ToString();
  }
  static bool Exists() {
    using (var key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + NameId)) return key != null;
  }
  static void Sc(params string[] arguments) {
    var parts = new List<string>(); foreach (string arg in arguments) parts.Add(Quote(arg));
    var start = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "sc.exe"), string.Join(" ", parts));
    start.UseShellExecute = false; start.CreateNoWindow = true;
    start.RedirectStandardOutput = true; start.RedirectStandardError = true;
    RunScCommand(start);
  }
  static void RunScCommand(ProcessStartInfo start) {
    using (var process = Process.Start(start)) {
      // sc.exe emits localized bytes, not our UTF-8 RPC protocol. Its text is
      // unused: drain both pipes without decoding so locale cannot crash the
      // helper on an AsyncStreamReader callback. Keep only the numeric result.
      var output = process.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
      var error = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
      if (!process.WaitForExit(30000)) { process.Kill(); throw new System.TimeoutException("SCM timeout"); }
      if (!System.Threading.Tasks.Task.WaitAll(new[] { output, error }, 5000)) throw new System.TimeoutException("SCM output timeout");
      if (process.ExitCode != 0) throw new Win32Exception(process.ExitCode);
    }
  }
  static int RequestElevatedControl(string command) {
    if (QueryStatus().state == "not-installed") return 2;
    string programs = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles).TrimEnd('\\') + "\\";
    string executable = Process.GetCurrentProcess().MainModule.FileName;
    if (!executable.StartsWith(programs, StringComparison.OrdinalIgnoreCase)) return 4;
    var start = new ProcessStartInfo(executable, command);
    start.UseShellExecute = true; start.Verb = "runas"; start.WindowStyle = ProcessWindowStyle.Hidden;
    using (var elevated = Process.Start(start)) {
      if (!elevated.WaitForExit(60000)) return 3;
      return elevated.ExitCode;
    }
  }
  static void StopInstalled() {
    if (!Exists()) return;
    using (var service = new ServiceController(NameId)) {
      if (service.Status != ServiceControllerStatus.Stopped) {
        if (service.Status != ServiceControllerStatus.StopPending) service.Stop();
        service.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(35));
      }
    }
  }
  static void Install(string application) {
    InstallStage("administrator");
    if (!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator)) throw new Exception("Administrator required");
    InstallStage("program-files-path");
    application = Path.GetFullPath(application);
    string root = Path.GetDirectoryName(application);
    string programs = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles).TrimEnd('\\') + "\\";
    string self = Process.GetCurrentProcess().MainModule.FileName;
    if (!root.StartsWith(programs, StringComparison.OrdinalIgnoreCase)) throw new Exception("Protected installation required");
    InstallStage("application-layout");
    if (!string.Equals(self, Path.Combine(root, @"resources\bin\temple-service.exe"), StringComparison.OrdinalIgnoreCase)
        || !File.Exists(application) || !File.Exists(Path.Combine(root, @"resources\app.asar"))) throw new Exception("Protected installation required");
    InstallStage("stop-previous-service");
    StopInstalled();
    InstallStage("read-service-config");
    bool existing = Exists();
    string ownerSid = WindowsIdentity.GetCurrent().User.Value;
    using (var key = Registry.LocalMachine.OpenSubKey(ConfigKey)) {
      if (key != null && key.GetValue("OwnerSid") is string) ownerSid = (string)key.GetValue("OwnerSid");
    }
    string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), @"TempleTunnel\service");
    // Protect the parent as well; a writable ancestor would permit replacement.
    InstallStage("secure-data-directory");
    SecureDirectory(Path.GetDirectoryName(data)); SecureDirectory(data);
    InstallStage(existing ? "configure-service" : "create-service");
    Sc(existing ? "config" : "create", NameId, "binPath=", Quote(self), "start=", "auto", "obj=", "LocalSystem", "DisplayName=", "Temple Tunnel Service");
    InstallStage("write-service-config");
    using (var key = Registry.LocalMachine.CreateSubKey(ConfigKey)) {
      key.SetValue("Application", application); key.SetValue("Data", data); key.SetValue("OwnerSid", ownerSid);
    }
    InstallStage("configure-recovery");
    Sc("failure", NameId, "reset=", "86400", "actions=", "restart/5000/restart/15000/restart/60000");
    InstallStage("start-service");
    using (var service = new ServiceController(NameId)) {
      service.Start(); service.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(30));
    }
    InstallStage("runtime-ready");
    WaitRuntimeReady();
    InstallStage("complete");
  }
  static void StartInstalled() {
    using (var service = new ServiceController(NameId)) {
      if (service.Status == ServiceControllerStatus.Stopped) service.Start();
      service.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(30));
    }
    WaitRuntimeReady();
  }
  static void WaitRuntimeReady(string pipeName = PipeId, Func<ServiceSnapshot> query = null) {
    if (query == null) query = QueryStatus;
    var deadline = Stopwatch.StartNew();
    while (deadline.Elapsed.TotalSeconds < 20) {
      var status = query();
      if (status.state == "stopped" || status.state == "not-installed") throw new Exception("Service stopped before runtime ready");
      try {
        using (var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification)) {
          pipe.Connect(1000); uint actual;
          if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out actual) || actual != status.pid) throw new Exception("Service identity mismatch");
          var writer = new StreamWriter(pipe, Utf8, 4096, true);
          var reader = new StreamReader(pipe, Utf8, false, 4096, true);
          writer.WriteLine("{\"id\":1,\"method\":\"state:get\"}"); writer.Flush();
          var read = reader.ReadLineAsync();
          if (!read.Wait(2000)) continue;
          var reply = Json().Deserialize<Dictionary<string, object>>(read.Result);
          object value;
          if (reply.TryGetValue("result", out value)) {
            var result = value as Dictionary<string, object>;
            if (result != null && result.ContainsKey("serviceAvailable") && object.Equals(result["serviceAvailable"], true)) return;
          }
        }
      } catch (System.TimeoutException) { } catch (IOException) { }
      Thread.Sleep(200);
    }
    throw new Exception("Service runtime readiness timeout");
  }
  static void SecureDirectory(string directory) {
    Directory.CreateDirectory(directory);
    var info = new DirectoryInfo(directory);
    if ((info.Attributes & FileAttributes.ReparsePoint) != 0) throw new Exception("Reparse data directory rejected");
    var acl = new DirectorySecurity(); acl.SetAccessRuleProtection(true, false);
    acl.SetOwner(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null));
    foreach (var sid in new[] { WellKnownSidType.LocalSystemSid, WellKnownSidType.BuiltinAdministratorsSid })
      acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid, null), FileSystemRights.FullControl,
        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
    info.SetAccessControl(acl);
    foreach (var child in info.GetFileSystemInfos()) {
      if ((child.Attributes & FileAttributes.ReparsePoint) != 0) throw new Exception("Reparse service data rejected");
      if ((child.Attributes & FileAttributes.Directory) != 0) SecureDirectory(child.FullName);
      else {
        var fileAcl = new FileSecurity(); fileAcl.SetAccessRuleProtection(true, false);
        fileAcl.SetOwner(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null));
        foreach (var sid in new[] { WellKnownSidType.LocalSystemSid, WellKnownSidType.BuiltinAdministratorsSid })
          fileAcl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid, null), FileSystemRights.FullControl, AccessControlType.Allow));
        ((FileInfo)child).SetAccessControl(fileAcl);
      }
    }
  }
  protected override void OnStart(string[] args) {
    using (var key = Registry.LocalMachine.OpenSubKey(ConfigKey)) {
      if (key == null) throw new Exception("Service configuration missing");
      string app = (string)key.GetValue("Application");
      string resources = Path.Combine(Path.GetDirectoryName(app), "resources");
      StartWorker(app, Path.Combine(resources, @"app.asar\src\service-entry.js"), (string)key.GetValue("Data"),
        resources, PipeId, (string)key.GetValue("OwnerSid"), true);
    }
  }
  void StartWorker(string executable, string script, string data, string resources, string pipe, string sid, bool packaged) {
    pipeName = pipe; owner = sid;
    job = CreateJobObject(IntPtr.Zero, null);
    IntPtr limits = Marshal.AllocHGlobal(144);
    try {
      for (int n = 0; n < 144; n++) Marshal.WriteByte(limits, n, 0);
      Marshal.WriteInt32(limits, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, 144)) throw new Exception("Job initialization failed");
    } finally { Marshal.FreeHGlobal(limits); }
    var start = new ProcessStartInfo(executable, Quote(script));
    start.UseShellExecute = false; start.CreateNoWindow = true; start.WorkingDirectory = Path.GetDirectoryName(executable);
    start.RedirectStandardInput = true; start.RedirectStandardOutput = true; start.RedirectStandardError = true;
    start.StandardOutputEncoding = Utf8; start.StandardErrorEncoding = Utf8;
    // Do not inherit NODE_OPTIONS, NODE_PATH or executable overrides into SYSTEM.
    string systemRoot = Environment.GetEnvironmentVariable("SystemRoot");
    start.EnvironmentVariables.Clear(); start.EnvironmentVariables["SystemRoot"] = systemRoot;
    start.EnvironmentVariables["WINDIR"] = systemRoot;
    start.EnvironmentVariables["PATH"] = Path.Combine(systemRoot, "System32") + ";"
      + Path.Combine(systemRoot, @"System32\WindowsPowerShell\v1.0");
    start.EnvironmentVariables["TEMP"] = data; start.EnvironmentVariables["TMP"] = data;
    // Plain node ignores this variable; the bundled Electron enters headless mode.
    start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
    worker = Process.Start(start);
    workerInput = new StreamWriter(worker.StandardInput.BaseStream, Utf8);
    if (!AssignProcessToJobObject(job, worker.Handle)) { worker.Kill(); throw new Exception("Job assignment failed"); }
    worker.EnableRaisingEvents = true;
    worker.Exited += delegate { if (!stopping) Environment.Exit(1); };
    ThreadPool.QueueUserWorkItem(delegate {
      try { while (worker.StandardError.ReadLine() != null) { } } catch { }
    });
    ThreadPool.QueueUserWorkItem(delegate { PumpWorker(); });
    WriteWorker(new { control = "start", options = new {
      data = data, resources = resources, packaged = packaged,
      nativeHost = Process.GetCurrentProcess().MainModule.FileName
    }});
    var accept = new Thread(Accept); accept.IsBackground = true; accept.Start();
  }
  void WriteWorker(object message) {
    lock (InputLock) { workerInput.WriteLine(Json().Serialize(message)); workerInput.Flush(); }
  }
  void PumpWorker() {
    try {
      string line;
      while ((line = ReadLine(worker.StandardOutput, MaxLine)) != null) {
        var value = Json().Deserialize<Dictionary<string, object>>(line);
        object id;
        if (value.TryGetValue("clientId", out id)) {
          value.Remove("clientId"); ClientChannel writer;
          if (clients.TryGetValue(Convert.ToString(id), out writer)) writer.Send(Json().Serialize(value));
        } else if (value.ContainsKey("event")) {
          foreach (var writer in clients.Values) writer.Send(line);
        }
      }
    } catch { if (!stopping) Environment.Exit(1); }
  }
  void Accept() {
    while (!stopping) {
      NamedPipeServerStream pipe = null;
      try {
        var acl = new PipeSecurity(); acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
        var ownerRights = PipeAccessRights.ReadWrite;
        // An unelevated console test host must be able to create subsequent
        // instances. The installed SYSTEM service already has FullControl.
        if (consoleMode) ownerRights |= PipeAccessRights.CreateNewInstance;
        acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(owner), ownerRights, AccessControlType.Allow));
        foreach (var sid in new[] { WellKnownSidType.LocalSystemSid, WellKnownSidType.BuiltinAdministratorsSid })
          acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(sid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
        pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 8, PipeTransmissionMode.Byte, PipeOptions.Asynchronous,
          65536, 65536, acl);
        lock (pipes) pipes.Add(pipe);
        pipe.WaitForConnection();
        var connected = pipe;
        ThreadPool.QueueUserWorkItem(delegate { Serve(connected); }); pipe = null;
      } catch { if (!stopping) Thread.Sleep(250); }
      finally { if (pipe != null) { lock (pipes) pipes.Remove(pipe); pipe.Dispose(); } }
    }
  }
  void Serve(NamedPipeServerStream pipe) {
    string id = Guid.NewGuid().ToString("N");
    try {
      var reader = new StreamReader(pipe, Utf8, false, 65536, true);
      var writer = new ClientChannel(pipe);
      clients[id] = writer;
      string line;
      while (!stopping && (line = ReadLine(reader, MaxLine)) != null) {
        var message = Json().Deserialize<Dictionary<string, object>>(line);
        // Client cannot send host control messages, event broadcasts or identities.
        if (message.Count > 3 || !message.ContainsKey("method") || !message.ContainsKey("id")
            || message.ContainsKey("control") || message.ContainsKey("clientId")) break;
        message["clientId"] = id; WriteWorker(message);
      }
    } catch { }
    finally { ClientChannel removed; if (clients.TryRemove(id, out removed)) removed.Dispose(); lock (pipes) pipes.Remove(pipe); pipe.Dispose(); }
  }
  static string ReadLine(TextReader reader, int maximum) {
    var text = new StringBuilder(); int value;
    while ((value = reader.Read()) != -1) {
      if (value == '\n') return text.ToString().TrimEnd('\r');
      if (text.Length >= maximum) throw new IOException("Message limit exceeded");
      text.Append((char)value);
    }
    return text.Length == 0 ? null : text.ToString();
  }
  sealed class ServiceFault : Exception { public string State; public ServiceFault(string state) { State = state; } }
  sealed class ServiceSnapshot { public string state; public uint pid; public uint win32ExitCode, serviceExitCode; }
  static ServiceSnapshot QueryStatus() {
    // ServiceController.ServiceHandle opens SERVICE_ALL_ACCESS in .NET Framework.
    // A GUI needs only read-only SERVICE_QUERY_STATUS, including when unelevated.
    IntPtr manager = OpenSCManager(null, null, 0x0001);
    if (manager == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      IntPtr service = OpenService(manager, NameId, 0x0004);
      if (service == IntPtr.Zero) {
        int code = Marshal.GetLastWin32Error();
        if (code == 1060) return new ServiceSnapshot { state = "not-installed", pid = 0 };
        throw new Win32Exception(code);
      }
      try {
        byte[] info = new byte[36]; int required;
        if (!QueryServiceStatusEx(service, 0, info, info.Length, out required)) throw new Win32Exception(Marshal.GetLastWin32Error());
        uint status = BitConverter.ToUInt32(info, 4);
        return new ServiceSnapshot { state = status == 1 ? "stopped" : status == 4 ? "running" : "pending", pid = BitConverter.ToUInt32(info, 28),
          win32ExitCode = BitConverter.ToUInt32(info, 12), serviceExitCode = BitConverter.ToUInt32(info, 16) };
      } finally { CloseServiceHandle(service); }
    } finally { CloseServiceHandle(manager); }
  }
  static uint ServicePid() {
    var service = QueryStatus();
    if (service.state != "running" || service.pid == 0) throw new ServiceFault(service.state);
    return service.pid;
  }
  static int Client(string name, uint expectedPid) {
    using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification)) {
      pipe.Connect(5000); uint actual;
      if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out actual) || actual != expectedPid) throw new Exception("Service identity mismatch");
      var reader = new StreamReader(pipe, Utf8, false, 65536, true);
      var writer = new StreamWriter(pipe, Utf8, 65536, true);
      Console.InputEncoding = Utf8; Console.OutputEncoding = Utf8;
      var input = new Thread(delegate() {
        try { string line; while ((line = ReadLine(Console.In, MaxLine)) != null) { writer.WriteLine(line); writer.Flush(); } }
        catch { } finally { pipe.Dispose(); }
      }); input.IsBackground = true; input.Start();
      try { string line; while ((line = ReadLine(reader, MaxLine)) != null) { Console.Out.WriteLine(line); Console.Out.Flush(); } }
      catch (ObjectDisposedException) { } catch (IOException) { }
      return 0;
    }
  }
  protected override void OnStop() { RequestAdditionalTime(30000); StopWorker(); }
  protected override void OnShutdown() { StopWorker(); }
  protected override bool OnPowerEvent(PowerBroadcastStatus status) {
    try {
      if (status == PowerBroadcastStatus.Suspend) WriteWorker(new { control = "power", @event = "suspend" });
      if (status == PowerBroadcastStatus.ResumeAutomatic || status == PowerBroadcastStatus.ResumeSuspend)
        WriteWorker(new { control = "power", @event = "resume" });
    } catch { }
    return true;
  }
  void StopWorker() {
    stopping = true;
    try { WriteWorker(new { control = "shutdown" }); } catch { }
    try { if (!worker.WaitForExit(20000)) worker.Kill(); } catch { }
    if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; }
    lock (pipes) { foreach (var pipe in pipes.ToArray()) pipe.Dispose(); pipes.Clear(); }
    if (worker != null) worker.Dispose();
  }
}
