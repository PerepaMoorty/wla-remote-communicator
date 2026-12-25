#Requires -Version 5.1
# Unpacks LibreOffice for the word-to-pdf tool. Nothing is installed, so it needs no administrator rights
# and adds no programs, services or file associations.
param([Parameter(Mandatory)][string]$Target)   # <data root>\libreoffice, or a development folder
$ErrorActionPreference = 'Stop'

$version = '26.2.7'
$sha256 = '480FECF759FC6393BD614FBF43753EB95A8198FC1A065D41B727E3B664CD1E59'   # published on download.documentfoundation.org
$folder = Join-Path $Target $version
if (Test-Path "$folder\program\mergedlo.dll") { "LibreOffice $version is already there."; return }

New-Item -ItemType Directory -Force $Target | Out-Null
# LibreOffice looks at its own folder from the outside, so containers must be able to read this folder too
icacls $Target /grant '*S-1-15-2-1:(OI)(CI)RX' /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'The folder permissions could not be set.' }

$installer = Join-Path $Target 'download.msi'
$url = "https://download.documentfoundation.org/libreoffice/stable/$version/win/x86_64/LibreOffice_${version}_Win_x86-64.msi"
if (-not (Test-Path $installer)) {
    & "$env:SystemRoot\System32\curl.exe" --fail --location --silent --show-error --retry 3 --output "$installer.part" $url
    if ($LASTEXITCODE -ne 0) { throw 'LibreOffice did not download. If this version is gone, update the version and hash in this file.' }
    Rename-Item "$installer.part" 'download.msi'
}
if ((Get-FileHash $installer -Algorithm SHA256).Hash -ne $sha256) { Remove-Item $installer; throw 'The download is damaged or changed, so it was deleted.' }

$run = Start-Process "$env:SystemRoot\System32\msiexec.exe" -ArgumentList '/a', "`"$installer`"", '/qn', "TARGETDIR=`"$folder`"" -Wait -PassThru
if ($run.ExitCode -ne 0) { Remove-Item -Recurse -Force $folder -ErrorAction SilentlyContinue; throw "LibreOffice did not unpack (code $($run.ExitCode))." }
Remove-Item $installer
"LibreOffice $version is ready in $Target"
