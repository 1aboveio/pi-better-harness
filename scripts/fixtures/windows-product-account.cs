using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.Principal;
using System.Text;
using System.Threading;

// Fixture-only native calls. Profile creation also follows the winvm bootstrap path.
public static class WindowsProductFixtureAccount {
    [StructLayout(LayoutKind.Sequential)]
    struct Attributes {
        public int length;
        public IntPtr root, name;
        public int flags;
        public IntPtr security, quality;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct LsaString { public ushort length, maximum; public IntPtr text; }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int CreateProfile(string sid, string user, StringBuilder path, uint length);
    [DllImport("advapi32.dll")]
    static extern uint LsaOpenPolicy(IntPtr system, ref Attributes attributes, uint access, out IntPtr policy);
    [DllImport("advapi32.dll")]
    static extern uint LsaEnumerateAccountRights(IntPtr policy, byte[] sid, out IntPtr rights, out uint count);
    [DllImport("advapi32.dll")]
    static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, ref LsaString right, uint count);
    [DllImport("advapi32.dll")]
    static extern uint LsaRemoveAccountRights(IntPtr policy, byte[] sid, byte all, ref LsaString right, uint count);
    [DllImport("advapi32.dll")]
    static extern uint LsaFreeMemory(IntPtr memory);
    [DllImport("advapi32.dll")]
    static extern uint LsaClose(IntPtr policy);
    [DllImport("advapi32.dll")]
    static extern int LsaNtStatusToWinError(uint status);

    static void Check(uint status) {
        if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status));
    }

    static IntPtr OpenPolicy(uint access) {
        var attributes = new Attributes { length = Marshal.SizeOf(typeof(Attributes)) };
        IntPtr policy;
        Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, access, out policy));
        return policy;
    }

    static byte[] SidBytes(string value) {
        var sid = new SecurityIdentifier(value);
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        return bytes;
    }

    public static string InitializeProfile(string sid, string user) {
        var path = new StringBuilder(260);
        int result = CreateProfile(sid, user, path, (uint)path.Capacity);
        if (result != 0) Marshal.ThrowExceptionForHR(result);
        return path.ToString();
    }

    public static string[] Rights(string sid) {
        const uint ObjectNameNotFound = 0xc0000034;
        var account = SidBytes(sid);
        var policy = OpenPolicy(0x800); // POLICY_LOOKUP_NAMES
        try {
            IntPtr rights;
            uint count;
            uint status = LsaEnumerateAccountRights(policy, account, out rights, out count);
            if (status == ObjectNameNotFound) return new string[0];
            Check(status);
            try {
                var result = new string[count];
                int size = Marshal.SizeOf(typeof(LsaString));
                for (int i = 0; i < result.Length; i++) {
                    var value = (LsaString)Marshal.PtrToStructure(IntPtr.Add(rights, i * size), typeof(LsaString));
                    result[i] = Marshal.PtrToStringUni(value.text, value.length / 2);
                }
                return result;
            } finally { if (rights != IntPtr.Zero) LsaFreeMemory(rights); }
        } finally { LsaClose(policy); }
    }

    public static void SetBatchLogon(string sid, bool grant) {
        var account = SidBytes(sid);
        var policy = OpenPolicy(0x810); // POLICY_LOOKUP_NAMES | POLICY_CREATE_ACCOUNT
        const string name = "SeBatchLogonRight";
        var right = new LsaString {
            length = (ushort)(name.Length * 2), maximum = (ushort)((name.Length + 1) * 2),
            text = Marshal.StringToHGlobalUni(name)
        };
        try {
            Check(grant ? LsaAddAccountRights(policy, account, ref right, 1)
                        : LsaRemoveAccountRights(policy, account, 0, ref right, 1));
        } finally { Marshal.FreeHGlobal(right.text); LsaClose(policy); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProfileInfo {
        public int size, flags;
        public string user, path, defaultPath, server, policy;
        public IntPtr profile;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo {
        public int size;
        public string reserved, desktop, title;
        public int x, y, xSize, ySize, xCountChars, yCountChars, fillAttribute, flags;
        public short showWindow, reservedSize;
        public IntPtr reservedBytes, stdin, stdout, stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx { public StartupInfo startup; public IntPtr attributes; }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }

    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public uint activeProcessLimit;
        public UIntPtr affinity;
        public uint priority, schedulingClass;
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JobAccounting {
        public long userTime, kernelTime, periodUserTime, periodKernelTime;
        public uint pageFaults, totalProcesses, activeProcesses, terminatedProcesses;
    }

    [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
    static extern bool LogonUserW(string user, string domain, IntPtr password, int logonType, int provider, out IntPtr token);
    [DllImport("userenv.dll", SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
    static extern bool LoadUserProfileW(IntPtr token, ref ProfileInfo profile);
    [DllImport("userenv.dll", SetLastError = true)]
    static extern bool UnloadUserProfile(IntPtr token, IntPtr profile);
    [DllImport("userenv.dll", SetLastError = true)]
    static extern bool CreateEnvironmentBlock(out IntPtr environment, IntPtr token, bool inherit);
    [DllImport("userenv.dll")]
    static extern bool DestroyEnvironmentBlock(IntPtr environment);
    [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUserW(IntPtr token, string application, StringBuilder command,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment,
        string directory, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobLimits limits, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out JobAccounting info, int length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr attributes, uint flags, IntPtr attribute, IntPtr value,
        IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static Win32Exception LastError(string operation) {
        int code = Marshal.GetLastWin32Error();
        return new Win32Exception(code, operation + " failed (" + code + "): " + new Win32Exception(code).Message);
    }

    static uint ActiveProcesses(IntPtr job) {
        const int BasicAccountingInformation = 1;
        JobAccounting info;
        if (!QueryInformationJobObject(job, BasicAccountingInformation, out info, Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero))
            throw LastError("QueryInformationJobObject");
        return info.activeProcesses;
    }

    static bool WaitForEmptyJob(IntPtr job, Stopwatch elapsed, int timeoutMs) {
        while (ActiveProcesses(job) != 0) {
            long remaining = timeoutMs - elapsed.ElapsedMilliseconds;
            if (remaining <= 0) return false;
            Thread.Sleep((int)Math.Min(remaining, 100));
        }
        return true;
    }

    static ProcessInfo StartInJob(IntPtr token, IntPtr job, IntPtr environment, string root,
        IntPtr input, IntPtr output) {
        const int JobListAttribute = 0x0002000d;
        const int HandleListAttribute = 0x00020002, UseStdHandles = 0x100;
        const uint ExtendedStartupInfo = 0x00080000, UnicodeEnvironment = 0x00000400, NoWindow = 0x08000000;
        bool capture = output != IntPtr.Zero;
        int count = capture ? 2 : 1;
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, count, 0, ref size);
        if (size == IntPtr.Zero) throw LastError("Size process attributes");
        IntPtr attributes = Marshal.AllocHGlobal(checked(size.ToInt32() + 3 * IntPtr.Size));
        try {
            if (!InitializeProcThreadAttributeList(attributes, count, 0, ref size)) throw LastError("Initialize process attributes");
            try {
                // Assign at creation so the fixture cannot run outside its job even if the owner exits.
                IntPtr jobList = IntPtr.Add(attributes, size.ToInt32());
                Marshal.WriteIntPtr(jobList, job);
                if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(JobListAttribute), jobList,
                        new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw LastError("Set process job attribute");
                var startup = new StartupInfoEx {
                    startup = new StartupInfo { size = Marshal.SizeOf(typeof(StartupInfoEx)), desktop = "" },
                    attributes = attributes
                };
                if (capture) {
                    // Only these two handles cross the token boundary. The sink
                    // and read end remain private to the LocalSystem task.
                    IntPtr handles = IntPtr.Add(jobList, IntPtr.Size);
                    Marshal.WriteIntPtr(handles, input);
                    Marshal.WriteIntPtr(handles, IntPtr.Size, output);
                    if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(HandleListAttribute), handles,
                            new IntPtr(2 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw LastError("Set fixture pipe handles");
                    startup.startup.flags = UseStdHandles;
                    startup.startup.stdin = input;
                    startup.startup.stdout = startup.startup.stderr = output;
                }
                string system = Environment.GetFolderPath(Environment.SpecialFolder.System);
                string cmd = Path.Combine(system, "cmd.exe");
                string shell = Path.Combine(system, @"WindowsPowerShell\v1.0\powershell.exe");
                var command = new StringBuilder("\"" + cmd + "\" /d /s /c \"\"" + shell +
                    "\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ordinary-launch\\windows-product-child.ps1" +
                    (capture ? "\"" : " > out.log 2> err.log\""));
                ProcessInfo process;
                if (!CreateProcessAsUserW(token, cmd, command, IntPtr.Zero, IntPtr.Zero, capture,
                        ExtendedStartupInfo | UnicodeEnvironment | NoWindow, environment, root, ref startup, out process))
                    throw LastError("CreateProcessAsUserW");
                return process;
            } finally { DeleteProcThreadAttributeList(attributes); }
        } finally { Marshal.FreeHGlobal(attributes); }
    }

    public sealed class RunResult {
        public int? ExitCode;
        public string Failure, CleanupFailure;
        public bool ProfileReleased;
    }

    public static RunResult RunProduct(string user, string domain, string sid, SecureString password, string root,
        int timeoutMs, int cleanupMs, string timeline) {
        const int BatchLogon = 4, DefaultProvider = 0, NoProfileUi = 1;
        const int ExtendedLimitInformation = 9;
        const uint KillOnJobClose = 0x2000, WaitTimeout = 258;
        var result = new RunResult();
        IntPtr token = IntPtr.Zero, environment = IntPtr.Zero, job = IntPtr.Zero;
        var profile = new ProfileInfo { size = Marshal.SizeOf(typeof(ProfileInfo)), flags = NoProfileUi, user = user };
        bool loaded = false, drained = true;
        AnonymousPipeServerStream pipe = null, stdin = null;
        WindowsCorporateCapture capture = null;
        var ownerClock = Stopwatch.StartNew();
        try {
            WindowsCorporateCapture.Owner(timeline, "batch-logon", "start", 0, null);
            IntPtr clear = Marshal.SecureStringToGlobalAllocUnicode(password);
            try {
                if (!LogonUserW(user, domain, clear, BatchLogon, DefaultProvider, out token)) throw LastError("LogonUserW (batch)");
            } finally { Marshal.ZeroFreeGlobalAllocUnicode(clear); }
            using (var identity = new WindowsIdentity(token)) {
                if (identity.User.Value != sid) throw new InvalidOperationException("Batch token SID did not match the fixture account.");
            }
            WindowsCorporateCapture.Owner(timeline, "batch-logon", "end", ownerClock.ElapsedMilliseconds, null);
            ownerClock.Restart();
            WindowsCorporateCapture.Owner(timeline, "profile-load", "start", 0, null);
            if (!LoadUserProfileW(token, ref profile)) throw LastError("LoadUserProfileW");
            loaded = true;
            WindowsCorporateCapture.Owner(timeline, "profile-load", "end", ownerClock.ElapsedMilliseconds, null);
            if (!CreateEnvironmentBlock(out environment, token, false)) throw LastError("CreateEnvironmentBlock");
            job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
            if (job == IntPtr.Zero) throw LastError("CreateJobObjectW");
            var limits = new JobLimits { flags = KillOnJobClose };
            if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JobLimits))))
                throw LastError("Set job limits");

            if (!String.IsNullOrEmpty(timeline)) {
                try {
                    pipe = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
                    stdin = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
                    capture = new WindowsCorporateCapture(pipe, timeline);
                } catch (Exception error) {
                    if (!(error is IOException) && !(error is UnauthorizedAccessException)) throw;
                    if (WindowsCorporateCapture.EmbeddedEnabled(timeline)) throw;
                    if (pipe != null) pipe.Dispose();
                    if (stdin != null) stdin.Dispose();
                    pipe = stdin = null;
                    WindowsCorporateCapture.Owner(timeline, "pipe-capture", "unavailable", 0, null);
                }
            }
            var elapsed = Stopwatch.StartNew();
            WindowsCorporateCapture.Owner(timeline, "ordinary-process", "start", 0, null);
            ProcessInfo process;
            try {
                try {
                    process = StartInJob(token, job, environment, root,
                        stdin == null ? IntPtr.Zero : stdin.ClientSafePipeHandle.DangerousGetHandle(),
                        pipe == null ? IntPtr.Zero : pipe.ClientSafePipeHandle.DangerousGetHandle());
                } catch (Win32Exception error) {
                    if (capture == null || Array.IndexOf(new int[] { 5, 6, 50, 87, 1314 }, error.NativeErrorCode) < 0) throw;
                    if (WindowsCorporateCapture.EmbeddedEnabled(timeline)) throw;
                    // The native create failed before starting a process. Fall
                    // back to the original launch without collecting its files.
                    WindowsCorporateCapture.Owner(timeline, "pipe-capture", "unavailable", 0, error.NativeErrorCode);
                    process = StartInJob(token, job, environment, root, IntPtr.Zero, IntPtr.Zero);
                }
            } finally {
                if (pipe != null) pipe.DisposeLocalCopyOfClientHandle();
                if (stdin != null) stdin.Dispose();
            }
            drained = false;
            CloseHandle(process.thread);
            try {
                uint wait = WaitForSingleObject(process.process, (uint)Math.Max(0, timeoutMs - elapsed.ElapsedMilliseconds));
                if (wait == WaitTimeout) throw new TimeoutException("Ordinary Windows product process timed out.");
                if (wait != 0) throw LastError("Wait for ordinary product process");
                int exitCode;
                if (!GetExitCodeProcess(process.process, out exitCode)) throw LastError("Read ordinary product exit code");
                result.ExitCode = exitCode;
                WindowsCorporateCapture.Owner(timeline, "ordinary-process", "end", elapsed.ElapsedMilliseconds, exitCode);
            } finally { CloseHandle(process.process); }
            if (result.ExitCode == 0) {
                drained = WaitForEmptyJob(job, elapsed, timeoutMs);
                if (!drained) throw new TimeoutException("Ordinary Windows product descendants survived the fixture deadline.");
            }
        } catch (Exception error) {
            result.Failure = error.Message;
            WindowsCorporateCapture.Owner(timeline, "profile-owner", "failed", ownerClock.ElapsedMilliseconds, error.HResult);
        }
        finally {
            ownerClock.Restart();
            WindowsCorporateCapture.Owner(timeline, "job-drain-and-profile-release", "start", 0, null);
            if (!drained) {
                try {
                    if (ActiveProcesses(job) != 0 && !TerminateJobObject(job, 1)) throw LastError("Terminate ordinary product job");
                    drained = WaitForEmptyJob(job, Stopwatch.StartNew(), cleanupMs);
                    if (!drained) throw new TimeoutException("Ordinary Windows product job did not drain after termination.");
                } catch (Exception error) { result.CleanupFailure = error.Message; }
            }
            if (job != IntPtr.Zero) CloseHandle(job);
            if (environment != IntPtr.Zero) DestroyEnvironmentBlock(environment);
            // Release only the reference acquired by this call, after the ordinary process tree exits.
            if (loaded && drained) {
                result.ProfileReleased = UnloadUserProfile(token, profile.profile);
                if (!result.ProfileReleased) result.CleanupFailure = LastError("UnloadUserProfile").Message;
            }
            if (token != IntPtr.Zero) CloseHandle(token);
            // Use the existing owner cleanup allowance after the process job closes.
            if (capture != null && !capture.Finish((int)Math.Min(500, Math.Max(0, cleanupMs - ownerClock.ElapsedMilliseconds))))
                WindowsCorporateCapture.Owner(timeline, "pipe-capture", "pending", 0, null);
            WindowsCorporateCapture.Owner(timeline, "job-drain-and-profile-release",
                result.CleanupFailure == null ? "end" : "failed", ownerClock.ElapsedMilliseconds, null);
        }
        return result;
    }
}
