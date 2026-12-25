# Installs the Python packages and the two models that voice notes and picture search need.
# Everything is pinned by hash. After this, the worker needs no internet. Running it again only adds what is missing.
param(
  [Parameter(Mandatory)] [string] $Target,   # folder for the virtual environment
  [Parameter(Mandatory)] [string] $Models,   # folder for the models (about 2.2 GB)
  [string] $Python = "$env:ProgramFiles\Python314\python.exe",
  [switch] $Tests                            # also installs what the tests use to make documents
)
$ErrorActionPreference = "Stop"

function Assert-Success([string] $Step) { if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit code $LASTEXITCODE)" } }

$venvPython = Join-Path $Target "Scripts\python.exe"
if (-not (Test-Path $venvPython)) { & $Python -m venv $Target; Assert-Success "Creating the virtual environment" }
$lists = @("requirements.txt"); if ($Tests) { $lists += "requirements-test.txt" }
foreach ($list in $lists) {
  # --no-deps: every package is already in the list, so nothing can be added behind it
  & $venvPython -m pip install --disable-pip-version-check --no-deps --require-hashes --only-binary ":all:" -r (Join-Path $PSScriptRoot $list)
  Assert-Success "Installing $list"
}

# Weights only, in formats that cannot run code when loaded (CTranslate2 and ONNX, no pickle files)
$sources = @(
  @{ Folder = "voice"; Url = "https://huggingface.co/Systran/faster-distil-whisper-large-v3/resolve/c3058b475261292e64a0412df1d2681c06260fab"; Files = @{
    "config.json"              = "90c55f775cc4e0bb17293d0bf12f96557a486f20dea886fabd8e6075a3588b21"
    "preprocessor_config.json" = "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711"
    "tokenizer.json"           = "6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca"
    "vocabulary.json"          = "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1"
    "model.bin"                = "b79368e19b6623813609431a6e5ee309a71506701ebc49fd7820e692dec7c5f5"
  } },
  @{ Folder = "pictures"; Url = "https://huggingface.co/onnx-community/siglip2-base-patch16-224-ONNX/resolve/dedd1e35000301332db9d8d769b3c0f9d5af72ad"; Files = @{
    "tokenizer.json"            = "cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322"
    "onnx/text_model_int8.onnx" = "3a0603d3a00c05a80a6ded4743c16aaac7b1e62cdcc7e362e7ce418659b96400"
    "onnx/vision_model.onnx"    = "c0573e3f4140c3a7c4e9cc5912bd6b26a033b46a6a8e8af26cbea262b163bcad"
  } }
)
foreach ($source in $sources) {
  $folder = Join-Path $Models $source.Folder
  New-Item -ItemType Directory -Force $folder | Out-Null
  foreach ($name in $source.Files.Keys) {
    $file = Join-Path $folder (Split-Path $name -Leaf)
    if ((Test-Path $file) -and (Get-FileHash $file).Hash -eq $source.Files[$name]) { continue }
    Write-Host "Downloading $name"
    curl.exe --silent --show-error --fail --location --retry 3 --output "$file.part" "$($source.Url)/$name"
    Assert-Success "Downloading $name"
    if ((Get-FileHash "$file.part").Hash -ne $source.Files[$name]) { Remove-Item "$file.part"; throw "$name does not match its expected hash" }
    Move-Item -Force "$file.part" $file
  }
}
Write-Host "Voice and picture search are ready."
