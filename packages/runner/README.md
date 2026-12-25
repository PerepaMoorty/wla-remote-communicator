# runner

Runs Python code on copies of files, where it can do no harm. It runs new code, saved tools, package installs and downloads.

## The folder of a job

| Path | What it holds |
| --- | --- |
| `main.py` | The program. Left out when a saved tool is run |
| `input.json` | `{ "inputs": { ... }, "files": { "<input name>": ["in/<file>", ...] } }` |
| `in/` | Copies of my files, with their original dates |
| `out/` | Where the program puts its results. Emptied before each run |
| `packages/` | Extra packages I approved for this job |
| `tmp/` | Temporary files. Removed after the run |

- The program starts in this folder, so `open("input.json")` and `out/result.pdf` work as they are.
- What it prints becomes the text of the result, cut after 20,000 characters.
- Every file in `out/` becomes an output, named by its path below `out/`. More than 1,000 files is an error, and links are left out.
- A failed run gives `ok: false`, no outputs, and a `problem` with the end of the error output.
- `sys.exit("Plain message")` is the way to report a problem that I can solve.
- The folder must be inside the jobs folder and hold no links, or nothing is run.

A saved tool is copied to a place the agent cannot reach, and its hash is checked on that copy. The program can read the copy but not change it. A tool can bring extra packages in its own `packages/` folder.

`LIBREOFFICE` holds the folder of LibreOffice. The program gets no other settings, keys or passwords.

## What holds a job back

| Barrier | What it does |
| --- | --- |
| App container | Opens nothing but its own folder, the base packages, Python and Windows itself. No network without approval. A new container for each job |
| Job object | Limits memory and the number of programs (16), and ends everything the job started |
| Launcher | Stops the job at its time limit, at its disk limit, when asked, and when the runner dies |

`src/launch.py` sets these up. The program is inside the job object from its first instruction.

## Two copies

`index.ts` runs twice: as `wla-run`, which refuses every job that asks for the internet, and with `--net` as `wla-run-net`, for approved jobs, packages and downloads.

**What keeps jobs offline is that their container is not given internet access.** The firewall rule on `wla-run` is only a second barrier. In a test, a simpler form of it did not stop a container; the current form is not tested yet.

**An approved job must not reach devices on the home network**, such as the page of the router. Downloads check for this and refuse. For other approved code there is only the second firewall rule, which is not tested yet.

## Set-up

```powershell
packages\runner\install-packages.ps1 -Target <data root>\packages
packages\runner\install-libreoffice.ps1 -Target <data root>\libreoffice
```

For development, use `node_modules\.cache\wla-packages` and `node_modules\.cache\libreoffice` (full paths). The tests need both.

The runner accounts need full control of the `jobs` folder, because they open each job folder to its container.

## Tests

`runner*.test.ts` and `starter-tools*.test.ts` start real jobs in real containers. Some need the internet.
A starter tool also has `test/test.json`, with files from the same folder:

```json
{ "inputs": {}, "files": { "files": ["a.pdf"] }, "expect": { "outputs": ["merged.pdf"], "text": "part of the printed text" } }
```
