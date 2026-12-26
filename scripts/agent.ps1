#Requires -Version 5.1
#Requires -PSEdition Desktop
# The simple way to start and stop everything, run by agent.bat. Without "start" or "stop" it asks.
# The work runs as administrator without a window. Only a question or an error is shown, as a message box.
param([ValidateSet('', 'start', 'stop')][string]$Do = '', [switch]$Hidden)
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

if (-not $Hidden) {
    try { Start-Process "$PSHOME\powershell.exe" -Verb RunAs -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Hidden $Do" }
    catch { 'Windows needs your permission for this, so nothing was changed.'; return }
    if ($Do) { "Working on `"$Do`" in the background. You can close this window. A message box appears if it fails." }
    return
}
function Show-Box([string]$Text, [int]$Kind) { (New-Object -ComObject WScript.Shell).Popup($Text, 0, 'Laptop Agent', $Kind + 0x10000) }      # 0x10000: in front
try {
    if (-not $Do) {
        $task = Get-ScheduledTask -TaskPath $tasks -TaskName 'control' -ErrorAction SilentlyContinue
        $on = $task.State -eq 'Running' -and -not (Test-Path "$defaultData\control\stopped")      # that file is left by "&ai stop"
        $Do = if ($on) { 'stop' } else { 'start' }
        if ((Show-Box "The laptop agent is $(if ($on) { 'running' } else { 'stopped' }). Do you want to $Do it?" (4 + 32)) -ne 6) { return }      # 6 is Yes
    }
    & "$PSScriptRoot\$Do.ps1" *> "$defaultData\setup\agent-command.log"      # what the window used to show, for the last run only
} catch { [void](Show-Box "Could not $Do the laptop agent.`n`n$_" 16) }
