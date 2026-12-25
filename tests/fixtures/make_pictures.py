"""Draws simple pictures, one of them sideways with a note in the file about how to turn it. stdin: a folder"""
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw

folder = Path(json.load(sys.stdin))


def drawing(size=(640, 480)):
    picture = Image.new("RGB", size, "white")
    return picture, ImageDraw.Draw(picture)


chart, draw = drawing()
draw.line([(60, 40), (60, 420), (600, 420)], fill="black", width=4)
for i, height in enumerate((120, 200, 160, 300, 340)):
    draw.rectangle([90 + i * 100, 420 - height, 150 + i * 100, 418], fill="steelblue")
chart.save(folder / "drawn1.png")

board, draw = drawing((480, 480))
for x in range(8):
    for y in range(8):
        if (x + y) % 2:
            draw.rectangle([x * 60, y * 60, x * 60 + 59, y * 60 + 59], fill="black")
board.convert("RGBA").save(folder / "drawn2.webp")

face, draw = drawing((480, 480))
draw.ellipse([60, 60, 420, 420], fill="yellow", outline="black", width=6)
draw.ellipse([160, 170, 200, 220], fill="black")
draw.ellipse([280, 170, 320, 220], fill="black")
draw.arc([150, 180, 330, 340], 20, 160, fill="black", width=8)
turned = Image.Exif()
turned[0x0112] = 6  # shown a quarter turn clockwise
face.rotate(90).save(folder / "drawn3.jpg", exif=turned)

Image.new("RGB", (16, 16), "red").save(folder / "icon.png")
