"""Converts and shrinks images."""
import json, os, sys
from PIL import Image, ImageOps

job = json.load(open("input.json", encoding="utf-8"))
files, inputs = job["files"]["files"], job["inputs"]
wanted = inputs.get("format", "same")
limits = [inputs.get("maxWidth"), inputs.get("maxHeight")]
if any(limit is not None and limit < 1 for limit in limits):
    sys.exit("The width and height must be at least 1 pixel.")

FORMATS = {"jpg": "JPEG", "jpeg": "JPEG", "png": "PNG", "webp": "WEBP", "bmp": "BMP", "gif": "GIF", "tif": "TIFF", "tiff": "TIFF", "pdf": "PDF"}
made = set()
for file in files:
    name, own = os.path.splitext(os.path.basename(file))
    kind = own[1:].lower() if wanted == "same" else wanted
    with Image.open(file) as opened:
        details = {key: opened.info[key] for key in ("icc_profile", "dpi") if key in opened.info}
        image = ImageOps.exif_transpose(opened)  # phones store the direction of a photo separately
    # shortcut: an animated image becomes its first picture. Handle the others when somebody needs it
    if any(limits):
        width, height = (limit or 10**9 for limit in limits)
        scale = min(1, width / image.width, height / image.height)
        if image.mode == "P":
            image = image.convert("RGBA")
        image = image.resize([max(1, round(side * scale)) for side in image.size], Image.Resampling.LANCZOS)
    if FORMATS[kind] in ("JPEG", "BMP", "PDF") and image.mode not in ("RGB", "L", "CMYK"):
        clear = image.convert("RGBA")  # these formats have no transparency, so it becomes white
        image = Image.new("RGB", image.size, "white")
        image.paste(clear, mask=clear.getchannel("A"))
        details.pop("icc_profile", None)
    target = f"{name}.{kind}"
    if target.lower() in made:
        target = f"{os.path.basename(file)}.{kind}"  # a.png and a.bmp
    made.add(target.lower())
    image.save(os.path.join("out", target), FORMATS[kind], **details, **({"quality": 90} if FORMATS[kind] in ("JPEG", "WEBP") else {}))
print(f"Made {len(files)} image{'s' if len(files) > 1 else ''}.")
