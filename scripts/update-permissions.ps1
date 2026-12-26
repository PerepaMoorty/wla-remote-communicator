#Requires -Version 5.1
#Requires -PSEdition Desktop
<#
Sets and proves the permissions, as the scheduled task "permissions" does at every start and every 15 minutes.
Windows keeps a journal of what was created, moved or given other permissions. If it reaches back to the last proof, and the
configuration and these scripts are still the same, only those items are handled, which takes seconds. Otherwise everything is.
Everything is also handled once a day. The agent goes on working meanwhile, because the changes were proved just before.
#>
param([string]$Data, [string]$OwnerProfile, [string[]]$Closed, [string]$ProgramFolder = (Split-Path $PSScriptRoot))      # for tests
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

$given = @{}
foreach ($name in 'Data', 'OwnerProfile', 'Closed') { if ($PSBoundParameters.ContainsKey($name)) { $given[$name] = $PSBoundParameters[$name] } }
if (-not $Data) { $Data = $defaultData }
$result = Join-Path $Data 'control\permissions-ok.json'

$proof = $changes = $null
try {
    $proof = Get-Content (Join-Path $Data 'setup\proof.json') -Raw | ConvertFrom-Json
    if ((Get-Content $result -Raw | ConvertFrom-Json).ok -eq $true) {
        $changes = New-Object Wla.Changes
        foreach ($drive in $proof.positions.PSObject.Properties) { if (-not $changes.Read($drive.Name, $drive.Value)) { $changes = $null; break } }
    }
} catch { $changes = $null }      # no earlier proof, or a drive without a journal

function Update-All($Options) {
    & "$PSScriptRoot\apply-permissions.ps1" @given @Options
    & "$PSScriptRoot\check-permissions.ps1" @given @Options -ProgramFolder $ProgramFolder
    if ($LASTEXITCODE) { exit 1 }
}
try {
    if ($changes) {
        # The scripts stop here if the rules are not those of the proof
        try { "Items to look at: $($changes.Paths.Count)"; Update-All @{ Changes = $changes; Print = $proof.print } }
        catch { "Only the changes is not enough: $_"; $changes = $null }
    }
    if (-not $changes) { Update-All @{} }
    elseif ([DateTime]::UtcNow - ([DateTime]$proof.fullAt).ToUniversalTime() -gt [TimeSpan]::FromHours(20)) { Update-All @{ Keep = $true } }
} catch {
    if (Test-Path $result) { Remove-Item $result }      # not proven, so control must wait
    throw
}
