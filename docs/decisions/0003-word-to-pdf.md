# 0003: Turning Word documents into PDF

**Date:** 26 December 2026
**Answers:** M0 question 5
**Status:** Accepted, 26 December 2026

## Answer

LibreOffice 26.2.7 does it, inside the app container of decision 0002 and without administrator rights. It has to be used as a library. Starting its program (`soffice --headless --convert-to pdf`) does not work there.

## What was tried in the container

| Attempt | Result |
| --- | --- |
| `soffice --convert-to pdf` | Hangs. The likely reason: it needs a named pipe, and containers may not make one with an ordinary name |
| LibreOffice as a library, in a folder whose parent the container cannot read | Hangs behind an error window: "User installation could not be completed" |
| The same, with the parent folder readable | **Works**, also under the `wla-run` account |

The result keeps headings, text and tables; the tests read them back from the PDF. A document takes about 9 seconds, nearly all of it LibreOffice starting, so several documents in one job take little longer.

## Consequences

- `packages/runner/install-libreoffice.ps1` downloads the official installer, checks it against the published SHA-256, and unpacks it. Nothing is installed.
- It lives in `<data root>\libreoffice\26.2.7`. The outer folder must be readable by containers too.
- It uses about 1.6 GB of disk and is updated by hand, by changing the version and hash in that script.
- The library is called through its C interface, LibreOfficeKit. A new version needs the starter tool tests before it is used.
- Damaged documents and documents with a password give an error instead of waiting for an answer.

## Limits

- The layout can differ a little from Word, mostly in complex documents or with fonts that are not on this laptop.
- An empty file becomes an empty PDF, not an error.

## Not tested yet

- Real documents of mine; only invented ones were used
- Large documents with many pictures
