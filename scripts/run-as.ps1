#Requires -Version 5.1
#Requires -PSEdition Desktop
#Requires -RunAsAdministrator
# Opens a PowerShell window as one of the service accounts, in the installed program folder. Needed for signing in to
# WhatsApp, Gmail and Claude, because Windows ties the stored sign-in to the account that made it.
#   .\run-as.ps1 wla-bridge
param([Parameter(Mandatory)][ValidateSet('wla-bridge', 'wla-control', 'wla-agent', 'wla-run', 'wla-run-net')][string]$Account)
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

$saved = (Read-State $defaultData).accounts | Where-Object name -eq $Account
$denied = [string[]]@('SeDenyInteractiveLogonRight')
# These accounts may not sign in at the screen. Windows checks that only at the moment of signing in, so allow it for that moment.
[Wla.Native]::SetLogonRights($saved.sid, $denied, $false)
try {
    Start-Process "$PSHOME\powershell.exe" -Credential (New-Object PSCredential("$env:COMPUTERNAME\$Account", $saved.password)) -LoadUserProfile -WorkingDirectory $program `
        -ArgumentList '-NoExit', '-NoLogo', '-NoProfile', '-Command', "`$Host.UI.RawUI.WindowTitle = '$Account'"
} finally { [Wla.Native]::SetLogonRights($saved.sid, $denied, $true) }
"A window for $Account is open. Close it when you are done."
