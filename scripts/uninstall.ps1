#Requires -Version 5.1
#Requires -PSEdition Desktop
#Requires -RunAsAdministrator
# Reverses install.ps1, apply-permissions.ps1 and setup-accounts.ps1. Safe to run more than once, or after one of them stopped halfway.
# My own files stay as they are; only the entries for the wla-* accounts are taken off them.
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force
if ((Split-Path $PSScriptRoot) -eq $program) { throw 'Run this from the project folder, not from the installed copy.' }

# 1. Tasks
& "$PSScriptRoot\stop.ps1"
Get-ScheduledTask -TaskPath $tasks -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false

# 2. Permission entries, while Windows still knows the accounts
if (Test-Path "$defaultData\setup\changed-folders.txt") { & "$PSScriptRoot\apply-permissions.ps1" -Remove }

# 3. Accounts, but only those made by setup-accounts.ps1
foreach ($name in $accountNames) {
    $user = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
    if (-not $user) { continue }
    if ($user.Description -ne $note) { Write-Warning "Account $name was not made by setup-accounts.ps1, so it stays."; continue }
    $sid = $user.SID.Value

    Disable-LocalUser -Name $name
    Get-CimInstance Win32_Process |
        Where-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid -eq $sid } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" | Remove-CimInstance       # deletes C:\Users\<account>
    [Wla.Native]::SetLogonRights($sid, [string[]]($signInDenied + 'SeBatchLogonRight'), $false)
    Remove-ItemProperty -Path $hiddenAccounts -Name $name -ErrorAction SilentlyContinue
    Remove-LocalUser -Name $name
    "Removed account $name"
}

# 4. The firewall rules after the accounts, so wla-run is never without it
foreach ($rule in $firewallRules) {
    if (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -Name $rule; "Removed firewall rule $rule" }
}

# The container that scripts of commands ran in, registered for my own account
if (Test-Path $python) { & $python -I -c "import ctypes; ctypes.WinDLL('userenv').DeleteAppContainerProfile(ctypes.c_wchar_p('WhatsAppLaptopAgent.command'))" }

# 5. Programs
foreach ($file in $command, $shortcut) { if (Test-Path $file) { Remove-Item $file } }
if (Test-Path $program) {
    if (Test-Path "$program\node_modules\@wla") { Get-ChildItem "$program\node_modules\@wla" | ForEach-Object { [IO.Directory]::Delete($_.FullName) } }
    Remove-Item -Recurse -Force $program
    "Removed $program"
}

# 6. Data, only if I say so
if (Test-Path $defaultData) {
    "$defaultData still holds the configuration, the log, approved tools and the originals kept before changes."
    'The saved WhatsApp, Gmail and Claude sign-ins in it no longer work, because their accounts are gone.'
    if ((Read-Host 'Type DELETE to delete all of it, or press Enter to keep it') -ceq 'DELETE') { Remove-Item -Recurse -Force $defaultData; "Deleted $defaultData" }
}
'Uninstall finished.'
