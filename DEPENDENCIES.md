# Dependencies

Every direct package, pinned to an exact version (SR-08).

| Package | Version | Used for | Why it is needed |
| --- | --- | --- | --- |
| `zod` | 4.6.7 | shared, agent | Rejects invalid configuration and tool inputs; the Claude Agent SDK needs it to describe tools |
| `baileys` | 7.2.4 | bridge | Connects to WhatsApp as a linked device, without a browser |
| `@anthropic-ai/claude-agent-sdk` | 0.3.353 | agent | Runs Claude on the existing plan, with built-in tools removed and a check before each call |
| `@googleapis/gmail` | 22.2.0 | control | Google's own client, for reading sent mail and creating drafts |
| `typescript` | 7.1.2 | Development only | Checks types; Node runs TypeScript without checking it |
| `@types/node` | 26.6.12 | Development only | Describes Node's built-in functions to the type checker |

Python packages of the agent, with hashes in `packages/agent/python/requirements.txt`:

| Package | Version | Why it is needed |
| --- | --- | --- |
| `faster-whisper` | 1.2.1 | Turns voice notes into text on this laptop |
| `nvidia-cublas-cu12` | 12.9.2.10 | Lets it use the graphics card |
| `pypdfium2` | 5.15.2 | Reads the text of PDF files |
| `openpyxl` | 3.1.5 | Reads Excel files |
| `pillow` | 13.0.0 | Opens pictures |
| `onnxruntime`, `tokenizers`, `numpy` | 1.32.0, 0.23.3, 2.5.5 | Run the picture search model |
| `python-docx`, `python-pptx`, `reportlab` | 1.2.0, 1.0.2, 5.1.3 | Tests only: they make the invented documents |

Install scripts are switched off in `.npmrc`, so a package cannot run code while it is being installed.

## Python packages for jobs in the runner

Pinned with their hashes, and with the packages they need themselves, in `packages/runner/requirements.txt`. Every version was at least a week old when chosen.

| Package | Version | Why it is needed |
| --- | --- | --- |
| `pypdf` | 7.4.1 | Reads, merges and splits PDFs |
| `python-docx` | 1.2.0 | Reads and writes Word documents |
| `openpyxl` | 3.1.5 | Reads and writes Excel workbooks |
| `pandas` | 3.1.2 | Works with tables |
| `pillow` | 13.0.0 | Converts and resizes images |
| `matplotlib` | 3.11.2 | Draws charts |
| `certifi` | 2026.11.20 | Website certificates; containers cannot use the ones in Windows |
| LibreOffice | 26.2.7 | Turns Word documents into PDF; not a Python package, see `docs/decisions/0003-word-to-pdf.md` |
