#Requires -Version 5.1
#Requires -PSEdition Desktop
<#
Proves the permissions: signs in as each wla-* account and really opens every item it must not reach (design 8.3).
  - secured data, C:\dev and the like: nothing may be opened
  - allowed folders: wla-agent may not write or delete; the others may not open anything
  - this project's data folders and program files: only what common.psm1 allows
Files are opened and closed again, never read or changed. Runs at each start-up and daily, after apply-permissions.ps1.

The result goes to <data>\control\permissions-ok.json, which only administrators and control can reach:
  { "ok": true, "checkedAt": "2026-01-31T12:00:00.0000000Z", "tries": 123456, "opened": 0, "unchecked": 0, "locked": 0 }
A folder that another program keeps locked cannot be listed. It counts as "locked", which is allowed, only if every wla-*
account is refused at the folder itself. Otherwise it is "unchecked".
control gives the agent no work unless ok is true and checkedAt is less than 25 hours old. The file is removed first, so a
check that stops halfway counts as failed. File names are shown only when a person runs this, never stored.
The parameters are for tests.
#>
param([string]$Data, [string]$OwnerProfile, [string[]]$Closed, [string]$ProgramFolder = (Split-Path $PSScriptRoot))
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

if (-not $Data) {
    $Data = $defaultData
    if (-not (Test-Administrator)) { throw 'Run this as administrator.' }
}
$result = Join-Path $Data 'control\permissions-ok.json'
if (Test-Path $result) { Remove-Item $result }

$state = Read-State $Data
if (-not $OwnerProfile) { $OwnerProfile = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($state.owner)").ProfileImagePath }
if (-not $PSBoundParameters.ContainsKey('Closed')) { $Closed = @(Get-OpenFolder) }

$signedIn = New-Object 'Collections.Generic.Dictionary[string,IntPtr]'
$opened = New-Object Collections.Generic.List[string]
$unchecked = @()
$locked = @()
$tries = 0
try {
    foreach ($account in $state.accounts) {
        $signedIn[$account.sid] = [Wla.Native]::SignIn($account.name, $account.password)
        # If an account cannot even open this, "access denied" would prove nothing
        if (-not ([Wla.Native]::RightsAs($signedIn[$account.sid], "$PSHOME\powershell.exe") -band 1)) { throw "The test as $($account.name) does not work" }
    }

    # 1. My files
    $mine = Get-FileRule (Read-Config $Data) $state $OwnerProfile $Closed
    foreach ($path in $mine.Missing) { Write-Warning "In the configuration, but not found: $path" }
    $tries += $mine.Rules.Prove($mine.Rules.Walk($mine.Folders), $signedIn, $opened)
    $unchecked += $mine.Rules.Problems
    $locked += $mine.Rules.Locked

    # 2. The data folders and the program itself
    $places = @{ $Data = @{} }
    foreach ($grant in $grants.GetEnumerator()) { $places[(Join-Path $Data $grant.Name)] = $grant.Value }   # not .Keys: one folder is called 'keys'
    $places[$ProgramFolder] = @{}
    foreach ($account in $state.accounts) { $places[$ProgramFolder][$account.name] = 'ReadAndExecute' }
    foreach ($place in $places.Keys) {
        if (-not (Test-Path -LiteralPath $place)) { $unchecked += "$place is missing"; continue }
        $rules = New-Object Wla.Rules @($state.accounts.sid), @(), @(), @()
        $rules.Entries['Closed'] = [Wla.Entry[]]@(foreach ($account in $state.accounts) {
            $grant = $places[$place][$account.name]
            $rights = if ($grant) { [int][Security.AccessControl.FileSystemRights]$grant } else { 0 }
            # An account that may write here owns what it makes, so there is nothing left to forbid
            $forbidden = if (-not $grant) { $everything } elseif ($rights -band 2) { 0 } else { $writing -band -bnot $rights }
            New-Object Wla.Entry $account.sid, $true, $forbidden
        })
        foreach ($other in $places.Keys) { if ($other -ne $place) { [void]$rules.Skip.Add($other) } }
        $tries += $rules.Prove($rules.Walk(@($place)), $signedIn, $opened)
        $unchecked += $rules.Problems
        $locked += $rules.Locked
    }
} finally {
    foreach ($token in $signedIn.Values) { [Wla.Native]::SignOut($token) }
}

$ok = $tries -gt 0 -and $opened.Count -eq 0 -and $unchecked.Count -eq 0
ConvertTo-Json ([ordered]@{ ok = $ok; checkedAt = [DateTime]::UtcNow.ToString('o'); tries = $tries; opened = $opened.Count; unchecked = $unchecked.Count; locked = $locked.Count }) |
    Set-Content $result -Encoding utf8

if ([Environment]::UserInteractive) {
    $locked | ForEach-Object { Write-Host "Locked by another program, but closed to the accounts: $_" }
    $opened | Select-Object -Unique -First 50 | ForEach-Object { Write-Host "Can be opened: $_" }
    $unchecked | Select-Object -First 50 | ForEach-Object { Write-Host "Could not be checked: $_" }
}
"Tries: $tries. Wrongly opened: $($opened.Count). Could not be checked: $($unchecked.Count). Locked by another program: $($locked.Count)."
if (-not $ok) { 'FAILED: control will give the agent no work.'; exit 1 }
'Passed.'
