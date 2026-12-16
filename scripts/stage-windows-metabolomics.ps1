# Stages packages/metabolomics and a relocatable Windows x64 embedded Python
# runtime for Inno Setup (/DMetabolomicsDir=... /DPythonDir=...).
# Usage: pwsh scripts/stage-windows-metabolomics.ps1 [-PythonVersion 3.11.9] [-OutDir windows-metabolomics-staging]

param(
    [string]$PythonVersion = "3.11.9",
    [string]$OutDir = "windows-metabolomics-staging"
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$StageRoot = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $RepoRoot $OutDir }
$MetabolomicsSrc = Join-Path $RepoRoot "packages\metabolomics"
$MetabolomicsDst = Join-Path $StageRoot "metabolomics"
$PythonDst = Join-Path $StageRoot "python"

if (Test-Path $StageRoot) {
    Remove-Item -Recurse -Force $StageRoot
}
New-Item -ItemType Directory -Force -Path $MetabolomicsDst, $PythonDst | Out-Null

# 1. Copy packages/metabolomics excluding caches, virtualenvs, and large *.msp libraries.
$ExcludeDirs = @("__pycache__", ".venv", ".pytest_cache")
Get-ChildItem -Path $MetabolomicsSrc -Force | ForEach-Object {
    if ($_.PSIsContainer -and ($ExcludeDirs -contains $_.Name)) {
        return
    }
    Copy-Item -Path $_.FullName -Destination $MetabolomicsDst -Recurse -Force
}
Get-ChildItem -Path $MetabolomicsDst -Recurse -Directory -Filter "__pycache__" | Remove-Item -Recurse -Force
Get-ChildItem -Path $MetabolomicsDst -Recurse -File -Filter "*.pyc" | Remove-Item -Force
$MspLibDir = Join-Path $MetabolomicsDst "database\msdial_lib"
if (Test-Path $MspLibDir) {
    Get-ChildItem -Path $MspLibDir -Filter "*.msp" -File | Remove-Item -Force
}

# 2. Download the official Windows embeddable Python ZIP and enable site-packages.
$MajorMinor = ($PythonVersion -split '\.')[0..1] -join ''
$EmbedZip = Join-Path $StageRoot "python-$PythonVersion-embed-amd64.zip"
$EmbedUrl = "https://www.python.org/ftp/python/$PythonVersion/python-$PythonVersion-embed-amd64.zip"
Write-Host "Downloading $EmbedUrl ..."
Invoke-WebRequest -Uri $EmbedUrl -OutFile $EmbedZip
Expand-Archive -Path $EmbedZip -DestinationPath $PythonDst -Force
Remove-Item -Force $EmbedZip

$PthFile = Join-Path $PythonDst "python$MajorMinor._pth"
if (Test-Path $PthFile) {
    $pth = Get-Content -Path $PthFile -Raw
    $pth = $pth -replace '#import site', 'import site'
    if ($pth -notmatch 'Lib\\site-packages') {
        $pth = "$pth`r`nLib\site-packages`r`n"
    }
    Set-Content -Path $PthFile -Value $pth -Encoding ASCII
}

$SitePackages = Join-Path $PythonDst "Lib\site-packages"
New-Item -ItemType Directory -Force -Path $SitePackages | Out-Null

# 3. Install core dependencies from packages/metabolomics/pyproject.toml into Lib\site-packages.
$Deps = @(
    "lz4>=4.3.0",
    "matplotlib>=3.9,<4",
    "msgpack>=1.0.8",
    "numpy>=2.0.0",
    "openpyxl>=3.1.5",
    "pandas>=2.2.0",
    "psutil>=7.2,<8",
    "pydantic>=2.8,<3",
    "python-dotenv>=1.0.1",
    "requests>=2.32.3",
    "scipy>=1.14.0",
    "statsmodels>=0.14.4"
)

if (Get-Command uv -ErrorAction SilentlyContinue) {
    & uv pip install --python-version "$($MajorMinor[0]).$($MajorMinor[1..($MajorMinor.Length-1)] -join '')" --python-platform win_amd64 --target $SitePackages @Deps
} else {
    & python -m pip install --upgrade --only-binary=:all: --platform win_amd64 --python-version "$($MajorMinor[0]).$($MajorMinor[1..($MajorMinor.Length-1)] -join '')" --implementation cp --target $SitePackages @Deps
}
if ($LASTEXITCODE -ne 0) {
    throw "Failed to install metabolomics Python dependencies into $SitePackages"
}

# 4. Smoke test embedded Python + orx_metabolomics.py.
$PyExe = Join-Path $PythonDst "python.exe"
$EntryPy = Join-Path $MetabolomicsDst "orx_metabolomics.py"
$null = & $PyExe $EntryPy list-tools
if ($LASTEXITCODE -ne 0) {
    throw "Embedded Python smoke test failed (list-tools exited with $LASTEXITCODE)"
}
$envJson = & $PyExe $EntryPy check-env
if ($LASTEXITCODE -ne 0) {
    throw "Embedded Python smoke test failed (check-env exited with $LASTEXITCODE)"
}
Write-Host "Staged metabolomics engine and Python runtime under $StageRoot"
