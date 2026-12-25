# WhatsApp Laptop Agent

Write to yourself on WhatsApp, and your laptop answers. It finds and sends files, converts and edits documents, writes Gmail drafts, looks things up, and writes small programs for tasks it does not know yet.

```text
You:    &ai send the signed Flint contract as pdf
Agent:  Flint_contract_signed.pdf
Agent:  Here is the signed contract, last changed on 3 December.
```

It runs on Windows 11 with your existing Claude plan. Files are searched on the laptop itself. Only the text needed for a request goes to Claude.

## What keeps it safe

- **It sees only your self-chat.** Messages from other chats are dropped before they are decrypted.
- **Passwords, keys, browser data and folders you choose are closed** by Windows itself, because the agent runs under its own accounts. The agent's own checks are a second barrier.
- **It works on copies.** An original changes only after you reply `yes` to the exact change, and `&ai undo` brings it back.
- **It cannot send email.** It only makes drafts.
- **You approve by replying `yes`** to the message that shows the exact action. Typed only; a voice note never approves anything.
- **Files that could contact a website are not opened by themselves**: web pages and programs never, files the agent made only after your `yes`.
- **New programs run in a closed container**: no internet, no access to your files, and limits on time, memory and disk.
- **Everything is logged**, and the log shows if someone edited it.

## Using it

Start a message with `&ai`, or reply to a message from the agent. In a voice note, start with "Agent".

| Send | What it does |
| --- | --- |
| `&ai` and a request in your own words | Does it, or asks when something is unclear |
| `&ai status` | Shows processor, memory, disks, battery and the state of the agent |
| `&ai stop` | Ends everything. Start again on the laptop with `scripts\start.ps1` |
| `&ai undo` | Restores the last file it replaced, for 30 days. Typed only |
| `&ai show my tools` | Lists the saved tools |
| `&ai disable tool <name>`, `restore tool <name>` | Switches a saved tool off or on |
| `&ai what did you do today?` | Shows the log |
| `&ai help` | Shows examples |

## Installing it

Follow [docs/installation.md](docs/installation.md). Gmail needs [docs/gmail-setup.md](docs/gmail-setup.md).

## How it is built

Five programs, each under its own Windows account, talk over a local pipe. `control` decides what may happen; the others only do their own part.

| Folder in `packages` | Job | May not |
| --- | --- | --- |
| `bridge` | WhatsApp connection | Read files |
| `control` | Queue, approvals, log, Gmail drafts, saved tools | Read my files |
| `agent` | Claude, file index, voice, pictures | Change files or approve anything |
| `runner` | Runs programs in containers | Reach the internet, unless approved |
| `desktop` | Status, opening apps, saving approved files | Act without `control` |
| `shared` | Message types and checks that all of them use | |

A request goes `bridge` → `control` → `agent`. The agent asks `control` for every action, and `control` passes it to `runner` or `desktop` after checking it.

To read the code, start with `packages/shared/src/protocol.ts` (everything the programs can ask each other), then `packages/control/src/control.ts`, then `packages/agent/src/tools.ts`. Reasons for the larger choices are in [docs/decisions](docs/decisions), and packages are listed in [DEPENDENCIES.md](DEPENDENCIES.md).

## Working on it

```powershell
npm ci
npm run typecheck
npm run test:quick       # seconds; needs nothing else
npm test                 # everything; needs the packages below
npm run test:requests    # real requests to Claude with invented files; uses your plan
```

`npm test` also needs, once:

```powershell
$cache = "$PWD\node_modules\.cache"
packages\agent\python\install.ps1 -Target $cache\wla-python -Models $cache\wla-models -Tests
packages\runner\install-packages.ps1 -Target $cache\wla-packages
packages\runner\install-libreoffice.ps1 -Target $cache\libreoffice
```

To try a request without WhatsApp: `node tests/requests/try.ts "find the Flint contract"`. It uses invented files and stand-ins for WhatsApp and Gmail.
