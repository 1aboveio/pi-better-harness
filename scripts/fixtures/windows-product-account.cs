using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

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
}
