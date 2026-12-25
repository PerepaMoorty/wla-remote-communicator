#Requires -Version 5.1
#Requires -PSEdition Desktop
#Requires -RunAsAdministrator
# Starts everything, now and with Windows. First sets and proves the permissions; if that fails, nothing starts.
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

$found = @(Get-ScheduledTask -TaskPath $tasks -ErrorAction SilentlyContinue)
if ($found.Count -le $services.Count) { throw 'The tasks are not installed. Run install.ps1 first.' }
$config = Read-Config $defaultData               # stops here if the configuration is wrong
foreach ($path in @($config.allowedRoots) + @($config.securedPaths)) { if (-not (Test-Path -LiteralPath $path)) { Write-Warning "In the configuration, but not found: $path" } }

'Setting and checking permissions. The first time this can take many minutes.'
Enable-ScheduledTask -TaskPath $tasks -TaskName 'permissions' | Out-Null
Start-ScheduledTask -TaskPath $tasks -TaskName 'permissions'
do { Start-Sleep -Seconds 2 } while ((Get-ScheduledTask -TaskPath $tasks -TaskName 'permissions').State -in 'Running', 'Queued')

# Both scripts remove an old result before they begin, so this can only be from the run above
$result = Join-Path $defaultData 'control\permissions-ok.json'
if (-not (Test-Path $result)) { throw 'The check did not finish. Run apply-permissions.ps1 and then check-permissions.ps1 to see why.' }
$check = Get-Content $result -Raw | ConvertFrom-Json
if ($check.ok -ne $true) { throw "$($check.opened) items can be opened that should be closed, and $($check.unchecked) could not be checked. Run check-permissions.ps1 to see which." }
"Permissions are right ($($check.tries) tries, nothing opened that should be closed)."
if ($check.locked) { "Note: $($check.locked) folders were locked by another program, so their contents were not checked. The folders themselves are closed." }

Invoke-Node "packages\control\src\allow-requests.ts"        # ends an earlier "&ai stop"
Set-Content "$defaultData\control\announce-start" 'start'       # control tells me on WhatsApp once everything is ready
$found | Enable-ScheduledTask | Out-Null
foreach ($name in $services.Keys) { Start-ScheduledTask -TaskPath $tasks -TaskName $name }
Start-Sleep -Seconds 10
# A program that ends by itself shows as Ready instead of Running. Use run-as.ps1 to see its messages.
Get-ScheduledTask -TaskPath $tasks | Format-Table TaskName, State, @{ Name = 'LastResult'; Expression = { ($_ | Get-ScheduledTaskInfo).LastTaskResult } } -AutoSize
