using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;

public static class MsixPlacement
{
    [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IApplicationActivationManager
    {
        [PreserveSig]
        int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
            [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
    }

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoInitializeEx(IntPtr reserved, uint apartment);

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern void CoUninitialize();

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint context,
        ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IApplicationActivationManager manager);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetCurrentPackageFamilyName(ref int length, StringBuilder name);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetPackageFullName(IntPtr process, ref int length, StringBuilder name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] limits, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    public static uint Activate(string appUserModelId)
    {
        const uint apartmentThreaded = 2;
        const uint localServer = 4;
        const uint noErrorUI = 2;
        CheckActivationHResult(CoInitializeEx(IntPtr.Zero, apartmentThreaded), "CoInitializeEx");
        try
        {
            var clsid = new Guid("45ba127d-10a8-46ea-8ab7-56ea9078943c");
            var iid = typeof(IApplicationActivationManager).GUID;
            IApplicationActivationManager manager;
            CheckActivationHResult(CoCreateInstance(ref clsid, IntPtr.Zero, localServer, ref iid, out manager),
                "CoCreateInstance(ApplicationActivationManager)");
            try
            {
                uint pid;
                CheckActivationHResult(manager.ActivateApplication(appUserModelId, null, noErrorUI, out pid),
                    "IApplicationActivationManager.ActivateApplication");
                return pid;
            }
            finally { Marshal.ReleaseComObject(manager); }
        }
        finally { CoUninitialize(); }
    }

    private static void CheckActivationHResult(int hr, string operation)
    {
        if (hr < 0)
            throw new COMException(operation + " failed: " + Marshal.GetExceptionForHR(hr).Message, hr);
    }

    private static string PackageOf(Process process)
    {
        var name = new StringBuilder(256);
        int length = name.Capacity;
        int error = GetPackageFullName(process.Handle, ref length, name);
        if (error != 0)
            throw new Win32Exception(error, string.Format("GetPackageFullName failed for PID {0} (Win32 error {1}): {2}",
                process.Id, error, new Win32Exception(error).Message));
        return name.ToString();
    }

    private static int RunManagedServer(string install)
    {
        // The fixture provides unique log paths in its private state directory.
        string logs = Environment.GetEnvironmentVariable("PI_MSIX_MANAGED_LOG");
        string serverDir = Environment.GetEnvironmentVariable("PI_SERVER_DIR");
        if (String.IsNullOrEmpty(logs) || !Path.IsPathRooted(logs) ||
            String.IsNullOrEmpty(serverDir) || !Directory.Exists(serverDir)) return 2;
        using (var log = new StreamWriter(logs + ".launcher.log"))
        using (var self = Process.GetCurrentProcess())
        {
            log.AutoFlush = true;
            IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
            bool jobContainsSelf = false;
            try
            {
                // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
                var limits = new byte[144];
                BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
                if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length) ||
                    !AssignProcessToJobObject(job, self.Handle))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot contain the packaged Server tree");
                jobContainsSelf = true;

                string entry = Path.Combine(install, "runtime", "src", "cli.ts");
                string observer = new Uri(Path.Combine(install, "msix-managed-observe.mjs")).AbsoluteUri;
                var start = new ProcessStartInfo(Path.Combine(install, "node.exe"),
                    "--no-global-search-paths --no-compilation-cache --import \"" + observer + "\" \"" + entry + "\" --agent pi");
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                start.WorkingDirectory = serverDir;
                start.RedirectStandardOutput = true;
                start.RedirectStandardError = true;
                foreach (string variable in new[] { "NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE", "NODE_V8_COVERAGE" })
                    start.EnvironmentVariables.Remove(variable);

                string package = PackageOf(self);
                log.WriteLine("Launcher PID {0}, package {1}, Node {2}, entry {3}", self.Id, package, start.FileName, entry);
                using (var node = Process.Start(start))
                using (var stdout = File.Create(logs + ".stdout.log"))
                using (var stderr = File.Create(logs + ".stderr.log"))
                {
                    var copyOut = node.StandardOutput.BaseStream.CopyToAsync(stdout);
                    var copyErr = node.StandardError.BaseStream.CopyToAsync(stderr);
                    string nodePackage = PackageOf(node);
                    log.WriteLine("Guardian PID {0}, package {1}", node.Id, nodePackage);
                    if (nodePackage != package) throw new InvalidOperationException("Guardian lost package identity");
                    if (!node.WaitForExit(360000) || !Task.WaitAll(new Task[] { copyOut, copyErr }, 5000))
                        throw new TimeoutException("Packaged Server or its log streams did not exit before the deadline");
                    log.WriteLine("Guardian exit code: " + node.ExitCode);
                    return node.ExitCode;
                }
            }
            catch (Exception failure) { log.WriteLine(failure); return 1; }
            finally {
                // Closing the sole job handle also terminates this launcher. Let Windows
                // close it at process exit so the launcher preserves its exit code.
                if (job != IntPtr.Zero && !jobContainsSelf) CloseHandle(job);
            }
        }
    }

    // Keep alias evidence separate from the argument-free AUMID activation.
    public static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--managed-server")
            return RunManagedServer(AppDomain.CurrentDomain.BaseDirectory);
        string recordName = args.Length == 1 && args[0] == "--alias-probe" ? "placement-alias" : "placement";
        var family = new StringBuilder(256);
        int length = family.Capacity;
        int error = GetCurrentPackageFamilyName(ref length, family);
        if (error != 0) return error;

        string state = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Packages", family.ToString(), "LocalState");
        Directory.CreateDirectory(state);
        string install = AppDomain.CurrentDomain.BaseDirectory;
        string package = "";
        string nodePackage = "";
        int nodePid = 0;
        int exitCode = 1;
        using (var self = Process.GetCurrentProcess())
        using (var identity = WindowsIdentity.GetCurrent())
        {
            using (var log = new StreamWriter(Path.Combine(state, recordName + ".log")))
            {
                log.AutoFlush = true;
                log.WriteLine("Launcher PID {0}, SID {1}, session {2}, directory {3}",
                    self.Id, identity.User.Value, self.SessionId, install);
                try
                {
                    package = PackageOf(self);
                    log.WriteLine("Launcher package: " + package);
                    var start = new ProcessStartInfo(Path.Combine(install, "node.exe"),
                        "--no-global-search-paths \"" + Path.Combine(install, "msix-placement.mjs") + "\"");
                    start.UseShellExecute = false;
                    start.CreateNoWindow = true;
                    start.WorkingDirectory = state;
                    start.RedirectStandardOutput = true;
                    start.RedirectStandardError = true;
                    foreach (string variable in new[] { "NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE", "NODE_V8_COVERAGE" })
                        start.EnvironmentVariables.Remove(variable);

                    using (var node = Process.Start(start))
                    {
                        try
                        {
                            nodePid = node.Id;
                            nodePackage = PackageOf(node);
                            log.WriteLine("Node PID {0}, package: {1}", nodePid, nodePackage);
                            if (nodePackage != package)
                                throw new InvalidOperationException("Node did not inherit the launcher's package identity.");

                            var stdout = node.StandardOutput.ReadToEndAsync();
                            var stderr = node.StandardError.ReadToEndAsync();
                            if (!node.WaitForExit(20000))
                                throw new TimeoutException("Packaged Node did not exit within 20 seconds.");
                            if (!Task.WaitAll(new Task[] { stdout, stderr }, 2000))
                                throw new TimeoutException("Packaged Node output did not close within 2 seconds of exit.");
                            if (stdout.Result.Length != 0) log.WriteLine(stdout.Result.TrimEnd());
                            if (stderr.Result.Length != 0) log.WriteLine("Node stderr: " + stderr.Result.TrimEnd());
                            exitCode = node.ExitCode;
                            log.WriteLine("Node exit code: " + exitCode);
                        }
                        catch (Exception failure)
                        {
                            log.WriteLine(failure);
                            try
                            {
                                if (!node.HasExited)
                                {
                                    node.Kill();
                                    if (!node.WaitForExit(3000))
                                        throw new TimeoutException("Node did not exit after termination.");
                                }
                            }
                            catch (Exception cleanup) { log.WriteLine("Node cleanup failure: " + cleanup); }
                        }
                    }
                }
                catch (Exception failure) { log.WriteLine(failure); }
            }
            string pending = Path.Combine(state, recordName + ".result.tmp");
            File.WriteAllLines(pending, new[] {
                "launcherPid=" + self.Id,
                "sid=" + identity.User.Value,
                "sessionId=" + self.SessionId,
                "packageFullName=" + package,
                "nodePid=" + nodePid,
                "nodePackageFullName=" + nodePackage,
                "exitCode=" + exitCode,
            });
            File.Move(pending, Path.Combine(state, recordName + ".result"));
        }
        return exitCode;
    }
}
