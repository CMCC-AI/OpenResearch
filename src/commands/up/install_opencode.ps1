$ErrorActionPreference = 'Stop'
# Windows PowerShell's progress bar slows Invoke-WebRequest to a crawl.
$ProgressPreference = 'SilentlyContinue'
# Windows PowerShell 5.1 can default to TLS 1.0, which npm refuses.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
# ponytail: baseline supports all x64 CPUs; select AVX2 builds if performance requires it.
$asset = switch ($arch) {
    'X64' { 'x64-baseline' }
    'Arm64' { 'arm64' }
    default { throw "Local AI engine has no Windows build for $arch processors." }
}
$version = '2.4.3'
$registry = if ($env:ORX_NPM_REGISTRY) { $env:ORX_NPM_REGISTRY.TrimEnd('/') } else { 'https://registry.npmjs.org' }
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ([System.IO.Path]::GetRandomFileName())
$opencodeRoot = Join-Path $env:USERPROFILE '.opencode'
$destination = Join-Path $opencodeRoot 'bin'
$installed = Join-Path $destination 'opencode.exe'
New-Item -ItemType Directory -Path $temp -Force | Out-Null
try {
    Write-Output "Downloading local AI engine ($version)..."
    $binary = $null
    try {
        $package = Invoke-RestMethod -UseBasicParsing -Uri "$registry/@opencode%2fcli-windows-$asset/$version" -TimeoutSec 30
        $tarball = Join-Path $temp 'opencode.tgz'
        Invoke-WebRequest -UseBasicParsing -Uri $package.dist.tarball -OutFile $tarball -TimeoutSec 120
        if ($package.dist.integrity -match '^sha512-(.+)$') {
            $expected = -join ([Convert]::FromBase64String($Matches[1]) | ForEach-Object { $_.ToString('x2') })
            if ((Get-FileHash -LiteralPath $tarball -Algorithm SHA512).Hash.ToLowerInvariant() -ne $expected.ToLowerInvariant()) {
                throw 'npm package checksum mismatch.'
            }
        }
        & (Join-Path $env:SystemRoot 'System32\tar.exe') -xzf $tarball -C $temp
        if ($LASTEXITCODE -ne 0) { throw "tar exited with $LASTEXITCODE." }
        $binary = Join-Path $temp 'package\bin\opencode.exe'
    } catch {
        Write-Output "npm download failed: $($_.Exception.Message)"
        [Console]::Error.WriteLine("Local AI engine download failed: $($_.Exception.Message)")
        exit 1
    }
    & $binary --version
    if ($LASTEXITCODE -ne 0) { throw 'Local AI engine failed to run after extraction.' }
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    # Windows won't overwrite a running exe, but renaming it aside succeeds
    # while it is open; killing the process could be the user's own session.
    $displaced = $null
    if (Test-Path -LiteralPath $installed) {
        $displaced = "$installed.old-$([System.IO.Path]::GetRandomFileName())"
        try {
            Move-Item -LiteralPath $installed -Destination $displaced -Force
        } catch {
            $displaced = $null
            throw "Local AI engine file cannot be replaced: $($_.Exception.Message) If a session is running, close it and run this setup again."
        }
    }
    try {
        Move-Item -Path $binary -Destination $installed -Force
        (Get-Item -LiteralPath $installed).LastWriteTimeUtc = [DateTime]::UtcNow
    } catch {
        if ($displaced) { Move-Item -LiteralPath $displaced -Destination $installed -Force }
        throw
    }
    $pkgJson = @{
        name = 'mobilesci-opencode'
        private = $true
        dependencies = @{
            '@opencode/cli' = $version
            '@opencode-ai/plugin' = $version
        }
    } | ConvertTo-Json -Depth 4
    Set-Content -Path (Join-Path $opencodeRoot 'package.json') -Value $pkgJson -Encoding UTF8
    if ($displaced -and (Test-Path -LiteralPath $displaced)) {
        Remove-Item -LiteralPath $displaced -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $displaced) {
            Write-Output "The previous engine file is still in use and was left at $displaced. Delete it once closed."
        }
    }
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output 'Local AI engine installed successfully.'
