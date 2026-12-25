"""Writes each sheet of a workbook to a CSV file."""
import csv, datetime, json, os, re, sys
from openpyxl import load_workbook

job = json.load(open("input.json", encoding="utf-8"))
file, wanted = job["files"]["file"][0], job["inputs"].get("sheet")
name = os.path.splitext(os.path.basename(file))[0]

try:
    book = load_workbook(file, data_only=True)  # the results of formulas, not the formulas
except Exception as error:
    sys.exit(f"{os.path.basename(file)} could not be opened. It may be damaged or need a password. {error}")
sheets = [sheet for sheet in book.worksheets if not wanted or sheet.title.strip().lower() == wanted.strip().lower()]
if not sheets:
    sys.exit(f'There is no sheet called "{wanted}". The sheets are: {", ".join(book.sheetnames)}.')


def text(value):
    if isinstance(value, datetime.datetime):
        return value.date().isoformat() if value.time() == datetime.time() else value.isoformat(" ")
    return value


for sheet in sheets:
    title = re.sub(r'[<>:"/\\|?*]', "_", sheet.title)
    # The mark at the start (utf-8-sig) makes Excel show accents and symbols correctly
    with open(f"out/{name} - {title}.csv", "w", newline="", encoding="utf-8-sig") as target:
        csv.writer(target).writerows([text(value) for value in row] for row in sheet.iter_rows(values_only=True))
print(f"Made {len(sheets)} CSV file{'s' if len(sheets) > 1 else ''}: {', '.join(sheet.title for sheet in sheets)}.")
