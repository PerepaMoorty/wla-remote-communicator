#Requires -Version 5.1
#Requires -PSEdition Desktop
#Requires -RunAsAdministrator
# Step 1 of the installation: creates the five Windows accounts, their logon rights and two firewall rules.
# uninstall.ps1 reverses everything here.
$ErrorActionPreference = 'Stop'
Import-Module "$PSScriptRoot\common.psm1" -Force

# 1. Stop before changing anything if something is left from an earlier run
foreach ($name in $accountNames) {
    $user = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
    if (-not $user) { continue }
    if ($user.Description -eq 'WhatsApp Laptop Agent M0 test') { throw "$name is left over from the M0 test. Run .claude\prototypes\runner\undo.ps1 first, then this script again." }
    throw "Account $name already exists. Run uninstall.ps1 first. Its accounts cannot be reused, because their saved sign-ins would be lost."
}
if (Get-NetFirewallRule -Name $firewallRules -ErrorAction SilentlyContinue) { throw "A firewall rule of an earlier installation still exists. Run uninstall.ps1 first." }

# 2. A folder for the passwords that only administrators can open. Ordinary accounts can create folders in ProgramData,
#    so take ownership in case someone else made this one.
foreach ($folder in $defaultData, "$defaultData\setup") {
    New-Item -ItemType Directory -Force $folder | Out-Null
    icacls $folder /setowner '*S-1-5-32-544' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not take ownership of $folder" }
    Set-Access $folder @{} $null
}

# 3. Create the accounts: standard users, random passwords, hidden from the sign-in screen
if (-not (Test-Path $hiddenAccounts)) { New-Item -Path $hiddenAccounts -Force | Out-Null }
$accounts = foreach ($name in $accountNames) {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = ConvertTo-SecureString ('aA1!' + [Convert]::ToBase64String($bytes)) -AsPlainText -Force
    $user = New-LocalUser -Name $name -Password $password -Description $note -PasswordNeverExpires -UserMayNotChangePassword
    $sid = $user.SID.Value

    # Before the accounts can be used: wla-run may not connect to anything, wla-run-net not to devices at home.
    # AC is every app container. Without it, the rule does not reach programs inside one.
    $rule = @{ Direction = 'Outbound'; Action = 'Block'; Profile = 'Any'; LocalUser = "D:(A;;CC;;;$sid)(A;;CC;;;AC)" }
    if ($name -eq 'wla-run') { New-NetFirewallRule @rule -Name $firewallRules[0] -DisplayName $firewallRules[0] | Out-Null }
    if ($name -eq 'wla-run-net') {
        New-NetFirewallRule @rule -Name $firewallRules[1] -DisplayName $firewallRules[1] -RemoteAddress '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', 'fc00::/7', 'fe80::/10' | Out-Null
    }
    New-ItemProperty -Path $hiddenAccounts -Name $name -Value 0 -PropertyType DWord -Force | Out-Null

    # "Log on as a batch job" is all a scheduled task needs. Nobody can sign in with these accounts at the
    # screen, over the network or by remote desktop.
    [Wla.Native]::SetLogonRights($sid, [string[]]$signInDenied, $true)
    [Wla.Native]::SetLogonRights($sid, [string[]]@('SeBatchLogonRight'), $true)
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user       # the standard Users group; needed to start programs
    @{ Name = $name; Sid = $sid; Password = $password }
}
# The daily check and run-as.ps1 need the passwords later
Save-State $defaultData ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) $accounts

# 4. Show the result
Get-LocalUser -Name $accountNames | Format-Table Name, Enabled, Description -AutoSize
Get-NetFirewallRule -Name $firewallRules[0..1] | Format-Table DisplayName, Enabled, Direction, Action -AutoSize
'Accounts are ready. Next: install.ps1'
