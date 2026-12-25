#Requires -Version 5.1
#Requires -PSEdition Desktop
# The simple way to start and stop everything, run by agent.bat. Without "start" or "stop" it asks.
param([ValidateSet('', 'start', 'stop')][string]$Do = '', [switch]$OwnWindow)
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

if (-not (Test-Administrator)) {
    try { Start-Process "$PSHOME\powershell.exe" -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -OwnWindow $Do" }
    catch { 'Windows needs your permission for this, so nothing was changed.' }
    return
}
try {
    if (-not $Do) {
        $task = Get-ScheduledTask -TaskPath $tasks -TaskName 'control' -ErrorAction SilentlyContinue
        $on = $task.State -eq 'Running' -and -not (Test-Path "$defaultData\control\stopped")      # that file is left by "&ai stop"
        $Do = if ($on) { 'stop' } else { 'start' }
        if ((Read-Host "The laptop agent is $(if ($on) { 'running' } else { 'stopped' }). Do you want to $Do it? (y/n)") -notmatch '^\s*y') { 'Nothing was changed.'; return }
    }
    & "$PSScriptRoot\$Do.ps1"
} catch { Write-Host $_ -ForegroundColor Red }
finally { if ($OwnWindow) { [void](Read-Host 'Press Enter to close this window') } }
