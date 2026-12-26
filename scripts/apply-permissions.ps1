#Requires -Version 5.1
#Requires -PSEdition Desktop
<#
Sets the Windows permissions on my files, from config.json (design 8.2 and 8.3):
  - allowed folders:  wla-agent may read; no wla-* account may write; the other wla-* accounts get nothing
  - secured data:     no wla-* account gets anything, wherever it is
  - C:\dev and other folders that every account can write to: closed to all wla-* accounts
It only adds or removes entries for the wla-* accounts, and prints each item it changes. Entries of anyone else stay.
Safe to repeat. It also runs at start-up and daily, because a file moved within a drive keeps its old permissions.

  -WhatIf   shows the changes without making them
  -Remove   takes away every entry this script added (used by uninstall.ps1)
  -Changes, -Print, -Keep   from update-permissions.ps1: handle only these changes, if the rules are still the same; keep the last result
The other parameters are for tests.
#>
[CmdletBinding(SupportsShouldProcess)]
param([switch]$Remove, $Changes, [string]$Print, [switch]$Keep, [string]$Data, [string]$OwnerProfile, [string[]]$Closed)
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

if (-not $Data) {
    $Data = $defaultData
    if (-not (Test-Administrator)) { throw 'Run this as administrator.' }
}
$state = Read-State $Data
if (-not $OwnerProfile) { $OwnerProfile = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($state.owner)").ProfileImagePath }
if (-not $PSBoundParameters.ContainsKey('Closed')) { $Closed = @(Get-OpenFolder) }

# The last check says nothing about what is changed now, so control must wait for the next one
$result = Join-Path $Data 'control\permissions-ok.json'
if ((Test-Path $result) -and -not ($WhatIfPreference -or $Changes -or $Keep)) { Remove-Item $result }

# Remember which folders were changed, so that a folder taken out of the configuration is cleaned up
$record = Join-Path $Data 'setup\changed-folders.txt'
$before = @(if (Test-Path $record) { Get-Content $record -Encoding utf8 })
$now = if ($Remove) { [pscustomobject]@{ Folders = @(); Rules = $null; Missing = @() } } else { Get-FileRule (Read-Config $Data) $state $OwnerProfile $Closed }
if ($Changes -and (Get-Print $now) -ne $Print) { throw 'The rules changed since the last proof.' }
foreach ($path in $now.Missing) { Write-Warning "In the configuration, but not found: $path" }
if (-not $WhatIfPreference) { @($before + $now.Folders | Sort-Object -Unique) | Set-Content $record -Encoding utf8 }

$script:changed = 0
$script:problems = @()
function Update-Tree($Rules, [string[]]$Folders) {
    foreach ($item in $Rules.Fix((Get-Start $Rules $Folders $Changes), $WhatIfPreference)) {
        $script:changed++
        $what = if ($Remove -or -not $now.Rules -or $Rules -ne $now.Rules) { 'remove entries' } elseif ($item.Zone -eq 'Readable') { 'read only for wla-agent' } else { 'close to all wla-* accounts' }
        if ($PSCmdlet.ShouldProcess($item.Path, $what)) { "${what}: $($item.Path)" }
    }
    $script:problems += $Rules.Problems
    # check-permissions.ps1 decides whether that is acceptable
    foreach ($folder in $Rules.Locked) { Write-Warning "Locked by another program, so its contents were left as they are: $folder" }
}

# A folder on a drive that is not connected keeps its entries, so it must stay on the list
$away = @($before | Where-Object { $now.Folders -notcontains $_ -and -not (Test-Path -LiteralPath $_) })
foreach ($path in $away) { Write-Warning "Not connected or deleted, so its entries for the wla-* accounts could not be removed: $path" }
$old = @($before | Where-Object { $now.Folders -notcontains $_ -and (Test-Path -LiteralPath $_) })
if ($old) {
    $clean = New-Object Wla.Rules @($state.accounts.sid), @(), @(), @()       # rules without any entries
    foreach ($folder in $now.Folders) { [void]$clean.Skip.Add($folder) }
    Update-Tree $clean $old
}
if ($now.Folders) { Update-Tree $now.Rules $now.Folders }

if ($problems) {
    $problems | ForEach-Object { Write-Warning $_ }
    # When removing, go on: entries of deleted accounts are harmless, a half-finished uninstall is not
    if (-not $Remove) { throw "$($problems.Count) items could not be read or changed. Nothing is assumed about them; see the warnings above." }
    Write-Warning "$($problems.Count) items may still have entries for the wla-* accounts."
}
if (-not $WhatIfPreference) { @($now.Folders + $away) | Set-Content $record -Encoding utf8 }
"Items changed: $changed"
