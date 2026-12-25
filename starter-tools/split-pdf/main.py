"""Splits a PDF into parts."""
import json, os, re, sys
from pypdf import PdfReader, PdfWriter

job = json.load(open("input.json", encoding="utf-8"))
file, wanted = job["files"]["file"][0], job["inputs"].get("pages", "")
name = os.path.splitext(os.path.basename(file))[0]

reader = PdfReader(file)
if reader.is_encrypted and not reader.decrypt(""):
    sys.exit(f"{os.path.basename(file)} is protected with a password.")
total = len(reader.pages)

parts = []
for part in wanted.split(",") if wanted.strip() else map(str, range(1, total + 1)):
    match = re.fullmatch(r"\s*(\d+)\s*(-\s*(\d*))?\s*", part)
    if not match:
        sys.exit(f'"{part.strip()}" is not a page or a range such as 2-5.')
    first = int(match[1])
    last = int(match[3] or total) if match[2] else first
    if not 1 <= first <= last <= total:
        sys.exit(f"The document has pages 1 to {total}, so {part.strip()} is not possible.")
    parts.append((first, last))

digits = len(str(total))  # so that the files sort in page order
for first, last in parts:
    writer = PdfWriter()
    writer.append(reader, pages=(first - 1, last))
    label = f"{first:0{digits}}" if first == last else f"{first:0{digits}}-{last:0{digits}}"
    writer.write(f"out/{name} page {label}.pdf" if first == last else f"out/{name} pages {label}.pdf")
print(f"Made {len(set(parts))} PDF{'s' if len(set(parts)) > 1 else ''} from {total} pages.")
