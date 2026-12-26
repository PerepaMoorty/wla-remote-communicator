// Windows functions that PowerShell has no command for. Loaded by common.psm1.
//   Rules    walks folders and says how each item must be protected; Fix corrects the items, Prove tests them
//   Changes  what was created, moved or given other permissions since an earlier moment, from the journal that Windows keeps
//   Native   opens items, signs in as an account, and gives or removes logon rights
// Written for the C# 5 compiler that comes with Windows.
using System;
using System.Collections.Concurrent;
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
        internal bool ReadOnly;
        internal string Kind;                 // its permissions, as text: items of the same kind are treated the same by Windows
        internal List<Item> Inside;           // the only items to handle in this folder; null means all of them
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

        /// <summary>Where to begin for each folder and everything in it.</summary>
        public Item[] Start(string[] folders)
        {
            // Some of my folders are closed even to SYSTEM, which runs the daily check. Backup programs reach them in the same way
            Native.Enable("SeBackupPrivilege", "SeRestorePrivilege");
            return folders.Select(folder =>
            {
                var zone = Zone.Closed;
                for (string part = folder; part != null; part = Path.GetDirectoryName(part))
                    if (ZoneOf(part, Zone.Closed) == Zone.Secured) zone = Zone.Secured;
                return new Item { Path = folder, Folder = Native.IsFolder(folder), Zone = ZoneOf(folder, zone), Top = true };
            }).ToArray();
        }

        /// <summary>The same, but only for what changed and the folders above it.</summary>
        public Item[] Start(string[] folders, Changes changes)
        {
            Item[] top = Start(folders);
            var known = new Dictionary<string, Item>(StringComparer.OrdinalIgnoreCase);
            foreach (Item item in top) { item.Inside = new List<Item>(); known[item.Path] = item; }
            foreach (var change in changes.Paths)
            {
                Item item = Place(change.Key, known);
                if (item != null && change.Value) item.Inside = null;    // moved: everything inside kept its old permissions
            }
            return top;
        }

        Item Place(string path, Dictionary<string, Item> known)
        {
            Item item;
            if (path == null) return null;
            if (known.TryGetValue(path, out item)) return item;
            known[path] = null;                                          // not in these folders, gone, or a link
            if (Skip.Contains(path)) return null;
            Item parent = Place(Path.GetDirectoryName(path), known);
            if (parent == null) return null;
            Native.Found? found;
            try { found = Native.Find(path); }
            catch (Win32Exception error) { NotListed(parent.Path, error); return null; }
            if (found == null || !Wanted(found.Value, parent.Path)) return null;
            item = Child(parent, found.Value);
            item.Inside = new List<Item>();
            if (parent.Inside != null) parent.Inside.Add(item);          // otherwise all of the parent is handled already
            return known[path] = item;
        }

        /// <summary>Hands each item to `handle`, on several threads. A folder's contents follow only after the folder itself.</summary>
        void Each(Item[] top, Action<Item> handle)
        {
            var waiting = new Stack<Item>(top);
            int busy = 0;
            Exception failed = null;
            ThreadStart work = () =>
            {
                while (true)
                {
                    Item item;
                    lock (waiting)
                    {
                        while (waiting.Count == 0 && busy > 0 && failed == null) Monitor.Wait(waiting);
                        if (waiting.Count == 0 || failed != null) return;
                        item = waiting.Pop();
                        busy++;
                    }
                    var folders = new List<Item>();
                    try
                    {
                        if (item.Parent == null || item.Folder) handle(item);
                        if (item.Folder)
                            foreach (Item child in item.Inside ?? List(item))
                                if (child.Folder) folders.Add(child); else handle(child);
                    }
                    catch (Exception error) { failed = error; }
                    lock (waiting)
                    {
                        foreach (Item folder in folders) waiting.Push(folder);
                        busy--;
                        Monitor.PulseAll(waiting);
                    }
                }
            };
            var threads = Enumerable.Range(0, Threads).Select(n => new Thread(work)).ToList();
            threads.ForEach(thread => thread.Start());
            threads.ForEach(thread => thread.Join());
            if (failed != null) throw new InvalidOperationException(failed.Message, failed);
        }
        public static int Threads = Math.Max(1, Environment.ProcessorCount / 2);

        List<Item> List(Item folder)
        {
            var found = new List<Item>();
            try
            {
                foreach (var entry in Native.List(folder.Path.TrimEnd('\\') + "\\"))
                {
                    if (!Wanted(entry, folder.Path)) continue;
                    Item child = Child(folder, entry);
                    if (!Skip.Contains(child.Path)) found.Add(child);
                }
            }
            catch (Win32Exception error) { NotListed(folder.Path, error); }
            return found;
        }

        void NotListed(string folder, Win32Exception error)
        {
            if (error.NativeErrorCode == 32) lock (Locked) { if (!Locked.Contains(folder)) Locked.Add(folder); }
            else if (error.NativeErrorCode != 2 && error.NativeErrorCode != 3) lock (Problems) Problems.Add(folder + ": " + error.Message);
        }

        static bool Wanted(Native.Found entry, string folder)
        {
            // Links are left out: Windows checks the permissions of what a link points to, not of the link
            if ((entry.Attributes & 0x400) != 0 && (entry.ReparseTag & 0x20000000) != 0) return false;
            // Windows keeps both of these closed to ordinary accounts itself
            return folder.Length != 3 || (entry.Name != "System Volume Information" && !entry.Name.Equals("$Recycle.Bin", StringComparison.OrdinalIgnoreCase));
        }

        Item Child(Item parent, Native.Found entry)
        {
            var child = new Item { Path = parent.Path.TrimEnd('\\') + "\\" + entry.Name, Folder = (entry.Attributes & 0x10) != 0, ReadOnly = (entry.Attributes & 1) != 0, Parent = parent };
            child.Zone = ZoneOf(child.Path, parent.Zone);
            child.Top = child.Zone != parent.Zone;
            return child;
        }

        /// <summary>Corrects all items. Returns those that were changed, or would be with `whatIf`.</summary>
        public List<Item> Fix(Item[] top, bool whatIf)
        {
            var changed = new List<Item>();
            Each(top, item => { if (Fix(item, whatIf)) lock (changed) changed.Add(item); });
            return changed;
        }

        readonly ConcurrentDictionary<Tuple<string, HashSet<string>, Zone, bool>, HashSet<string>> right = new ConcurrentDictionary<Tuple<string, HashSet<string>, Zone, bool>, HashSet<string>>();
        bool Fix(Item item, bool whatIf)
        {
            try
            {
                byte[] bytes = Native.ReadDescriptor(item.Path, 4);
                // Most items look exactly like one that was right already, in a folder like that one
                var same = Tuple.Create(Convert.ToBase64String(bytes), item.Parent == null ? null : item.Parent.OnDisk, item.Zone, item.Top);
                if (right.TryGetValue(same, out item.OnDisk)) return false;
                var now = new RawSecurityDescriptor(bytes, 0);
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
                if (!change) item.OnDisk = right.GetOrAdd(same, item.OnDisk);
                return change;
            }
            catch (Win32Exception error)
            {
                if (error.NativeErrorCode != 2 && error.NativeErrorCode != 3) lock (Problems) Problems.Add(item.Path + ": " + error.Message);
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

        /// <summary>
        /// Finds out for every item what every account may do with it, and adds the items that are wrongly open to `opened`.
        /// Windows decides that from the permissions alone, so of all items with exactly the same ones only the first few are really opened.
        /// </summary>
        public long Prove(Item[] top, Dictionary<string, IntPtr> signedIn, List<string> opened)
        {
            var forbidden = new Dictionary<Zone, KeyValuePair<IntPtr, int>[]>();
            foreach (var zone in Entries)
                forbidden[zone.Key] = signedIn.Select(account => new KeyValuePair<IntPtr, int>(account.Value,
                    zone.Value.Where(entry => entry.Deny && entry.Account.Value == account.Key).Aggregate(0, (all, entry) => all | entry.Mask))).ToArray();
            var results = new ConcurrentDictionary<Tuple<string, string, IntPtr>, Result>();
            long tries = 0;
            Each(top, item =>
            {
                item.Kind = KindOf(item);
                foreach (var account in forbidden[item.Zone])
                {
                    if (account.Value == 0) continue;
                    Interlocked.Increment(ref tries);
                    // Seeing that a file exists comes with being able to list its folder, so 0x100080 (attributes, wait) does not count
                    if ((Rights(item, account.Key, results) & account.Value & ~0x100080) != 0) lock (opened) opened.Add(item.Path);
                }
            });
            // What is inside a locked folder is unknown. That is accepted only where no account gets into the folder itself
            foreach (string folder in Locked.Where(folder => signedIn.Values.Any(token => Native.RightsAs(token, folder) != Native.Gone && (Native.RightsAs(token, folder) & ~0x100080) != 0)).ToList())
            {
                Locked.Remove(folder);
                Problems.Add(folder + ": locked by another program");
            }
            return tries;
        }

        const int Samples = 3;
        sealed class Result { public int Rights, Seen; }
        public long Opens;                    // how often an item was really opened

        // The folder counts too, because it can allow deleting what is in it. So does "read-only", which hides the right to write.
        int Rights(Item item, IntPtr account, ConcurrentDictionary<Tuple<string, string, IntPtr>, Result> results)
        {
            Result result = item.Kind == null || item.Parent == null || item.Parent.Kind == null ? null
                : results.GetOrAdd(Tuple.Create(item.Kind, item.Parent.Kind, account), key => new Result());
            if (result != null) lock (result) if (result.Seen >= Samples) return result.Rights;
            Interlocked.Increment(ref Opens);
            int rights = Native.RightsAs(account, item.Path);
            if (rights == Native.Gone) return 0;
            // "Everything" can also mean "not proven closed", and permissions can change meanwhile. Neither says anything about other items
            if (result != null && rights != Native.Everything && KindOf(item) == item.Kind) lock (result) { result.Rights |= rights; result.Seen++; }
            return rights;
        }

        readonly ConcurrentDictionary<string, string> kinds = new ConcurrentDictionary<string, string>();
        string KindOf(Item item)
        {
            try
            {
                string kind = (item.Folder ? "folder " : "file ") + (item.ReadOnly ? "read-only " : "") + Convert.ToBase64String(Native.ReadDescriptor(item.Path, 0x77));
                return kinds.GetOrAdd(kind, kind);                       // one copy of each text, instead of one for every item
            }
            catch (Win32Exception) { return null; }                      // unknown, so it is always really opened
        }
    }

    /// <summary>
    /// What was created, moved, linked or given other permissions since `Read` was called with an earlier position.
    /// Windows notes all of this itself for each drive, but only keeps the latest part.
    /// </summary>
    public sealed class Changes
    {
        // Created, permissions changed, moved or renamed (new name), another name for the same file, turned into a link or back
        const uint Created = 0x100, Permissions = 0x800, Moved = 0x2000, Named = 0x10000, Link = 0x100000;
        /// <summary>Each changed item, and whether everything inside it must be handled too.</summary>
        public readonly Dictionary<string, bool> Paths = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);

        /// <summary>For each drive, the position up to which `Read` has read.</summary>
        public readonly Dictionary<string, string> Next = new Dictionary<string, string>();

        /// <summary>The current position in the journal of a drive such as "C:", as "journal:position".</summary>
        public static string Position(string drive)
        {
            using (var volume = Native.OpenVolume(drive)) { var now = Native.Journal(volume); return now[0] + ":" + now[2]; }
        }

        /// <summary>Adds what changed on a drive since `position`. False if the journal does not reach back that far.</summary>
        public bool Read(string drive, string position)
        {
            using (var volume = Native.OpenVolume(drive))
            {
                long[] now = Native.Journal(volume);                     // its number, the oldest position and the next one
                Next[drive] = now[0] + ":" + now[2];
                var parts = position.Split(':');
                long from = long.Parse(parts[1]);
                if (long.Parse(parts[0]) != now[0] || from < now[1] || from > now[2]) return false;
                var changed = new Dictionary<long, Dictionary<string, bool>>();
                var bytes = new byte[1 << 20];
                while (from < now[2])
                {
                    int size = Native.ReadJournal(volume, now[0], from, Created | Permissions | Moved | Named | Link, bytes);
                    if (size < 0) return false;                          // overwritten while it was being read
                    long next = BitConverter.ToInt64(bytes, 0);
                    if (next <= from) break;
                    from = next;
                    for (int at = 8; at < size; at += BitConverter.ToInt32(bytes, at))
                    {
                        long parent = BitConverter.ToInt64(bytes, at + 16);
                        uint reason = BitConverter.ToUInt32(bytes, at + 40);
                        bool folder = (BitConverter.ToUInt32(bytes, at + 52) & 0x10) != 0;
                        string name = Encoding.Unicode.GetString(bytes, at + BitConverter.ToUInt16(bytes, at + 58), BitConverter.ToUInt16(bytes, at + 56));
                        Dictionary<string, bool> names;
                        if (!changed.TryGetValue(parent, out names)) changed[parent] = names = new Dictionary<string, bool>();
                        bool before;
                        names.TryGetValue(name, out before);
                        names[name] = before || (folder && (reason & (Permissions | Moved | Link)) != 0);
                    }
                }
                foreach (var folder in changed)
                {
                    string path = Native.PathOf(volume, folder.Key);     // where that folder is now
                    if (path == null) continue;                          // deleted, with everything in it
                    foreach (var name in folder.Value)
                    {
                        string full = path.TrimEnd('\\') + "\\" + name.Key;
                        bool before;
                        Paths.TryGetValue(full, out before);
                        Paths[full] = before || name.Value;
                    }
                }
                return true;
            }
        }
    }

    public static class Native
    {
        const int ReadPermission = 0x20000, WritePermission = 0x40000, MaximumAllowed = 0x02000000;
        internal const int Everything = 0x1F01FF, Gone = -1;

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

        /// <summary>One item, or null if it does not exist.</summary>
        internal static Found? Find(string path)
        {
            Found found;
            IntPtr handle = FindFirstFileExW(Long(path), 1, out found, 0, IntPtr.Zero, 0);
            if (handle != new IntPtr(-1)) { FindClose(handle); return found; }
            int error = Marshal.GetLastWin32Error();
            if (error == 2 || error == 3) return null;
            throw new Win32Exception(error);
        }

        public static RawSecurityDescriptor ReadPermissions(string path) { return new RawSecurityDescriptor(ReadDescriptor(path, 4), 0); }

        // parts: 4 is the list of entries; 0x77 is everything that decides about access, such as the owner
        internal static byte[] ReadDescriptor(string path, int parts)
        {
            using (var handle = Open(path, ReadPermission))
            {
                if (handle.IsInvalid) throw new Win32Exception();
                int size;
                var bytes = new byte[1024];
                while (!GetKernelObjectSecurity(handle, parts, bytes, bytes.Length, out size))
                {
                    if (Marshal.GetLastWin32Error() != 122) throw new Win32Exception(); // 122: needs more room
                    bytes = new byte[size];
                }
                Array.Resize(ref bytes, size);
                return bytes;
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
                if (GetFileAttributesW(Long(path)) == -1) return Gone;                    // deleted meanwhile
                if (again > 0) { Thread.Sleep(5); return RightsAs(token, path, again - 1); } // a program was just replacing it
            }
            return Everything;                                                            // not proven closed, so it counts as open
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FileId { public int Size, Type; public long Id, High; }
        [DllImport("kernel32", SetLastError = true)]
        static extern bool DeviceIoControl(SafeFileHandle volume, int code, byte[] input, int inputSize, byte[] output, int outputSize, out int size, IntPtr wait);
        [DllImport("kernel32", SetLastError = true)]
        static extern SafeFileHandle OpenFileById(SafeFileHandle volume, ref FileId id, int access, int share, IntPtr security, int flags);

        internal static SafeFileHandle OpenVolume(string drive)
        {
            var volume = CreateFileW("\\\\.\\" + drive, unchecked((int)0x80000000), 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (volume.IsInvalid) throw new Win32Exception();
            return volume;
        }

        /// <summary>The number of the drive's journal, its oldest position and its next one.</summary>
        internal static long[] Journal(SafeFileHandle volume)
        {
            int size;
            var data = new byte[80];
            if (!DeviceIoControl(volume, 0x900F4, null, 0, data, data.Length, out size, IntPtr.Zero)) throw new Win32Exception();
            return new[] { BitConverter.ToInt64(data, 0), BitConverter.ToInt64(data, 8), BitConverter.ToInt64(data, 16) };
        }

        /// <summary>Fills `output` with the next position and the records before it. -1 if that part no longer exists.</summary>
        internal static int ReadJournal(SafeFileHandle volume, long journal, long from, uint reasons, byte[] output)
        {
            int size;
            var input = new byte[40];
            BitConverter.GetBytes(from).CopyTo(input, 0);
            BitConverter.GetBytes(reasons).CopyTo(input, 8);
            BitConverter.GetBytes(journal).CopyTo(input, 32);
            if (DeviceIoControl(volume, 0x900BB, input, input.Length, output, output.Length, out size, IntPtr.Zero)) return size;
            int error = Marshal.GetLastWin32Error();
            if (error == 1181 || error == 1178 || error == 1179) return -1;       // overwritten, being deleted, or switched off
            throw new Win32Exception(error);
        }

        /// <summary>Where the folder with this number is now, or null if it was deleted.</summary>
        internal static string PathOf(SafeFileHandle volume, long id)
        {
            var wanted = new FileId { Size = 24, Id = id };
            using (var handle = OpenFileById(volume, ref wanted, 0, 7, IntPtr.Zero, 0x02200000))
            {
                if (handle.IsInvalid)
                {
                    int error = Marshal.GetLastWin32Error();
                    if (error == 87 || error == 2 || error == 3) return null;
                    throw new Win32Exception(error);
                }
                var text = new StringBuilder(32768);
                if (GetFinalPathNameByHandleW(handle, text, text.Capacity, 0) == 0) throw new Win32Exception();
                return text.ToString().Substring(4);
            }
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
