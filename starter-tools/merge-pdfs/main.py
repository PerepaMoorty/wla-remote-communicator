"""Merges PDF files into one."""
import json, os, re, sys
from pypdf import PdfReader, PdfWriter

job = json.load(open("input.json", encoding="utf-8"))
files, order = job["files"]["files"], job["inputs"].get("order", "name")


def natural(path):
    """Sorts "part 2" before "part 10"."""
    return [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", os.path.basename(path).lower())]


if order == "name":
    files.sort(key=natural)
elif order == "date":
    files.sort(key=os.path.getmtime)

merged = PdfWriter()
for file in files:
    reader = PdfReader(file)
    if reader.is_encrypted and not reader.decrypt(""):
        sys.exit(f"{os.path.basename(file)} is protected with a password.")
    merged.append(reader, outline_item=os.path.splitext(os.path.basename(file))[0])
merged.write("out/merged.pdf")
print(f"Merged {len(files)} PDFs into one with {len(merged.pages)} pages.")
