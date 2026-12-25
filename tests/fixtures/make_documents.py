"""Makes real Office and PDF files with invented text. stdin: [{"path", "text"}]; the extension decides the format."""
import json
import sys
import zipfile
from pathlib import Path


def word(path, text):
    import docx

    document = docx.Document()
    document.sections[0].header.paragraphs[0].text = "Printed header"
    for line in text.split("\n"):
        document.add_paragraph(line)
    table = document.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text = "left cell"
    table.rows[0].cells[1].text = "right cell"
    document.save(path)


def excel(path, text):
    import datetime
    import openpyxl

    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Figures"
    for line in text.split("\n"):
        sheet.append(line.split("|"))
    sheet.append(["Total", 1234.5, datetime.date(2026, 3, 31)])
    book.save(path)


def powerpoint(path, text):
    from pptx import Presentation

    deck = Presentation()
    for line in text.split("\n"):
        slide = deck.slides.add_slide(deck.slide_layouts[1])
        slide.shapes.title.text = "Slide"
        slide.placeholders[1].text = line
        slide.notes_slide.notes_text_frame.text = f"Note for {line}"
    deck.save(path)


def pdf(path, text):
    from reportlab.pdfgen.canvas import Canvas

    canvas = Canvas(path)
    for page in text.split("\f"):  # one page each
        for number, line in enumerate(page.split("\n")):
            canvas.drawString(50, 800 - 15 * number, line)
        canvas.showPage()
    canvas.save()


def scan(path, _text):
    from PIL import Image

    Image.new("RGB", (600, 800), "white").save(path, "PDF")  # a picture of a page, with no text in it


def zip_bomb(path, _text):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        with archive.open("word/document.xml", "w", force_zip64=True) as part:
            for _ in range(400):
                part.write(b" " * 1_000_000)


def entities(path, _text):
    # "Billion laughs", and an entity that points to a file outside the document
    lines = ['<!ENTITY a "laugh laugh laugh">', f'<!ENTITY outside SYSTEM "{Path(path).with_name("outside.txt").as_uri()}">']
    lines += [f'<!ENTITY {chr(98 + i)} "{f"&{chr(97 + i)};" * 10}">' for i in range(10)]
    space = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    body = "&outside;" if "outside" in Path(path).name else "&k;"
    xml = f'<!DOCTYPE d [{"".join(lines)}]><w:document xmlns:w="{space}"><w:p><w:t>{body}</w:t></w:p></w:document>'
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("word/document.xml", xml)


MAKERS = {".docx": word, ".xlsx": excel, ".pptx": powerpoint, ".pdf": pdf}
SPECIAL = {"scan": scan, "zip_bomb": zip_bomb, "entities": entities}
for file in json.load(sys.stdin):
    Path(file["path"]).parent.mkdir(parents=True, exist_ok=True)
    maker = SPECIAL.get(file.get("special")) or MAKERS.get(Path(file["path"]).suffix)
    if maker:
        maker(file["path"], file.get("text", ""))
    else:
        Path(file["path"]).write_text(file["text"], encoding="utf-8")
