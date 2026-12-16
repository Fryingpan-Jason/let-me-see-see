/*
 * native/lmss-setup.c：「让我看看」（let-me-see-see）单文件原生安装器（纯 Win32 C + Cabinet.dll LZMS）。
 *
 * 模式：
 *   1) 无参图形向导（~520x340 DPI 自适应，免管理员 UAC asInvoker 清单，后台线程解压更新进度条）
 *   2) 静默部署/热升级：--silent --dir <absTargetDir> [--no-shortcuts] [--no-launch] [--upgrade-restart]
 *      失败向 stderr 输出 UTF-8 `SETUP_ERROR=<原因>\n` 并返回非 0，成功返回 0。
 *
 * 测试隔离（LMSS_INSTALLER_TEST=1）：
 *   - 绝不读写宿主机真实注册表，改为写出 <targetDir>\.lmss-test-receipt.txt
 *   - 桌面/开始菜单目录改读 LMSS_TEST_DESKTOP_DIR / LMSS_TEST_STARTMENU_DIR（未设则跳过）
 *   - 仅当显式传入隔离 LMSS_DATA_DIR 时才对旧版目录执行 stop，绝不误停宿主机开发版 Daemon
 */

#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <commctrl.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <shlguid.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <objbase.h>
#include <tlhelp32.h>
#include <winreg.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <wchar.h>

#include "lmss-archive.h"

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "version.lib")
#pragma comment(lib, "Cabinet.lib")
#pragma comment(lib, "uuid.lib")

#pragma comment(linker, "/manifestdependency:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\"")

#define IDI_APP 1
#define IDR_PAYLOAD 101

#define APP_VERSION_STR L"0.1.1"
#define SETUP_WIN_CLASS L"LmssSetupWindow"
#define SETUP_WIN_TITLE L"安装 让我看看 (let-me-see-see)"
#define UNINSTALL_REG_KEY L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\let-me-see-see"
#define SHORTCUT_FILE_NAME L"让我看看 (lmss).lnk"
#define FOLDER_LEAF_NAME L"let-me-see-see"

#define EXIT_INSTALL_ERROR 1
#define EXIT_BAD_ARGS 2

#define WM_APP_PROGRESS (WM_APP + 10)
#define WM_APP_DONE     (WM_APP + 11)

#define STAGE_STOPPING  1
#define STAGE_EXTRACT   2
#define STAGE_FINALIZE  3
#define STAGE_COMPLETE  4

#define IDC_EDIT_DIR      201
#define IDC_BTN_BROWSE    202
#define IDC_CHK_DESKTOP   203
#define IDC_CHK_STARTMENU 204
#define IDC_CHK_LAUNCH    205
#define IDC_PROGRESS      206
#define IDC_LBL_STATUS    207
#define IDC_BTN_INSTALL   208
#define IDC_BTN_CANCEL    209

typedef struct {
    wchar_t targetDir[LMSS_MAX_PATH_BUF];
    int createDesktop;
    int createStartMenu;
    int launchAfter;
    int upgradeRestart;
    HWND notifyHwnd;

    int ok;
    wchar_t errMsg[1024];
} InstallTask;

static int g_testMode = 0;
static HWND g_hwndMain = NULL;
static HWND g_hTitle = NULL;
static HWND g_hSubtitle = NULL;
static HWND g_hDirLabel = NULL;
static HWND g_hEditDir = NULL;
static HWND g_hBtnBrowse = NULL;
static HWND g_hChkDesktop = NULL;
static HWND g_hChkStartMenu = NULL;
static HWND g_hChkLaunch = NULL;
static HWND g_hProgress = NULL;
static HWND g_hStatus = NULL;
static HWND g_hBtnInstall = NULL;
static HWND g_hBtnCancel = NULL;

static HICON g_hHeaderIcon = NULL;
static HFONT g_hFontTitle = NULL;
static HFONT g_hFontNormal = NULL;
static HBRUSH g_hBgBrush = NULL;
static int g_installing = 0;
static int g_guiExitCode = 0;
static InstallTask *g_activeTask = NULL;

/* ---------------- DPI 与控制台/错误流输出 ---------------- */

static void enable_dpi_awareness(void)
{
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (user32 != NULL) {
        typedef BOOL (WINAPI *SetDpiCtxFn)(HANDLE);
        SetDpiCtxFn fn = (SetDpiCtxFn)GetProcAddress(user32, "SetProcessDpiAwarenessContext");
        if (fn != NULL && fn((HANDLE)(LONG_PTR)-4)) {
            return;
        }
    }
    SetProcessDPIAware();
}

static UINT query_system_dpi(HWND hwnd)
{
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (user32 != NULL) {
        if (hwnd != NULL) {
            typedef UINT (WINAPI *GetDpiForWindowFn)(HWND);
            GetDpiForWindowFn fnWin = (GetDpiForWindowFn)GetProcAddress(user32, "GetDpiForWindow");
            if (fnWin != NULL) {
                UINT d = fnWin(hwnd);
                if (d > 0) return d;
            }
        }
        typedef UINT (WINAPI *GetDpiForSystemFn)(void);
        GetDpiForSystemFn fnSys = (GetDpiForSystemFn)GetProcAddress(user32, "GetDpiForSystem");
        if (fnSys != NULL) {
            UINT d = fnSys();
            if (d > 0) return d;
        }
    }
    HDC hdc = GetDC(NULL);
    UINT dpi = 96u;
    if (hdc != NULL) {
        int px = GetDeviceCaps(hdc, LOGPIXELSX);
        if (px > 0) dpi = (UINT)px;
        ReleaseDC(NULL, hdc);
    }
    return dpi;
}

static int scale_px(int px, UINT dpi)
{
    return MulDiv(px, (int)dpi, 96);
}

static void write_stderr_error(const wchar_t *reason)
{
    const wchar_t *msg = (reason != NULL && reason[0] != L'\0') ? reason : L"未知安装错误";
    LmssWBuf line = { NULL, 0, 0 };
    lmss_wb_append(&line, L"SETUP_ERROR=");
    lmss_wb_append(&line, msg);
    lmss_wb_push(&line, L'\n');
    if (line.buf == NULL) return;

    HANDLE hErr = GetStdHandle(STD_ERROR_HANDLE);
    if (hErr == NULL || hErr == INVALID_HANDLE_VALUE) {
        if (AttachConsole(ATTACH_PARENT_PROCESS)) {
            hErr = GetStdHandle(STD_ERROR_HANDLE);
        }
    }

    if (hErr != NULL && hErr != INVALID_HANDLE_VALUE) {
        DWORD mode = 0;
        if (GetFileType(hErr) == FILE_TYPE_CHAR && GetConsoleMode(hErr, &mode)) {
            DWORD written = 0;
            WriteConsoleW(hErr, line.buf, (DWORD)line.len, &written, NULL);
        } else {
            int needed = WideCharToMultiByte(CP_UTF8, 0, line.buf, (int)line.len, NULL, 0, NULL, NULL);
            if (needed > 0) {
                char *utf8 = (char *)malloc((size_t)needed);
                if (utf8 != NULL) {
                    int conv = WideCharToMultiByte(CP_UTF8, 0, line.buf, (int)line.len, utf8, needed, NULL, NULL);
                    if (conv > 0) {
                        DWORD written = 0;
                        WriteFile(hErr, utf8, (DWORD)conv, &written, NULL);
                    }
                    free(utf8);
                }
            }
        }
    }

    free(line.buf);
}

/* ---------------- 默认路径与文件夹选择防呆 ---------------- */

static void append_leaf_if_needed(const wchar_t *chosenDir, wchar_t *outDir, size_t outCap)
{
    wchar_t clean[LMSS_MAX_PATH_BUF];
    lmss_trim_token_into(chosenDir, wcslen(chosenDir), clean, ARRAYSIZE(clean));
    lmss_strip_trailing_sep(clean);

    const wchar_t *leaf = clean;
    for (const wchar_t *p = clean; *p != L'\0'; p++) {
        if (*p == L'\\' || *p == L'/') leaf = p + 1;
    }

    if (leaf[0] != L'\0' && _wcsicmp(leaf, FOLDER_LEAF_NAME) == 0) {
        wcscpy_s(outDir, outCap, clean);
        return;
    }

    if (!lmss_join_path(outDir, outCap, clean, FOLDER_LEAF_NAME)) {
        wcscpy_s(outDir, outCap, clean);
    }
}

static void resolve_default_install_dir(wchar_t *outDir, size_t outCap)
{
    outDir[0] = L'\0';

    if (!g_testMode) {
        HKEY hKey = NULL;
        if (RegOpenKeyExW(HKEY_CURRENT_USER, UNINSTALL_REG_KEY, 0, KEY_READ, &hKey) == ERROR_SUCCESS) {
            wchar_t regDir[LMSS_MAX_PATH_BUF];
            DWORD type = 0;
            DWORD cb = (DWORD)((ARRAYSIZE(regDir) - 1) * sizeof(wchar_t));
            LSTATUS st = RegQueryValueExW(hKey, L"InstallLocation", NULL, &type, (LPBYTE)regDir, &cb);
            RegCloseKey(hKey);
            if (st == ERROR_SUCCESS && (type == REG_SZ || type == REG_EXPAND_SZ)) {
                regDir[cb / sizeof(wchar_t)] = L'\0';
                wchar_t norm[LMSS_MAX_PATH_BUF];
                if (lmss_normalize_target_dir(regDir, norm, ARRAYSIZE(norm))) {
                    wcscpy_s(outDir, outCap, norm);
                    return;
                }
            }
        }
    }

    wchar_t *localAppData = lmss_alloc_env_var(L"LOCALAPPDATA");
    if (localAppData != NULL) {
        wchar_t base[LMSS_MAX_PATH_BUF];
        lmss_trim_token_into(localAppData, wcslen(localAppData), base, ARRAYSIZE(base));
        free(localAppData);
        if (base[0] != L'\0') {
            lmss_strip_trailing_sep(base);
            if (lmss_join_path(outDir, outCap, base, L"Programs\\let-me-see-see")) {
                return;
            }
        }
    }

    wchar_t *userProfile = lmss_alloc_env_var(L"USERPROFILE");
    if (userProfile != NULL) {
        wchar_t base[LMSS_MAX_PATH_BUF];
        lmss_trim_token_into(userProfile, wcslen(userProfile), base, ARRAYSIZE(base));
        free(userProfile);
        if (base[0] != L'\0') {
            lmss_strip_trailing_sep(base);
            if (lmss_join_path(outDir, outCap, base, L"AppData\\Local\\Programs\\let-me-see-see")) {
                return;
            }
        }
    }

    wcscpy_s(outDir, outCap, L"C:\\let-me-see-see");
}

/* ---------------- 快捷方式、注册表与安装核心步骤 ---------------- */

static int resolve_shortcut_dir(int isDesktop, wchar_t *outDir, size_t outCap)
{
    outDir[0] = L'\0';

    if (g_testMode) {
        const wchar_t *envName = isDesktop ? L"LMSS_TEST_DESKTOP_DIR" : L"LMSS_TEST_STARTMENU_DIR";
        wchar_t *raw = lmss_alloc_env_var(envName);
        if (raw == NULL) return 0;
        wchar_t clean[LMSS_MAX_PATH_BUF];
        lmss_trim_token_into(raw, wcslen(raw), clean, ARRAYSIZE(clean));
        free(raw);
        if (clean[0] == L'\0') return 0;
        DWORD fl = GetFullPathNameW(clean, (DWORD)outCap, outDir, NULL);
        if (fl == 0 || fl >= outCap) {
            outDir[0] = L'\0';
            return 0;
        }
        lmss_strip_trailing_sep(outDir);
        return 1;
    }

    PWSTR known = NULL;
    const GUID *folderId = isDesktop ? &FOLDERID_Desktop : &FOLDERID_Programs;
    HRESULT hr = SHGetKnownFolderPath(folderId, 0, NULL, &known);
    if (SUCCEEDED(hr) && known != NULL && known[0] != L'\0') {
        wcscpy_s(outDir, outCap, known);
        CoTaskMemFree(known);
        lmss_strip_trailing_sep(outDir);
        return 1;
    }
    if (known != NULL) CoTaskMemFree(known);

    if (isDesktop) {
        wchar_t *up = lmss_alloc_env_var(L"USERPROFILE");
        if (up != NULL) {
            int ok = lmss_join_path(outDir, outCap, up, L"Desktop");
            free(up);
            return ok;
        }
    } else {
        wchar_t *appData = lmss_alloc_env_var(L"APPDATA");
        if (appData != NULL) {
            int ok = lmss_join_path(outDir, outCap, appData, L"Microsoft\\Windows\\Start Menu\\Programs");
            free(appData);
            return ok;
        }
    }
    return 0;
}

static int create_shell_shortcut(const wchar_t *lnkPath, const wchar_t *targetExe,
                                 const wchar_t *workDir, wchar_t *errBuf, size_t errCap)
{
    if (!lmss_ensure_parent_dir(lnkPath)) {
        swprintf_s(errBuf, errCap, L"无法创建快捷方式所在目录：%ls", lnkPath);
        return 0;
    }

    IShellLinkW *psl = NULL;
    HRESULT hr = CoCreateInstance(&CLSID_ShellLink, NULL, CLSCTX_INPROC_SERVER,
                                  &IID_IShellLinkW, (void **)&psl);
    if (FAILED(hr) || psl == NULL) {
        swprintf_s(errBuf, errCap, L"创建 IShellLinkW 失败（HRESULT 0x%08lX）", (unsigned long)hr);
        return 0;
    }

    psl->lpVtbl->SetPath(psl, targetExe);
    psl->lpVtbl->SetWorkingDirectory(psl, workDir);
    psl->lpVtbl->SetIconLocation(psl, targetExe, 0);
    psl->lpVtbl->SetDescription(psl, L"让我看看 (let-me-see-see)");

    IPersistFile *ppf = NULL;
    hr = psl->lpVtbl->QueryInterface(psl, &IID_IPersistFile, (void **)&ppf);
    if (FAILED(hr) || ppf == NULL) {
        psl->lpVtbl->Release(psl);
        swprintf_s(errBuf, errCap, L"获取 IPersistFile 失败（HRESULT 0x%08lX）", (unsigned long)hr);
        return 0;
    }

    DWORD existingAttrs = GetFileAttributesW(lnkPath);
    if (existingAttrs != INVALID_FILE_ATTRIBUTES && (existingAttrs & FILE_ATTRIBUTE_READONLY)) {
        SetFileAttributesW(lnkPath, existingAttrs & ~FILE_ATTRIBUTE_READONLY);
    }

    hr = ppf->lpVtbl->Save(ppf, lnkPath, TRUE);
    ppf->lpVtbl->Release(ppf);
    psl->lpVtbl->Release(psl);

    if (FAILED(hr)) {
        swprintf_s(errBuf, errCap, L"保存快捷方式失败（HRESULT 0x%08lX）：%ls", (unsigned long)hr, lnkPath);
        return 0;
    }
    return 1;
}

static int reg_set_sz(HKEY hKey, const wchar_t *name, const wchar_t *val)
{
    DWORD cb = (DWORD)((wcslen(val) + 1u) * sizeof(wchar_t));
    return RegSetValueExW(hKey, name, 0, REG_SZ, (const BYTE *)val, cb) == ERROR_SUCCESS;
}

static int reg_set_dword(HKEY hKey, const wchar_t *name, DWORD val)
{
    return RegSetValueExW(hKey, name, 0, REG_DWORD, (const BYTE *)&val, sizeof(DWORD)) == ERROR_SUCCESS;
}

static int write_uninstall_registry(const wchar_t *targetDir, uint64_t rawBytes,
                                    wchar_t *errBuf, size_t errCap)
{
    HKEY hKey = NULL;
    DWORD disp = 0;
    LSTATUS st = RegCreateKeyExW(HKEY_CURRENT_USER, UNINSTALL_REG_KEY, 0, NULL,
                                 REG_OPTION_NON_VOLATILE, KEY_WRITE, NULL, &hKey, &disp);
    if (st != ERROR_SUCCESS) {
        swprintf_s(errBuf, errCap, L"写入卸载注册表项失败（错误 %ld）", (long)st);
        return 0;
    }

    wchar_t iconVal[LMSS_MAX_PATH_BUF + 16];
    wchar_t uninstallExe[LMSS_MAX_PATH_BUF];
    wchar_t uninstallStr[LMSS_MAX_PATH_BUF + 16];
    wchar_t quietUninstallStr[LMSS_MAX_PATH_BUF + 32];

    if (!lmss_join_path(uninstallExe, ARRAYSIZE(uninstallExe), targetDir, L"uninstall.exe")) {
        RegCloseKey(hKey);
        wcscpy_s(errBuf, errCap, L"卸载程序路径过长");
        return 0;
    }
    swprintf_s(iconVal, ARRAYSIZE(iconVal), L"%ls\\lmss.exe,0", targetDir);
    swprintf_s(uninstallStr, ARRAYSIZE(uninstallStr), L"\"%ls\"", uninstallExe);
    swprintf_s(quietUninstallStr, ARRAYSIZE(quietUninstallStr), L"\"%ls\" --silent", uninstallExe);

    uint64_t sizeKb64 = rawBytes / 1024ULL;
    DWORD estKb = sizeKb64 > 0xFFFFFFFFULL ? 0xFFFFFFFFu : (DWORD)sizeKb64;

    int ok = reg_set_sz(hKey, L"DisplayName", L"让我看看 (let-me-see-see)") &&
             reg_set_sz(hKey, L"DisplayVersion", APP_VERSION_STR) &&
             reg_set_sz(hKey, L"Publisher", L"let-me-see-see") &&
             reg_set_sz(hKey, L"DisplayIcon", iconVal) &&
             reg_set_sz(hKey, L"InstallLocation", targetDir) &&
             reg_set_sz(hKey, L"UninstallString", uninstallStr) &&
             reg_set_sz(hKey, L"QuietUninstallString", quietUninstallStr) &&
             reg_set_dword(hKey, L"NoModify", 1u) &&
             reg_set_dword(hKey, L"NoRepair", 1u) &&
             reg_set_dword(hKey, L"EstimatedSize", estKb);

    RegCloseKey(hKey);
    if (!ok) {
        wcscpy_s(errBuf, errCap, L"写入卸载注册表键值失败");
        return 0;
    }
    return 1;
}

static int write_test_receipt(const wchar_t *targetDir,
                              uint32_t entryCount,
                              uint64_t rawBytes,
                              const wchar_t *desktopLnk,
                              const wchar_t *startMenuLnk,
                              int stopRan,
                              int launched,
                              int upgradeRestart,
                              int launchBackground,
                              wchar_t *errBuf, size_t errCap)
{
    LmssWBuf receipt = { NULL, 0, 0 };
    wchar_t numBuf[160];

    lmss_wb_append(&receipt, L"UNINSTALL_REG_WRITTEN=1\nINSTALL_DIR=");
    lmss_wb_append(&receipt, targetDir);
    lmss_wb_append(&receipt, L"\nDISPLAY_VERSION=");
    lmss_wb_append(&receipt, APP_VERSION_STR);

    swprintf_s(numBuf, ARRAYSIZE(numBuf), L"\nESTIMATED_SIZE_KB=%llu\nENTRY_COUNT=%u\nRAW_BYTES=%llu",
               (unsigned long long)(rawBytes / 1024ULL),
               (unsigned int)entryCount,
               (unsigned long long)rawBytes);
    lmss_wb_append(&receipt, numBuf);

    lmss_wb_append(&receipt, L"\nDESKTOP_LNK=");
    lmss_wb_append(&receipt, desktopLnk);
    lmss_wb_append(&receipt, L"\nSTARTMENU_LNK=");
    lmss_wb_append(&receipt, startMenuLnk);

    swprintf_s(numBuf, ARRAYSIZE(numBuf),
               L"\nSTOP_RAN=%d\nLAUNCHED=%d\nUPGRADE_RESTART=%d\nLAUNCH_BACKGROUND=%d\n",
               stopRan, launched, upgradeRestart, launchBackground);
    lmss_wb_append(&receipt, numBuf);

    if (receipt.buf == NULL) {
        wcscpy_s(errBuf, errCap, L"生成测试回执内存不足");
        return 0;
    }

    int needed = WideCharToMultiByte(CP_UTF8, 0, receipt.buf, (int)receipt.len, NULL, 0, NULL, NULL);
    if (needed <= 0) {
        free(receipt.buf);
        wcscpy_s(errBuf, errCap, L"编码测试回执失败");
        return 0;
    }
    char *utf8 = (char *)malloc((size_t)needed);
    if (utf8 == NULL) {
        free(receipt.buf);
        wcscpy_s(errBuf, errCap, L"分配测试回执缓冲区失败");
        return 0;
    }
    int conv = WideCharToMultiByte(CP_UTF8, 0, receipt.buf, (int)receipt.len, utf8, needed, NULL, NULL);
    free(receipt.buf);
    if (conv <= 0) {
        free(utf8);
        wcscpy_s(errBuf, errCap, L"转换测试回执失败");
        return 0;
    }

    wchar_t receiptPath[LMSS_MAX_PATH_BUF];
    int ok = lmss_join_path(receiptPath, ARRAYSIZE(receiptPath), targetDir, LMSS_TEST_RECEIPT_NAME) &&
             lmss_write_all_bytes(receiptPath, utf8, (uint64_t)conv, errBuf, errCap);
    free(utf8);
    return ok;
}

/* 原位覆盖升级前：若旧 dist\cli\index.js 已存在且可定位 Node >= 22.15，先静默 stop 旧服务释放文件锁。 */
static int maybe_stop_existing_service(const wchar_t *targetDir)
{
    wchar_t cliJs[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(cliJs, ARRAYSIZE(cliJs), targetDir, L"dist\\cli\\index.js") ||
        !lmss_file_exists(cliJs)) {
        return 0;
    }

    /*
     * 测试隔离模式下绝不能在未设 LMSS_DATA_DIR 时跑 stop（否则会误停宿主机真实 %LOCALAPPDATA%\let-me-see-see Daemon）！
     * 只有显式设置了隔离 LMSS_DATA_DIR 且（设置了 LMSS_TEST_RUN_STOP=1 或该隔离目录下已有 runtime.json）时才运行。
     */
    if (g_testMode) {
        wchar_t *dataDir = lmss_alloc_env_var(L"LMSS_DATA_DIR");
        if (dataDir == NULL) return 0;
        wchar_t cleanData[LMSS_MAX_PATH_BUF];
        lmss_trim_token_into(dataDir, wcslen(dataDir), cleanData, ARRAYSIZE(cleanData));
        free(dataDir);
        if (cleanData[0] == L'\0') return 0;

        if (!lmss_env_is_one(L"LMSS_TEST_RUN_STOP")) {
            wchar_t rtFile[LMSS_MAX_PATH_BUF];
            if (!lmss_join_path(rtFile, ARRAYSIZE(rtFile), cleanData, L"runtime.json") ||
                !lmss_file_exists(rtFile)) {
                return 0;
            }
        }
    }

    LmssNodeSearch ns;
    lmss_find_qualified_node(targetDir, g_testMode, &ns);
    if (!ns.found) return 0;

    LmssWBuf cmd = { NULL, 0, 0 };
    lmss_wb_append_quoted_arg(&cmd, ns.nodePath);
    lmss_wb_push(&cmd, L' ');
    lmss_wb_append_quoted_arg(&cmd, cliJs);
    lmss_wb_append(&cmd, L" stop");
    if (cmd.buf == NULL) return 0;

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));

    /* lpEnvironment = NULL：原样透传当前环境（包含测试隔离的 LMSS_DATA_DIR） */
    BOOL created = CreateProcessW(ns.nodePath, cmd.buf, NULL, NULL, FALSE, CREATE_NO_WINDOW,
                                  NULL, lmss_dir_exists(targetDir) ? targetDir : NULL, &si, &pi);
    free(cmd.buf);
    if (!created) return 0;

    if (WaitForSingleObject(pi.hProcess, 15000u) != WAIT_OBJECT_0) {
        TerminateProcess(pi.hProcess, 1u);
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    Sleep(500u);
    return 1;
}

static int is_handle_process_exited(HANDLE hProc, int hasSync)
{
    if (hasSync) {
        return WaitForSingleObject(hProc, 0) == WAIT_OBJECT_0;
    }
    DWORD exitCode = 0;
    if (GetExitCodeProcess(hProc, &exitCode) && exitCode != STILL_ACTIVE) {
        return 1;
    }
    return 0;
}

static int is_proc_strictly_inside_dir(HANDLE hProc, const wchar_t *dirPrefix, size_t prefixLen)
{
    wchar_t rawImg[LMSS_MAX_PATH_BUF];
    DWORD cap = ARRAYSIZE(rawImg);
    if (!QueryFullProcessImageNameW(hProc, 0, rawImg, &cap) || cap == 0) {
        return 0;
    }

    wchar_t fullImg[LMSS_MAX_PATH_BUF];
    DWORD fl = GetFullPathNameW(rawImg, ARRAYSIZE(fullImg), fullImg, NULL);
    const wchar_t *checkPath = (fl > 0 && fl < ARRAYSIZE(fullImg)) ? fullImg : rawImg;
    if (wcsncmp(checkPath, L"\\\\?\\", 4) == 0 &&
        iswalpha(checkPath[4]) && checkPath[5] == L':' && checkPath[6] == L'\\') {
        checkPath += 4;
    }
    return _wcsnicmp(checkPath, dirPrefix, prefixLen) == 0;
}

static int has_residual_processes_in_dir(const wchar_t *dirPrefix, size_t prefixLen, DWORD selfPid)
{
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;

    int found = 0;
    PROCESSENTRY32W pe;
    ZeroMemory(&pe, sizeof(pe));
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            if (pe.th32ProcessID == 0 || pe.th32ProcessID == selfPid) continue;
            int hasSync = 1;
            HANDLE hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
                                    FALSE, pe.th32ProcessID);
            if (hp == NULL) {
                hasSync = 0;
                hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
            }
            if (hp != NULL) {
                if (!is_handle_process_exited(hp, hasSync) &&
                    is_proc_strictly_inside_dir(hp, dirPrefix, prefixLen)) {
                    found = 1;
                }
                CloseHandle(hp);
                if (found) break;
            }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return found;
}

/* 解压写盘前确认 <targetDir>\ 下无残留进程锁：每 150ms 轮询最多 5000ms，超时则强杀残留进程并等 300ms。 */
static void ensure_target_dir_processes_released(const wchar_t *targetDir)
{
    if (!lmss_dir_exists(targetDir)) return;

    wchar_t prefix[LMSS_MAX_PATH_BUF];
    if (swprintf_s(prefix, ARRAYSIZE(prefix), L"%ls\\", targetDir) <= 0) return;
    size_t prefixLen = wcslen(prefix);
    DWORD selfPid = GetCurrentProcessId();

    DWORD waitedMs = 0;
    int stillRunning = has_residual_processes_in_dir(prefix, prefixLen, selfPid);
    while (stillRunning && waitedMs < 5000u) {
        DWORD step = (5000u - waitedMs >= 150u) ? 150u : (5000u - waitedMs);
        Sleep(step);
        waitedMs += step;
        stillRunning = has_residual_processes_in_dir(prefix, prefixLen, selfPid);
    }

    if (!stillRunning) return;

    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap != INVALID_HANDLE_VALUE) {
        PROCESSENTRY32W pe;
        ZeroMemory(&pe, sizeof(pe));
        pe.dwSize = sizeof(pe);
        if (Process32FirstW(snap, &pe)) {
            do {
                if (pe.th32ProcessID == 0 || pe.th32ProcessID == selfPid) continue;
                int hasSync = 1;
                HANDLE hp = OpenProcess(
                    PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
                    FALSE, pe.th32ProcessID);
                if (hp == NULL) {
                    hasSync = 0;
                    hp = OpenProcess(
                        PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
                        FALSE, pe.th32ProcessID);
                }
                if (hp != NULL) {
                    if (!is_handle_process_exited(hp, hasSync) &&
                        is_proc_strictly_inside_dir(hp, prefix, prefixLen)) {
                        if (TerminateProcess(hp, 1u) && hasSync) {
                            WaitForSingleObject(hp, 1500u);
                        }
                    }
                    CloseHandle(hp);
                }
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);
    }
    Sleep(300u);
}

typedef struct {
    HWND hwnd;
    int lastPercent;
} ProgressBridge;

static void on_extract_progress(uint32_t currentEntry, uint32_t totalEntries, void *userData)
{
    ProgressBridge *pb = (ProgressBridge *)userData;
    if (pb == NULL || pb->hwnd == NULL) return;
    int pct = 10;
    if (totalEntries > 0) {
        pct = 10 + (int)((uint64_t)currentEntry * 80ULL / (uint64_t)totalEntries);
    }
    if (pct > 90) pct = 90;
    if (pct != pb->lastPercent) {
        pb->lastPercent = pct;
        PostMessageW(pb->hwnd, WM_APP_PROGRESS, (WPARAM)pct, (LPARAM)STAGE_EXTRACT);
    }
}

static int launch_installed_app(const wchar_t *targetDir, int backgroundMode)
{
    wchar_t lmssExe[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(lmssExe, ARRAYSIZE(lmssExe), targetDir, L"lmss.exe") ||
        !lmss_file_exists(lmssExe)) {
        return 0;
    }

    LmssWBuf cmd = { NULL, 0, 0 };
    lmss_wb_append_quoted_arg(&cmd, lmssExe);
    if (backgroundMode) {
        lmss_wb_append(&cmd, L" --background");
    }
    if (cmd.buf == NULL) return 0;

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));

    DWORD creationFlags = backgroundMode ? CREATE_NO_WINDOW : 0;
    BOOL ok = CreateProcessW(lmssExe, cmd.buf, NULL, NULL, FALSE, creationFlags,
                             NULL, targetDir, &si, &pi);
    free(cmd.buf);
    if (!ok) return 0;

    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 1;
}

static int perform_installation(InstallTask *task)
{
    task->ok = 0;
    task->errMsg[0] = L'\0';

    if (task->upgradeRestart) {
        /* 留出短延迟，确保触发自升级的旧版 Daemon 已将 200 OK 响应发回前端面板 */
        Sleep(450u);
    }

    wchar_t normTarget[LMSS_MAX_PATH_BUF];
    if (!lmss_normalize_target_dir(task->targetDir, normTarget, ARRAYSIZE(normTarget))) {
        wcscpy_s(task->errMsg, ARRAYSIZE(task->errMsg),
                 L"安装路径无效（必须为具体子文件夹绝对路径，不能直接安装到磁盘根目录）");
        return 0;
    }
    wcscpy_s(task->targetDir, ARRAYSIZE(task->targetDir), normTarget);

    HRSRC hRes = FindResourceW(NULL, MAKEINTRESOURCEW(IDR_PAYLOAD), RT_RCDATA);
    if (hRes == NULL) {
        wcscpy_s(task->errMsg, ARRAYSIZE(task->errMsg), L"安装包缺少内置载荷资源（IDR_PAYLOAD）");
        return 0;
    }
    DWORD resSize = SizeofResource(NULL, hRes);
    HGLOBAL hResData = LoadResource(NULL, hRes);
    const void *resPtr = (hResData != NULL) ? LockResource(hResData) : NULL;
    if (resPtr == NULL || resSize == 0) {
        wcscpy_s(task->errMsg, ARRAYSIZE(task->errMsg), L"无法读取安装包内置载荷资源");
        return 0;
    }

    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_PROGRESS, 5, STAGE_STOPPING);
    }
    int stopRan = maybe_stop_existing_service(task->targetDir);
    ensure_target_dir_processes_released(task->targetDir);

    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_PROGRESS, 10, STAGE_EXTRACT);
    }

    ProgressBridge pb;
    pb.hwnd = task->notifyHwnd;
    pb.lastPercent = 10;

    uint32_t entryCount = 0;
    uint64_t rawBytes = 0;
    if (!lmss_extract_lzms_archive(resPtr, (size_t)resSize, task->targetDir,
                                   on_extract_progress, &pb,
                                   &entryCount, &rawBytes,
                                   task->errMsg, ARRAYSIZE(task->errMsg))) {
        return 0;
    }

    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_PROGRESS, 92, STAGE_FINALIZE);
    }

    HRESULT comHr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    int comInited = SUCCEEDED(comHr);

    wchar_t targetExe[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(targetExe, ARRAYSIZE(targetExe), task->targetDir, L"lmss.exe")) {
        if (comInited) CoUninitialize();
        wcscpy_s(task->errMsg, ARRAYSIZE(task->errMsg), L"目标程序路径过长");
        return 0;
    }

    wchar_t desktopLnk[LMSS_MAX_PATH_BUF];
    wchar_t startMenuLnk[LMSS_MAX_PATH_BUF];
    desktopLnk[0] = L'\0';
    startMenuLnk[0] = L'\0';

    for (int isDesk = 1; isDesk >= 0; isDesk--) {
        int wantCreate = isDesk ? task->createDesktop : task->createStartMenu;
        /* --no-shortcuts 同样禁止热升级改写已有快捷方式。 */
        if (!wantCreate) {
            continue;
        }

        wchar_t scDir[LMSS_MAX_PATH_BUF];
        if (!resolve_shortcut_dir(isDesk, scDir, ARRAYSIZE(scDir))) {
            continue;
        }

        wchar_t candidateLnk[LMSS_MAX_PATH_BUF];
        if (!lmss_join_path(candidateLnk, ARRAYSIZE(candidateLnk), scDir, SHORTCUT_FILE_NAME)) {
            if (comInited) CoUninitialize();
            wcscpy_s(task->errMsg, ARRAYSIZE(task->errMsg), L"快捷方式路径过长");
            return 0;
        }

        /* 允许更新快捷方式时，--upgrade-restart 只刷新已经存在的快捷方式。 */
        if (task->upgradeRestart && !lmss_file_exists(candidateLnk)) {
            continue;
        }

        if (!create_shell_shortcut(candidateLnk, targetExe, task->targetDir,
                                   task->errMsg, ARRAYSIZE(task->errMsg))) {
            if (comInited) CoUninitialize();
            return 0;
        }

        if (isDesk) {
            wcscpy_s(desktopLnk, ARRAYSIZE(desktopLnk), candidateLnk);
        } else {
            wcscpy_s(startMenuLnk, ARRAYSIZE(startMenuLnk), candidateLnk);
        }
    }

    if (comInited) CoUninitialize();

    if (!g_testMode) {
        if (!write_uninstall_registry(task->targetDir, rawBytes,
                                      task->errMsg, ARRAYSIZE(task->errMsg))) {
            return 0;
        }
    }

    int launched = 0;
    int launchBg = task->upgradeRestart ? 1 : 0;
    /* 静默模式下在此直接启动；GUI 模式下留到主线程关闭安装窗口瞬间启动，体验更自然 */
    if (task->launchAfter && task->notifyHwnd == NULL) {
        launched = launch_installed_app(task->targetDir, launchBg);
    }

    if (g_testMode) {
        if (!write_test_receipt(task->targetDir, entryCount, rawBytes,
                                desktopLnk, startMenuLnk, stopRan, launched,
                                task->upgradeRestart ? 1 : 0,
                                (launched && launchBg) ? 1 : 0,
                                task->errMsg, ARRAYSIZE(task->errMsg))) {
            return 0;
        }
    }

    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_PROGRESS, 100, STAGE_COMPLETE);
    }

    task->ok = 1;
    return 1;
}

static DWORD WINAPI installer_worker_thread(LPVOID param)
{
    InstallTask *task = (InstallTask *)param;
    int ok = perform_installation(task);
    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_DONE, (WPARAM)ok, 0);
    }
    return 0;
}

/* ---------------- 图形安装界面 ---------------- */

static void set_controls_enabled(int enabled)
{
    BOOL en = enabled ? TRUE : FALSE;
    EnableWindow(g_hEditDir, en);
    EnableWindow(g_hBtnBrowse, en);
    EnableWindow(g_hChkDesktop, en);
    EnableWindow(g_hChkStartMenu, en);
    EnableWindow(g_hChkLaunch, en);
    EnableWindow(g_hBtnInstall, en);
    EnableWindow(g_hBtnCancel, en);
}

static void pick_install_folder(HWND owner)
{
    IFileOpenDialog *pDlg = NULL;
    HRESULT hr = CoCreateInstance(&CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER,
                                  &IID_IFileOpenDialog, (void **)&pDlg);
    if (FAILED(hr) || pDlg == NULL) return;

    DWORD opts = 0;
    if (SUCCEEDED(pDlg->lpVtbl->GetOptions(pDlg, &opts))) {
        pDlg->lpVtbl->SetOptions(pDlg, opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
    }
    pDlg->lpVtbl->SetTitle(pDlg, L"选择「让我看看」安装文件夹");

    hr = pDlg->lpVtbl->Show(pDlg, owner);
    if (SUCCEEDED(hr)) {
        IShellItem *pItem = NULL;
        if (SUCCEEDED(pDlg->lpVtbl->GetResult(pDlg, &pItem)) && pItem != NULL) {
            PWSTR pszPath = NULL;
            if (SUCCEEDED(pItem->lpVtbl->GetDisplayName(pItem, SIGDN_FILESYSPATH, &pszPath)) && pszPath != NULL) {
                wchar_t adjusted[LMSS_MAX_PATH_BUF];
                append_leaf_if_needed(pszPath, adjusted, ARRAYSIZE(adjusted));
                SetWindowTextW(g_hEditDir, adjusted);
                CoTaskMemFree(pszPath);
            }
            pItem->lpVtbl->Release(pItem);
        }
    }
    pDlg->lpVtbl->Release(pDlg);
}

static void rebuild_fonts_and_layout(HWND hwnd, UINT dpi)
{
    if (g_hFontTitle != NULL) DeleteObject(g_hFontTitle);
    if (g_hFontNormal != NULL) DeleteObject(g_hFontNormal);

    g_hFontTitle = CreateFontW(-scale_px(18, dpi), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE,
                               DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                               CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Microsoft YaHei UI");
    g_hFontNormal = CreateFontW(-scale_px(13, dpi), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
                                DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                                CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Microsoft YaHei UI");

    if (g_hHeaderIcon != NULL) DestroyIcon(g_hHeaderIcon);
    int iconPx = scale_px(48, dpi);
    g_hHeaderIcon = (HICON)LoadImageW(GetModuleHandleW(NULL), MAKEINTRESOURCEW(IDI_APP),
                                      IMAGE_ICON, iconPx, iconPx, LR_DEFAULTCOLOR);

    int pad = scale_px(22, dpi);
    int winW = scale_px(520, dpi);
    int contentW = winW - pad * 2;
    int textLeft = pad + iconPx + scale_px(14, dpi);
    int textW = winW - pad - textLeft;

    MoveWindow(g_hTitle, textLeft, scale_px(20, dpi), textW, scale_px(26, dpi), TRUE);
    MoveWindow(g_hSubtitle, textLeft, scale_px(48, dpi), textW, scale_px(38, dpi), TRUE);

    MoveWindow(g_hDirLabel, pad, scale_px(98, dpi), contentW, scale_px(20, dpi), TRUE);
    int browseW = scale_px(82, dpi);
    int gap = scale_px(8, dpi);
    MoveWindow(g_hEditDir, pad, scale_px(120, dpi), contentW - browseW - gap, scale_px(26, dpi), TRUE);
    MoveWindow(g_hBtnBrowse, pad + contentW - browseW, scale_px(119, dpi), browseW, scale_px(28, dpi), TRUE);

    MoveWindow(g_hChkDesktop, pad, scale_px(160, dpi), contentW, scale_px(22, dpi), TRUE);
    MoveWindow(g_hChkStartMenu, pad, scale_px(186, dpi), contentW, scale_px(22, dpi), TRUE);
    MoveWindow(g_hChkLaunch, pad, scale_px(212, dpi), contentW, scale_px(22, dpi), TRUE);

    MoveWindow(g_hProgress, pad, scale_px(248, dpi), contentW, scale_px(16, dpi), TRUE);
    MoveWindow(g_hStatus, pad, scale_px(268, dpi), contentW, scale_px(20, dpi), TRUE);

    int btnW = scale_px(96, dpi);
    int btnH = scale_px(32, dpi);
    int btnY = scale_px(296, dpi);
    MoveWindow(g_hBtnCancel, pad + contentW - btnW, btnY, btnW, btnH, TRUE);
    MoveWindow(g_hBtnInstall, pad + contentW - btnW * 2 - gap, btnY, btnW, btnH, TRUE);

    SendMessageW(g_hTitle, WM_SETFONT, (WPARAM)g_hFontTitle, TRUE);
    HWND normalCtrls[] = {
        g_hSubtitle, g_hDirLabel, g_hEditDir, g_hBtnBrowse,
        g_hChkDesktop, g_hChkStartMenu, g_hChkLaunch,
        g_hStatus, g_hBtnInstall, g_hBtnCancel
    };
    for (size_t i = 0; i < ARRAYSIZE(normalCtrls); i++) {
        SendMessageW(normalCtrls[i], WM_SETFONT, (WPARAM)g_hFontNormal, TRUE);
    }

    InvalidateRect(hwnd, NULL, TRUE);
}

static void start_gui_install(HWND hwnd)
{
    if (g_installing) return;

    wchar_t rawDir[LMSS_MAX_PATH_BUF];
    rawDir[0] = L'\0';
    GetWindowTextW(g_hEditDir, rawDir, ARRAYSIZE(rawDir));

    wchar_t normDir[LMSS_MAX_PATH_BUF];
    if (!lmss_normalize_target_dir(rawDir, normDir, ARRAYSIZE(normDir))) {
        MessageBoxW(hwnd,
                    L"请输入有效的绝对安装目录（例如 D:\\Apps\\let-me-see-see），不要直接安装到磁盘根目录。",
                    SETUP_WIN_TITLE, MB_OK | MB_ICONWARNING);
        SetFocus(g_hEditDir);
        return;
    }
    SetWindowTextW(g_hEditDir, normDir);

    InstallTask *task = (InstallTask *)calloc(1, sizeof(InstallTask));
    if (task == NULL) return;

    wcscpy_s(task->targetDir, ARRAYSIZE(task->targetDir), normDir);
    task->createDesktop = (SendMessageW(g_hChkDesktop, BM_GETCHECK, 0, 0) == BST_CHECKED) ? 1 : 0;
    task->createStartMenu = (SendMessageW(g_hChkStartMenu, BM_GETCHECK, 0, 0) == BST_CHECKED) ? 1 : 0;
    task->launchAfter = (SendMessageW(g_hChkLaunch, BM_GETCHECK, 0, 0) == BST_CHECKED) ? 1 : 0;
    task->notifyHwnd = hwnd;

    g_installing = 1;
    g_activeTask = task;
    set_controls_enabled(0);
    SendMessageW(g_hProgress, PBM_SETPOS, 2, 0);
    SetWindowTextW(g_hStatus, L"正在准备安装环境…");

    HANDLE hThread = CreateThread(NULL, 0, installer_worker_thread, task, 0, NULL);
    if (hThread == NULL) {
        g_installing = 0;
        g_activeTask = NULL;
        free(task);
        set_controls_enabled(1);
        SetWindowTextW(g_hStatus, L"启动安装工作线程失败。");
        MessageBoxW(hwnd, L"无法创建后台安装线程。", SETUP_WIN_TITLE, MB_OK | MB_ICONERROR);
        return;
    }
    CloseHandle(hThread);
}

static LRESULT CALLBACK setup_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    switch (msg) {
    case WM_CREATE: {
        HINSTANCE inst = ((LPCREATESTRUCTW)lp)->hInstance;
        wchar_t defDir[LMSS_MAX_PATH_BUF];
        resolve_default_install_dir(defDir, ARRAYSIZE(defDir));

        g_hTitle = CreateWindowExW(0, L"STATIC",
                                   L"安装 让我看看 (let-me-see-see) v" APP_VERSION_STR,
                                   WS_CHILD | WS_VISIBLE, 0, 0, 0, 0, hwnd, NULL, inst, NULL);
        g_hSubtitle = CreateWindowExW(0, L"STATIC",
                                      L"选好安装位置，安装后即可在网页向导中按需勾选要接入的 AI 软件",
                                      WS_CHILD | WS_VISIBLE, 0, 0, 0, 0, hwnd, NULL, inst, NULL);

        g_hDirLabel = CreateWindowExW(0, L"STATIC", L"安装位置：",
                                      WS_CHILD | WS_VISIBLE, 0, 0, 0, 0, hwnd, NULL, inst, NULL);
        g_hEditDir = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", defDir,
                                     WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL,
                                     0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_EDIT_DIR, inst, NULL);
        g_hBtnBrowse = CreateWindowExW(0, L"BUTTON", L"浏览…",
                                       WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
                                       0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_BTN_BROWSE, inst, NULL);

        g_hChkDesktop = CreateWindowExW(0, L"BUTTON", L"创建桌面快捷方式",
                                        WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
                                        0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_CHK_DESKTOP, inst, NULL);
        g_hChkStartMenu = CreateWindowExW(0, L"BUTTON", L"创建开始菜单快捷方式",
                                          WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
                                          0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_CHK_STARTMENU, inst, NULL);
        g_hChkLaunch = CreateWindowExW(0, L"BUTTON", L"安装完成后立即启动「让我看看」",
                                       WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
                                       0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_CHK_LAUNCH, inst, NULL);

        SendMessageW(g_hChkDesktop, BM_SETCHECK, BST_CHECKED, 0);
        SendMessageW(g_hChkStartMenu, BM_SETCHECK, BST_CHECKED, 0);
        SendMessageW(g_hChkLaunch, BM_SETCHECK, BST_CHECKED, 0);

        g_hProgress = CreateWindowExW(0, PROGRESS_CLASSW, NULL,
                                      WS_CHILD | WS_VISIBLE | PBS_SMOOTH,
                                      0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_PROGRESS, inst, NULL);
        SendMessageW(g_hProgress, PBM_SETRANGE, 0, MAKELPARAM(0, 100));
        SendMessageW(g_hProgress, PBM_SETPOS, 0, 0);

        g_hStatus = CreateWindowExW(0, L"STATIC", L"准备就绪（无需管理员权限）",
                                    WS_CHILD | WS_VISIBLE, 0, 0, 0, 0,
                                    hwnd, (HMENU)(INT_PTR)IDC_LBL_STATUS, inst, NULL);

        g_hBtnInstall = CreateWindowExW(0, L"BUTTON", L"立即安装",
                                        WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_DEFPUSHBUTTON,
                                        0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_BTN_INSTALL, inst, NULL);
        g_hBtnCancel = CreateWindowExW(0, L"BUTTON", L"取消",
                                       WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
                                       0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_BTN_CANCEL, inst, NULL);

        rebuild_fonts_and_layout(hwnd, query_system_dpi(hwnd));
        SetFocus(g_hBtnInstall);
        return 0;
    }

    case WM_DPICHANGED: {
        UINT newDpi = HIWORD(wp);
        const RECT *suggested = (const RECT *)lp;
        if (suggested != NULL) {
            SetWindowPos(hwnd, NULL, suggested->left, suggested->top,
                         suggested->right - suggested->left,
                         suggested->bottom - suggested->top,
                         SWP_NOZORDER | SWP_NOACTIVATE);
        }
        rebuild_fonts_and_layout(hwnd, newDpi);
        return 0;
    }

    case WM_CTLCOLORSTATIC:
    case WM_CTLCOLORBTN: {
        HDC hdc = (HDC)wp;
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, GetSysColor(COLOR_WINDOWTEXT));
        return (LRESULT)g_hBgBrush;
    }

    case WM_PAINT: {
        PAINTSTRUCT ps;
        HDC hdc = BeginPaint(hwnd, &ps);
        if (g_hHeaderIcon != NULL) {
            UINT dpi = query_system_dpi(hwnd);
            int pad = scale_px(22, dpi);
            int iconPx = scale_px(48, dpi);
            DrawIconEx(hdc, pad, scale_px(22, dpi), g_hHeaderIcon, iconPx, iconPx, 0, NULL, DI_NORMAL);
        }
        EndPaint(hwnd, &ps);
        return 0;
    }

    case WM_COMMAND: {
        WORD id = LOWORD(wp);
        if (id == IDC_BTN_BROWSE && !g_installing) {
            pick_install_folder(hwnd);
        } else if (id == IDC_BTN_INSTALL || id == IDOK) {
            start_gui_install(hwnd);
        } else if ((id == IDC_BTN_CANCEL || id == IDCANCEL) && !g_installing) {
            g_guiExitCode = 0;
            DestroyWindow(hwnd);
        }
        return 0;
    }

    case WM_APP_PROGRESS: {
        int pct = (int)wp;
        int stage = (int)lp;
        SendMessageW(g_hProgress, PBM_SETPOS, (WPARAM)pct, 0);
        if (stage == STAGE_STOPPING) {
            SetWindowTextW(g_hStatus, L"正在停止运行中的旧版后台服务…");
        } else if (stage == STAGE_EXTRACT) {
            wchar_t st[64];
            swprintf_s(st, ARRAYSIZE(st), L"正在释放程序文件… (%d%%)", pct);
            SetWindowTextW(g_hStatus, st);
        } else if (stage == STAGE_FINALIZE) {
            SetWindowTextW(g_hStatus, L"正在创建快捷方式与登记卸载信息…");
        } else if (stage == STAGE_COMPLETE) {
            SetWindowTextW(g_hStatus, L"安装完成！");
        }
        return 0;
    }

    case WM_APP_DONE: {
        int ok = (int)wp;
        InstallTask *doneTask = g_activeTask;
        g_activeTask = NULL;
        g_installing = 0;

        if (ok && doneTask != NULL) {
            SendMessageW(g_hProgress, PBM_SETPOS, 100, 0);
            SetWindowTextW(g_hStatus, L"安装完成！");
            if (doneTask->launchAfter) {
                launch_installed_app(doneTask->targetDir, doneTask->upgradeRestart ? 1 : 0);
            } else {
                MessageBoxW(hwnd, L"「让我看看」已安装完成！", SETUP_WIN_TITLE,
                            MB_OK | MB_ICONINFORMATION);
            }
            free(doneTask);
            g_guiExitCode = 0;
            DestroyWindow(hwnd);
        } else {
            const wchar_t *reason = (doneTask != NULL && doneTask->errMsg[0] != L'\0')
                                        ? doneTask->errMsg
                                        : L"安装过程中发生未知错误。";
            SetWindowTextW(g_hStatus, L"安装未完成，请检查路径或关闭占用的程序后重试。");
            MessageBoxW(hwnd, reason, L"安装失败 - 让我看看", MB_OK | MB_ICONERROR);
            free(doneTask);
            set_controls_enabled(1);
        }
        return 0;
    }

    case WM_CLOSE:
        if (g_installing) return 0;
        DestroyWindow(hwnd);
        return 0;

    case WM_DESTROY:
        if (g_hHeaderIcon != NULL) {
            DestroyIcon(g_hHeaderIcon);
            g_hHeaderIcon = NULL;
        }
        if (g_hFontTitle != NULL) {
            DeleteObject(g_hFontTitle);
            g_hFontTitle = NULL;
        }
        if (g_hFontNormal != NULL) {
            DeleteObject(g_hFontNormal);
            g_hFontNormal = NULL;
        }
        PostQuitMessage(g_guiExitCode);
        return 0;

    default:
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

static int run_gui_installer(HINSTANCE instance)
{
    INITCOMMONCONTROLSEX icc;
    ZeroMemory(&icc, sizeof(icc));
    icc.dwSize = sizeof(icc);
    icc.dwICC = ICC_STANDARD_CLASSES | ICC_PROGRESS_CLASS;
    InitCommonControlsEx(&icc);

    HRESULT comHr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);

    g_hBgBrush = CreateSolidBrush(RGB(255, 255, 255));
    HICON hBig = (HICON)LoadImageW(instance, MAKEINTRESOURCEW(IDI_APP), IMAGE_ICON,
                                   GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON), LR_DEFAULTCOLOR);
    HICON hSmall = (HICON)LoadImageW(instance, MAKEINTRESOURCEW(IDI_APP), IMAGE_ICON,
                                     GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_DEFAULTCOLOR);

    WNDCLASSEXW wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = setup_wnd_proc;
    wc.hInstance = instance;
    wc.hIcon = hBig;
    wc.hIconSm = hSmall;
    wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
    wc.hbrBackground = g_hBgBrush;
    wc.lpszClassName = SETUP_WIN_CLASS;

    if (!RegisterClassExW(&wc)) {
        if (g_hBgBrush != NULL) DeleteObject(g_hBgBrush);
        if (SUCCEEDED(comHr)) CoUninitialize();
        return EXIT_INSTALL_ERROR;
    }

    UINT dpi = query_system_dpi(NULL);
    DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
    RECT rc;
    rc.left = 0;
    rc.top = 0;
    rc.right = scale_px(520, dpi);
    rc.bottom = scale_px(344, dpi);
    AdjustWindowRectEx(&rc, style, FALSE, 0);

    int outerW = rc.right - rc.left;
    int outerH = rc.bottom - rc.top;
    RECT workArea;
    if (!SystemParametersInfoW(SPI_GETWORKAREA, 0, &workArea, 0)) {
        workArea.left = 0;
        workArea.top = 0;
        workArea.right = GetSystemMetrics(SM_CXSCREEN);
        workArea.bottom = GetSystemMetrics(SM_CYSCREEN);
    }
    int posX = workArea.left + ((workArea.right - workArea.left) - outerW) / 2;
    int posY = workArea.top + ((workArea.bottom - workArea.top) - outerH) / 2;

    g_hwndMain = CreateWindowExW(0, SETUP_WIN_CLASS, SETUP_WIN_TITLE, style,
                                 posX, posY, outerW, outerH,
                                 NULL, NULL, instance, NULL);
    if (g_hwndMain == NULL) {
        if (g_hBgBrush != NULL) DeleteObject(g_hBgBrush);
        if (SUCCEEDED(comHr)) CoUninitialize();
        return EXIT_INSTALL_ERROR;
    }

    ShowWindow(g_hwndMain, SW_SHOWNORMAL);
    UpdateWindow(g_hwndMain);

    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        if (!IsDialogMessageW(g_hwndMain, &msg)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    if (g_hBgBrush != NULL) {
        DeleteObject(g_hBgBrush);
        g_hBgBrush = NULL;
    }
    if (SUCCEEDED(comHr)) CoUninitialize();
    return g_guiExitCode;
}

/* ---------------- 入口与参数解析 ---------------- */

int WINAPI wWinMain(_In_ HINSTANCE instance, _In_opt_ HINSTANCE prev, _In_ PWSTR cmdLine, _In_ int show)
{
    UNREFERENCED_PARAMETER(prev);
    UNREFERENCED_PARAMETER(cmdLine);
    UNREFERENCED_PARAMETER(show);

    enable_dpi_awareness();
    g_testMode = lmss_env_is_one(L"LMSS_INSTALLER_TEST");

    if (__argc <= 1) {
        return run_gui_installer(instance);
    }

    int optSilent = 0;
    int optNoShortcuts = 0;
    int optNoLaunch = 0;
    int optUpgradeRestart = 0;
    const wchar_t *optDir = NULL;

    for (int i = 1; i < __argc; i++) {
        const wchar_t *a = __wargv[i];
        if (wcscmp(a, L"--silent") == 0) {
            optSilent = 1;
        } else if (wcscmp(a, L"--no-shortcuts") == 0) {
            optNoShortcuts = 1;
        } else if (wcscmp(a, L"--no-launch") == 0) {
            optNoLaunch = 1;
        } else if (wcscmp(a, L"--upgrade-restart") == 0) {
            optUpgradeRestart = 1;
        } else if (wcscmp(a, L"--dir") == 0) {
            if (i + 1 >= __argc) {
                write_stderr_error(L"--dir 缺少目标目录参数");
                return EXIT_BAD_ARGS;
            }
            optDir = __wargv[++i];
        } else {
            wchar_t msg[256];
            swprintf_s(msg, ARRAYSIZE(msg), L"未知命令行参数：%ls", a);
            write_stderr_error(msg);
            return EXIT_BAD_ARGS;
        }
    }

    if (!optSilent && !optUpgradeRestart) {
        write_stderr_error(L"命令行模式请传入 --silent --dir <absTargetDir>");
        return EXIT_BAD_ARGS;
    }
    if (optDir == NULL || optDir[0] == L'\0') {
        write_stderr_error(L"静默安装必须通过 --dir <absTargetDir> 指定安装目录");
        return EXIT_BAD_ARGS;
    }

    InstallTask task;
    ZeroMemory(&task, sizeof(task));
    if (wcslen(optDir) >= ARRAYSIZE(task.targetDir)) {
        write_stderr_error(L"目标安装路径过长");
        return EXIT_BAD_ARGS;
    }
    wcscpy_s(task.targetDir, ARRAYSIZE(task.targetDir), optDir);
    task.createDesktop = optNoShortcuts ? 0 : 1;
    task.createStartMenu = optNoShortcuts ? 0 : 1;
    task.launchAfter = optNoLaunch ? 0 : 1;
    task.upgradeRestart = optUpgradeRestart;
    task.notifyHwnd = NULL;

    if (!perform_installation(&task)) {
        write_stderr_error(task.errMsg);
        /* 热升级失败时旧服务可能已被停掉：尽力拉回来，面板才能告诉用户升级没成功（已在运行则是空操作） */
        if (task.upgradeRestart && task.launchAfter) {
            launch_installed_app(task.targetDir, 1);
        }
        return EXIT_INSTALL_ERROR;
    }
    return 0;
}
