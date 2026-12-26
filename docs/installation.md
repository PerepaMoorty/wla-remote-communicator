# Installing the laptop agent

From nothing to the first answer. Do the steps in this order, on the laptop, signed in to your own Windows account.

- **Administrator window** means: right-click Start, choose **Terminal (Admin)**, then run `powershell`. The scripts need Windows PowerShell 5.1, not PowerShell 7.
- Run every command in the project folder: `cd C:\dev\Remote_Communicator`
- The system stays off until step 7.
- Only if you ran the early M0 test: first remove it, see [the end of this page](#removing-the-m0-test).

![The setup in eight steps](images/setup.svg)

## 1. Node, Python and the packages

Both must be installed **for all users**, because the service accounts use them. In an administrator window:

```powershell
winget install --id OpenJS.NodeJS --exact --source winget          # skip if C:\Program Files\nodejs\node.exe exists; version 26 or later
winget install --id Python.Python.3.14 --version 3.14.11 --exact --source winget --scope machine --override '/quiet InstallAllUsers=1 PrependPath=0 Include_launcher=0 Include_test=0 AssociateFiles=0 Shortcuts=0'
```

In an ordinary window:

```powershell
npm ci
```

## 2. Create the Windows accounts

In an administrator window:

```powershell
.\scripts\setup-accounts.ps1
```

It creates `wla-bridge`, `wla-control`, `wla-agent`, `wla-run` and `wla-run-net`. They are hidden, are not administrators, and cannot be used to sign in to Windows. `wla-run` has no internet, and `wla-run-net` cannot reach devices on your home network.

## 3. Install

In the same window:

```powershell
.\scripts\install.ps1
```

The first time, this downloads about 2.5 GB. It copies the programs to `C:\Program Files\WhatsAppLaptopAgent`, makes the data folders in `C:\ProgramData\WhatsAppLaptopAgent`, and adds the scheduled tasks, switched off.

## 4. Write the configuration

```powershell
notepad C:\ProgramData\WhatsAppLaptopAgent\config\config.json
```

Open it from the administrator window, or it cannot be saved. Replace every example value.

| Setting | What to enter |
| --- | --- |
| `allowedRoots` | Folders the agent may read. It can read nothing else |
| `outputFolder` | Where new files are put |
| `securedPaths` | Folders inside the allowed ones that must stay closed, such as bank papers and identity documents |
| `securedPatterns` | File names that must stay closed wherever they are, such as `*passport*` |
| `allowedApps` | Applications it may open: a name, and the full path of a program or shortcut. Use a shortcut for a Steam game, or for a browser that must open one fixed site |

Browser data, SSH keys, `.env` files, key files and password databases are always closed. You do not have to list them.

## 5. Preview the permissions

Look at what will change, without changing anything:

```powershell
.\scripts\apply-permissions.ps1 -WhatIf
```

Read the warnings: **"In the configuration, but not found" means a folder is misspelled, and is not protected.**

Step 7 applies the permissions. They add entries for the five `wla-*` accounts to your allowed folders, your secured data (including `AppData`) and folders that every account can write to, such as `C:\dev`. Your own access does not change. The first run can take some minutes.

## 6. Sign in to the services

Windows encrypts each stored sign-in for the account that made it. So each command must run **as the account that will use it**. `run-as.ps1` does that, while you type in your own window. Run it from the administrator window.

**WhatsApp**

```powershell
.\scripts\run-as.ps1 wla-bridge packages/bridge/src/pair.ts
```

On the phone, enter the code under **Linked devices**. You can remove the old M0 device there.

**Claude.** First get a token, in an ordinary window of your own, because this opens your browser:

```powershell
& "C:\Program Files\WhatsAppLaptopAgent\node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe" setup-token
```

Copy the token it prints. Then store it as the agent:

```powershell
.\scripts\run-as.ps1 wla-agent packages/agent/src/save-token.ts
```

The agent gives the token to Claude as `CLAUDE_CODE_OAUTH_TOKEN` when it starts. It is stored only in encrypted form.

**Gmail.** Follow [gmail-setup.md](gmail-setup.md) to step 4, with two differences: the account is `wla-control`, and it cannot read your Downloads folder. In the administrator window:

```powershell
Copy-Item "<downloaded file>" C:\ProgramData\WhatsAppLaptopAgent\control\client.json
.\scripts\run-as.ps1 wla-control packages/control/src/gmail-sign-in.ts work --client C:\ProgramData\WhatsAppLaptopAgent\control\client.json
```

Copy the address it prints into your own browser. When it says `Signed in`, delete both copies of the file.

**Authenticator app, for adding commands.** Only needed if you want to add commands from WhatsApp, see [Commands](#commands).

## 7. Start

In the administrator window:

```powershell
.\scripts\start.ps1
```

It checks the configuration, sets the permissions, then tries to open every secured file as each `wla-*` account. **If even one opens, nothing starts**, and `.\scripts\check-permissions.ps1` shows which.

A folder that another program keeps locked cannot be listed. It passes with a note, but only if all five accounts are refused at the folder itself.

At the end, all tasks except `permissions` should be `Running`.

## 8. Test

Send yourself on WhatsApp:

```text
&ai status
```

## Daily use

| You want to | Do this |
| --- | --- |
| Stop everything, also after a restart | `agent stop`, or the desktop shortcut `Laptop Agent` |
| Start again, also after `&ai stop` | `agent start`, or the same shortcut. Both work in the background; a message box appears only for a question or an error |
| See what the last `agent start` or `agent stop` did | As administrator, open `C:\ProgramData\WhatsAppLaptopAgent\setup\agent-command.log` |
| Change the configuration | Edit it as in step 4, then `agent stop` and `agent start` |
| Install a new version of the code | `npm ci`, then `.\scripts\install.ps1` in an administrator window, then `agent start` |
| See why a part does not run | In an administrator window: `.\scripts\stop.ps1`, then `.\scripts\run-as.ps1 wla-control packages/control/src/index.ts`. The other parts work the same way |
| Remove everything | In an administrator window: `.\scripts\uninstall.ps1`. It asks before it deletes the data |

- The parts start with Windows, even when nobody is signed in. Only `desktop` needs you to be signed in.
- The permissions are set and proved again at every start and every 15 minutes. Mostly only what changed since the last proof is looked at, which takes seconds. Everything is looked at once a day, after a change of the configuration, and when Windows no longer knows all changes since the last proof.
- Windows keeps only the latest changes, 32 MB by default. After a long time without the agent, the first start therefore looks at everything.
- **Never reset the password of a `wla-*` account.** Its stored sign-ins would be lost.
- After `uninstall.ps1`, the stored sign-ins are useless even if you keep the data folder. Delete the folder before installing again, unless you need the log.

## Commands

A command makes the laptop itself do something, such as staying awake with the display off. Ask for one on WhatsApp, read its script, and approve it with a 6-digit code from an authenticator app. After that, `&ai <name>` runs it without Claude.

**Set up the app once**, in the administrator window. Run it again for a new phone, or to unlock codes after five wrong ones:

```powershell
.\scripts\run-as.ps1 wla-control packages/control/src/set-up-codes.ts
```

Lock the authenticator app itself with a fingerprint or PIN. Otherwise your unlocked phone holds both WhatsApp and the codes.

- **What a script can do:** ask for `keep awake`, `display off`, `lock`, `volume` and closing an application. Nothing else exists, so another kind of command needs a change in `packages/desktop/src/command_helper.py`.
- **What it cannot do:** write or delete any file, read your files or `C:\dev`, change Windows, start or end programs, type, see windows, or use the internet or a network. It runs in an app container without any rights, like the runner's jobs (`docs/decisions/0002-runner-isolation.md`). It gets at most 10% of the processor and 256 MB of memory.
- **When a lasting command ends:** you send `&ai off`, use the mouse or keyboard, or close the lid. It also ends after 24 hours, and with `&ai stop` and `agent stop`.
- **If `off` cannot arrive:** the command ends a minute after `desktop` loses `control`. If only the internet or WhatsApp is gone, it stays on until you use the laptop, close the lid, or 24 hours have passed.
- **After a crash:** Windows ends the script and lets the laptop sleep again as soon as the program that watches it is gone. A changed volume is put back then, or when `desktop` next starts.
- A command that reaches the laptop more than 10 minutes late is not run.

## Known limits

- A file with loose permissions of its own is not noticed while another program keeps its folder locked. The check at the next start normally finds it.
- The `agent` program must reach the internet to talk to Claude. Its rules stop Claude from sending your files elsewhere, but Windows would not stop the program itself if someone took it over.
- Text in the log that is marked `"by":"agent"` is what the agent says about itself. Rows marked `"by":"control"` are what was really asked of the laptop.
- USB sticks formatted as FAT or exFAT have no permissions, so any account on the laptop can read them.
- The service accounts can still create new, empty folders directly in `C:\`.
- `Windows`, `Program Files` and `ProgramData` are not closed to these accounts, because programs need them. The agent's own path checks refuse them.
- `wla-bridge` can read `config.json`, so it knows your folder names and mail addresses, but it cannot open the files.

- A script of a command can read what Windows opens to every app, such as `C:\Program Files`. It has no internet and can write nowhere, so it can only show you a short error text.

## Not tested yet

The accounts, the installation, the sign-ins, the start and the permission check for all five accounts have been run on one real laptop. Look closely at these the first time:

1. Starting by itself after a restart of Windows or after hibernation, and starting again after a crash.
2. The check that looks only at what changed: tested with the real scripts and stand-in accounts (`tests/security/permissions-update.test.ts`), not yet with the installed ones.
3. `uninstall.ps1`.
4. Commands on the real laptop: turning the display off without going to sleep, and closing the lid.

## Removing the M0 test

Stop the M0 bridge if it is still running. Then, in an administrator window:

```powershell
.\.claude\prototypes\runner\undo.ps1
Remove-Item -Recurse C:\ProgramData\WhatsAppLaptopAgent-M0-jobs
```

If it stops with "Python was not removed", keep Python: step 1 needs the same version. Everything else is gone by then, except the folder with the test passwords. Delete that:

```powershell
Remove-Item -Recurse "$env:LOCALAPPDATA\WhatsAppLaptopAgent-M0-runner"
```
