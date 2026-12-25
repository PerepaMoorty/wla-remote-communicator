"""Converts documents to PDF with LibreOffice, used as a library.

Starting LibreOffice as a program does not work in the runner's container, because it needs a kind of pipe that
containers may not make. See docs/decisions/0003-word-to-pdf.md.
"""
import ctypes as c, glob, json, os, sys
from pathlib import Path

files = json.load(open("input.json", encoding="utf-8"))["files"]["files"]

found = sorted(glob.glob(os.path.join(os.environ.get("LIBREOFFICE", ""), "*", "program", "mergedlo.dll")))
if not found:
    sys.exit("LibreOffice is not set up on this laptop. Run packages/runner/install-libreoffice.ps1.")
program = os.path.dirname(found[-1])
os.environ["SAL_DISABLE_OPENCL"] = "1"  # skips a test of the graphics card that takes 4 seconds
os.add_dll_directory(program)
start = c.CDLL(found[-1], winmode=8).libreofficekit_hook_2
start.restype, start.argtypes = c.c_void_p, [c.c_char_p, c.c_char_p]


def address(path):
    return Path(path).absolute().as_uri().encode()


def call(thing, position, result, *arguments):
    """Calls a function from the table at the start of a LibreOfficeKit object (LibreOfficeKit.h)."""
    table = c.cast(thing, c.POINTER(c.POINTER(c.c_void_p)))[0]
    return c.CFUNCTYPE(result, c.c_void_p, *[c.c_char_p] * len(arguments))(table[position])(thing, *arguments)


ERROR, OPEN, CLOSE, SAVE_AS = 3, 4, 1, 2
office = start(program.encode(), address("tmp/libreoffice"))
if not office:
    sys.exit("LibreOffice did not start.")

made = []
for file in files:
    name = Path(file).stem + ".pdf"
    if name in made:
        name = Path(file).name + ".pdf"  # report.doc and report.docx
    document = call(office, OPEN, c.c_void_p, address(file), b"Batch=true")  # Batch: never wait for an answer
    if not document:
        reason = (call(office, ERROR, c.c_char_p) or b"").decode("utf-8", "replace")
        sys.exit(f"{Path(file).name} could not be opened. It may be damaged or need a password. {reason}")
    if not call(document, SAVE_AS, c.c_int, address(os.path.join("out", name)), b"pdf", None):
        sys.exit(f"{Path(file).name} could not be converted.")
    call(document, CLOSE, None)
    made.append(name)

print(f"Converted {made[0][:-4]} to PDF." if len(made) == 1 else f"Converted {len(made)} documents to PDF.", flush=True)
os._exit(0)  # LibreOffice does not always end by itself
