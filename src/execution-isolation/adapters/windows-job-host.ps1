# Holds one Windows Job Object and the process tree inside it. Protocol: stdin takes one JSON specification
# line, then commands {"op":"stop"} or {"op":"in","data":"..."}; stdout carries JSON events. The sandboxed
# process writes to this host's stderr only, so it cannot forge an event. If stdin closes (the supervisor is
# gone) the job is terminated. If this host dies, KILL_ON_JOB_CLOSE makes Windows terminate the tree.
$ErrorActionPreference = 'Stop'
try {
Add-Type -ReferencedAssemblies 'System.Web.Extensions' -TypeDefinition @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class UfdJobHost {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit { public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit { public BasicLimit Basic; public IoCounters Io;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct CpuRate { public uint ControlFlags, Rate; }
  [StructLayout(LayoutKind.Sequential)] struct Accounting { public long TotalUserTime, TotalKernelTime, ThisUser, ThisKernel;
    public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses; }
  [StructLayout(LayoutKind.Sequential)] struct Security { public int Length; public IntPtr Descriptor; public int Inherit; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo { public int cb; public string r1, desktop, title;
    public int x, y, xs, ys, xc, yc, fill, flags; public short show, cb2; public IntPtr r2, stdin, stdout, stderr; }
  [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx { public StartupInfo Info; public IntPtr Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process, Thread; public int Pid, Tid; }

  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string name);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int len);
  [DllImport("kernel32", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int len, IntPtr ret);
  [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32", SetLastError = true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref Security sa, int size);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, int mask, int flags);
  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sp, IntPtr sh, IntPtr tp, out IntPtr th, uint access, bool inherit, uint options);
  [DllImport("kernel32", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder cmd,
    IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfoEx si, out ProcessInfo pi);
  [DllImport("kernel32", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);

  static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
  static volatile string stopReason;

  static void Check(bool ok, string what) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), what); }
  static void Emit(params object[] pairs) {
    var d = new Dictionary<string, object>();
    for (int i = 0; i < pairs.Length; i += 2) d[(string)pairs[i]] = pairs[i + 1];
    try { Console.Out.WriteLine(Json.Serialize(d)); Console.Out.Flush(); } catch (IOException) { }
  }
  static void Set<T>(IntPtr job, int cls, T value) {
    int len = Marshal.SizeOf(typeof(T)); IntPtr p = Marshal.AllocHGlobal(len);
    try { Marshal.StructureToPtr(value, p, false); Check(SetInformationJobObject(job, cls, p, len), "SetInformationJobObject " + cls); }
    finally { Marshal.FreeHGlobal(p); }
  }
  static T Get<T>(IntPtr job, int cls) {
    int len = Marshal.SizeOf(typeof(T)); IntPtr p = Marshal.AllocHGlobal(len);
    try { Check(QueryInformationJobObject(job, cls, p, len, IntPtr.Zero), "QueryInformationJobObject " + cls);
      return (T)Marshal.PtrToStructure(p, typeof(T)); }
    finally { Marshal.FreeHGlobal(p); }
  }
  static string Quote(string a) {
    if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return a;
    var s = new StringBuilder("\""); int slashes = 0;
    foreach (char c in a) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') { s.Append('\\', slashes * 2 + 1); } else { s.Append('\\', slashes); }
      slashes = 0; s.Append(c);
    }
    s.Append('\\', slashes * 2); s.Append('"'); return s.ToString();
  }

  public static void Run() {
    var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var spec = Json.Deserialize<Dictionary<string, object>>(input.ReadLine());
    var limits = (Dictionary<string, object>)spec["limits"];
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Check(job != IntPtr.Zero, "CreateJobObject");
    var ext = new ExtendedLimit();
    ext.Basic.LimitFlags = 0x2000 | 0x400; // kill on close, die on unhandled exception; breakaway is never allowed
    if (limits.ContainsKey("memoryBytes")) { ext.Basic.LimitFlags |= 0x200; ext.JobMemoryLimit = (UIntPtr)Convert.ToUInt64(limits["memoryBytes"]); }
    if (limits.ContainsKey("processes")) { ext.Basic.LimitFlags |= 0x8; ext.Basic.ActiveProcessLimit = Convert.ToUInt32(limits["processes"]); }
    Set(job, 9, ext);
    if (limits.ContainsKey("cpuPercent")) {
      var rate = new CpuRate(); rate.ControlFlags = 0x1 | 0x4;
      rate.Rate = (uint)Math.Max(1, Math.Min(10000, Convert.ToDouble(limits["cpuPercent"]) * 100));
      Set(job, 15, rate);
    }

    var sa = new Security(); sa.Length = Marshal.SizeOf(typeof(Security)); sa.Inherit = 1;
    IntPtr childIn, childInWrite, childOut;
    Check(CreatePipe(out childIn, out childInWrite, ref sa, 0), "CreatePipe");
    Check(SetHandleInformation(childInWrite, 1, 0), "SetHandleInformation");
    Check(DuplicateHandle(GetCurrentProcess(), GetStdHandle(-12), GetCurrentProcess(), out childOut, 0, true, 2), "DuplicateHandle");

    // Only these two handles are inherited: never this host's command or event pipes.
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    IntPtr attributes = Marshal.AllocHGlobal(size);
    Check(InitializeProcThreadAttributeList(attributes, 1, 0, ref size), "InitializeProcThreadAttributeList");
    IntPtr handles = Marshal.AllocHGlobal(IntPtr.Size * 2);
    Marshal.WriteIntPtr(handles, 0, childIn); Marshal.WriteIntPtr(handles, IntPtr.Size, childOut);
    Check(UpdateProcThreadAttribute(attributes, 0, (IntPtr)0x20002, handles, (IntPtr)(IntPtr.Size * 2), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");

    var si = new StartupInfoEx(); si.Info.cb = Marshal.SizeOf(typeof(StartupInfoEx)); si.Attributes = attributes;
    si.Info.flags = 0x100; si.Info.stdin = childIn; si.Info.stdout = childOut; si.Info.stderr = childOut;
    var command = new StringBuilder();
    foreach (var a in (IEnumerable)spec["argv"]) { if (command.Length > 0) command.Append(' '); command.Append(Quote((string)a)); }
    var names = new List<string>();
    var env = (Dictionary<string, object>)spec["env"];
    foreach (var key in env.Keys) names.Add(key);
    names.Sort(StringComparer.OrdinalIgnoreCase);
    var block = new StringBuilder();
    foreach (var key in names) block.Append(key).Append('=').Append((string)env[key]).Append('\0');
    block.Append('\0');
    IntPtr envBlock = Marshal.StringToHGlobalUni(block.ToString());
    ProcessInfo pi;
    // suspended, unicode environment, extended startup info, no window
    Check(CreateProcess((string)((object[])new ArrayList((ICollection)spec["argv"]).ToArray())[0], command, IntPtr.Zero, IntPtr.Zero, true,
      0x4 | 0x400 | 0x80000 | 0x08000000, envBlock, (string)spec["cwd"], ref si, out pi), "CreateProcess");
    if (!AssignProcessToJobObject(job, pi.Process)) {
      var error = Marshal.GetLastWin32Error(); TerminateProcess(pi.Process, 1); throw new Win32Exception(error, "AssignProcessToJobObject");
    }
    CloseHandle(childIn); CloseHandle(childOut);
    var childStdin = new FileStream(new SafeFileHandle(childInWrite, true), FileAccess.Write);
    Check(ResumeThread(pi.Thread) != 0xFFFFFFFF, "ResumeThread");
    var clock = Stopwatch.StartNew();
    Emit("event", "started", "pid", pi.Pid);

    var reader = new Thread(() => {
      try {
        string line;
        while ((line = input.ReadLine()) != null) {
          var message = Json.Deserialize<Dictionary<string, object>>(line);
          if ((string)message["op"] == "stop") { stopReason = "requested"; }
          else if ((string)message["op"] == "in") {
            var bytes = Encoding.UTF8.GetBytes((string)message["data"] + "\n");
            // Never block the command loop on a child that does not read.
            ThreadPool.QueueUserWorkItem(_ => { try { lock (childStdin) { childStdin.Write(bytes, 0, bytes.Length); childStdin.Flush(); } } catch { } });
          }
        }
        stopReason = stopReason ?? "supervisor-gone";
      } catch { stopReason = stopReason ?? "supervisor-gone"; }
    });
    reader.IsBackground = true; reader.Start();

    long wallMs = limits.ContainsKey("wallMs") ? Convert.ToInt64(limits["wallMs"]) : long.MaxValue;
    string reason = null;
    while (reason == null) {
      if (WaitForSingleObject(pi.Process, 20) == 0) reason = "exited";
      else if (stopReason != null) reason = stopReason;
      else if (clock.ElapsedMilliseconds >= wallMs) reason = "wall-time";
    }
    uint code = 0;
    if (reason == "exited") GetExitCodeProcess(pi.Process, out code);
    // Whatever ended the root, nothing of its tree may stay.
    var left = Get<Accounting>(job, 1).ActiveProcesses;
    TerminateJobObject(job, 1);
    var confirm = Stopwatch.StartNew();
    var accounting = Get<Accounting>(job, 1);
    while (accounting.ActiveProcesses > 0 && confirm.ElapsedMilliseconds < 5000) { Thread.Sleep(10); accounting = Get<Accounting>(job, 1); }
    var peak = Get<ExtendedLimit>(job, 9).PeakJobMemoryUsed.ToUInt64();
    var stopped = accounting.ActiveProcesses == 0;
    if (stopped && spec.ContainsKey("receipt")) {
      try { File.WriteAllText((string)spec["receipt"], Json.Serialize(new Dictionary<string, object> {
        { "nonce", spec["nonce"] }, { "reason", reason }, { "evidence", "job-empty" } })); } catch { }
    }
    Emit("event", "exit", "reason", reason, "code", reason == "exited" ? (object)code : null, "stopped", stopped,
      "evidence", stopped ? "job-empty" : null, "leftoverProcesses", left, "totalProcesses", accounting.TotalProcesses,
      "cpuMs", (accounting.TotalUserTime + accounting.TotalKernelTime) / 10000, "peakMemoryBytes", peak, "wallMs", clock.ElapsedMilliseconds);
  }
}
'@
[UfdJobHost]::Run()
} catch {
  $message = [string]$_.Exception.Message
  if ($_.Exception.InnerException) { $message = [string]$_.Exception.InnerException.Message }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress @{ event = 'error'; message = $message }))
  exit 1
}
