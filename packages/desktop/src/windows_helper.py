"""Everything that needs Windows itself: figures, windows, opening and closing.

One JSON command comes in on stdin, one JSON answer goes out on stdout.
Window titles are used here to recognise an opened file, and never leave this file.
"""
import ctypes
import json
import os
import sys
import time
from ctypes import wintypes as w

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)
shlwapi = ctypes.WinDLL("shlwapi")
version = ctypes.WinDLL("version")
dwmapi = ctypes.WinDLL("dwmapi")
ole32 = ctypes.WinDLL("ole32")

EnumProc = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
user32.EnumWindows.argtypes = [EnumProc, w.LPARAM]
user32.EnumChildWindows.argtypes = [w.HWND, EnumProc, w.LPARAM]
user32.GetWindow.argtypes = [w.HWND, w.UINT]
user32.GetWindow.restype = w.HWND
user32.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
user32.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.POINTER(w.DWORD)]
kernel32.OpenProcess.restype = w.HANDLE
kernel32.CreateToolhelp32Snapshot.restype = w.HANDLE
kernel32.CreateToolhelp32Snapshot.argtypes = [w.DWORD, w.DWORD]
kernel32.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD)]
kernel32.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
kernel32.CloseHandle.argtypes = [w.HANDLE]
version.VerQueryValueW.argtypes = [ctypes.c_void_p, w.LPCWSTR, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(w.UINT)]
dwmapi.DwmGetWindowAttribute.argtypes = [w.HWND, w.DWORD, ctypes.c_void_p, w.DWORD]

WAIT_SECONDS = 10
CONSOLES = {"ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS"}
STORE_WINDOWS = {"ApplicationFrameWindow", "Windows.UI.Core.CoreWindow"}
SYSTEM_APPS = os.path.join(os.environ["SystemRoot"], "SystemApps").lower() + "\\"


class MemoryStatus(ctypes.Structure):
    _fields_ = [("size", w.DWORD), ("load", w.DWORD)] + [
        (name, ctypes.c_ulonglong)
        for name in ("total", "free", "pageTotal", "pageFree", "virtualTotal", "virtualFree", "extended")
    ]


class PowerStatus(ctypes.Structure):
    _fields_ = [("mains", w.BYTE), ("flag", ctypes.c_ubyte), ("percent", ctypes.c_ubyte), ("saver", w.BYTE),
                ("life", w.DWORD), ("fullLife", w.DWORD)]


class ProcessEntry(ctypes.Structure):
    _fields_ = [("size", w.DWORD), ("usage", w.DWORD), ("pid", w.DWORD), ("heap", ctypes.c_void_p),
                ("module", w.DWORD), ("threads", w.DWORD), ("parent", w.DWORD), ("priority", w.LONG),
                ("flags", w.DWORD), ("exe", w.WCHAR * 260)]


class ExecuteInfo(ctypes.Structure):
    _fields_ = [("size", w.DWORD), ("mask", w.ULONG), ("hwnd", w.HWND), ("verb", w.LPCWSTR), ("file", w.LPCWSTR),
                ("parameters", w.LPCWSTR), ("directory", w.LPCWSTR), ("show", ctypes.c_int), ("instance", w.HINSTANCE),
                ("idList", ctypes.c_void_p), ("className", w.LPCWSTR), ("classKey", w.HKEY), ("hotKey", w.DWORD),
                ("icon", w.HANDLE), ("process", w.HANDLE)]


# ---------- windows ----------
def process_of(hwnd):
    pid = w.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return pid.value


def text_of(read, hwnd):
    buffer = ctypes.create_unicode_buffer(512)
    read(hwnd, buffer, 512)
    return buffer.value


def exe_of(pid):
    handle = kernel32.OpenProcess(0x1000, False, pid)  # only the right to ask for the name
    if not handle:
        return ""
    buffer, size = ctypes.create_unicode_buffer(32768), w.DWORD(32768)
    found = kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size))
    kernel32.CloseHandle(handle)
    return buffer.value if found else ""


def is_app_window(hwnd):
    """The same windows the taskbar shows."""
    # Windows "cloaks" both suspended Store apps and ordinary windows on another virtual desktop
    # shortcut: a Store app on another virtual desktop is missed, ask IVirtualDesktopManager if that matters
    cloaked = w.DWORD()
    dwmapi.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), 4)
    suspended = cloaked.value and text_of(user32.GetClassNameW, hwnd) in STORE_WINDOWS
    tool_or_never_active = user32.GetWindowLongW(hwnd, -20) & (0x80 | 0x08000000)
    return bool(user32.IsWindowVisible(hwnd) and user32.GetWindowTextLengthW(hwnd)
                and not user32.GetWindow(hwnd, 4) and not suspended and not tool_or_never_active)


def app_windows():
    """(window, process ID, program path) for every application window."""
    handles = []
    user32.EnumWindows(EnumProc(lambda hwnd, _: handles.append(hwnd) or True), 0)
    result = []
    for hwnd in filter(is_app_window, handles):
        pid = process_of(hwnd)
        exe = exe_of(pid)
        if os.path.basename(exe).lower() == "applicationframehost.exe":
            # Store apps are drawn inside a window that Windows owns, so ask the part inside who it is
            inside = []
            user32.EnumChildWindows(hwnd, EnumProc(lambda child, _: inside.append(process_of(child)) or True), 0)
            pid = next((other for other in inside if other != pid), pid)
            exe = exe_of(pid)
        if exe and not exe.lower().startswith(SYSTEM_APPS):
            result.append((hwnd, pid, exe))
    return result


def display_name(exe):
    """The name the program gives itself, such as "Microsoft Excel", or its file name."""
    size = version.GetFileVersionInfoSizeW(exe, None)
    data = ctypes.create_string_buffer(size or 1)
    value, length = ctypes.c_void_p(), w.UINT()
    if size and version.GetFileVersionInfoW(exe, 0, size, data):
        if version.VerQueryValueW(data, "\\VarFileInfo\\Translation", ctypes.byref(value), ctypes.byref(length)) and length.value >= 4:
            language, page = (ctypes.c_ushort * 2).from_address(value.value)
            key = f"\\StringFileInfo\\{language:04x}{page:04x}\\FileDescription"
            if version.VerQueryValueW(data, key, ctypes.byref(value), ctypes.byref(length)) and length.value:
                name = ctypes.wstring_at(value.value).strip()
                if name:
                    return name
    return os.path.splitext(os.path.basename(exe))[0]


def own_process_ids():
    """This process and everything that started it, such as an editor whose terminal runs the project."""
    parents = {}
    snapshot = kernel32.CreateToolhelp32Snapshot(2, 0)
    entry = ProcessEntry(size=ctypes.sizeof(ProcessEntry))
    more = kernel32.Process32FirstW(w.HANDLE(snapshot), ctypes.byref(entry))
    while more:
        parents[entry.pid] = entry.parent
        more = kernel32.Process32NextW(w.HANDLE(snapshot), ctypes.byref(entry))
    kernel32.CloseHandle(snapshot)
    pid, own = os.getpid(), set()
    while pid and pid not in own:
        own.add(pid)
        pid = parents.get(pid)
    return own


def apps(_=None):
    """Running applications by program. `protected` ones are never closed."""
    own = own_process_ids()
    found = {}
    for hwnd, pid, exe in app_windows():
        app = found.setdefault(exe.lower(), {"name": display_name(exe), "exe": exe, "protected": False})
        # A terminal may be running this project, and closing it would end whatever is inside
        if (pid in own or text_of(user32.GetClassNameW, hwnd) in CONSOLES
                or os.path.basename(exe).lower() == "explorer.exe"):
            app["protected"] = True
    return list(found.values())


# ---------- commands ----------
def processor_times():
    idle, kernel, user = (ctypes.c_ulonglong() for _ in range(3))
    kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user))
    return idle.value, kernel.value + user.value  # Windows counts idle time as kernel time


def status(_):
    gb = 1024 ** 3
    idle, total = processor_times()

    memory = MemoryStatus(size=ctypes.sizeof(MemoryStatus))
    kernel32.GlobalMemoryStatusEx(ctypes.byref(memory))

    disks = []
    letters = kernel32.GetLogicalDrives()
    for number in range(26):
        drive = f"{chr(65 + number)}:"
        if letters >> number & 1 and kernel32.GetDriveTypeW(drive + "\\") == 3:  # fixed disks only
            size, free = ctypes.c_ulonglong(), ctypes.c_ulonglong()
            if kernel32.GetDiskFreeSpaceExW(drive + "\\", None, ctypes.byref(size), ctypes.byref(free)):
                disks.append({"drive": drive, "freeGB": round(free.value / gb, 1), "totalGB": round(size.value / gb, 1)})

    power = PowerStatus()
    known = kernel32.GetSystemPowerStatus(ctypes.byref(power))
    has_battery = known and not power.flag & 128 and power.percent <= 100  # 128: no battery, 255: unknown

    names = sorted({app["name"] for app in apps()}, key=str.lower)
    time.sleep(1)
    idle_after, total_after = processor_times()
    busy = 1 - (idle_after - idle) / max(total_after - total, 1)
    return {
        "cpuPercent": round(100 * min(max(busy, 0), 1)),
        "memory": {"usedGB": round((memory.total - memory.free) / gb, 1), "totalGB": round(memory.total / gb, 1)},
        "disks": disks,
        "battery": {"percent": power.percent, "charging": bool(power.flag & 8)} if has_battery else None,
        "apps": names,
    }


def open_item(command):
    """Opens an application or a file as a double-click would, then looks for its window."""
    path, is_file = command["path"], command["isFile"]
    # Windows keeps its own list of file types that can run code. It adds to the list in @wla/shared.
    if is_file and shlwapi.AssocIsDangerous(w.LPCWSTR(os.path.splitext(path)[1])):
        return {"state": "dangerous"}
    before = {hwnd for hwnd, _, _ in app_windows()}
    ole32.CoInitializeEx(None, 2)
    info = ExecuteInfo(size=ctypes.sizeof(ExecuteInfo), file=path, directory=os.path.dirname(path), show=1,
                       mask=0x40 | 0x100 | 0x400)  # keep the process handle, finish before returning, no error windows
    if not shell32.ShellExecuteExW(ctypes.byref(info)):
        return {"state": "failed", "code": ctypes.get_last_error()}

    program = os.path.basename(path).lower()
    title = os.path.splitext(os.path.basename(path))[0].lower()
    # A shortcut, or the launch file of a Store application, can start a program with another name
    is_indirect = not is_file and (not program.endswith(".exe") or "\\microsoft\\windowsapps\\" in path.lower())
    end = time.monotonic() + WAIT_SECONDS
    while time.monotonic() < end:
        for hwnd, _, exe in app_windows():
            new = hwnd not in before
            if new and os.path.basename(exe).lower() == "openwith.exe":
                return {"state": "choosing"}
            if (new or title in text_of(user32.GetWindowTextW, hwnd).lower()) if is_file else os.path.basename(exe).lower() == program:
                return {"state": "open", "name": display_name(exe)}
            if is_indirect and new:
                return {"state": "launched"}
        time.sleep(0.2)
    alive = info.process and kernel32.WaitForSingleObject(info.process, 0) == 258
    return {"state": "started" if alive else "unknown"}


def close_app(command):
    """Asks every window of one program to close, as its X button would. Nothing here can force it."""
    target = command["exe"].lower()
    if any(app["protected"] for app in apps() if app["exe"].lower() == target):
        return {"state": "protected"}
    windows = [(hwnd, pid) for hwnd, pid, exe in app_windows() if exe.lower() == target]
    if not all([user32.PostMessageW(hwnd, 0x0010, 0, 0) for hwnd, _ in windows]):  # WM_CLOSE
        return {"state": "refused"}
    end = time.monotonic() + WAIT_SECONDS
    while any(user32.IsWindowVisible(hwnd) for hwnd, _ in windows):
        if time.monotonic() > end:
            return {"state": "still open"}
        time.sleep(0.2)
    # Some applications close their window and keep working in the background
    for _ in range(10):
        if not any(exe_of(pid).lower() == target for _, pid in windows):
            return {"state": "closed"}
        time.sleep(0.2)
    return {"state": "background"}


if __name__ == "__main__":
    request = json.loads(sys.stdin.buffer.read())
    actions = {"status": status, "apps": apps, "open": open_item, "close": close_app}
    print(json.dumps(actions[request["action"]](request)))
