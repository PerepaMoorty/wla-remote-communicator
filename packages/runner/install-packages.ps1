#Requires -Version 5.1
# Installs the base Python packages that every job can use. Run it again after requirements.txt changes.
param([Parameter(Mandatory)][string]$Target)   # <data root>\packages, or a development folder
$ErrorActionPreference = 'Stop'

$python = 'C:\Program Files\Python314\python.exe'
$new = "$Target.new"
if (Test-Path $new) { Remove-Item -Recurse -Force $new }
New-Item -ItemType Directory $new | Out-Null

# Ready-built packages only, so no package code runs here; each file must match its hash in requirements.txt
& $python -I -m pip install --isolated --disable-pip-version-check --no-cache-dir --quiet `
    --only-binary ':all:' --require-hashes --no-deps --target $new -r "$PSScriptRoot\requirements.txt"
if ($LASTEXITCODE -ne 0) { throw 'The packages did not install. The old ones were left as they were.' }

# pip leaves the files readable only to whoever ran it. Take the folder's own permissions instead,
# and let containers read them. They can never write here.
icacls $new /reset /T /Q | Out-Null
if ($LASTEXITCODE -eq 0) { icacls $new /grant '*S-1-15-2-1:(OI)(CI)RX' /Q | Out-Null }
if ($LASTEXITCODE -ne 0) { throw 'The folder permissions could not be set.' }

if (Test-Path $Target) { Remove-Item -Recurse -Force $Target }
Rename-Item $new (Split-Path $Target -Leaf)
"Base packages installed in $Target"
