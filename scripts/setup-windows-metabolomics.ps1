#Requires -Version 5.1
<#
.SYNOPSIS
    Windows 环境暴露代谢组学工作台一键检测与自动部署脚本。

.DESCRIPTION
    检测并按需自动配置 Windows 本地代谢组学分析所需环境：
      - .NET 8 Runtime（MS-DIAL 5.5 Console 必需）
      - .NET 10 Runtime（ProteoWizard 4.x msconvert 必需）
      - MS-DIAL 5.5 Console（MSDIALCUI.exe / MsdialConsoleApp.exe）
      - ProteoWizard msconvert.exe（原始格式转码，仅处理 .mzML 时可跳过）
      - 4 个必需的 MS-DIAL #MSP 正负离子谱库（约 324 MB）
      - Python 3.11+ 科学计算运行时（安装包自带时自动跳过）
      - 可选：R + MetaboAnalystR 4.x + jsonlite（仅 KEGG 通路富集分析需要）

.EXAMPLE
    # 仅检测当前机器环境，不做任何修改
    powershell -ExecutionPolicy Bypass -File scripts\setup-windows-metabolomics.ps1 -CheckOnly

.EXAMPLE
    # 自动检测并部署缺失的必装组件（从本地已有目录同步谱库）
    powershell -ExecutionPolicy Bypass -File scripts\setup-windows-metabolomics.ps1 -MspSourceDir "D:\Backup\msdial_lib"

.EXAMPLE
    # 同时安装可选的 R + MetaboAnalystR
    powershell -ExecutionPolicy Bypass -File scripts\setup-windows-metabolomics.ps1 -InstallR
#>

[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [string]$InstallRoot = "",
    [string]$MspSourceDir = "",
    [string]$MsdialZipUrl = "https://github.com/systemsomicslab/MsdialWorkbench/releases/download/MSDIAL-v5.5.260323/MSDIAL.console.v5.5.260323-windows-net8.zip",
    [switch]$SkipProteoWizard,
    [switch]$InstallR,
    [switch]$WriteEnvVars = $true
)

$ErrorActionPreference = "Stop"

# --- 基础常量与仓库定位 ---
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($InstallRoot)) {
    if (Test-Path "D:\") {
        $InstallRoot = "D:\MobileSci-Tools"
    } else {
        $InstallRoot = "C:\MobileSci-Tools"
    }
}

$RequiredMspFiles = @(
    "MSMS-Public_experimentspectra-pos-VS19.msp",
    "MSMS-Public_experimentspectra-neg-VS19.msp",
    "MSMS-Pos-GNPS.msp",
    "MSMS-Neg-GNPS.msp"
)

$Results = [System.Collections.Generic.List[object]]::new()

function Add-CheckResult {
    param(
        [string]$Component,
        [ValidateSet("OK", "WARN", "MISSING", "SKIP")]
        [string]$Status,
        [string]$Detail,
        [string]$Path = ""
    )
    $Results.Add([PSCustomObject]@{
        Component = $Component
        Status    = $Status
        Path      = $Path
        Detail    = $Detail
    })
    $color = switch ($Status) {
        "OK"      { "Green" }
        "WARN"    { "Yellow" }
        "MISSING" { "Red" }
        "SKIP"    { "DarkGray" }
    }
    Write-Host ("[{0,-7}] {1}: {2}" -f $Status, $Component, $Detail) -ForegroundColor $color
    if ($Path) {
        Write-Host ("          路径: {0}" -f $Path) -ForegroundColor DarkGray
    }
}

function Set-UserEnvIfEnabled {
    param(
        [string]$Name,
        [string]$Value
    )
    if ($CheckOnly -or -not $WriteEnvVars -or [string]::IsNullOrWhiteSpace($Value)) {
        return
    }
    [Environment]::SetEnvironmentVariable($Name, $Value, "User")
    Set-Item -Path "Env:\$Name" -Value $Value
    Write-Host "          已写入用户环境变量 $Name = $Value" -ForegroundColor Cyan
}

function Test-WingetAvailable {
    return [bool](Get-Command winget -ErrorAction SilentlyContinue)
}

function Invoke-WingetInstall {
    param(
        [string]$PackageId,
        [string]$DisplayName
    )
    if (-not (Test-WingetAvailable)) {
        Write-Host "          未检测到 winget，无法自动安装 $DisplayName。" -ForegroundColor Yellow
        return $false
    }
    Write-Host "          正在通过 winget 安装 $DisplayName ($PackageId) ..." -ForegroundColor Cyan
    & winget install --id $PackageId --exact --accept-package-agreements --accept-source-agreements --silent
    return ($LASTEXITCODE -eq 0)
}

function Get-DotnetRuntimes {
    $versions = [System.Collections.Generic.HashSet[string]]::new()
    $roots = @()
    foreach ($k in @("DOTNET_ROOT", "DOTNET_ROOT(x86)")) {
        $v = [Environment]::GetEnvironmentVariable($k)
        if ($v -and (Test-Path $v)) { $roots += $v }
    }
    if ($env:ProgramFiles) { $roots += (Join-Path $env:ProgramFiles "dotnet") }
    if ($env:LOCALAPPDATA) { $roots += (Join-Path $env:LOCALAPPDATA "Microsoft\dotnet") }
    $roots += @("C:\Program Files\dotnet", "D:\Software\dotnet8", "D:\Software\dotnet", "D:\dotnet")

    $detectedRoot = $null
    foreach ($root in ($roots | Select-Object -Unique)) {
        if (-not (Test-Path $root)) { continue }
        foreach ($sub in @("Microsoft.NETCore.App", "Microsoft.WindowsDesktop.App")) {
            $shared = Join-Path $root "shared\$sub"
            if (Test-Path $shared) {
                Get-ChildItem -Path $shared -Directory -ErrorAction SilentlyContinue | ForEach-Object {
                    if ($_.Name -match '^\d+\.') {
                        [void]$versions.Add($_.Name)
                        if (-not $detectedRoot) { $detectedRoot = $root }
                    }
                }
            }
        }
    }

    if ($versions.Count -eq 0) {
        $dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue
        if ($dotnetCmd) {
            $detectedRoot = Split-Path -Parent $dotnetCmd.Source
            (& $dotnetCmd.Source --list-runtimes 2>$null) | ForEach-Object {
                if ($_ -match '^(Microsoft\.NETCore\.App|Microsoft\.WindowsDesktop\.App)\s+(\S+)') {
                    [void]$versions.Add($Matches[2])
                }
            }
        }
    }

    return [PSCustomObject]@{
        Root     = $detectedRoot
        Versions = @($versions | Sort-Object)
        HasNet8  = [bool]($versions | Where-Object { $_ -like "8.*" })
        HasNet10 = [bool]($versions | Where-Object { $_ -like "10.*" })
    }
}

function Find-ExeUnderRoots {
    param(
        [string[]]$Roots,
        [string]$DirNeedle,
        [string[]]$ExeNames,
        [int]$MaxDepth = 2
    )
    foreach ($root in ($Roots | Select-Object -Unique)) {
        if (-not $root -or -not (Test-Path $root)) { continue }
        $queue = [System.Collections.Generic.Queue[object]]::new()
        $queue.Enqueue(@($root, 0))
        while ($queue.Count -gt 0) {
            $item = $queue.Dequeue()
            $dir = $item[0]
            $depth = $item[1]
            foreach ($name in $ExeNames) {
                $candidate = Join-Path $dir $name
                if (Test-Path $candidate -PathType Leaf) {
                    return $candidate
                }
            }
            if ($depth -ge $MaxDepth) { continue }
            Get-ChildItem -Path $dir -Directory -ErrorAction SilentlyContinue | Select-Object -First 128 | ForEach-Object {
                if ($depth -eq 0 -and $DirNeedle -and ($_.Name.ToLowerInvariant() -notlike "*$DirNeedle*")) {
                    return
                }
                $queue.Enqueue(@($_.FullName, ($depth + 1)))
            }
        }
    }
    return $null
}

function Find-ProteoWizardFromRegistry {
    $regBases = @(
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
    )
    foreach ($base in $regBases) {
        $hits = Get-ItemProperty -Path $base -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -and $_.DisplayName -match "ProteoWizard" -and $_.InstallLocation }
        foreach ($h in $hits) {
            $exe = Join-Path $h.InstallLocation "msconvert.exe"
            if (Test-Path $exe -PathType Leaf) { return $exe }
        }
    }
    return $null
}

function Find-Rscript {
    $envR = [Environment]::GetEnvironmentVariable("RSCRIPT_PATH")
    if ($envR -and (Test-Path $envR -PathType Leaf)) { return $envR }

    foreach ($regPath in @(
        "HKLM:\SOFTWARE\R-core\R",
        "HKCU:\Software\R-core\R",
        "HKLM:\SOFTWARE\WOW6432Node\R-core\R"
    )) {
        if (-not (Test-Path $regPath)) { continue }
        $inst = (Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue).InstallPath
        if ($inst) {
            foreach ($rel in @("bin\Rscript.exe", "bin\x64\Rscript.exe")) {
                $cand = Join-Path $inst $rel
                if (Test-Path $cand -PathType Leaf) { return $cand }
            }
        }
        Get-ChildItem -Path $regPath -ErrorAction SilentlyContinue | ForEach-Object {
            $subInst = (Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue).InstallPath
            if ($subInst) {
                foreach ($rel in @("bin\Rscript.exe", "bin\x64\Rscript.exe")) {
                    $cand = Join-Path $subInst $rel
                    if (Test-Path $cand -PathType Leaf) { return $cand }
                }
            }
        }
    }

    $rBases = @("C:\Program Files\R", "D:\Software\R")
    if ($env:ProgramFiles) { $rBases += (Join-Path $env:ProgramFiles "R") }
    if ($env:LOCALAPPDATA) { $rBases += (Join-Path $env:LOCALAPPDATA "Programs\R") }
    foreach ($base in ($rBases | Select-Object -Unique)) {
        if (-not (Test-Path $base)) { continue }
        $dirs = Get-ChildItem -Path $base -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
        foreach ($d in $dirs) {
            foreach ($rel in @("bin\Rscript.exe", "bin\x64\Rscript.exe")) {
                $cand = Join-Path $d.FullName $rel
                if (Test-Path $cand -PathType Leaf) { return $cand }
            }
        }
    }

    $cmd = Get-Command Rscript.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Find-PythonRuntime {
    $candidates = @()
    $envPy = [Environment]::GetEnvironmentVariable("ORX_METABOLOMICS_PYTHON")
    if ($envPy) { $candidates += $envPy }
    $candidates += (Join-Path $RepoRoot "windows-metabolomics-staging\python\python.exe")
    $candidates += (Join-Path $InstallRoot "venv-metabolomics\Scripts\python.exe")
    $candidates += "D:\Software\venv-metabolomics\Scripts\python.exe"
    $cmd = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($cmd -and ($cmd.Source.ToLowerInvariant() -notlike "*\microsoft\windowsapps\*")) {
        $candidates += $cmd.Source
    }
    foreach ($c in ($candidates | Select-Object -Unique)) {
        if ($c -and (Test-Path $c -PathType Leaf)) {
            return $c
        }
    }
    return $null
}

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host " MobileSci 环境暴露代谢组学工作台 - Windows 环境检测与部署" -ForegroundColor Cyan
Write-Host " 模式: $(if ($CheckOnly) { '仅检测 (-CheckOnly)' } else { '检测并自动部署缺失项' })" -ForegroundColor Cyan
Write-Host " 默认安装根目录: $InstallRoot" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host ""

if (-not $CheckOnly -and -not (Test-Path $InstallRoot)) {
    New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null
}

# 1. .NET Runtime (8 + 10)
$dotnet = Get-DotnetRuntimes
if (-not $dotnet.HasNet8 -and -not $CheckOnly) {
    $null = Invoke-WingetInstall -PackageId "Microsoft.DotNet.DesktopRuntime.8" -DisplayName ".NET 8 Desktop Runtime"
    $dotnet = Get-DotnetRuntimes
}
if ($dotnet.HasNet8) {
    Add-CheckResult -Component ".NET 8 Runtime" -Status "OK" -Detail "已检测到 .NET 8 Runtime（MS-DIAL 5.5 必需）" -Path $dotnet.Root
} else {
    Add-CheckResult -Component ".NET 8 Runtime" -Status "MISSING" -Detail "缺少 .NET 8 Runtime（MS-DIAL 5.5 无法启动），请从 https://dotnet.microsoft.com/download/dotnet/8.0 安装"
}

if (-not $SkipProteoWizard) {
    if (-not $dotnet.HasNet10 -and -not $CheckOnly) {
        $null = Invoke-WingetInstall -PackageId "Microsoft.DotNet.Runtime.10" -DisplayName ".NET 10 Runtime"
        $dotnet = Get-DotnetRuntimes
    }
    if ($dotnet.HasNet10) {
        Add-CheckResult -Component ".NET 10 Runtime" -Status "OK" -Detail "已检测到 .NET 10 Runtime（ProteoWizard 4.x 必需）" -Path $dotnet.Root
    } else {
        Add-CheckResult -Component ".NET 10 Runtime" -Status "WARN" -Detail "未检测到 .NET 10 Runtime；若使用 ProteoWizard 4.x msconvert.exe 需安装 .NET 10 或配置 DOTNET_ROOT"
    }
} else {
    Add-CheckResult -Component ".NET 10 Runtime" -Status "SKIP" -Detail "已指定 -SkipProteoWizard，跳过 .NET 10 检测"
}

# 2. MS-DIAL 5.5 Console
$msdialRoots = @(
    $InstallRoot,
    (Join-Path $InstallRoot "MSDIAL-5.5"),
    "C:\", "D:\", "D:\Software", "D:\Tools", "E:\Software"
)
foreach ($k in @("LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)")) {
    $v = [Environment]::GetEnvironmentVariable($k)
    if ($v) { $msdialRoots += $v }
}
if ($env:USERPROFILE) {
    $msdialRoots += (Join-Path $env:USERPROFILE "Desktop")
    $msdialRoots += (Join-Path $env:USERPROFILE "Downloads")
    $msdialRoots += (Join-Path $env:USERPROFILE "Software")
}

$msdialExe = $null
$envMsdial = [Environment]::GetEnvironmentVariable("MSDIAL_PATH")
if ($envMsdial -and (Test-Path $envMsdial -PathType Leaf)) {
    $msdialExe = $envMsdial
} else {
    $msdialExe = Find-ExeUnderRoots -Roots $msdialRoots -DirNeedle "msdial" -ExeNames @("MSDIALCUI.exe", "MsdialConsoleApp.exe") -MaxDepth 2
}

if (-not $msdialExe -and -not $CheckOnly) {
    $msdialDir = Join-Path $InstallRoot "MSDIAL-5.5"
    $msdialZip = Join-Path $InstallRoot "MSDIAL.console.v5.5.zip"
    try {
        Write-Host "          正在下载 MS-DIAL 5.5 Console: $MsdialZipUrl ..." -ForegroundColor Cyan
        New-Item -ItemType Directory -Force -Path $msdialDir | Out-Null
        Invoke-WebRequest -Uri $MsdialZipUrl -OutFile $msdialZip
        Expand-Archive -Path $msdialZip -DestinationPath $msdialDir -Force
        Remove-Item -Force $msdialZip
        $msdialExe = Find-ExeUnderRoots -Roots @($msdialDir) -DirNeedle "" -ExeNames @("MSDIALCUI.exe", "MsdialConsoleApp.exe") -MaxDepth 3
        if ($msdialExe) {
            Set-UserEnvIfEnabled -Name "MSDIAL_PATH" -Value $msdialExe
        }
    } catch {
        Write-Host "          自动下载/解压 MS-DIAL 5.5 Console 失败: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

if ($msdialExe) {
    $parentName = (Split-Path -Leaf (Split-Path -Parent $msdialExe))
    if ($parentName -match 'v?(\d+\.\d+)' -and $Matches[1] -ne "5.5") {
        Add-CheckResult -Component "MS-DIAL Console" -Status "WARN" -Detail "检测到目录版本为 $($Matches[1])，非推荐的 5.5；原生 .arf2/_PeakProperties.arf 二进制解析器仅验证了 MS-DIAL 5.5 (5/66/53 schema)，可能无法导出峰面积！" -Path $msdialExe
    } else {
        Add-CheckResult -Component "MS-DIAL Console" -Status "OK" -Detail "已就绪（MSDIALCUI.exe / MsdialConsoleApp.exe）" -Path $msdialExe
        if (-not $envMsdial) { Set-UserEnvIfEnabled -Name "MSDIAL_PATH" -Value $msdialExe }
    }
} else {
    $guiExe = Find-ExeUnderRoots -Roots $msdialRoots -DirNeedle "msdial" -ExeNames @("MSDIAL.exe", "MsdialGuiApp.exe") -MaxDepth 2
    if ($guiExe) {
        Add-CheckResult -Component "MS-DIAL Console" -Status "MISSING" -Detail "仅检测到桌面 GUI 版，缺少 Console 版（MSDIALCUI.exe / MsdialConsoleApp.exe）。请下载 MSDIAL.console.v5.5.260323-windows-net8.zip" -Path $guiExe
    } else {
        Add-CheckResult -Component "MS-DIAL Console" -Status "MISSING" -Detail "未找到 MS-DIAL 5.5 Console；请下载 MSDIAL.console.v5.5.260323-windows-net8.zip 并解压"
    }
}

# 3. ProteoWizard (msconvert.exe)
if ($SkipProteoWizard) {
    Add-CheckResult -Component "ProteoWizard" -Status "SKIP" -Detail "已指定 -SkipProteoWizard（仅处理已导出的 .mzML 可跳过）"
} else {
    $msconvertExe = $null
    $envMsc = [Environment]::GetEnvironmentVariable("MSCONVERT_PATH")
    if ($envMsc -and (Test-Path $envMsc -PathType Leaf)) {
        $msconvertExe = $envMsc
    } else {
        $msconvertExe = Find-ProteoWizardFromRegistry
    }
    if (-not $msconvertExe) {
        $pwizRoots = @("C:\", "D:\", "D:\Software", "D:\Tools", "E:\Software")
        if ($env:LOCALAPPDATA) {
            $pwizRoots += (Join-Path $env:LOCALAPPDATA "Apps")
            $pwizRoots += $env:LOCALAPPDATA
        }
        if ($env:ProgramFiles) { $pwizRoots += $env:ProgramFiles }
        if (${env:ProgramFiles(x86)}) { $pwizRoots += ${env:ProgramFiles(x86)} }
        $msconvertExe = Find-ExeUnderRoots -Roots $pwizRoots -DirNeedle "proteowizard" -ExeNames @("msconvert.exe") -MaxDepth 2
    }
    if (-not $msconvertExe) {
        $cmd = Get-Command msconvert.exe -ErrorAction SilentlyContinue
        if ($cmd) { $msconvertExe = $cmd.Source }
    }

    if ($msconvertExe) {
        Add-CheckResult -Component "ProteoWizard" -Status "OK" -Detail "已发现 msconvert.exe" -Path $msconvertExe
        if (-not $envMsc) { Set-UserEnvIfEnabled -Name "MSCONVERT_PATH" -Value $msconvertExe }
    } else {
        Add-CheckResult -Component "ProteoWizard" -Status "MISSING" -Detail "未发现 msconvert.exe；请从 https://proteowizard.sourceforge.io/download.html 下载官方 Windows 安装包（需同意厂商协议）"
    }
}

# 4. 4 个必需的 MS-DIAL #MSP 谱库
$dbRoot = [Environment]::GetEnvironmentVariable("METABOLOMICS_DATABASE_DIR")
if ([string]::IsNullOrWhiteSpace($dbRoot)) {
    $dbRoot = Join-Path $InstallRoot "database"
}
$mspDir = if ((Split-Path -Leaf $dbRoot) -ieq "msdial_lib") { $dbRoot } else { Join-Path $dbRoot "msdial_lib" }
$dbRootNormalized = if ((Split-Path -Leaf $dbRoot) -ieq "msdial_lib") { Split-Path -Parent $dbRoot } else { $dbRoot }

if ($MspSourceDir -and (Test-Path $MspSourceDir) -and -not $CheckOnly) {
    New-Item -ItemType Directory -Force -Path $mspDir | Out-Null
    foreach ($file in $RequiredMspFiles) {
        $src = Join-Path $MspSourceDir $file
        $dst = Join-Path $mspDir $file
        if ((Test-Path $src -PathType Leaf) -and -not (Test-Path $dst -PathType Leaf)) {
            Copy-Item -Path $src -Destination $dst -Force
            Write-Host "          已同步谱库: $file" -ForegroundColor Cyan
        }
    }
}

$missingMsp = @()
foreach ($file in $RequiredMspFiles) {
    $p1 = Join-Path $mspDir $file
    $p2 = Join-Path $dbRoot $file
    if (-not ((Test-Path $p1 -PathType Leaf) -or (Test-Path $p2 -PathType Leaf))) {
        $missingMsp += $file
    }
}

if ($missingMsp.Count -eq 0) {
    Add-CheckResult -Component "MSP 公共谱库 (4/4)" -Status "OK" -Detail "正负离子 VS19 与 GNPS 4 个谱库均齐全" -Path $mspDir
    Set-UserEnvIfEnabled -Name "METABOLOMICS_DATABASE_DIR" -Value $dbRootNormalized
} else {
    Add-CheckResult -Component "MSP 公共谱库" -Status "MISSING" -Detail ("缺少 {0}/4 个文件：{1}。请从 MS-DIAL 官方页面 #MSP 下载后放入该目录，或用 -MspSourceDir 指定已有目录" -f $missingMsp.Count, ($missingMsp -join ", ")) -Path $mspDir
}

# 5. Python 3.11+ 科学计算运行时
$pyExe = Find-PythonRuntime
if ($pyExe) {
    $pyVer = (& $pyExe -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}')" 2>$null).Trim()
    $depCheck = (& $pyExe -c "import lz4, matplotlib, msgpack, numpy, openpyxl, pandas, psutil, pydantic, dotenv, requests, scipy, statsmodels; print('OK')" 2>$null)
    if ($depCheck -eq "OK") {
        Add-CheckResult -Component "Python 运行时" -Status "OK" -Detail "Python $pyVer，12 项核心科学计算依赖齐全" -Path $pyExe
    } else {
        Add-CheckResult -Component "Python 运行时" -Status "WARN" -Detail "Python $pyVer 已找到，但缺少部分依赖；安装包用户可忽略，源码模式请运行 pip install -e packages\metabolomics 或 scripts\stage-windows-metabolomics.ps1" -Path $pyExe
    }
} else {
    Add-CheckResult -Component "Python 运行时" -Status "WARN" -Detail "未找到独立 Python（若使用 MobileSci-Setup.exe 安装包，已内置嵌入式 Python 可忽略；源码模式可运行 scripts\stage-windows-metabolomics.ps1）"
}

# 6. 可选：R + MetaboAnalystR 4.x + jsonlite
$rscript = Find-Rscript
if (-not $rscript -and $InstallR -and -not $CheckOnly) {
    $null = Invoke-WingetInstall -PackageId "RProject.R" -DisplayName "R for Windows"
    $rscript = Find-Rscript
}
if ($rscript) {
    $rCheck = (& $rscript -e "cat(requireNamespace('jsonlite', quietly=TRUE), '|', requireNamespace('MetaboAnalystR', quietly=TRUE), '|', if (requireNamespace('MetaboAnalystR', quietly=TRUE)) as.character(utils::packageVersion('MetaboAnalystR')) else '', sep='')" 2>$null)
    if ($InstallR -and -not $CheckOnly -and ($rCheck -notmatch '^TRUE\|TRUE\|')) {
        Write-Host "          正在安装 jsonlite、Bioconductor 依赖与 MetaboAnalystR ..." -ForegroundColor Cyan
        & $rscript -e 'install.packages(c("jsonlite", "BiocManager", "devtools", "igraph", "RColorBrewer", "data.table", "ggplot2", "gplots", "reshape2", "pheatmap", "caTools", "ellipse", "glasso", "huge"), repos="https://cloud.r-project.org"); BiocManager::install(c("impute", "pcaMethods", "globaltest", "GlobalAncova", "Rgraphviz", "preprocessCore", "genefilter", "SSPA", "sva", "limma", "KEGGgraph", "siggenes", "BiocParallel", "MSnbase", "fgsea"), update=FALSE, ask=FALSE); devtools::install_github("xia-lab/MetaboAnalystR", build=FALSE, upgrade="never", dependencies=FALSE)'
        $rCheck = (& $rscript -e "cat(requireNamespace('jsonlite', quietly=TRUE), '|', requireNamespace('MetaboAnalystR', quietly=TRUE), '|', if (requireNamespace('MetaboAnalystR', quietly=TRUE)) as.character(utils::packageVersion('MetaboAnalystR')) else '', sep='')" 2>$null)
    }
    $parts = "$rCheck" -split '\|'
    $hasJson = ($parts.Count -ge 1 -and $parts[0] -eq "TRUE")
    $hasMa = ($parts.Count -ge 2 -and $parts[1] -eq "TRUE")
    $maVer = if ($parts.Count -ge 3) { $parts[2] } else { "" }
    if ($hasJson -and $hasMa) {
        if ($maVer -like "4.*") {
            Add-CheckResult -Component "R / MetaboAnalystR" -Status "OK" -Detail "jsonlite 与 MetaboAnalystR $maVer 已就绪" -Path $rscript
        } else {
            Add-CheckResult -Component "R / MetaboAnalystR" -Status "WARN" -Detail "检测到 MetaboAnalystR $maVer（非 4.x 主版本，请留意接口兼容性）" -Path $rscript
        }
        Set-UserEnvIfEnabled -Name "RSCRIPT_PATH" -Value $rscript
    } else {
        Add-CheckResult -Component "R / MetaboAnalystR" -Status "WARN" -Detail "已找到 Rscript，但缺少 jsonlite 或 MetaboAnalystR（可选，仅正式 KEGG 通路富集需要；加 -InstallR 可自动安装）" -Path $rscript
    }
} else {
    Add-CheckResult -Component "R / MetaboAnalystR" -Status "SKIP" -Detail "未安装 R（可选：仅正式 KEGG 通路富集分析需要，加 -InstallR 可自动安装）"
}

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Cyan
$okCount = ($Results | Where-Object { $_.Status -eq "OK" }).Count
$missingCount = ($Results | Where-Object { $_.Status -eq "MISSING" }).Count
$warnCount = ($Results | Where-Object { $_.Status -eq "WARN" }).Count
Write-Host ("检测完成：就绪 {0} 项，警告 {1} 项，缺失 {2} 项。" -f $okCount, $warnCount, $missingCount) -ForegroundColor Cyan
if ($missingCount -gt 0) {
    Write-Host "提示：请按上方 [MISSING] 项说明补齐组件后重新运行本脚本，或在工作台“环境”面板手动选择目录。" -ForegroundColor Yellow
    exit 1
}
Write-Host "若本脚本写入了新的环境变量，请重新打开 PowerShell 或重启 MobileSci 客户端使其生效。" -ForegroundColor Green
exit 0
