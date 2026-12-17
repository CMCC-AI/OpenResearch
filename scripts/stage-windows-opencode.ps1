# Stages the pinned private OpenCode runtime and offline @opencode/plugin cache
# for Inno Setup (/DOpenCodeDir=...).
# Usage: pwsh scripts/stage-windows-opencode.ps1 [-Version 2.4.3] [-OutDir windows-opencode-staging]

param(
    [string]$Version = "2.4.3",
    [string]$Registry = "https://registry.npmjs.org",
    [string]$Arch = "x64-baseline",
    [string]$OutDir = "windows-opencode-staging",
    [switch]$SkipPluginCache
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$StageRoot = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $RepoRoot $OutDir }
$BinDir = Join-Path $StageRoot "bin"
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("orx-stage-opencode-" + [System.IO.Path]::GetRandomFileName())

if (Test-Path $StageRoot) {
    Remove-Item -Recurse -Force $StageRoot
}
New-Item -ItemType Directory -Force -Path $BinDir, $TempDir | Out-Null

try {
    $NormalizedRegistry = $Registry.TrimEnd("/")
    $PkgUrl = "$NormalizedRegistry/@opencode%2fcli-windows-$Arch/$Version"
    Write-Host "Fetching OpenCode metadata from $PkgUrl ..."
    $Meta = Invoke-RestMethod -UseBasicParsing -Uri $PkgUrl -TimeoutSec 30
    $TarballUrl = $Meta.dist.tarball
    if (-not $TarballUrl) {
        throw "No tarball URL returned for @opencode/cli-windows-$Arch@$Version"
    }

    $TarballPath = Join-Path $TempDir "opencode.tgz"
    Write-Host "Downloading $TarballUrl ..."
    Invoke-WebRequest -UseBasicParsing -Uri $TarballUrl -OutFile $TarballPath -TimeoutSec 120

    $Integrity = [string]$Meta.dist.integrity
    if ($Integrity -match '^sha512-(.+)$') {
        $Expected = -join ([Convert]::FromBase64String($Matches[1]) | ForEach-Object { $_.ToString("x2") })
        $Actual = (Get-FileHash -LiteralPath $TarballPath -Algorithm SHA512).Hash.ToLowerInvariant()
        if ($Actual -ne $Expected.ToLowerInvariant()) {
            throw "SHA-512 checksum mismatch for @opencode/cli-windows-$Arch@$Version"
        }
    }

    $ExtractDir = Join-Path $TempDir "extract"
    New-Item -ItemType Directory -Force -Path $ExtractDir | Out-Null
    & (Join-Path $env:SystemRoot "System32\tar.exe") -xzf $TarballPath -C $ExtractDir
    if ($LASTEXITCODE -ne 0) {
        throw "tar exited with $LASTEXITCODE while extracting OpenCode"
    }

    $SrcExe = Join-Path $ExtractDir "package\bin\opencode.exe"
    if (-not (Test-Path -LiteralPath $SrcExe)) {
        throw "Expected opencode.exe missing at $SrcExe"
    }

    $VersionOutput = & $SrcExe --version
    if ($LASTEXITCODE -ne 0) {
        throw "Staged opencode.exe --version failed with exit code $LASTEXITCODE"
    }
    $VersionText = ($VersionOutput | Out-String).Trim()
    if ($VersionText -notmatch '2\.' -or ($VersionText -notmatch [regex]::Escape($Version))) {
        throw "Unexpected opencode.exe version output '$VersionText' (expected $Version)"
    }

    $DstExe = Join-Path $BinDir "opencode.exe"
    Copy-Item -LiteralPath $SrcExe -Destination $DstExe -Force
    (Get-Item -LiteralPath $DstExe).LastWriteTimeUtc = [DateTime]::UtcNow

    $PkgJson = @{
        name = "mobilesci-bundled-opencode"
        private = $true
        dependencies = @{
            "@opencode/cli" = $Version
            "@opencode-ai/plugin" = $Version
        }
    } | ConvertTo-Json -Depth 4
    Set-Content -Path (Join-Path $StageRoot "package.json") -Value $PkgJson -Encoding UTF8

    if (-not $SkipPluginCache) {
        if (Get-Command npm -ErrorAction SilentlyContinue) {
            $PluginWork = Join-Path $TempDir "plugin-work"
            $NpmCache = Join-Path $StageRoot "npm-cache"
            New-Item -ItemType Directory -Force -Path $PluginWork, $NpmCache | Out-Null
            Write-Host "Pre-warming @opencode/plugin@$Version npm cache ..."
            & npm install --prefix $PluginWork --cache $NpmCache --registry="$NormalizedRegistry" --ignore-scripts --no-audit --no-fund "@opencode/plugin@$Version"
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to pre-warm @opencode/plugin@$Version npm cache (exit $LASTEXITCODE)"
            }
        } else {
            Write-Warning "npm not found; skipping @opencode/plugin offline cache pre-warming."
        }
    }

    Write-Host "Staged bundled OpenCode $Version ($VersionText) under $StageRoot"
} finally {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
