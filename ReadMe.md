# WhatsApp Laptop Agent

**Write to yourself on WhatsApp, and your laptop answers.** Ask for a file you left at home, a document as PDF, a draft email or a fact from your own notes. The agent does it on your Windows laptop and replies in the same chat.

<p align="center"><img src="docs/images/chat.svg" width="640" alt="An invented chat. You ask for a signed contract and get the PDF. Then you ask for a new date in a proposal; the agent shows the exact change and waits for your yes."></p>

- **Runs on your own laptop**, with Windows 11 and your existing Claude plan. Files are searched on the laptop itself; only what a request needs goes to Claude.
- **Waits for you.** If the laptop is off, requests of up to 72 hours old run when it is back.
- **Asks first.** Your originals change only after you reply `yes` to the exact change.

**Contents:** [What you can ask](#what-you-can-ask) · [How it works](#how-it-works) · [What keeps it safe](#what-keeps-it-safe) · [Setting it up](#setting-it-up) · [Daily use](#daily-use) · [When something is wrong](#when-something-is-wrong) · [Limits](#limits-to-know-about) · [For developers](#for-developers)

## What you can ask

Start a message with `&ai`, or reply to a message from the agent. In an English voice note, start with "Agent".

| You want | Send, for example |
| --- | --- |
| A file | `&ai send the invoice PDF that mentions "Flint"` |
| An answer from your files | `&ai what does the vendor contract say about late payment?` |
| Another format | `&ai convert the agenda Word file to PDF` |
| A change in a document | `&ai fix the wrong date on page 2 of the proposal` |
| A draft email | `&ai draft a mail from work to Ravi saying the session moves to Friday` |
| Something from the web | `&ai find the latest TDS rate for professional fees` |
| An application opened | `&ai open notepad` (only applications on your list) |

If it does not know a task yet, it writes a small program for it, runs that on copies, and asks whether to keep it as a tool. Six tools come with it: Word to PDF, merge PDFs, split a PDF, convert images, Excel to CSV, and zip.

You can also **add commands for the laptop itself**, such as `&ai add a command that keeps the laptop awake with the display off`. You see the whole script and approve it with a code from an authenticator app. See [Commands](docs/installation.md#commands).

These exact commands work without Claude:

| Send | What it does |
| --- | --- |
| `&ai help` | Shows examples |
| `&ai status` | Shows processor, memory, disks, battery and open applications |
| `&ai what did you do today?` | Shows the log |
| `&ai show my commands` | Lists the commands you added |
| `&ai <name of a command>`, `&ai off` | Starts a command you added, or ends the one that is on. Starting is typed only |
| `&ai undo` | Restores the last file it replaced, for 30 days. Typed only |
| `&ai show my tools` | Lists the saved tools |
| `&ai disable tool <name>`, `restore tool <name>` | Switches a saved tool off or on |
| `&ai stop` | Ends everything. Start again on the laptop with `agent start` |

## How it works

Five small programs share the work. Four of them run under Windows accounts of their own, so a mistake in one cannot reach what the others hold.

![Your phone talks to bridge, bridge to control, and control to agent, runner and desktop. Windows blocks agent and runner from closed data.](docs/images/architecture.svg)

1. `bridge` receives your message and hands it to `control`, which puts it in the queue.
2. `control` runs an exact command itself, and gives anything else to `agent`.
3. `agent` asks Claude what to do. It can read the folders you allow, but it must ask `control` for every action.
4. `control` checks the action, asks you if it needs your approval, and writes it in the log.
5. `runner` runs programs on copies. `desktop` saves the result, opens applications and reads the status.
6. The answer goes back through `control` and `bridge` to your chat.

| Program | Windows account | Job | May not |
| --- | --- | --- | --- |
| `bridge` | `wla-bridge` | WhatsApp connection | Read your files |
| `control` | `wla-control` | Queue, approvals, log, Gmail drafts, saved tools | Read your files |
| `agent` | `wla-agent` | Claude, file index, voice, pictures | Change files or approve anything |
| `runner` | `wla-run`, or `wla-run-net` with internet | Runs programs in containers | Use the internet, unless you approve it |
| `desktop` | Your own | Status, opening applications, saving files | Act without `control` |

## What keeps it safe

- **It sees only your self-chat.** Messages from other chats are dropped before they are decrypted.
- **Closed data stays closed.** Windows itself keeps the agent out of passwords, keys, browser data and the folders you choose. This is proved by really trying to open files as the agent's accounts: everything once a day, and what changed at every start and every 15 minutes. If one opens, the agent gets no work.
- **It works on copies.** An original changes only after your `yes`, and `&ai undo` brings it back.
- **A new command needs a code.** Its script runs closed in: no files, no internet, no other programs. It ends when you come back, close the lid or send `&ai off`, and also if anything crashes.
- **Only a typed `yes` approves.** You reply to the message that shows the exact action. A voice note never approves anything.
- **It cannot send email.** It only makes drafts.
- **New programs run in a closed container**: no internet, no access to your files, and limits on time, memory and disk.
- **Files that could contact a website are not opened by themselves**: web pages and programs never, files the agent made only after your `yes`.
- **Everything is logged**, and the log shows if someone edited it.

## Setting it up

This is an overview; **[docs/installation.md](docs/installation.md) has every command and explains what to check.**

![The setup in eight steps: programs, accounts, install, choose folders, preview, sign in, start, test.](docs/images/setup.svg)

**You need**

- A Windows 11 laptop on which you are an administrator. Home edition is enough.
- About 6 GB of free disk space, of which about 2.5 GB is downloaded once.
- WhatsApp on your phone, and a Claude plan.
- For email drafts: a Gmail account and ten minutes for [docs/gmail-setup.md](docs/gmail-setup.md). You can skip this.

**The steps**

An administrator window is: right-click Start, choose **Terminal (Admin)**, then run `powershell`. Work in the project folder.

| Step | What you do | What happens |
| --- | --- | --- |
| 1. Programs | Install Node 26 and Python 3.14 for all users, then `npm ci` | The project gets its packages |
| 2. Accounts | `.\scripts\setup-accounts.ps1` | Makes five hidden accounts that nobody can sign in with, and two firewall rules |
| 3. Install | `.\scripts\install.ps1` | Copies the programs to `C:\Program Files\WhatsAppLaptopAgent`. All of it stays off |
| 4. Choose folders | Edit `C:\ProgramData\WhatsAppLaptopAgent\config\config.json` | You decide what the agent may read |
| 5. Preview | `.\scripts\apply-permissions.ps1 -WhatIf` | Shows what would change on your files, and changes nothing |
| 6. Sign in | WhatsApp, Claude and, if you want, Gmail | Each sign-in is encrypted for the one account that uses it |
| 7. Start | `.\scripts\start.ps1` | Sets the permissions, proves them, then switches everything on |
| 8. Test | Send `&ai status` from your phone | The first answer |

**The settings that matter most** (step 4)

```json
{
  "allowedRoots": ["C:\\Users\\<me>\\Documents"],
  "outputFolder": "C:\\Users\\<me>\\Documents\\Agent Output",
  "securedPaths": ["C:\\Users\\<me>\\Documents\\Bank"],
  "securedPatterns": ["*passport*"],
  "allowedApps": [{ "name": "Notepad", "path": "C:\\Windows\\System32\\notepad.exe" }]
}
```

| Setting | Meaning |
| --- | --- |
| `allowedRoots` | The only folders of yours that the agent may read |
| `outputFolder` | Where new files are put |
| `securedPaths`, `securedPatterns` | Folders and file names that stay closed, even inside an allowed folder |
| `allowedApps` | The only applications it may open |

This is only a part of the file. [config/config.example.json](config/config.example.json) shows all settings. **A misspelled folder is not protected**, so read the warnings in step 5.

## Daily use

The agent starts with Windows and tells you on WhatsApp when it is ready.

| You want to | Do this on the laptop |
| --- | --- |
| Stop it, also after a restart | `agent stop` in any window |
| Start it again | `agent start` in any window |
| Switch it with the mouse | The desktop shortcut `Laptop Agent` |
| Change the settings | Edit `config.json` as administrator, then `agent stop` and `agent start` |
| Install a newer version | `npm ci`, then `.\scripts\install.ps1` as administrator, then `agent start` |
| Remove everything | `.\scripts\uninstall.ps1` as administrator. Your own files stay |

Starting and stopping run in the background. Windows asks for your permission, and a message box appears only for a question or an error.

## When something is wrong

| You see | Try this |
| --- | --- |
| No answer to `&ai status` | Is the laptop on and online? Then run `agent start`; after `&ai stop` it stays off until you do |
| "Could not start the laptop agent" | The message says why. The details are in `C:\ProgramData\WhatsAppLaptopAgent\setup\agent-command.log` |
| "I cannot run requests: the permission check ..." | Run `.\scripts\check-permissions.ps1` as administrator. It names the files |
| A Gmail sign-in has expired | Sign in again: [step 6 of the installation](docs/installation.md#6-sign-in-to-the-services) |
| One part does not run | See "why a part does not run" in [the installation guide](docs/installation.md#daily-use) |

## Limits to know about

- **Anyone who holds your unlocked phone can use the agent.** Lock WhatsApp on your phone.
- WhatsApp has no official way to do this. The project uses the unofficial library Baileys, and WhatsApp could suspend a number that uses it.
- The agent can read everything in the allowed folders, so close what is private. It removes the passwords and keys it recognises from text, but not every one.
- Voice notes must be in English. You cannot send it photos or files as part of a request.
- It never deletes your files and never writes to other people.

More are listed in [the installation guide](docs/installation.md#known-limits), with what has not been tested yet.

## For developers

| Folder | What is in it |
| --- | --- |
| `packages` | The five programs, and `shared`: the message types and checks that all of them use |
| `starter-tools` | The six tools that come with it |
| `scripts` | Installation, accounts, permissions, start and stop |
| `tests` | `unit`, `integration`, `security`, and `requests` (real requests to Claude) |
| `docs` | The guides, and the reasons for the larger choices in [docs/decisions](docs/decisions) |

To read the code, start with `packages/shared/src/protocol.ts` (everything the programs can ask each other), then `packages/control/src/control.ts`, then `packages/agent/src/tools.ts`. The packages used are explained in [DEPENDENCIES.md](DEPENDENCIES.md).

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

Some permission tests need an administrator PowerShell and others an ordinary one. A skipped test says which.

To try a request without WhatsApp: `node tests/requests/try.ts "find the Flint contract"`. It uses invented files and stand-ins for WhatsApp and Gmail.
