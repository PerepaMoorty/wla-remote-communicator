"""Runs one Python program inside an app container and a job object, and ends everything it started.

The runner sends one line of JSON on stdin and keeps stdin open. If stdin closes, because the runner stopped the job
or died, the program is ended. If this process dies, Windows ends the program. The result is one line of JSON on stdout.
"""
import ctypes as c, ctypes.wintypes as w, json, msvcrt, os, shutil, subprocess, sys, threading, time, uuid

MB = 1024 * 1024
MAX_PROCESSES = 16
KEEP_OUTPUT = 100_000  # bytes; the runner shortens the text further

# Runs in the container before the program. Windows points the temporary folder at the container's own profile, which is
# deleted below. Python makes its temporary folders private to the user, which would shut the container itself out.
PREPARE = """import os, sys
for name in ("TEMP", "TMP", "LOCALAPPDATA", "APPDATA"): os.environ[name] = os.path.join(os.getcwd(), "tmp")
_mkdir = os.mkdir
os.mkdir = lambda path, mode=0o777, **more: _mkdir(path, **more)
"""

kernel = c.WinDLL("kernel32", use_last_error=True)
advapi = c.WinDLL("advapi32", use_last_error=True)
userenv = c.WinDLL("userenv")
kernel.CreateJobObjectW.restype = w.HANDLE
kernel.CreateJobObjectW.argtypes = [c.c_void_p, w.LPCWSTR]
kernel.SetInformationJobObject.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD]
kernel.QueryInformationJobObject.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.c_void_p]
kernel.TerminateJobObject.argtypes = [w.HANDLE, w.UINT]
kernel.UpdateProcThreadAttribute.argtypes = [c.c_void_p, w.DWORD, c.c_size_t, c.c_void_p, c.c_size_t, c.c_void_p, c.c_void_p]
kernel.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
kernel.GetExitCodeProcess.argtypes = [w.HANDLE, c.POINTER(w.DWORD)]
advapi.ConvertSidToStringSidW.argtypes = [c.c_void_p, c.POINTER(w.LPWSTR)]
advapi.ConvertStringSidToSidW.argtypes = [w.LPCWSTR, c.POINTER(c.c_void_p)]


class BasicLimits(c.Structure):
    _fields_ = [("ProcessTime", c.c_int64), ("JobTime", c.c_int64), ("Flags", w.DWORD), ("MinSet", c.c_size_t),
                ("MaxSet", c.c_size_t), ("ActiveProcesses", w.DWORD), ("Affinity", c.c_size_t), ("Priority", w.DWORD), ("Scheduling", w.DWORD)]


class Limits(c.Structure):
    _fields_ = [("Basic", BasicLimits), ("Io", c.c_uint64 * 6), ("ProcessMemory", c.c_size_t), ("JobMemory", c.c_size_t),
                ("PeakProcess", c.c_size_t), ("PeakJob", c.c_size_t)]


class SidAndAttributes(c.Structure):
    _fields_ = [("Sid", c.c_void_p), ("Attributes", w.DWORD)]


class Capabilities(c.Structure):
    _fields_ = [("Sid", c.c_void_p), ("List", c.c_void_p), ("Count", w.DWORD), ("Reserved", w.DWORD)]


class Startup(c.Structure):
    _fields_ = [("cb", w.DWORD), ("r1", w.LPWSTR), ("desktop", w.LPWSTR), ("title", w.LPWSTR)] + \
               [(f"n{i}", w.DWORD) for i in range(7)] + [("flags", w.DWORD), ("show", w.WORD), ("cb2", w.WORD), ("r2", c.c_void_p),
                ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE), ("attributes", c.c_void_p)]


class ProcessInfo(c.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]


def check(ok):
    if not ok:
        raise c.WinError(c.get_last_error())
    return ok


def create_job(memory):
    job = check(kernel.CreateJobObjectW(None, None))
    limits = Limits()
    # End everything when the job closes, no crash dialogs, below-normal priority, total memory, number of processes
    limits.Basic.Flags = 0x2000 | 0x400 | 0x20 | 0x200 | 0x8
    limits.Basic.Priority = 0x4000
    limits.Basic.ActiveProcesses = MAX_PROCESSES
    limits.JobMemory = memory
    check(kernel.SetInformationJobObject(job, 9, c.byref(limits), c.sizeof(limits)))
    ui = w.DWORD(0xFF)  # no clipboard, other windows, display settings or signing out
    check(kernel.SetInformationJobObject(job, 4, c.byref(ui), c.sizeof(ui)))
    return job


def start(spec, container, job, stdin, stdout, stderr):
    """Starts Python in the container. It is in the job object from its first instruction."""
    internet = c.c_void_p()
    check(advapi.ConvertStringSidToSidW("S-1-15-3-1", c.byref(internet)))  # internetClient: outgoing, public addresses
    allowed = SidAndAttributes(internet.value, 4)
    capabilities = Capabilities(container.value, c.addressof(allowed), 1, 0) if spec["internet"] else Capabilities(container.value, None, 0, 0)
    jobs = (w.HANDLE * 1)(job)
    handles = (w.HANDLE * 3)(stdin, stdout, stderr)
    for handle in handles:
        os.set_handle_inheritable(handle, True)

    size = c.c_size_t()
    kernel.InitializeProcThreadAttributeList(None, 3, 0, c.byref(size))
    attributes = c.create_string_buffer(size.value)
    check(kernel.InitializeProcThreadAttributeList(attributes, 3, 0, c.byref(size)))
    # The container, the job object, and the only handles the program may inherit
    for number, value in ((0x20009, capabilities), (0x2000D, jobs), (0x20002, handles)):
        check(kernel.UpdateProcThreadAttribute(attributes, 0, number, c.byref(value), c.sizeof(value), None, None))

    startup, info = Startup(), ProcessInfo()
    startup.cb, startup.flags = c.sizeof(startup), 0x100
    startup.stdin, startup.stdout, startup.stderr = handles
    startup.attributes = c.addressof(attributes)
    line = c.create_unicode_buffer(subprocess.list2cmdline([sys.executable, "-I", "-X", "utf8", "-c", PREPARE + spec["code"], *spec["args"]]))
    environment = c.create_unicode_buffer("".join(f"{name}={value}\0" for name, value in sorted(spec["env"].items())) + "\0")
    # Extended start-up information, no window, Unicode environment
    check(kernel.CreateProcessW(sys.executable, line, None, None, True, 0x80000 | 0x08000000 | 0x400, environment,
                                spec["folder"], c.byref(startup), c.byref(info)))
    return info.process


def folder_size(folder):
    """Bytes in a folder. Links are not followed."""
    total = 0
    folders = [folder]
    while folders:
        try:
            with os.scandir(folders.pop()) as entries:
                for entry in entries:
                    if entry.is_junction() or entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        folders.append(entry.path)
                    else:
                        total += entry.stat(follow_symlinks=False).st_size
        except OSError:
            pass  # removed by the program while we were looking
    return total


def disk_full(folder, limit, free_before, job):
    """Whether the job uses too much disk, also where a file list does not show it: hidden streams, deleted files still open."""
    if folder_size(folder) > limit:
        return True
    counts = (c.c_uint64 * 12)()
    check(kernel.QueryInformationJobObject(job, 8, c.byref(counts), c.sizeof(counts), None))
    written, free = counts[10], shutil.disk_usage(folder).free
    # Another program may be using the disk, so the job must have written that much itself, or the disk is nearly full
    return (written > limit and free_before - free > limit + 1024 * MB) or free < min(10 * 1024 * MB, free_before / 2)


class Collector(threading.Thread):
    """Reads everything the program prints, so it never blocks, and keeps only the start or the end."""

    def __init__(self, keep_end):
        super().__init__(daemon=True)
        read, write = os.pipe()
        self.read, self.write, self.keep_end, self.kept, self.cut = read, write, keep_end, b"", False
        self.start()

    def run(self):
        while data := os.read(self.read, 65536):
            joined = self.kept + data if self.keep_end or len(self.kept) < KEEP_OUTPUT else self.kept
            self.cut = self.cut or len(self.kept) + len(data) > KEEP_OUTPUT
            self.kept = joined[-KEEP_OUTPUT:] if self.keep_end else joined[:KEEP_OUTPUT]


def icacls(folder, *args):
    subprocess.run([os.path.join(os.environ["SystemRoot"], "System32", "icacls.exe"), folder, *args, "/Q"],
                   check=True, capture_output=True, stdin=subprocess.DEVNULL, creationflags=0x08000000)


def main():
    spec = json.loads(sys.stdin.readline())
    cancelled = threading.Event()
    threading.Thread(target=lambda: (sys.stdin.read(), cancelled.set()), daemon=True).start()

    # A new container for every job, so no job can open another's folder
    name = c.c_wchar_p(f"wla.{uuid.uuid4().hex}")
    container = c.c_void_p()
    code = userenv.CreateAppContainerProfile(name, name, name, None, 0, c.byref(container))
    if code:
        raise OSError(f"the container could not be made ({code & 0xFFFFFFFF:#x})")
    # Its profile folder would be a second place to write, outside the disk limit
    shutil.rmtree(os.path.join(os.environ["LOCALAPPDATA"], "Packages", name.value))
    text = w.LPWSTR()
    check(advapi.ConvertSidToStringSidW(container, c.byref(text)))
    sid = "*" + text.value

    folder, disk = spec["folder"], spec["diskMB"] * MB
    grants = [(folder, "M")] + [(path, "RX") for path in spec["readOnly"]]
    job = create_job(spec["memoryMB"] * MB)
    output, errors = Collector(False), Collector(True)
    stopped = None
    exit_code = w.DWORD()
    try:
        for path, right in grants:
            icacls(path, "/grant", f"{sid}:(OI)(CI){right}")
        free = shutil.disk_usage(folder).free
        with open(os.devnull, "rb") as nothing:
            process = start(spec, container, job, *(msvcrt.get_osfhandle(f) for f in (nothing.fileno(), output.write, errors.write)))
        os.close(output.write)
        os.close(errors.write)
        deadline = time.monotonic() + spec["seconds"]
        while not stopped and kernel.WaitForSingleObject(process, 250) == 0x102:
            if cancelled.is_set():
                stopped = "cancelled"
            elif time.monotonic() > deadline:
                stopped = "time"
            elif disk_full(folder, disk, free, job):
                stopped = "disk"
        if not stopped and folder_size(folder) > disk:
            stopped = "disk"
    finally:
        kernel.TerminateJobObject(job, 1)
        for path, _ in grants:
            icacls(path, "/remove:g", sid)
        userenv.DeleteAppContainerProfile(name)
    kernel.WaitForSingleObject(process, 5_000)
    kernel.GetExitCodeProcess(process, c.byref(exit_code))
    peak = Limits()
    kernel.QueryInformationJobObject(job, 9, c.byref(peak), c.sizeof(peak), None)
    for collector in (output, errors):
        collector.join(5)
    print(json.dumps({
        "exitCode": exit_code.value, "stopped": stopped,
        "output": output.kept.decode("utf-8", "replace"), "outputCut": output.cut,
        "errors": errors.kept.decode("utf-8", "replace"),
        "memoryFull": peak.PeakJob > spec["memoryMB"] * MB * 0.95,
    }), flush=True)


try:
    main()
except Exception as error:
    print(json.dumps({"failed": f"{type(error).__name__}: {error}"}), flush=True)
os._exit(0)  # do not wait for the thread that is still reading stdin
