#requires -Version 7
<#
  用本机 Visual Studio（MSVC）编译：
    native\job-guard.c                  -> bin\job-guard.exe（不进 Git）
    native\lmss-tray.c + lmss-tray.rc   -> bin\lmss-tray.exe（系统托盘图标，不进 Git）
    native\lmss.c + lmss.rc             -> lmss.exe（仓库根目录无黑框 GUI 启动器，不进 Git）
    native\pack-lzms.c                  -> .local\build\installer\pack-lzms.exe（LZMS 归档打包工具，不进 Git）
    native\lmss-uninstall.c + .rc       -> .local\build\installer\uninstall.exe（标准安全卸载器，不进 Git）
    native\lmss-setup.c + .rc           -> .local\build\installer\lmss-setup-smoke.exe（安装器编译与烟雾验证，不进 Git）
    tests\native\print-argv.c           -> .local\build\test-bin\print-argv.exe（测试辅助，不进 Git）
  中间产物放 .local\build\obj\。

  编译环境（Enter-VsDevShell）只在本脚本自动拉起的子 pwsh 进程里加载，
  不改当前会话、用户或系统环境变量。用法：pwsh -NoProfile -File scripts\build-job-guard.ps1
  只编托盘（服务正在运行、job-guard.exe 被占用时用）：加 -Only tray
  只编看门人与测试辅助（托盘正在运行时用）：加 -Only guard
  只编根目录启动器：加 -Only launcher
  只编安装器/卸载器/打包工具：加 -Only installer
  exe 正在运行时不会去结束它：旧文件改名挪到 .local\build\old\（运行中的进程不受影响），再链接新的。
#>
[CmdletBinding()]
param(
    [ValidateSet('all', 'tray', 'guard', 'launcher', 'installer')]
    [string]$Only = 'all',
    [switch]$InChild
)
$ErrorActionPreference = 'Stop'

if (-not $InChild) {
    & pwsh -NoProfile -NonInteractive -File $PSCommandPath -Only $Only -InChild
    exit $LASTEXITCODE
}

$repo = Split-Path -Parent $PSScriptRoot
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) { throw "找不到 vswhere.exe：$vswhere" }
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw '找不到带 MSVC x64 工具链的 Visual Studio' }

# VsDevCmd 内部会按 PATH 调 vswhere；只在本子进程里补上安装器目录，消掉“找不到 vswhere”的噪音。
$env:PATH = (Split-Path -Parent $vswhere) + ';' + $env:PATH
Import-Module (Join-Path $vs 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64 -no_logo' | Out-Null

$objDir = Join-Path $repo '.local\build\obj'
$testBin = Join-Path $repo '.local\build\test-bin'
$installerDir = Join-Path $repo '.local\build\installer'
$binDir = Join-Path $repo 'bin'
foreach ($d in $objDir, $testBin, $installerDir, $binDir) { New-Item -ItemType Directory -Force -Path $d | Out-Null }

$common = @('/nologo', '/O2', '/MT', '/W4', '/WX', '/sdl', '/utf-8', '/DUNICODE', '/D_UNICODE')

function Invoke-Cl([string]$Source, [string]$Output, [string[]]$Link = @('/SUBSYSTEM:CONSOLE'), [string[]]$ExtraInputs = @()) {
    Push-Location $objDir
    try {
        & cl.exe @common $Source @ExtraInputs "/Fe:$Output" /link @Link
        if ($LASTEXITCODE -ne 0) { throw "cl.exe 编译失败：$Source" }
    } finally {
        Pop-Location
    }
    Write-Host "OK  $Output"
}

function Move-IfLocked([string]$ExePath, [string]$Stem) {
    if (Test-Path $ExePath) {
        try { [IO.File]::Open($ExePath, 'Open', 'ReadWrite', 'None').Dispose() }
        catch {
            $oldDir = Join-Path $repo '.local\build\old'
            New-Item -ItemType Directory -Force -Path $oldDir | Out-Null
            Move-Item -LiteralPath $ExePath -Destination (Join-Path $oldDir "$Stem.$(Get-Date -Format yyyyMMddHHmmssfff).exe")
        }
    }
}

if ($Only -in 'all', 'guard') {
    $guardExe = Join-Path $binDir 'job-guard.exe'
    Move-IfLocked $guardExe 'job-guard'
    # 清单声明“被资源管理器启动时不自动分配控制台”，开机自启才不闪黑框（Windows 11 24H2 起生效，旧系统忽略）
    $guardManifest = Join-Path $repo 'native\job-guard.manifest'
    Invoke-Cl (Join-Path $repo 'native\job-guard.c') $guardExe @('/SUBSYSTEM:CONSOLE', '/MANIFEST:EMBED', "/MANIFESTINPUT:$guardManifest", 'iphlpapi.lib', 'ws2_32.lib')
    Invoke-Cl (Join-Path $repo 'tests\native\print-argv.c') (Join-Path $testBin 'print-argv.exe')
}

if ($Only -in 'all', 'tray') {
    $trayExe = Join-Path $binDir 'lmss-tray.exe'
    Move-IfLocked $trayExe 'lmss-tray'
    $trayRc = Join-Path $repo 'native\lmss-tray.rc'
    $trayRes = Join-Path $objDir 'lmss-tray.res'
    & rc.exe /nologo /i (Join-Path $repo 'assets') /fo $trayRes $trayRc
    if ($LASTEXITCODE -ne 0) { throw "rc.exe 编译资源失败：$trayRc" }
    Invoke-Cl (Join-Path $repo 'native\lmss-tray.c') $trayExe @('/SUBSYSTEM:WINDOWS', '/MANIFEST:EMBED') @($trayRes)
}

if ($Only -in 'all', 'launcher') {
    $launcherExe = Join-Path $repo 'lmss.exe'
    Move-IfLocked $launcherExe 'lmss'
    $launcherRc = Join-Path $repo 'native\lmss.rc'
    $launcherRes = Join-Path $objDir 'lmss.res'
    & rc.exe /nologo /i (Join-Path $repo 'assets') /fo $launcherRes $launcherRc
    if ($LASTEXITCODE -ne 0) { throw "rc.exe 编译资源失败：$launcherRc" }
    Invoke-Cl (Join-Path $repo 'native\lmss.c') $launcherExe @('/SUBSYSTEM:WINDOWS', '/MANIFEST:EMBED', 'version.lib', 'advapi32.lib') @($launcherRes)
}

if ($Only -in 'all', 'installer') {
    $packExe = Join-Path $installerDir 'pack-lzms.exe'
    Move-IfLocked $packExe 'pack-lzms'
    Invoke-Cl (Join-Path $repo 'native\pack-lzms.c') $packExe @('/SUBSYSTEM:CONSOLE', 'Cabinet.lib')

    $uninstallExe = Join-Path $installerDir 'uninstall.exe'
    Move-IfLocked $uninstallExe 'uninstall'
    $uninstallRc = Join-Path $repo 'native\lmss-uninstall.rc'
    $uninstallRes = Join-Path $objDir 'lmss-uninstall.res'
    & rc.exe /nologo /i (Join-Path $repo 'assets') /fo $uninstallRes $uninstallRc
    if ($LASTEXITCODE -ne 0) { throw "rc.exe 编译资源失败：$uninstallRc" }
    Invoke-Cl (Join-Path $repo 'native\lmss-uninstall.c') $uninstallExe @(
        '/SUBSYSTEM:WINDOWS', '/MANIFEST:EMBED', "/MANIFESTUAC:level='asInvoker' uiAccess='false'", '/WX',
        'user32.lib', 'gdi32.lib', 'version.lib', 'advapi32.lib', 'shell32.lib', 'ole32.lib', 'comctl32.lib', 'uuid.lib'
    ) @($uninstallRes)

    $smokeStage = Join-Path $installerDir 'smoke-stage'
    if (Test-Path $smokeStage) { Remove-Item -LiteralPath $smokeStage -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $smokeStage | Out-Null
    [IO.File]::WriteAllText((Join-Path $smokeStage 'smoke.txt'), "lmss-installer-smoke`n", [Text.UTF8Encoding]::new($false))

    $smokeLzms = Join-Path $installerDir 'smoke.lzms'
    & $packExe $smokeStage $smokeLzms
    if ($LASTEXITCODE -ne 0) { throw "pack-lzms.exe 打包 smoke.lzms 失败" }

    $setupSmokeExe = Join-Path $installerDir 'lmss-setup-smoke.exe'
    Move-IfLocked $setupSmokeExe 'lmss-setup-smoke'
    $setupRc = Join-Path $repo 'native\lmss-setup.rc'
    $setupSmokeRes = Join-Path $objDir 'lmss-setup-smoke.res'
    $smokeLzmsRcPath = $smokeLzms.Replace('\', '/')
    & rc.exe /nologo /i (Join-Path $repo 'assets') "/dPAYLOAD_FILE=`"$smokeLzmsRcPath`"" /fo $setupSmokeRes $setupRc
    if ($LASTEXITCODE -ne 0) { throw "rc.exe 编译资源失败：$setupRc" }
    Invoke-Cl (Join-Path $repo 'native\lmss-setup.c') $setupSmokeExe @(
        '/SUBSYSTEM:WINDOWS', '/MANIFEST:EMBED', "/MANIFESTUAC:level='asInvoker' uiAccess='false'", '/WX',
        'Cabinet.lib', 'user32.lib', 'gdi32.lib', 'version.lib', 'advapi32.lib', 'shell32.lib', 'ole32.lib', 'comctl32.lib', 'uuid.lib'
    ) @($setupSmokeRes)
}
