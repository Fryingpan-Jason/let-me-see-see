#requires -Version 7
<#
  一键打包单文件 Windows 安装器与 SHA-256 校验文件：
    .local\release\lmss-setup-<version>-win-x64.exe
    .local\release\lmss-setup-<version>-win-x64.exe.sha256

  编译环境（Enter-VsDevShell）只在本脚本自动拉起的子 pwsh 进程里加载，
  不改当前会话、用户或系统环境变量。

  用法：
    pwsh -NoProfile -File scripts\pack-installer.ps1
    pwsh -NoProfile -File scripts\pack-installer.ps1 -SkipBuild -OutPath C:\tmp\lmss-setup.exe
#>
[CmdletBinding()]
param(
    [string]$OutPath = '',
    [switch]$SkipBuild,
    [switch]$InChild
)
$ErrorActionPreference = 'Stop'

if (-not $InChild) {
    $childArgs = @('-NoProfile', '-NonInteractive', '-File', $PSCommandPath, '-InChild')
    if (-not [string]::IsNullOrWhiteSpace($OutPath)) {
        $resolvedOut = [IO.Path]::GetFullPath($OutPath, (Get-Location).Path)
        $childArgs += @('-OutPath', $resolvedOut)
    }
    if ($SkipBuild) {
        $childArgs += '-SkipBuild'
    }
    & pwsh @childArgs
    exit $LASTEXITCODE
}

$repo = Split-Path -Parent $PSScriptRoot
$pkgJsonPath = Join-Path $repo 'package.json'
$lockJsonPath = Join-Path $repo 'package-lock.json'
if (-not (Test-Path -LiteralPath $pkgJsonPath -PathType Leaf)) {
    throw "找不到 package.json：$pkgJsonPath"
}
if (-not (Test-Path -LiteralPath $lockJsonPath -PathType Leaf)) {
    throw "找不到 package-lock.json：$lockJsonPath"
}

$pkgMeta = Get-Content -LiteralPath $pkgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [string]$pkgMeta.version
if ([string]::IsNullOrWhiteSpace($version)) {
    throw 'package.json 缺少有效的 version 字段'
}

$releaseDir = Join-Path $repo '.local\release'
$stageDir = Join-Path $releaseDir 'stage'
$payloadPath = Join-Path $releaseDir 'payload.lzms'
$objDir = Join-Path $repo '.local\build\obj'
$installerBuildDir = Join-Path $repo '.local\build\installer'

if ([string]::IsNullOrWhiteSpace($OutPath)) {
    $OutPath = Join-Path $releaseDir "lmss-setup-$version-win-x64.exe"
} else {
    $OutPath = [IO.Path]::GetFullPath($OutPath, (Get-Location).Path)
}

function Copy-DirTree {
    param(
        [Parameter(Mandatory)][string]$SourceDir,
        [Parameter(Mandatory)][string]$DestDir,
        [switch]$SkipNodeModules
    )
    if (-not (Test-Path -LiteralPath $SourceDir -PathType Container)) {
        throw "源目录不存在：$SourceDir"
    }
    [void][IO.Directory]::CreateDirectory($DestDir)

    $stack = [System.Collections.Generic.Stack[object]]::new()
    $stack.Push([PSCustomObject]@{ Src = $SourceDir; Dst = $DestDir })

    while ($stack.Count -gt 0) {
        $pair = $stack.Pop()
        $dirInfo = [IO.DirectoryInfo]::new($pair.Src)
        foreach ($entry in $dirInfo.EnumerateFileSystemInfos()) {
            $isReparse = ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
            if ($entry -is [IO.DirectoryInfo]) {
                if ($SkipNodeModules -and $entry.Name.Equals('node_modules', [StringComparison]::OrdinalIgnoreCase)) {
                    continue
                }
                if ($isReparse) {
                    throw "打包源目录中存在不允许的符号链接/重解析点目录：$($entry.FullName)"
                }
                $childDst = Join-Path $pair.Dst $entry.Name
                [void][IO.Directory]::CreateDirectory($childDst)
                $stack.Push([PSCustomObject]@{ Src = $entry.FullName; Dst = $childDst })
            } else {
                if ($isReparse) {
                    throw "打包源目录中存在不允许的符号链接文件：$($entry.FullName)"
                }
                $dstFile = Join-Path $pair.Dst $entry.Name
                [IO.File]::Copy($entry.FullName, $dstFile, $true)
            }
        }
    }
}

function Remove-DirClean {
    param([Parameter(Mandatory)][string]$TargetDir)
    if (-not (Test-Path -LiteralPath $TargetDir)) {
        return
    }
    # 先清除可能存在的只读属性，防止清理 stage 失败
    Get-ChildItem -LiteralPath $TargetDir -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
        if (($_.Attributes -band [IO.FileAttributes]::ReadOnly) -ne 0) {
            $_.Attributes = $_.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
        }
    }
    Remove-Item -LiteralPath $TargetDir -Recurse -Force
}

# 1) 构建原生产物与 TypeScript/MCP App（除非指定 -SkipBuild）
if (-not $SkipBuild) {
    Write-Host '[1/6] 编译原生二进制与 TypeScript 产物…'
    & pwsh -NoProfile -File (Join-Path $repo 'scripts\build-job-guard.ps1')
    if ($LASTEXITCODE -ne 0) {
        throw "build-job-guard.ps1 执行失败（退出码 $LASTEXITCODE）"
    }
    Push-Location $repo
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build 执行失败（退出码 $LASTEXITCODE）"
        }
    } finally {
        Pop-Location
    }
} else {
    Write-Host '[1/6] 已指定 -SkipBuild，跳过前置构建。'
}

$packLzmsExe = Join-Path $installerBuildDir 'pack-lzms.exe'
$uninstallExe = Join-Path $installerBuildDir 'uninstall.exe'
$requiredFiles = @(
    (Join-Path $repo 'lmss.exe'),
    $packLzmsExe,
    $uninstallExe,
    (Join-Path $repo 'bin\job-guard.exe'),
    (Join-Path $repo 'bin\lmss-tray.exe'),
    (Join-Path $repo 'bin\lmss.cmd'),
    (Join-Path $repo 'dist\cli\index.js'),
    (Join-Path $repo 'assets\icon.ico')
)
foreach ($req in $requiredFiles) {
    if (-not (Test-Path -LiteralPath $req -PathType Leaf)) {
        throw "缺少必需的构建产物：$req（请先不带 -SkipBuild 运行或执行 npm run build:native && npm run build）"
    }
}

# 2) 清空并重建 .local\release\stage\，仅拷入纯净运行文件
Write-Host '[2/6] 准备纯净 stage 目录…'
[void][IO.Directory]::CreateDirectory($releaseDir)
Remove-DirClean -TargetDir $stageDir
[void][IO.Directory]::CreateDirectory($stageDir)

[IO.File]::Copy((Join-Path $repo 'lmss.exe'), (Join-Path $stageDir 'lmss.exe'), $true)
[IO.File]::Copy($uninstallExe, (Join-Path $stageDir 'uninstall.exe'), $true)

$stageBinDir = Join-Path $stageDir 'bin'
[void][IO.Directory]::CreateDirectory($stageBinDir)
foreach ($binFile in @('job-guard.exe', 'lmss-tray.exe', 'lmss.cmd')) {
    [IO.File]::Copy((Join-Path $repo "bin\$binFile"), (Join-Path $stageBinDir $binFile), $true)
}

Copy-DirTree -SourceDir (Join-Path $repo 'dist') -DestDir (Join-Path $stageDir 'dist')
Copy-DirTree -SourceDir (Join-Path $repo 'assets') -DestDir (Join-Path $stageDir 'assets')

$skillsDir = Join-Path $repo 'skills'
if (Test-Path -LiteralPath $skillsDir -PathType Container) {
    Copy-DirTree -SourceDir $skillsDir -DestDir (Join-Path $stageDir 'skills')
}

[IO.File]::Copy($pkgJsonPath, (Join-Path $stageDir 'package.json'), $true)
foreach ($docFile in @('README.md', 'LICENSE')) {
    $srcDoc = Join-Path $repo $docFile
    if (Test-Path -LiteralPath $srcDoc -PathType Leaf) {
        [IO.File]::Copy($srcDoc, (Join-Path $stageDir $docFile), $true)
    }
}

# 3) 从 package-lock.json 精确提取纯净生产依赖（离线、确定性、剔除 dev 与 optional 包）
Write-Host '[3/6] 提取纯净生产依赖 node_modules…'
$lockData = Get-Content -LiteralPath $lockJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable
$lockPackages = $lockData['packages']
if ($null -eq $lockPackages) {
    throw 'package-lock.json 缺少 packages 字段'
}

$prodPkgKeys = [System.Collections.Generic.List[string]]::new()
foreach ($key in ($lockPackages.Keys | Sort-Object)) {
    if (-not $key.StartsWith('node_modules/', [StringComparison]::Ordinal)) {
        continue
    }
    $entry = $lockPackages[$key]
    if ($null -eq $entry) {
        continue
    }
    if ($entry['dev'] -or $entry['optional'] -or $entry['devOptional']) {
        continue
    }
    $prodPkgKeys.Add($key)
}
if ($prodPkgKeys.Count -eq 0) {
    throw '未能从 package-lock.json 解析出任何生产依赖包'
}

$missingKeys = [System.Collections.Generic.List[string]]::new()
foreach ($key in $prodPkgKeys) {
    $candidateDir = Join-Path $repo ($key.Replace('/', '\'))
    if (-not (Test-Path -LiteralPath $candidateDir -PathType Container)) {
        $missingKeys.Add($key)
    }
}

$depSourceRoot = $repo
$fallbackDir = Join-Path $releaseDir 'npm-ci-fallback'
$usedFallback = $false
try {
    if ($missingKeys.Count -gt 0) {
        Write-Warning "本仓 node_modules 缺少 $($missingKeys.Count) 个生产包，回退使用 npm ci --omit=dev --omit=optional --ignore-scripts…"
        Remove-DirClean -TargetDir $fallbackDir
        [void][IO.Directory]::CreateDirectory($fallbackDir)
        [IO.File]::Copy($pkgJsonPath, (Join-Path $fallbackDir 'package.json'), $true)
        [IO.File]::Copy($lockJsonPath, (Join-Path $fallbackDir 'package-lock.json'), $true)

        & npm ci --omit=dev --omit=optional --ignore-scripts --prefix $fallbackDir
        if ($LASTEXITCODE -ne 0) {
            throw "回退 npm ci 失败（退出码 $LASTEXITCODE）"
        }
        $depSourceRoot = $fallbackDir
        $usedFallback = $true
    }

    foreach ($key in $prodPkgKeys) {
        $relWin = $key.Replace('/', '\')
        $srcPkgDir = Join-Path $depSourceRoot $relWin
        if (-not (Test-Path -LiteralPath $srcPkgDir -PathType Container)) {
            throw "生产依赖目录缺失：$srcPkgDir"
        }
        $dstPkgDir = Join-Path $stageDir $relWin
        Copy-DirTree -SourceDir $srcPkgDir -DestDir $dstPkgDir -SkipNodeModules
    }
} finally {
    if ($usedFallback) {
        Remove-DirClean -TargetDir $fallbackDir
    }
}

Write-Host "      已精确拷贝 $($prodPkgKeys.Count) 个生产依赖包。"

# 强制校验断言：严禁 dev/optional 膨胀包与本机 lmss.ini 进入 stage
$forbiddenRelPaths = @(
    'node_modules\@anthropic-ai\claude-agent-sdk-win32-x64',
    'node_modules\typescript',
    'node_modules\@types',
    'lmss.ini',
    '.local',
    'src',
    'tests',
    'native'
)
foreach ($badRel in $forbiddenRelPaths) {
    $badAbs = Join-Path $stageDir $badRel
    if (Test-Path -LiteralPath $badAbs) {
        throw "纯净校验失败：禁止打包的路径出现在 stage 中：$badRel"
    }
}

# 4) 调用 pack-lzms.exe 生成 .local\release\payload.lzms
Write-Host '[4/6] LZMS 压缩打包载荷…'
if (Test-Path -LiteralPath $payloadPath) {
    Remove-Item -LiteralPath $payloadPath -Force
}
& $packLzmsExe $stageDir $payloadPath
if ($LASTEXITCODE -ne 0) {
    throw "pack-lzms.exe 打包失败（退出码 $LASTEXITCODE）"
}
if (-not (Test-Path -LiteralPath $payloadPath -PathType Leaf)) {
    throw "未生成 LZMS 载荷文件：$payloadPath"
}

# 5) 仅在当前子 pwsh 进程加载 MSVC x64 DevShell，编译资源并链接最终单文件安装器
Write-Host '[5/6] 编译资源并链接单文件安装器…'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) {
    throw "找不到 vswhere.exe：$vswhere"
}
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) {
    throw '找不到带 MSVC x64 工具链的 Visual Studio'
}

$env:PATH = (Split-Path -Parent $vswhere) + ';' + $env:PATH
Import-Module (Join-Path $vs 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64 -no_logo' | Out-Null

[void][IO.Directory]::CreateDirectory($objDir)
$outParent = Split-Path -Parent $OutPath
if (-not [string]::IsNullOrWhiteSpace($outParent)) {
    [void][IO.Directory]::CreateDirectory($outParent)
}

$setupRc = Join-Path $repo 'native\lmss-setup.rc'
$setupSrc = Join-Path $repo 'native\lmss-setup.c'
$setupRes = Join-Path $objDir 'lmss-setup-release.res'
$setupObj = Join-Path $objDir 'lmss-setup-release.obj'
$payloadRcPath = $payloadPath.Replace('\', '/')

& rc.exe /nologo /i (Join-Path $repo 'assets') "/dPAYLOAD_FILE=`"$payloadRcPath`"" /fo $setupRes $setupRc
if ($LASTEXITCODE -ne 0) {
    throw "rc.exe 编译发布资源失败：$setupRc"
}

$commonFlags = @('/nologo', '/O2', '/MT', '/W4', '/WX', '/sdl', '/utf-8', '/DUNICODE', '/D_UNICODE')
$linkFlags = @(
    '/SUBSYSTEM:WINDOWS', '/MANIFEST:EMBED', "/MANIFESTUAC:level='asInvoker' uiAccess='false'", '/WX',
    'Cabinet.lib', 'user32.lib', 'gdi32.lib', 'version.lib', 'advapi32.lib', 'shell32.lib', 'ole32.lib', 'comctl32.lib', 'uuid.lib'
)

Push-Location $objDir
try {
    & cl.exe @commonFlags $setupSrc $setupRes "/Fo:$setupObj" "/Fe:$OutPath" /link @linkFlags
    if ($LASTEXITCODE -ne 0) {
        throw "cl.exe 链接单文件安装器失败：$OutPath"
    }
} finally {
    Pop-Location
}

# 6) 校验输出文件与体积区间（1 MB – 30 MB），并生成 UTF-8 无 BOM 的 .sha256 校验文件
Write-Host '[6/6] 校验最终单文件安装器体积并生成 SHA-256 校验文件…'
if (-not (Test-Path -LiteralPath $OutPath -PathType Leaf)) {
    throw "未找到最终安装器文件：$OutPath"
}
$outInfo = Get-Item -LiteralPath $OutPath
$minBytes = 1MB
$maxBytes = 30MB
$sizeMB = [Math]::Round($outInfo.Length / 1MB, 2)

if ($outInfo.Length -lt $minBytes -or $outInfo.Length -gt $maxBytes) {
    throw "安装器体积异常：$sizeMB MB（$($outInfo.Length) 字节），预期应在 1 MB – 30 MB 之间：$OutPath"
}

$sha256 = (Get-FileHash -LiteralPath $OutPath -Algorithm SHA256).Hash.ToLowerInvariant()
$sha256Path = "$OutPath.sha256"
$sha256Content = "$sha256  $($outInfo.Name)`n"
[IO.File]::WriteAllText($sha256Path, $sha256Content, [Text.UTF8Encoding]::new($false))

Write-Host "OK  $OutPath ($sizeMB MB / $($outInfo.Length) bytes)"
Write-Host "SHA256  $sha256  $($outInfo.Name) -> $sha256Path"
