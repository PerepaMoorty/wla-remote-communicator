#Requires -Version 5.1
#Requires -PSEdition Desktop
#Requires -RunAsAdministrator
# Runs one of the installed programs as a service account, while I type and read in this window. Needed for signing in to
# WhatsApp, Gmail and Claude, because Windows ties the stored sign-in to the account that made it. Ctrl+C ends it.
#   .\run-as.ps1 wla-bridge packages/bridge/src/pair.ts
param(
    [Parameter(Mandatory)][ValidateSet('wla-bridge', 'wla-control', 'wla-agent', 'wla-run', 'wla-run-net')][string]$Account,
    [Parameter(Mandatory)][string]$Script,
    [Parameter(ValueFromRemainingArguments)][string[]]$Arguments
)
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

$saved = (Read-State $defaultData).accounts | Where-Object name -eq $Account
$denied = [string[]]@('SeDenyInteractiveLogonRight')
# These accounts may not sign in at the screen. Windows checks that only at the moment of signing in, so allow it for that moment.
[Wla.Native]::SetLogonRights($saved.sid, $denied, $false)
try { $process = Start-Here $node (@($Script) + $Arguments) $program $Account $saved.password }
finally { [Wla.Native]::SetLogonRights($saved.sid, $denied, $true) }
Connect-Here $process
exit $process.ExitCode
