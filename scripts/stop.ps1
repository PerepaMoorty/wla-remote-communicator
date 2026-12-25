#Requires -Version 5.1
#Requires -PSEdition Desktop
#Requires -RunAsAdministrator
# Stops everything and keeps it stopped, also after a restart of Windows, until start.ps1 is run.
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

$found = @(Get-ScheduledTask -TaskPath $tasks -ErrorAction SilentlyContinue)
$found | Disable-ScheduledTask | Out-Null        # first, so that nothing starts again
$found | Stop-ScheduledTask

# Programs that were started by those tasks and are still busy, such as the agent's Python helper
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*$program\packages\*" -and $_.Name -in 'node.exe', 'python.exe', 'conhost.exe' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
"Stopped $($found.Count) tasks."
