"""Runs one saved command and makes sure that it ends, whatever its script does.

The script itself can do almost nothing. It has a token that cannot read my profile or write anywhere, low integrity, and
a job object: one process, little memory and processor time, no other windows, no keystrokes. It asks for things by
printing a line, and only the actions below exist. This program carries them out and undoes them at the end.

desktop sends one line of JSON on stdin and keeps stdin open. If stdin closes, because of "off" or because desktop died,
the command ends. If this program dies, Windows ends the script and lets the laptop sleep again. The one thing Windows
does not undo is the volume, so that is written to a file first, and {"restore": true} puts it back.
Events go out on stdout, one line of JSON each.
"""
import ctypes as c, ctypes.wintypes as w, json, msvcrt, os, queue, re, subprocess, sys, threading, time

MB = 1024 * 1024
ONCE_SECONDS = 30
LASTING_SECONDS = 24 * 3600  # a forgotten command ends by itself
MAX_REQUESTS = 20  # in a minute
MAX_LINE = 200

kernel = c.WinDLL("kernel32", use_last_error=True)
advapi = c.WinDLL("advapi32", use_last_error=True)
user32 = c.WinDLL("user32", use_last_error=True)
ole32 = c.WinDLL("ole32")
powrprof = c.WinDLL("powrprof")
for function in (kernel.GetCurrentProcess, kernel.CreateJobObjectW, kernel.PowerCreateRequest, user32.CreateWindowExW):
    function.restype = w.HANDLE
kernel.CreateJobObjectW.argtypes = [c.c_void_p, w.LPCWSTR]
kernel.SetInformationJobObject.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD]
kernel.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
kernel.TerminateJobObject.argtypes = [w.HANDLE, w.UINT]
kernel.TerminateProcess.argtypes = [w.HANDLE, w.UINT]
kernel.ResumeThread.argtypes = [w.HANDLE]
kernel.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
kernel.GetExitCodeProcess.argtypes = [w.HANDLE, c.POINTER(w.DWORD)]
kernel.PowerSetRequest.argtypes = [w.HANDLE, c.c_int]
advapi.OpenProcessToken.argtypes = [w.HANDLE, w.DWORD, c.POINTER(w.HANDLE)]
advapi.GetTokenInformation.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.POINTER(w.DWORD)]
advapi.SetTokenInformation.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD]
advapi.ConvertStringSidToSidW.argtypes = [w.LPCWSTR, c.POINTER(c.c_void_p)]
advapi.CreateRestrictedToken.argtypes = [w.HANDLE, w.DWORD, w.DWORD, c.c_void_p, w.DWORD, c.c_void_p, w.DWORD, c.c_void_p, c.POINTER(w.HANDLE)]
advapi.CreateProcessAsUserW.argtypes = [w.HANDLE, w.LPCWSTR, w.LPWSTR, c.c_void_p, c.c_void_p, w.BOOL, w.DWORD, c.c_void_p, w.LPCWSTR, c.c_void_p, c.c_void_p]
user32.SendMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]


class SidAndAttributes(c.Structure):
    _fields_ = [("Sid", c.c_void_p), ("Attributes", w.DWORD)]


class Groups(c.Structure):
    _fields_ = [("Count", w.DWORD), ("First", SidAndAttributes)]


class Limits(c.Structure):  # JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    _fields_ = [("ProcessTime", c.c_int64), ("JobTime", c.c_int64), ("Flags", w.DWORD), ("MinSet", c.c_size_t),
                ("MaxSet", c.c_size_t), ("ActiveProcesses", w.DWORD), ("Affinity", c.c_size_t), ("Priority", w.DWORD),
                ("Scheduling", w.DWORD), ("Io", c.c_uint64 * 6), ("ProcessMemory", c.c_size_t), ("JobMemory", c.c_size_t),
                ("PeakProcess", c.c_size_t), ("PeakJob", c.c_size_t)]


class Startup(c.Structure):
    _fields_ = [("cb", w.DWORD), ("r1", w.LPWSTR), ("desktop", w.LPWSTR), ("title", w.LPWSTR)] + \
               [(f"n{i}", w.DWORD) for i in range(7)] + [("flags", w.DWORD), ("show", w.WORD), ("cb2", w.WORD),
                ("r2", c.c_void_p), ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE)]


class ProcessInfo(c.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]


class LastInput(c.Structure):
    _fields_ = [("size", w.UINT), ("time", w.DWORD)]


class Reason(c.Structure):  # REASON_CONTEXT with a simple text
    _fields_ = [("Version", w.ULONG), ("Flags", w.DWORD), ("Text", w.LPWSTR), ("Rest", c.c_byte * 24)]


class Guid(c.Structure):
    _fields_ = [("a", w.DWORD), ("b", w.WORD), ("c", w.WORD), ("d", c.c_ubyte * 8)]

    def __init__(self, text):
        ole32.CLSIDFromString(w.LPCWSTR(text), c.byref(self))


class Failed(Exception):
    """Something about the script that I should read."""


def check(ok):
    if not ok:
        raise c.WinError(c.get_last_error())
    return ok


def say(**event):
    print(json.dumps(event), flush=True)


# ---------- the closed place the script runs in ----------
def sid(text):
    result = c.c_void_p()
    check(advapi.ConvertStringSidToSidW(text, c.byref(result)))
    return result.value


def closed_token():
    """My own token, but a file or program opens only if every user may open it too. My files do not."""
    mine, closed, size = w.HANDLE(), w.HANDLE(), w.DWORD()
    check(advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0xF01FF, c.byref(mine)))
    advapi.GetTokenInformation(mine, 28, None, 0, c.byref(size))
    session = c.create_string_buffer(size.value)
    check(advapi.GetTokenInformation(mine, 28, session, size, c.byref(size)))
    # This session, needed to start at all; Everyone; RESTRICTED; Users, which Windows and Python need.
    # So a script can read what every account on the laptop may read, such as C:\dev, but nothing in my profile.
    groups = [Groups.from_buffer(session).First.Sid, sid("S-1-1-0"), sid("S-1-5-12"), sid("S-1-5-32-545")]
    allowed = (SidAndAttributes * 4)(*[SidAndAttributes(group, 0) for group in groups])
    check(advapi.CreateRestrictedToken(mine, 1, 0, None, 0, None, 4, allowed, c.byref(closed)))  # 1: no privileges
    low = SidAndAttributes(sid("S-1-16-4096"), 0x20)
    check(advapi.SetTokenInformation(closed, 25, c.byref(low), c.sizeof(low) + 12))
    return closed


def closed_job():
    job = check(kernel.CreateJobObjectW(None, None))
    limits = Limits()
    # End the script when the job closes, no crash dialogs, below-normal priority, total memory, one process
    limits.Flags = 0x2000 | 0x400 | 0x20 | 0x200 | 0x8
    limits.Priority, limits.ActiveProcesses, limits.JobMemory = 0x4000, 1, 256 * MB
    check(kernel.SetInformationJobObject(job, 9, c.byref(limits), c.sizeof(limits)))
    ui = w.DWORD(0xFF)  # no clipboard, other windows, display settings or signing out
    check(kernel.SetInformationJobObject(job, 4, c.byref(ui), 4))
    processor = (w.DWORD * 2)(0x1 | 0x4, 10 * 100)  # never more than 10% of the processor
    check(kernel.SetInformationJobObject(job, 15, c.byref(processor), 8))
    return job


def start(python, code, job, stdin, stdout, stderr):
    startup, info = Startup(), ProcessInfo()
    startup.cb, startup.flags = c.sizeof(startup), 0x100
    startup.stdin, startup.stdout, startup.stderr = stdin, stdout, stderr
    for handle in (stdin, stdout, stderr):
        os.set_handle_inheritable(handle, True)
    line = c.create_unicode_buffer(subprocess.list2cmdline([python, "-I", "-S", "-u", "-X", "utf8", "-c", code]))
    root = os.environ["SystemRoot"]
    environment = c.create_unicode_buffer(f"SystemRoot={root}\0\0")
    # No console, Unicode environment, and paused until it is in the job
    check(advapi.CreateProcessAsUserW(closed_token(), python, line, None, None, True, 0x8 | 0x400 | 0x4, environment, root, c.byref(startup), c.byref(info)))
    try:
        check(kernel.AssignProcessToJobObject(job, info.process))
    except OSError:
        kernel.TerminateProcess(info.process, 1)
        raise
    kernel.ResumeThread(info.thread)
    return info.process


# ---------- what a script may ask for ----------
def com(pointer, number, *args):
    """Calls one method of a Windows object by its place in the list of methods."""
    method = c.cast(pointer, c.POINTER(c.POINTER(c.c_void_p)))[0][number]
    kinds = [c.c_void_p if type(arg).__name__ == "CArgObject" else type(arg) for arg in args]
    if c.WINFUNCTYPE(c.c_long, c.c_void_p, *kinds)(method)(pointer, *args) < 0:
        raise Failed("Windows did not give access to the volume")


def speakers():
    ole32.CoInitializeEx(None, 0)
    devices, device, volume = c.c_void_p(), c.c_void_p(), c.c_void_p()
    if ole32.CoCreateInstance(c.byref(Guid("{BCDE0395-E52F-467C-8E3D-C4579291692E}")), None, 1,
                              c.byref(Guid("{A95664D2-9614-4F35-A746-DE8DB63617E6}")), c.byref(devices)) < 0:
        raise Failed("Windows did not give access to the volume")
    com(devices, 4, c.c_int(0), c.c_int(1), c.byref(device))
    com(device, 3, c.byref(Guid("{5CDF2C82-841E-4546-9722-0CF74078229A}")), w.DWORD(1), c.c_void_p(), c.byref(volume))
    return volume


def get_volume():
    level = c.c_float()
    com(speakers(), 9, c.byref(level))
    return level.value


def set_volume(level):
    com(speakers(), 7, c.c_float(min(max(level, 0.0), 1.0)), c.c_void_p())


def restore(record):
    """Puts the volume back if a lasting command changed it. Safe to call at any time."""
    try:
        with open(record, encoding="utf-8") as file:
            level = float(json.load(file)["volume"])
    except FileNotFoundError:
        return
    except (ValueError, KeyError, TypeError):
        pass  # damaged, so there is nothing to put back
    else:
        set_volume(level)
    os.remove(record)


class Actions:
    def __init__(self, lasting, record):
        self.lasting, self.record, self.times = lasting, record, []

    def carry_out(self, line):
        now = time.monotonic()
        self.times = [at for at in self.times if now - at < 60] + [now]
        if len(self.times) > MAX_REQUESTS:
            raise Failed("its script asked for too much at once")
        if line == "keep awake":
            self.keep_awake()
        elif line == "display off":
            window = user32.CreateWindowExW(0, "STATIC", None, 0, 0, 0, 0, 0, None, None, None, None)
            user32.SendMessageW(window, 0x0112, 0xF170, 2)  # WM_SYSCOMMAND, SC_MONITORPOWER, off
        elif line == "lock":
            user32.LockWorkStation()
        elif match := re.fullmatch(r"volume (\d{1,3})", line):
            if self.lasting and not os.path.exists(self.record):
                before = get_volume()
                with open(self.record + ".tmp", "w", encoding="utf-8") as file:
                    json.dump({"volume": before}, file)
                    file.flush()
                    os.fsync(file.fileno())
                os.replace(self.record + ".tmp", self.record)  # saved before the change, so a crash cannot lose it
            set_volume(int(match[1]) / 100)
        elif match := re.fullmatch(r"close (.{1,60})", line):
            say(event="close", app=match[1])  # desktop does this the way it always closes an application
        else:
            raise Failed(f'its script asked for something that does not exist: "{line}"')

    def keep_awake(self):
        """Windows forgets this when this program ends."""
        reason = Reason(0, 1, "A command of the laptop agent")
        request = kernel.PowerCreateRequest(c.byref(reason))
        # 1: do not sleep. 3: keep running while the display is off, which laptops without the older kind of sleep need
        if not request or request == w.HANDLE(-1).value or not all([kernel.PowerSetRequest(request, kind) for kind in (1, 3)]):
            raise Failed("Windows did not allow keeping the laptop awake")


# ---------- when a command must end ----------
def last_input():
    info = LastInput(8, 0)
    user32.GetLastInputInfo(c.byref(info))
    return info.time


LidCallback = c.WINFUNCTYPE(w.ULONG, c.c_void_p, w.ULONG, c.c_void_p)


class Lid:
    """Windows reports the lid at once and after every change."""

    def __init__(self):
        self.closed = threading.Event()
        self.callback = LidCallback(self.changed)  # kept, because Windows calls it later
        subscription = (c.c_void_p * 2)(c.cast(self.callback, c.c_void_p).value, None)
        handle = w.HANDLE()
        if powrprof.PowerSettingRegisterNotification(c.byref(Guid("{BA3E0F4D-B817-4094-A2D1-D56379E6A0F3}")), 2, c.byref(subscription), c.byref(handle)):
            raise Failed("Windows did not say whether the lid is open")

    def changed(self, _context, kind, setting):
        if kind == 0x8013 and setting:  # the value is a number behind the ID and the length
            if w.DWORD.from_address(setting + 20).value == 0:
                self.closed.set()
        return 0


def read_lines(stream, lines):
    """Passes on what the script prints. A line without an end cannot fill the memory."""
    while line := stream.readline(MAX_LINE + 2):
        lines.put(line.decode("utf-8", "replace").strip()[:MAX_LINE])
        if lines.qsize() > MAX_REQUESTS:
            time.sleep(0.2)


def read_end(stream, kept):
    while data := stream.read1(4096):
        kept[0] = (kept[0] + data)[-2000:]


def run(spec, off):
    lasting = spec["lasting"]
    actions = Actions(lasting, spec["record"])
    lid = Lid() if lasting else None
    job = closed_job()
    out, out_script = os.pipe()
    problems, problems_script = os.pipe()
    lines, errors = queue.Queue(), [b""]
    with open(os.devnull, "rb") as nothing:
        process = start(spec["python"], spec["code"], job, *(msvcrt.get_osfhandle(f) for f in (nothing.fileno(), out_script, problems_script)))
    try:
        os.close(out_script)
        os.close(problems_script)
        readers = [threading.Thread(target=read_lines, args=(os.fdopen(out, "rb"), lines), daemon=True),
                   threading.Thread(target=read_end, args=(os.fdopen(problems, "rb"), errors), daemon=True)]
        for reader in readers:
            reader.start()
        began, seen, told = time.monotonic(), last_input(), False
        while True:
            ended = kernel.WaitForSingleObject(process, 250) == 0
            if ended:
                for reader in readers:
                    reader.join(2)
            while not lines.empty():
                if line := lines.get():
                    actions.carry_out(line)
            age = time.monotonic() - began
            if off.is_set():
                return "off"
            if ended:
                code = w.DWORD()
                kernel.GetExitCodeProcess(process, c.byref(code))
                if code.value:
                    raise Failed((errors[0].decode("utf-8", "replace").strip().splitlines() or ["its script stopped"])[-1][:300])
                return "finished"
            if age > (LASTING_SECONDS if lasting else ONCE_SECONDS):
                return "time"
            if lasting:
                if lid.closed.is_set():
                    return "lid"
                # The first moments do not count: turning the display off can itself look like input
                if age < spec["grace"]:
                    seen = last_input()
                elif last_input() != seen:
                    return "used"
                if not told and age > 1:
                    told = True
                    say(event="running")
    finally:
        kernel.TerminateJobObject(job, 1)


def main():
    spec = json.loads(sys.stdin.buffer.readline())
    if "check" in spec:
        try:
            compile(spec["check"], "command", "exec")
            return say(problem=None)
        except (SyntaxError, ValueError) as error:
            return say(problem=str(error))
    if spec.get("restore"):
        return restore(spec["record"])
    off = threading.Event()
    threading.Thread(target=lambda: (sys.stdin.buffer.read(), off.set()), daemon=True).start()
    detail = None
    try:
        reason = run(spec, off)
    except Failed as error:
        reason, detail = "failed", str(error)
    except OSError as error:
        reason, detail = "failed", f"Windows reported {error}"
    if spec["lasting"]:
        try:
            restore(spec["record"])
        except (Failed, OSError):
            detail = "the volume could not be put back"
    say(event="ended", reason=reason, detail=detail)


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        pass  # desktop is gone; everything has been undone by now
    sys.stdout = None
    os._exit(0)  # do not wait for the thread that is still reading stdin
