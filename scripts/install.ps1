#Requires -Version 5.1
#Requires -PSEdition Desktop
#Requires -RunAsAdministrator
# Step 2 of the installation, and the way to update: run it again after the code changed.
#   1. copies the programs to C:\Program Files, where the wla-* accounts cannot change them (C:\dev is open to every account),
#      with a separate Python for commands that the firewall keeps off the internet
#   2. creates the data folders and sets who may use each one
#   3. installs the Python packages, LibreOffice and the models
#   4. registers the scheduled tasks, switched off; start.ps1 switches them on
#   5. makes the command "agent" and its shortcut on the desktop
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

$source = Split-Path $PSScriptRoot
if ($source -eq $program) { throw 'Run this from the project folder, not from the installed copy.' }
if (-not (Test-Path $node)) { throw "Node.js for all users is needed at $node. See docs\installation.md." }
if (-not (Test-Path $python)) { throw "Python for all users is needed at $python. See docs\installation.md." }
if (-not (Test-Path "$source\node_modules")) { throw 'Run "npm ci" in the project folder first.' }
$state = Read-State $defaultData
if ($state.owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'Run this from the same Windows account as setup-accounts.ps1.' }
& "$PSScriptRoot\stop.ps1"

# 1. The programs. Links are left out of the copy, because they point back into the project folder, and made again.
$links = "$program\node_modules\@wla"
if (Test-Path $links) { Get-ChildItem $links | ForEach-Object { [IO.Directory]::Delete($_.FullName) } }      # removes only the links
$leaveOut = '.claude', '.git', '.github', 'docs', 'tests', 'node_modules\.cache', 'node_modules\typescript', 'node_modules\@typescript', 'node_modules\@types' |
    ForEach-Object { "$source\$_" }
robocopy $source $program /MIR /XJ /R:2 /W:2 /NFL /NDL /NJH /NP /XD $leaveOut '__pycache__' '.venv' /XF '*.pyc' '*.log' "$source\.env"
if ($LASTEXITCODE -ge 8) { throw "Copying the programs failed (robocopy code $LASTEXITCODE)" }
New-Item -ItemType Directory -Force $links | Out-Null
foreach ($package in Get-ChildItem "$program\packages" -Directory) { New-Item -ItemType Junction -Path "$links\$($package.Name)" -Target $package.FullName | Out-Null }
Add-Type -Path "$program\scripts\windows.cs" -ReferencedAssemblies System.Core -OutputAssembly "$program\scripts\windows.dll" -IgnoreWarnings

# Scripts of commands run under my own account, so they get a Python of their own that the firewall can tell apart
$commandPython = "$program\packages\desktop\python"
$pythonHome = Split-Path $python
New-Item -ItemType Directory -Force $commandPython | Out-Null
Copy-Item "$pythonHome\python.exe", "$pythonHome\python3*.dll", "$pythonHome\vcruntime*.dll" $commandPython
Set-Content "$commandPython\python314._pth" "$pythonHome\Lib", "$pythonHome\DLLs" -Encoding ascii
Get-NetFirewallRule -Name $firewallRules[2] -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -Name $firewallRules[2] -DisplayName $firewallRules[2] -Direction Outbound -Action Block -Profile Any -Program "$commandPython\python.exe" | Out-Null

# 2. The data folders. Each is closed before anything is put in it.
foreach ($entry in $grants.GetEnumerator()) {
    $path = Join-Path $defaultData $entry.Name
    if ([IO.Path]::GetExtension($path)) { continue }                      # the files below
    New-Item -ItemType Directory -Force $path | Out-Null
    icacls $path /setowner '*S-1-5-32-544' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not take ownership of $path" }
    Set-Access $path $entry.Value $state
}
$config = "$defaultData\config\config.json"
if (-not (Test-Path $config)) { Copy-Item "$program\config\config.example.json" $config }
Push-Location $program
try { & $node -e "import('@wla/shared').then((m) => m.createKeys(process.argv[1]))" "$defaultData\keys" } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw 'The connection keys could not be made' }

# 3. Python packages and LibreOffice for the runner's jobs, then the packages and models of the agent (about 2 GB, only the first time)
& "$program\packages\runner\install-packages.ps1" -Target "$defaultData\packages"
& "$program\packages\runner\install-libreoffice.ps1" -Target "$defaultData\libreoffice"
& "$program\packages\agent\python\install.ps1" -Target "$defaultData\agent\python" -Models "$defaultData\agent\models"
# Again, now that the files exist: those scripts and the copied files have permissions of their own
foreach ($entry in $grants.GetEnumerator()) { Set-Access (Join-Path $defaultData $entry.Name) $entry.Value $state }

# 4. The scheduled tasks
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$settings = @{
    AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true; StartWhenAvailable = $true
    MultipleInstances = 'IgnoreNew'
}
foreach ($name in $services.Keys) {
    $account, $package, $more = $services[$name]
    # The full path in the command line is how stop.ps1 recognises these programs
    $arguments = "`"$program\packages\$package\src\index.ts`" $more".Trim()
    $task = @{
        TaskName = $name; TaskPath = $tasks; Force = $true
        Settings = New-ScheduledTaskSettingsSet @settings -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -Disable
    }
    # The restart setting above gives up after three tries, and may not count a program that ends by itself as a failure.
    # So this trigger also tries every minute. It is ignored while the program runs.
    $everyMinute = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
    if ($account -eq 'owner') {
        # desktop must run in my own session. conhost --headless keeps its console window out of sight.
        $task.Action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless `"$node`" $arguments" -WorkingDirectory $program
        $task.Trigger = (New-ScheduledTaskTrigger -AtLogOn -User $me), $everyMinute
        $task.Principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask @task | Out-Null
    } else {
        # With the password, not "S4U": without it Windows cannot open the credentials this account encrypted
        $saved = $state.accounts | Where-Object name -eq $account
        $task.Action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $program
        $task.Trigger = (New-ScheduledTaskTrigger -AtStartup), $everyMinute
        $password = (New-Object PSCredential($account, $saved.password)).GetNetworkCredential().Password
        Register-ScheduledTask @task -User "$env:COMPUTERNAME\$account" -Password $password -RunLevel Limited | Out-Null
    }
}
# Sets and proves the permissions at every start and every 15 minutes, mostly only for what changed. SYSTEM can reach every file.
# Priority 5 is normal. The default, 7, makes it wait for every other program, while requests wait for it.
$powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$step = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File `"$program\scripts\update-permissions.ps1`""
Register-ScheduledTask -TaskName 'permissions' -TaskPath $tasks -Force -Action $step -User 'SYSTEM' -RunLevel Highest `
    -Trigger (New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)) `
    -Settings (New-ScheduledTaskSettingsSet @settings -Priority 5 -ExecutionTimeLimit (New-TimeSpan -Hours 3) -Disable) | Out-Null

# Tells me that the laptop is up. Windows logs event 27 at every start, also after hibernation, which is not a "start-up" for the other trigger.
$woke = New-CimInstance -ClientOnly -CimClass (Get-CimClass MSFT_TaskEventTrigger -Namespace 'Root/Microsoft/Windows/TaskScheduler')
$woke.Enabled = $true
$woke.Subscription = "<QueryList><Query Path='System'><Select Path='System'>*[System[Provider[@Name='Microsoft-Windows-Kernel-Boot'] and EventID=27]]</Select></Query></QueryList>"
Register-ScheduledTask -TaskName 'autostart' -TaskPath $tasks -Force -User 'SYSTEM' -RunLevel Highest `
    -Action (New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument "/c `"$program\scripts\autostart.bat`"") `
    -Trigger (New-ScheduledTaskTrigger -AtStartup), $woke -Settings (New-ScheduledTaskSettingsSet @settings -Disable) | Out-Null

# 5. The command. This folder is on every user's search path, so "agent" works in any window
Set-Content $command "@`"$program\scripts\agent.bat`" %*" -Encoding ascii
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
$link.TargetPath = "$env:SystemRoot\System32\conhost.exe"      # --headless: no window
$link.Arguments = "--headless `"$PSHOME\powershell.exe`" -NoProfile -ExecutionPolicy Bypass -File `"$program\scripts\agent.ps1`""
$link.Save()

Get-ScheduledTask -TaskPath $tasks | Format-Table TaskName, State -AutoSize
"Installed. Next: edit $config as administrator, sign in to the services (docs\installation.md), then start.ps1"
