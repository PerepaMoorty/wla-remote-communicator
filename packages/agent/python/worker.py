"""Does the work that needs Python: text of documents, voice notes, and picture search.

Started by src/worker.ts as: python -I worker.py <text|voice|pictures> <model folder>
It reads one JSON request per line and answers each with one JSON line. It opens files that may be hostile, so it
only reads them: macros, links and entities are never followed, and network use and new programs are refused.
"""
import base64
import ctypes
import io
import json
import os
import re
import sys
import time
import zipfile
from pathlib import Path
from xml.etree import ElementTree

kind, models = sys.argv[1], Path(sys.argv[2])
if kind != "voice":  # indexing must not slow the laptop down
    ctypes.windll.kernel32.SetPriorityClass(ctypes.c_void_p(-1), 0x4000)  # this process, below normal

# Answers use the real stdout. Anything a library prints goes to stderr, so it cannot be mistaken for an answer.
answers = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
os.dup2(2, 1)


def answer(value):
    answers.write(json.dumps(value) + "\n")
    answers.flush()


REFUSED = {"socket.connect", "socket.getaddrinfo", "subprocess.Popen", "os.system", "os.startfile", "pickle.find_class"}


def refuse(event, _details):
    if event in REFUSED:
        raise PermissionError(f"{event} is not allowed here")


# ---------- text ----------
MAX_CHARACTERS = 2_000_000  # per file; the rest is not searchable
SECONDS = 20  # per file; what was read by then is kept. The caller ends this process after 30.
MAX_UNPACKED = 300_000_000  # bytes; Office files are zip files, and a tiny one can unpack to fill the memory


def pdf_pages(path):
    import pypdfium2

    pages, length, end = [], 0, time.monotonic() + SECONDS
    with pypdfium2.PdfDocument(path) as document:
        for number in range(len(document)):
            page = document[number]
            text = page.get_textpage().get_text_bounded()
            page.close()
            # PDFium marks a word broken at the end of a line with U+FFFE
            text = re.sub("[\ufffe\x02]\\s*", "", text).replace("\r\n", "\n")
            if text.strip():
                pages.append({"page": number + 1, "text": text})
            length += len(text)
            if length > MAX_CHARACTERS or time.monotonic() > end:
                break
    return pages


def open_office(path):
    archive = zipfile.ZipFile(path)
    if sum(item.file_size for item in archive.infolist()) > MAX_UNPACKED:
        raise ValueError("unpacks to too much data")
    return archive


def office_text(path, wanted):
    """Text of the parts of a Word or PowerPoint file whose names match, in order."""
    with open_office(path) as archive:
        parts = [name for name in archive.namelist() if re.fullmatch(wanted, name)]
        parts.sort(key=lambda name: [int(n) for n in re.findall(r"\d+", name)])
        return "\n\n".join(xml_text(archive.read(name)) for name in parts).strip()


def xml_text(data):
    root = ElementTree.fromstring(data)
    for copy in list(root.iter("{http://schemas.openxmlformats.org/markup-compatibility/2006}Fallback")):
        copy.clear()  # a second copy of the same text box, for old programs
    text, new_cell = [], False
    for element in root.iter():
        tag = element.tag.rpartition("}")[2]
        if tag == "t":
            text.append(element.text or "")
        elif tag == "p" and not new_cell:
            text.append("\n")
        elif tag == "br":
            text.append("\n")
        elif tag == "tab" and not element.attrib:  # with attributes it only sets a tab position
            text.append("\t")
        elif tag == "tr":
            text.append("\n")
        elif tag == "tc":
            text.append("\t")
        new_cell = tag == "tc" or (new_cell and tag != "p")
    return "".join(text)


def excel_text(path):
    import openpyxl

    open_office(path).close()
    lines, length, end = [], 0, time.monotonic() + SECONDS
    book = openpyxl.load_workbook(path, read_only=True, data_only=True, keep_links=False)
    for sheet in book.worksheets:
        lines.append(f"\nSheet: {sheet.title}")
        sheet.reset_dimensions()  # the size written in the file can be wrong or huge
        for row in sheet.iter_rows(values_only=True):
            line = "\t".join("" if value is None else str(value).removesuffix(" 00:00:00") for value in row).rstrip()
            if line:
                lines.append(line)
                length += len(line)
            if length > MAX_CHARACTERS or time.monotonic() > end:
                return "\n".join(lines)
    return "\n".join(lines) if length else ""


def plain_text(path):
    with open(path, "rb") as file:
        data = file.read(MAX_CHARACTERS)
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", "replace")
    if b"\0" in data:
        return ""  # not text, whatever its name says
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        # The limit can cut the last character in half; anything else means an older Windows encoding
        cut = len(data) == MAX_CHARACTERS and error.start > len(data) - 4
        return data.decode("utf-8-sig" if cut else "cp1252", "replace")


def extract_text(request):
    path = request["path"]
    extension = Path(path).suffix.lower()
    if extension == ".pdf":
        pages = pdf_pages(path)
        return {"text": "\n\n".join(page["text"] for page in pages), "pages": pages} if pages else None
    if extension in (".docx", ".docm"):
        text = office_text(path, r"word/(document|header\d*|footer\d*|footnotes|endnotes)\.xml")
    elif extension in (".pptx", ".pptm"):
        text = office_text(path, r"ppt/(slides/slide|notesSlides/notesSlide)\d+\.xml")
    elif extension in (".xlsx", ".xlsm"):
        text = excel_text(path)
    else:
        text = plain_text(path)
    return {"text": text[:MAX_CHARACTERS]} if text.strip() else None


# ---------- voice ----------
def load_voice():
    nvidia = Path(sys.prefix, "Lib", "site-packages", "nvidia")
    os.environ["PATH"] = os.pathsep.join([*(str(folder) for folder in nvidia.glob("*/bin")), os.environ.get("PATH", "")])
    import numpy
    from faster_whisper import WhisperModel

    problem = None
    for device, precision in (("cuda", "int8_float16"), ("cpu", "int8")):
        try:
            model = WhisperModel(str(models / "voice"), device=device, compute_type=precision, local_files_only=True)
            # Missing graphics libraries only show up on first use
            list(model.transcribe(numpy.zeros(16000, dtype="float32"), language="en")[0])
            print("voice model runs on", device, file=sys.stderr)
            return model
        except Exception as error:
            problem = error
            print("voice model:", device, error, file=sys.stderr)
    raise RuntimeError(f"the voice model did not load: {problem}")


def sound(data):
    """A WhatsApp voice note (Ogg/Opus) as 16 kHz samples. faster-whisper's own reader needs an older PyAV."""
    import av
    import numpy

    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    with av.open(io.BytesIO(data), format="ogg") as note:
        parts = [part for frame in note.decode(audio=0) for part in resampler.resample(frame)] + resampler.resample(None)
    return numpy.concatenate([part.to_ndarray()[0] for part in parts]).astype("float32") / 32768


def transcribe(model, request):
    audio = sound(base64.b64decode(request["audio"]))
    segments, _ = model.transcribe(audio, language="en", vad_filter=True, condition_on_previous_text=False)
    segments = list(segments)
    seconds = sum(s.end - s.start for s in segments)
    # Average confidence per word piece, weighted by length
    confidence = sum(s.avg_logprob * (s.end - s.start) for s in segments) / seconds if seconds else -9
    return {"text": " ".join(s.text.strip() for s in segments), "confidence": confidence}


# ---------- pictures ----------
def load_pictures():
    import onnxruntime
    from tokenizers import Tokenizer

    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = 4  # leaves most of the processor free while it works through a large folder
    sessions = {}

    def session(name):  # each model is loaded when first needed: indexing never needs the text one
        if name not in sessions:
            sessions[name] = onnxruntime.InferenceSession(str(models / "pictures" / name), options, providers=["CPUExecutionProvider"])
        return sessions[name]

    tokenizer = Tokenizer.from_file(str(models / "pictures" / "tokenizer.json"))
    tokenizer.enable_truncation(64)
    tokenizer.enable_padding(length=64)
    return session, tokenizer


def packed(vector):
    import numpy

    return base64.b64encode((vector / numpy.linalg.norm(vector)).astype("<f4").tobytes()).decode()


def picture_vector(session, path):
    import numpy
    from PIL import Image, ImageOps

    try:
        with Image.open(path, formats=["JPEG", "PNG", "WEBP", "GIF", "BMP", "TIFF"]) as picture:
            if min(picture.size) < 32:
                return None  # icons and separators
            picture.draft("RGB", (448, 448))  # a large photo opens much faster at a reduced size
            picture = ImageOps.exif_transpose(picture).convert("RGB").resize((224, 224), Image.Resampling.BILINEAR)
    except PermissionError:
        raise  # open in another program; the caller tries again later
    except Exception as error:
        print("picture skipped:", type(error).__name__, file=sys.stderr)
        return None
    pixels = (numpy.asarray(picture, dtype="float32") / 127.5 - 1).transpose(2, 0, 1)[None]
    return packed(session("vision_model.onnx").run(["pooler_output"], {"pixel_values": pixels})[0][0])


def text_vector(session, tokenizer, description):
    import numpy

    tokens = numpy.array([tokenizer.encode(description.lower()).ids], dtype="int64")
    return packed(session("text_model_int8.onnx").run(["pooler_output"], {"input_ids": tokens})[0][0])


# ---------- start ----------
def prepare():
    if kind == "text":
        return extract_text
    if not (models / kind).is_dir():
        raise FileNotFoundError(f"the {kind} model is missing")
    if kind == "voice":
        model = load_voice()
        return lambda request: transcribe(model, request)
    session, tokenizer = load_pictures()
    return lambda request: (
        [picture_vector(session, path) for path in request["paths"]] if "paths" in request
        else text_vector(session, tokenizer, request["description"])
    )


try:
    work = prepare()
    sys.addaudithook(refuse)
    answer({"ready": True})
except Exception as error:
    answer({"ready": False, "error": str(error)})
    sys.exit(1)

for line in sys.stdin:
    try:
        answer({"result": work(json.loads(line))})
    except Exception as error:
        # The type only: messages can hold text from the file
        answer({"error": type(error).__name__, "locked": isinstance(error, PermissionError) and error.errno is not None})
