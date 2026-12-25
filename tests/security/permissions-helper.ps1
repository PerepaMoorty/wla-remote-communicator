# Used by permissions.test.ts. The two accounts come from .claude\prototypes\runner\setup.ps1; their passwords stay in memory
# and in a folder that only I can open.
param([Parameter(Mandatory)][string]$Action, [string]$Data, [string]$Account, [string]$Out, [string]$Script)
$ErrorActionPreference = 'Stop'
$saved = Import-Clixml "$env:LOCALAPPDATA\WhatsAppLaptopAgent-M0-runner\accounts.xml"
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

if ($Action -eq 'state') {
    # Prepares a data folder the way install.ps1 does, but all of it stays open to me, because the test is not an administrator
    Import-Module "$PSScriptRoot\..\..\scripts\common.psm1" -Force
    $accounts = foreach ($name in 'wla-agent', 'wla-run') { @{ Name = $name; Sid = (Get-LocalUser $name).SID.Value; Password = $saved[$name].Password } }
    # These three do not exist yet. Windows accepts permissions for unknown accounts, so invented numbers do.
    $all = @{ owner = $me; accounts = @($accounts) + @(foreach ($name in 'wla-bridge', 'wla-control', 'wla-run-net') { @{ Name = $name; Sid = "S-1-5-21-1-2-3-$(9000 + $name.Length)" } }) }
    Set-Access $Data @{ owner = 'FullControl' } $all
    foreach ($entry in $grants.GetEnumerator()) {
        $name = $entry.Name
        $grant = $entry.Value.Clone()
        $grant.owner = 'FullControl'
        Set-Access (Join-Path $Data $name) $grant $all
    }
    Save-State $Data $me $accounts
}

if ($Action -eq 'run') {
    # Really starts node as the other account
    $process = Start-Process "$env:ProgramFiles\nodejs\node.exe" -ArgumentList "`"$Script`"", "`"$Out.request.json`"" -Credential $saved[$Account] -WorkingDirectory $env:SystemRoot `
        -LoadUserProfile -WindowStyle Hidden -PassThru -RedirectStandardOutput "$Out.json" -RedirectStandardError "$Out.err"
    if (-not $process.WaitForExit(30000)) { $process.Kill(); throw 'The program did not finish' }
    Get-Content "$Out.err" | Write-Host
    Get-Content "$Out.json" -Raw
}

if ($Action -eq 'entries') {
    # Every item under -Data with its permission entries, to compare before and after
    $list = [ordered]@{}
    foreach ($item in @(Get-Item -LiteralPath $Data -Force) + @(Get-ChildItem -LiteralPath $Data -Recurse -Force)) {
        $list[$item.FullName] = @((Get-Acl -LiteralPath $item.FullName).Access | ForEach-Object { "$($_.IdentityReference) $($_.AccessControlType) $([int]$_.FileSystemRights) $($_.IsInherited)" })
    }
    ConvertTo-Json $list -Depth 3
}
