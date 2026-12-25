// Windows functions that PowerShell has no command for. Loaded by common.psm1.
//   Rules    walks folders and says how each item must be protected; Fix corrects one item, Prove tests them all
//   Native   opens items, signs in as an account, and gives or removes logon rights
// Written for the C# 5 compiler that comes with Windows.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace Wla
{
    public enum Zone { Closed, Readable, Secured }   // Closed: shut to our accounts, but may contain an allowed folder

    /// <summary>One permission entry for one of our accounts.</summary>
    public sealed class Entry
    {
        public readonly SecurityIdentifier Account;
        public readonly bool Deny;
        public readonly int Mask;
        public Entry(string sid, bool deny, int mask) { Account = new SecurityIdentifier(sid); Deny = deny; Mask = mask; }
    }

    public sealed class Item
    {
        public string Path;
        public bool Folder;
        public Zone Zone;
        public bool Top;                      // the rules change here, so this item needs its own entries
        internal Item Parent;
        internal HashSet<string> OnDisk;      // our accounts' entries, as they are now
    }

    public sealed class Rules
    {
        public readonly Dictionary<Zone, Entry[]> Entries = new Dictionary<Zone, Entry[]>();
        public readonly HashSet<string> Skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        public readonly List<string> Problems = new List<string>();
        public readonly List<string> Locked = new List<string>();   // folders that another program keeps locked, so nobody can list them
        readonly HashSet<SecurityIdentifier> accounts;
        readonly HashSet<string> readable, secured;
        readonly Regex names;

        public Rules(string[] accountSids, string[] readableFolders, string[] securedPaths, string[] securedNames)
        {
            accounts = new HashSet<SecurityIdentifier>(accountSids.Select(sid => new SecurityIdentifier(sid)));
            readable = new HashSet<string>(readableFolders, StringComparer.OrdinalIgnoreCase);
            secured = new HashSet<string>(securedPaths, StringComparer.OrdinalIgnoreCase);
            // The same matching as nameMatcher in packages/shared/src/paths.ts
            names = securedNames.Length == 0 ? new Regex("(?!)") : new Regex("^(?:" + String.Join("|", securedNames.Select(name => Regex.Escape(name).Replace("\\*", ".*").Replace("\\?", "."))) + ")$",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Singleline);
            foreach (Zone zone in Enum.GetValues(typeof(Zone))) Entries[zone] = new Entry[0];
        }

        Zone ZoneOf(string path, Zone outer)
        {
            if (outer == Zone.Secured || secured.Contains(path) || names.IsMatch(Path.GetFileName(path))) return Zone.Secured;
            return readable.Contains(path) ? Zone.Readable : outer;
        }

        /// <summary>Each folder and everything in it. A folder is listed only after the caller has handled it.</summary>
        public IEnumerable<Item> Walk(string[] folders)
        {
            // Some of my folders are closed even to SYSTEM, which runs the daily check. Backup programs reach them in the same way
            Native.Enable("SeBackupPrivilege", "SeRestorePrivilege");
            foreach (string folder in folders)
            {
                var zone = Zone.Closed;
                for (string part = folder; part != null; part = Path.GetDirectoryName(part))
                    if (ZoneOf(part, Zone.Closed) == Zone.Secured) zone = Zone.Secured;
                var waiting = new Stack<Item>();
                waiting.Push(new Item { Path = folder, Folder = Native.IsFolder(folder), Zone = ZoneOf(folder, zone), Top = true });
                while (waiting.Count > 0)
                {
                    Item item = waiting.Pop();
                    yield return item;
                    if (!item.Folder) continue;
                    foreach (var child in List(item.Path))
                    {
                        if (Skip.Contains(child.Path)) continue;
                        child.Parent = item;
                        child.Zone = ZoneOf(child.Path, item.Zone);
                        child.Top = child.Zone != item.Zone;
                        waiting.Push(child);
                    }
                }
            }
        }

        List<Item> List(string folder)
        {
            var found = new List<Item>();
            string start = folder.TrimEnd('\\') + "\\";
            try
            {
                foreach (var entry in Native.List(start))
                {
                    // Links are left out: Windows checks the permissions of what a link points to, not of the link
                    if ((entry.Attributes & 0x400) != 0 && (entry.ReparseTag & 0x20000000) != 0) continue;
                    // Windows keeps both of these closed to ordinary accounts itself
                    if (start.Length == 3 && (entry.Name == "System Volume Information" || entry.Name.Equals("$Recycle.Bin", StringComparison.OrdinalIgnoreCase))) continue;
                    found.Add(new Item { Path = start + entry.Name, Folder = (entry.Attributes & 0x10) != 0 });
                }
            }
            catch (Win32Exception error)
            {
                if (error.NativeErrorCode == 32) Locked.Add(folder);
                else if (error.NativeErrorCode != 2 && error.NativeErrorCode != 3) Problems.Add(folder + ": " + error.Message);
            }
            return found;
        }

        /// <summary>Corrects one item. Returns true if it was changed, or would be with `whatIf`.</summary>
        public bool Fix(Item item, bool whatIf)
        {
            try
            {
                RawSecurityDescriptor now = Native.ReadPermissions(item.Path);
                var aces = now.DiscretionaryAcl == null ? new List<GenericAce>() : now.DiscretionaryAcl.Cast<GenericAce>().ToList();
                var own = aces.OfType<CommonAce>().Where(ace => accounts.Contains(ace.SecurityIdentifier)).ToList();
                bool noInheritance = (now.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
                // An "allow" set directly on an item beats an inherited "deny", so such an item needs its own "deny"
                bool otherAllow = now.DiscretionaryAcl == null ||
                    aces.Except(own).Any(ace => !ace.IsInherited && ace.AceType != AceType.AccessDenied && (ace.AceFlags & AceFlags.InheritOnly) == 0);

                Entry[] wanted = item.Top ? Entries[item.Zone]
                    : noInheritance || otherAllow ? Entries[item.Zone].Where(entry => entry.Deny).ToArray()
                    : new Entry[0];
                bool ownRight = Text(own.Where(ace => !ace.IsInherited)).SetEquals(Text(wanted));
                // A moved file keeps the entries of its old folder until its permissions are written again
                bool inheritedRight = noInheritance || item.Parent == null || item.Parent.OnDisk == null ||
                    Text(own.Where(ace => ace.IsInherited)).SetEquals(item.Parent.OnDisk);
                bool change = !(ownRight && inheritedRight);
                if (change && !whatIf)
                {
                    Native.WritePermissions(item.Path, Combine(now, own, wanted, item.Folder));
                    own = Native.ReadPermissions(item.Path).DiscretionaryAcl.OfType<CommonAce>().Where(ace => accounts.Contains(ace.SecurityIdentifier)).ToList();
                }
                item.OnDisk = Text(own);
                return change;
            }
            catch (Win32Exception error)
            {
                if (error.NativeErrorCode != 2 && error.NativeErrorCode != 3) Problems.Add(item.Path + ": " + error.Message);
                return false;
            }
        }

        // Windows leaves out an inherited entry that another one already covers, so entries are added up before comparing
        static HashSet<string> Text(IEnumerable<CommonAce> aces)
        {
            return Text(aces.Select(ace => new Entry(ace.SecurityIdentifier.Value, ace.AceType == AceType.AccessDenied, ace.AccessMask)));
        }
        static HashSet<string> Text(IEnumerable<Entry> entries)
        {
            return new HashSet<string>(entries.GroupBy(entry => (entry.Deny ? "deny " : "allow ") + entry.Account.Value)
                .Select(same => same.Key + " " + same.Aggregate(0, (all, entry) => all | entry.Mask)));
        }

        // Every entry of other accounts is copied over untouched
        static RawAcl Combine(RawSecurityDescriptor now, List<CommonAce> own, Entry[] wanted, bool folder)
        {
            var result = new RawAcl(now.DiscretionaryAcl == null ? (byte)2 : now.DiscretionaryAcl.Revision, 16);
            if (now.DiscretionaryAcl == null) // no list at all means everyone may do everything, so keep saying that
                result.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x1F01FF, new SecurityIdentifier(WellKnownSidType.WorldSid, null), false, null));
            else
                foreach (GenericAce ace in now.DiscretionaryAcl)
                    if (ace.IsInherited || !own.Contains(ace)) result.InsertAce(result.Count, ace);
            var flags = folder ? AceFlags.ObjectInherit | AceFlags.ContainerInherit : AceFlags.None;
            int firstInherited = result.Cast<GenericAce>().Count(ace => !ace.IsInherited);
            // The order Windows expects: "deny" first, then "allow", then what is inherited
            foreach (Entry entry in wanted.OrderBy(entry => entry.Deny))
                result.InsertAce(entry.Deny ? 0 : firstInherited, new CommonAce(flags,
                    entry.Deny ? AceQualifier.AccessDenied : AceQualifier.AccessAllowed, entry.Mask, entry.Account, false, null));
            return result;
        }

        /// <summary>Opens every item as every account. Returns how many tries were made, and adds those that wrongly worked to `opened`.</summary>
        public long Prove(IEnumerable<Item> items, Dictionary<string, IntPtr> signedIn, List<string> opened)
        {
            var forbidden = new Dictionary<Zone, KeyValuePair<IntPtr, int>[]>();
            foreach (var zone in Entries)
                forbidden[zone.Key] = signedIn.Select(account => new KeyValuePair<IntPtr, int>(account.Value,
                    zone.Value.Where(entry => entry.Deny && entry.Account.Value == account.Key).Aggregate(0, (all, entry) => all | entry.Mask))).ToArray();
            long tries = 0;
            Parallel.ForEach(items, new ParallelOptions { MaxDegreeOfParallelism = Math.Max(1, Environment.ProcessorCount / 2) }, item =>
            {
                foreach (var account in forbidden[item.Zone])
                {
                    if (account.Value == 0) continue;
                    Interlocked.Increment(ref tries);
                    // Seeing that a file exists comes with being able to list its folder, so 0x100080 (attributes, wait) does not count
                    if ((Native.RightsAs(account.Key, item.Path) & account.Value & ~0x100080) != 0) lock (opened) opened.Add(item.Path);
                }
            });
            // What is inside a locked folder is unknown. That is accepted only where no account gets into the folder itself
            foreach (string folder in Locked.Where(folder => signedIn.Values.Any(token => (Native.RightsAs(token, folder) & ~0x100080) != 0)).ToList())
            {
                Locked.Remove(folder);
                Problems.Add(folder + ": locked by another program");
            }
            return tries;
        }
    }

    public static class Native
    {
        const int ReadPermission = 0x20000, WritePermission = 0x40000, MaximumAllowed = 0x02000000, Everything = 0x1F01FF;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode, Pack = 4)]
        public struct Found
        {
            public uint Attributes;
            long created, read, written;
            uint sizeHigh, sizeLow;
            public uint ReparseTag;
            uint reserved;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] string shortName;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ObjectInfo { public uint Attributes; public uint Granted; uint handles, pointers, r0, r1, r2, r3, r4, r5, r6, r7, r8, r9; }
        [StructLayout(LayoutKind.Sequential)]
        struct LsaText { public ushort Length, Size; public IntPtr Buffer; }
        [StructLayout(LayoutKind.Sequential)]
        struct LsaAttributes { public int Length; IntPtr root, name; uint attributes; IntPtr descriptor, quality; }

        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string path, int access, int share, IntPtr security, int disposition, int flags, IntPtr template);
        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr FindFirstFileExW(string path, int level, out Found found, int search, IntPtr filter, int flags);
        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool FindNextFileW(IntPtr handle, out Found found);
        [DllImport("kernel32")] static extern bool FindClose(IntPtr handle);
        [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern int GetFileAttributesW(string path);
        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern int GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, int size, int flags);
        [DllImport("advapi32", SetLastError = true)]
        static extern bool GetKernelObjectSecurity(SafeFileHandle handle, int parts, byte[] descriptor, int size, out int needed);
        [DllImport("advapi32")]
        static extern int SetSecurityInfo(SafeFileHandle handle, int type, int parts, IntPtr owner, IntPtr group, byte[] dacl, IntPtr sacl);
        [DllImport("ntdll")]
        static extern int NtQueryObject(SafeFileHandle handle, int kind, out ObjectInfo info, int size, IntPtr returned);
        [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool LogonUserW(string user, string domain, IntPtr password, int type, int provider, out IntPtr token);
        [DllImport("advapi32", SetLastError = true)] static extern bool ImpersonateLoggedOnUser(IntPtr token);
        [DllImport("advapi32", SetLastError = true)] static extern bool RevertToSelf();
        [DllImport("advapi32")] static extern int LsaOpenPolicy(IntPtr system, ref LsaAttributes attributes, int access, out IntPtr policy);
        [DllImport("advapi32")] static extern int LsaAddAccountRights(IntPtr policy, byte[] sid, LsaText[] rights, int count);
        [DllImport("advapi32")] static extern int LsaRemoveAccountRights(IntPtr policy, byte[] sid, bool all, LsaText[] rights, int count);
        [DllImport("advapi32")] static extern int LsaNtStatusToWinError(int status);
        [DllImport("advapi32")] static extern int LsaClose(IntPtr policy);

        [StructLayout(LayoutKind.Sequential, Pack = 4)] struct Privilege { public int Count; public long Id; public int State; }
        [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LookupPrivilegeValueW(string system, string name, out long id);
        [DllImport("advapi32", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
        [DllImport("advapi32", SetLastError = true)]
        static extern bool AdjustTokenPrivileges(IntPtr token, bool none, ref Privilege wanted, int size, IntPtr before, IntPtr needed);

        /// <summary>Switches on rights that this program has but that Windows leaves off. A right it does not have stays off.</summary>
        public static void Enable(params string[] names)
        {
            IntPtr token;
            if (!OpenProcessToken(new IntPtr(-1), 0x28, out token)) throw new Win32Exception();
            try
            {
                foreach (string name in names)
                {
                    var wanted = new Privilege { Count = 1, State = 2 };
                    if (!LookupPrivilegeValueW(null, name, out wanted.Id) || !AdjustTokenPrivileges(token, false, ref wanted, 0, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
                }
            }
            finally { CloseHandle(token); }
        }

        // The prefix allows paths longer than 260 characters
        static string Long(string path) { return "\\\\?\\" + path; }

        // 0x02000000 also opens folders; 0x00200000 opens the item itself instead of following a link
        static SafeFileHandle Open(string path, int access, int flags = 0x02200000)
        {
            return CreateFileW(Long(path), access, 7, IntPtr.Zero, 3, flags, IntPtr.Zero);
        }

        public static bool IsFolder(string path)
        {
            int attributes = GetFileAttributesW(Long(path));
            if (attributes == -1) throw new Win32Exception();
            return (attributes & 0x10) != 0;
        }

        /// <summary>The real location behind any links.</summary>
        public static string RealPath(string path)
        {
            using (var handle = Open(path, 0, 0x02000000))
            {
                var text = new StringBuilder(32768);
                if (handle.IsInvalid || GetFinalPathNameByHandleW(handle, text, text.Capacity, 0) == 0) throw new Win32Exception();
                return text.ToString().Substring(4);
            }
        }

        public static IEnumerable<Found> List(string folder)
        {
            Found found;
            IntPtr handle = FindFirstFileExW(Long(folder) + "*", 1, out found, 0, IntPtr.Zero, 2);
            if (handle == new IntPtr(-1)) throw new Win32Exception();
            try
            {
                do if (found.Name != "." && found.Name != "..") yield return found; while (FindNextFileW(handle, out found));
                if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception(); // 18: no more files
            }
            finally { FindClose(handle); }
        }

        public static RawSecurityDescriptor ReadPermissions(string path)
        {
            using (var handle = Open(path, ReadPermission))
            {
                if (handle.IsInvalid) throw new Win32Exception();
                int size;
                var bytes = new byte[1024];
                while (!GetKernelObjectSecurity(handle, 4, bytes, bytes.Length, out size))
                {
                    if (Marshal.GetLastWin32Error() != 122) throw new Win32Exception(); // 122: needs more room
                    bytes = new byte[size];
                }
                return new RawSecurityDescriptor(bytes, 0);
            }
        }

        /// <summary>Writes the entries, and Windows passes them on to everything inside a folder.</summary>
        public static void WritePermissions(string path, RawAcl entries)
        {
            var bytes = new byte[entries.BinaryLength];
            entries.GetBinaryForm(bytes, 0);
            using (var handle = Open(path, ReadPermission | WritePermission))
            {
                if (handle.IsInvalid) throw new Win32Exception();
                int error = SetSecurityInfo(handle, 1, 4, IntPtr.Zero, IntPtr.Zero, bytes, IntPtr.Zero);
                if (error != 0) throw new Win32Exception(error);
            }
        }

        /// <summary>What Windows really lets an account do with an item, found by opening it as that account.</summary>
        public static int RightsAs(IntPtr token, string path, int again = 20)
        {
            int error = 0;
            if (!ImpersonateLoggedOnUser(token)) throw new Win32Exception();
            SafeFileHandle handle;
            try
            {
                handle = Open(path, MaximumAllowed);
                error = Marshal.GetLastWin32Error();
            }
            finally { if (!RevertToSelf()) Environment.FailFast("Could not return to the original account"); }
            using (handle)
            {
                ObjectInfo info;
                if (!handle.IsInvalid)
                    return NtQueryObject(handle, 0, out info, Marshal.SizeOf(typeof(ObjectInfo)), IntPtr.Zero) == 0 ? (int)info.Granted : Everything;
            }
            if (error == 5) return 0;                                                     // access denied
            if (error == 2 || error == 3)
            {
                if (GetFileAttributesW(Long(path)) == -1) return 0;                       // deleted meanwhile
                if (again > 0) { Thread.Sleep(5); return RightsAs(token, path, again - 1); } // a program was just replacing it
            }
            return Everything;                                                            // not proven closed, so it counts as open
        }

        public static IntPtr SignIn(string account, System.Security.SecureString password)
        {
            IntPtr text = Marshal.SecureStringToGlobalAllocUnicode(password), token;
            try
            {
                // As a scheduled task does (4); the test accounts may only sign in directly (2)
                if (LogonUserW(account, ".", text, 4, 0, out token) || LogonUserW(account, ".", text, 2, 0, out token)) return token;
                throw new Win32Exception();
            }
            finally { Marshal.ZeroFreeGlobalAllocUnicode(text); }
        }
        public static void SignOut(IntPtr token) { CloseHandle(token); }

        /// <summary>Gives or removes logon rights, such as SeBatchLogonRight.</summary>
        public static void SetLogonRights(string account, string[] rights, bool give)
        {
            var sid = new SecurityIdentifier(account);
            var bytes = new byte[sid.BinaryLength];
            sid.GetBinaryForm(bytes, 0);
            var texts = rights.Select(right => new LsaText { Length = (ushort)(right.Length * 2), Size = (ushort)(right.Length * 2 + 2), Buffer = Marshal.StringToHGlobalUni(right) }).ToArray();
            var attributes = new LsaAttributes { Length = Marshal.SizeOf(typeof(LsaAttributes)) };
            IntPtr policy = IntPtr.Zero;
            try
            {
                int status = LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x810, out policy); // look up names, create accounts
                if (status == 0) status = give ? LsaAddAccountRights(policy, bytes, texts, texts.Length) : LsaRemoveAccountRights(policy, bytes, false, texts, texts.Length);
                int error = LsaNtStatusToWinError(status);
                if (error != 0 && !(error == 2 && !give)) throw new Win32Exception(error); // 2: the account had no such right
            }
            finally
            {
                if (policy != IntPtr.Zero) LsaClose(policy);
                foreach (var text in texts) Marshal.FreeHGlobal(text.Buffer);
            }
        }
    }
}
