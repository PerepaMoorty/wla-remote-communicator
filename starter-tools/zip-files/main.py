"""Puts files into one zip file."""
import json, os, re, zipfile

job = json.load(open("input.json", encoding="utf-8"))
files = job["files"]["files"]
name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", job["inputs"].get("name", "files")).strip(" .")
name = re.sub(r"\.zip$", "", name, flags=re.I) or "files"

with zipfile.ZipFile(f"out/{name}.zip", "w", zipfile.ZIP_DEFLATED, strict_timestamps=False) as archive:
    for file in files:
        archive.write(file, os.path.basename(file))
print(f"Put {len(files)} file{'s' if len(files) > 1 else ''} into {name}.zip.")
