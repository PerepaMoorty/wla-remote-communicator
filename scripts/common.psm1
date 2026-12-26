# What the Windows scripts share: names of accounts and folders, who may do what, and small helpers.
$ErrorActionPreference = 'Stop'

$note = 'WhatsApp Laptop Agent'          # uninstall.ps1 only removes accounts with this description
$program = Join-Path $env:ProgramFiles 'WhatsAppLaptopAgent'
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$python = Join-Path $env:ProgramFiles 'Python314\python.exe'
$tasks = '\WhatsAppLaptopAgent\'
$services = [ordered]@{                  # task name -> account and program
    'control'    = 'wla-control', 'control'
    'bridge'     = 'wla-bridge', 'bridge'
    'agent'      = 'wla-agent', 'agent'
    'runner'     = 'wla-run', 'runner'
    'runner-net' = 'wla-run-net', 'runner', '--net'
    'desktop'    = 'owner', 'desktop'
}
$firewallRules = 'WLA-block-wla-run', 'WLA-block-home-network', 'WLA-block-commands'     # the last one is made by install.ps1
$signInDenied = 'SeDenyInteractiveLogonRight', 'SeDenyNetworkLogonRight', 'SeDenyRemoteInteractiveLogonRight'
$hiddenAccounts = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
$defaultData = Join-Path $env:ProgramData 'WhatsAppLaptopAgent'
$command = "$env:LOCALAPPDATA\Microsoft\WindowsApps\agent.bat"
$shortcut = "$([Environment]::GetFolderPath('Desktop'))\Laptop Agent.lnk"      # not Join-Path: SYSTEM has no desktop, and that would be an error
$accountNames = 'wla-bridge', 'wla-control', 'wla-agent', 'wla-run', 'wla-run-net'

# Who may use each data folder. SYSTEM and Administrators always may; everyone not named here has no access.
#   owner: my own account, for desktop.   containers: every Windows app container, for the runner's jobs
$grants = [ordered]@{
    'setup'               = @{}      # account passwords, and the list of folders whose permissions were changed
    'config'              = @{ 'wla-control' = 'Read'; 'wla-agent' = 'Read'; 'owner' = 'Read' }
    # The bridge needs only the marker, but reads it with the same checked loader, so it may read this one file.
    # It then sees folder names and mail addresses, never the files themselves.
    'config\config.json'  = @{ 'wla-control' = 'Read'; 'wla-agent' = 'Read'; 'owner' = 'Read'; 'wla-bridge' = 'Read' }
    'keys'                = @{ 'wla-control' = 'Modify' }            # control looks for missing keys when it starts
    'keys\bridge.key'     = @{ 'wla-control' = 'Read'; 'wla-bridge' = 'Read' }
    'keys\agent.key'      = @{ 'wla-control' = 'Read'; 'wla-agent' = 'Read' }
    'keys\runner.key'     = @{ 'wla-control' = 'Read'; 'wla-run' = 'Read' }
    'keys\runner-net.key' = @{ 'wla-control' = 'Read'; 'wla-run-net' = 'Read' }
    'keys\desktop.key'    = @{ 'wla-control' = 'Read'; 'owner' = 'Read' }
    'bridge'              = @{ 'wla-bridge' = 'Modify' }
    'control'             = @{ 'wla-control' = 'Modify' }
    'tools'               = @{ 'wla-control' = 'Modify'; 'wla-agent' = 'ReadAndExecute'; 'wla-run' = 'ReadAndExecute'; 'wla-run-net' = 'ReadAndExecute' }
    'agent'               = @{ 'wla-agent' = 'Modify' }
    'agent\python'        = @{ 'wla-agent' = 'ReadAndExecute' }     # install.ps1 runs this Python as administrator, so the agent must not change it
    'agent\models'        = @{ 'wla-agent' = 'ReadAndExecute' }
    # The runners need full control, because they open each job folder to that job's own container
    'jobs'                = @{ 'wla-agent' = 'Modify'; 'wla-control' = 'Modify'; 'wla-run' = 'FullControl'; 'wla-run-net' = 'FullControl'; 'owner' = 'ReadAndExecute' }
    'backups'             = @{ 'owner' = 'Modify' }
    'outbox'              = @{ 'wla-agent' = 'Modify'; 'wla-control' = 'Modify'; 'wla-bridge' = 'ReadAndExecute' }
    'packages'            = @{ 'wla-run' = 'ReadAndExecute'; 'wla-run-net' = 'ReadAndExecute'; 'containers' = 'ReadAndExecute' }
    'libreoffice'         = @{ 'wla-run' = 'ReadAndExecute'; 'wla-run-net' = 'ReadAndExecute'; 'containers' = 'ReadAndExecute' }
}

# Must be the same as ALWAYS_SECURED_NAMES in packages/shared/src/paths.ts; tests/security/permissions.test.ts compares them
$securedNames = @(
    'AppData', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.claude', '.codex',
    '.env*', '.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*',
    '*credentials*.json', 'client_secret*.json', '*.pem', '*.key', '*.pfx', '*.p12', '*.ppk', '*.kdbx', '*.kdb',
    '*.1pux', '*.opvault', '*.agilekeychain', 'NTUSER.DAT*', '$Recycle.Bin', 'System Volume Information'
)

$everything = 0x1F01FF
$reading = 0x120089
$writing = 0xD0156       # write, add, change attributes, delete, change permissions, take ownership

# install.ps1 compiles windows.cs once, so the daily task does not compile code in a folder that others can write to
if (-not ('Wla.Rules' -as [type])) {
    $compiled = Join-Path $PSScriptRoot 'windows.dll'
    if (Test-Path $compiled) { Add-Type -Path $compiled } else { Add-Type -Path "$PSScriptRoot\windows.cs" -ReferencedAssemblies System.Core }
}
Add-Type -AssemblyName System.Security

function Test-Administrator {
    ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Invoke-Node([string[]]$Arguments) {
    Push-Location (Split-Path $PSScriptRoot)     # so that node finds this project's own modules
    try {
        & $node $Arguments
        if ($LASTEXITCODE -ne 0) { throw "node $($Arguments[0]) failed. Its message is above." }
    } finally { Pop-Location }
}

# Starts a program, as another account if one is given, without a window of its own.
# A window that belongs to another account does not always accept typing.
function Start-Here([string]$Path, [string[]]$Arguments, [string]$Folder, [string]$Account, [securestring]$Password) {
    $info = New-Object Diagnostics.ProcessStartInfo $Path, (($Arguments | Where-Object { $_ } | ForEach-Object { "`"$_`"" }) -join ' ')
    $info.WorkingDirectory = $Folder
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
    if ($Account) { $info.Domain = $env:COMPUTERNAME; $info.UserName = $Account; $info.Password = $Password; $info.LoadUserProfile = $true }
    [Diagnostics.Process]::Start($info)
}

# Shows what the program writes in this window, and passes on each line typed here
function Connect-Here($Process) {
    $shown = $Process.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput()),
             $Process.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
    try {
        while (-not $Process.HasExited) {
            if ([Console]::KeyAvailable) { $Process.StandardInput.WriteLine([Console]::ReadLine()) } else { Start-Sleep -Milliseconds 100 }
        }
        [void][Threading.Tasks.Task]::WaitAll($shown, 5000)
    } finally { if (-not $Process.HasExited) { $Process.Kill() } }
}

# ---------- the accounts and their passwords ----------

# The passwords are encrypted by Windows for this laptop, and the folder is open to administrators only.
function Save-State([string]$Data, [string]$Owner, [object[]]$Accounts) {
    $list = foreach ($account in $Accounts) {
        $bytes = [Text.Encoding]::UTF8.GetBytes((New-Object PSCredential('x', $account.Password)).GetNetworkCredential().Password)
        @{ name = $account.Name; sid = $account.Sid; password = [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'LocalMachine')) }
    }
    ConvertTo-Json @{ owner = $Owner; accounts = @($list) } | Set-Content (Join-Path $Data 'setup\accounts.json') -Encoding utf8
}

function Read-State([string]$Data) {
    $file = Join-Path $Data 'setup\accounts.json'
    try { $state = Get-Content $file -Raw | ConvertFrom-Json }
    catch { throw "Cannot read $file. Run setup-accounts.ps1 first, and run this as administrator." }
    foreach ($account in $state.accounts) {
        $bytes = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($account.password), $null, 'LocalMachine')
        $account.password = ConvertTo-SecureString ([Text.Encoding]::UTF8.GetString($bytes)) -AsPlainText -Force
    }
    $state
}

# ---------- the data folders ----------

function Get-Sid([string]$Name, $State) {
    if ($Name -eq 'owner') { return $State.owner }
    if ($Name -eq 'containers') { return 'S-1-15-2-1' }
    $account = $State.accounts | Where-Object name -eq $Name
    if (-not $account) { throw "Account $Name is not set up" }
    $account.sid
}

# Replaces all permissions of one folder or file. Nothing is inherited from the folder above.
function Set-Access([string]$Path, [hashtable]$Grant, $State) {
    $folder = Test-Path $Path -PathType Container
    $access = if ($folder) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
    $access.SetAccessRuleProtection($true, $false)
    $inherit = if ($folder) { 'ContainerInherit, ObjectInherit' } else { 'None' }
    $all = @{ 'S-1-5-18' = 'FullControl'; 'S-1-5-32-544' = 'FullControl' }     # SYSTEM and Administrators
    foreach ($name in $Grant.Keys) { $all[(Get-Sid $name $State)] = $Grant[$name] }
    foreach ($sid in $all.Keys) {
        $access.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $sid), $all[$sid], $inherit, 'None', 'Allow')))
    }
    (Get-Item -LiteralPath $Path -Force).SetAccessControl($access)
}

# ---------- my files ----------

# The configuration, checked by the same code the agent uses
function Read-Config([string]$Data) {
    $code = "import('@wla/shared').then((m) => console.log(JSON.stringify(m.loadConfig(process.argv[1]))" +
        ".replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))))"
    Invoke-Node '-e', $code, (Join-Path $Data 'config\config.json') | ConvertFrom-Json
}

# Folders outside Windows' own that every account can write to: C:\dev and the like, and other drives
function Get-OpenFolder {
    $ordinary = 'S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-4', 'S-1-5-3'       # Everyone, Authenticated Users, Users, Interactive, Batch
    $system = "$env:SystemDrive\"
    # The recycle bin is kept separate for each account by Windows itself
    $own = $env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, "${system}Users", "$system`$Recycle.Bin"
    $folders = @(Get-ChildItem $system -Directory -Force | Where-Object { $own -notcontains $_.FullName -and -not ($_.Attributes -band 'ReparsePoint') } | ForEach-Object { $_.FullName })
    $folders += [IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady -and $_.DriveFormat -eq 'NTFS' -and $_.Name -ne $system } | ForEach-Object { $_.Name }
    foreach ($folder in $folders) {
        try { $rules = (New-Object IO.DirectoryInfo $folder).GetAccessControl('Access').GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) }
        catch [UnauthorizedAccessException] { continue }     # an administrator cannot open it, so ordinary accounts cannot either
        # 0x50000000: "generic" write and all, which Windows uses for entries that only apply to new items
        if ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $ordinary -contains $_.IdentityReference.Value -and ([int]$_.FileSystemRights -band ($writing -bor 0x50000000)) }) { $folder }
    }
}

# Where the rules begin: everything in the folders, or only what changed
function Get-Start($Rules, [string[]]$Folders, $Changes) { if ($Changes) { $Rules.Start($Folders, $Changes) } else { $Rules.Start($Folders) } }

# Says whether an earlier proof was made with the same rules: the same folders, accounts, configuration and code
function Get-Print($Mine) {
    $code = foreach ($file in 'common.psm1', 'windows.cs', 'apply-permissions.ps1', 'check-permissions.ps1') { (Get-FileHash "$PSScriptRoot\$file").Hash }
    $text = ConvertTo-Json @($Mine.Folders, $Mine.Given, $Mine.Missing, $PSScriptRoot, $code) -Depth 5
    [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($text)))
}

function Test-Inside([string]$Path, [string]$Folder) { ($Path.TrimEnd('\') + '\').StartsWith($Folder.TrimEnd('\') + '\', 'OrdinalIgnoreCase') }

# The rules for my files, as used by both apply-permissions.ps1 and check-permissions.ps1.
#   .Folders: where to start walking   .Rules: see windows.cs   .Missing: configured, but not there   .Given: what the rules were made from
function Get-FileRule($Config, $State, [string]$OwnerProfile, [string[]]$Closed) {
    $missing = @()
    $real = @{ readable = @(); secured = @() }
    foreach ($group in @{ readable = @($Config.allowedRoots) + $Config.outputFolder; secured = @($Config.securedPaths) }.GetEnumerator()) {
        foreach ($path in $group.Value) {
            if (-not (Test-Path -LiteralPath $path)) { $missing += $path; continue }
            $found = [Wla.Native]::RealPath($path)
            if ($found -notmatch '^[A-Za-z]:\\') { throw "$path is not on a drive of this laptop" }
            # Never write permissions over Windows itself, which C:\ or C:\Users in the configuration would do
            foreach ($system in $env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, "$env:SystemDrive\Users\Public") {
                if (Test-Inside $system $found) { throw "$path contains $system, so it cannot be used in the configuration" }
                if ($group.Key -eq 'readable' -and (Test-Inside $found $system)) { throw "$path belongs to Windows, so it cannot be an allowed folder" }
            }
            $real[$group.Key] += $found
        }
    }
    foreach ($item in Get-ChildItem -LiteralPath $OwnerProfile -Force) {
        if ($securedNames | Where-Object { $item.Name -like $_ }) { $real.secured += [Wla.Native]::RealPath($item.FullName) }
    }

    $sids = @($State.accounts.sid)
    $rules = New-Object Wla.Rules $sids, $real.readable, $real.secured, ($securedNames + @($Config.securedPatterns))
    $rules.Entries['Secured'] = $rules.Entries['Closed'] = [Wla.Entry[]]($sids | ForEach-Object { New-Object Wla.Entry $_, $true, $everything })
    $rules.Entries['Readable'] = [Wla.Entry[]]($State.accounts | ForEach-Object {
        if ($_.name -eq 'wla-agent') {
            New-Object Wla.Entry $_.sid, $true, $writing
            New-Object Wla.Entry $_.sid, $false, $reading
        } else { New-Object Wla.Entry $_.sid, $true, $everything }
    })
    $all = @($real.readable + $real.secured + $Closed | Sort-Object -Unique)
    $folders = @($all | Where-Object { $inner = $_; -not ($all | Where-Object { $_ -ne $inner -and (Test-Inside $inner $_) }) })
    [pscustomobject]@{ Folders = $folders; Rules = $rules; Missing = $missing; Given = @($real.readable, $real.secured, @($Config.securedPatterns), $sids) }
}

Export-ModuleMember -Function * -Variable note, program, node, python, tasks, services, firewallRules, signInDenied, hiddenAccounts, defaultData, command, shortcut, accountNames, grants, writing, everything
