/*
 * native/lmss-uninstall.c：「让我看看」（let-me-see-see）安全卸载程序（uninstall.exe，纯 Win32 C）。
 *
 * 模式：
 *   1) 无参图形卸载框（默认焦点在 [取消] 防误触，可选彻底清理 AI 软件受管接入配置与本地任务数据）
 *   2) 静默卸载：--silent [--purge-all] [--no-self-delete]
 *
 * 安全铁律：
 *   - 绝不暴力 rmdir /s /q！必须先校验 <installDir>\.lmss-installed-files.txt 存在，否则拒绝删除任何文件并退出 2；
 *   - 逐行经防目录穿越校验后按清单精确 DeleteFileW，子目录按深度从深到浅调 RemoveDirectoryW（非空目录天然保留）；
 *   - LMSS_INSTALLER_TEST=1 时绝不触碰宿主机真实注册表、真实桌面/开始菜单及宿主机默认数据目录。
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
#include <wctype.h>

#include "lmss-archive.h"

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "version.lib")
#pragma comment(lib, "uuid.lib")

#pragma comment(linker, "/manifestdependency:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\"")

#define IDI_APP 1

#define UNINSTALL_WIN_CLASS L"LmssUninstallWindow"
#define UNINSTALL_WIN_TITLE L"卸载 让我看看 (let-me-see-see)"
#define UNINSTALL_REG_KEY   L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\let-me-see-see"
#define RUN_REG_KEY         L"Software\\Microsoft\\Windows\\CurrentVersion\\Run"
#define RUN_REG_VALUE       L"let-me-see-see"
#define SHORTCUT_FILE_NAME  L"让我看看 (lmss).lnk"

#define EXIT_UNINSTALL_ERROR 1
#define EXIT_REFUSED_OR_ARGS 2

#define WM_APP_UNINSTALL_STATUS (WM_APP + 20)
#define WM_APP_UNINSTALL_DONE   (WM_APP + 21)

#define USTAGE_CLEANUP  1
#define USTAGE_FILES    2
#define USTAGE_COMPLETE 3

#define IDC_CHK_PURGE_ALL  301
#define IDC_LBL_STATUS     302
#define IDC_BTN_UNINSTALL  303
#define IDC_BTN_CANCEL     304

typedef struct {
    int purgeAll;
    int noSelfDelete;
    HWND notifyHwnd;

    int exitCode;
    wchar_t errMsg[1024];
} UninstallTask;

typedef struct {
    wchar_t **items;
    size_t count;
    size_t cap;
} RelDirList;

static int g_testMode = 0;
static HWND g_hwndMain = NULL;
static HWND g_hTitle = NULL;
static HWND g_hDesc = NULL;
static HWND g_hChkPurge = NULL;
static HWND g_hStatus = NULL;
static HWND g_hBtnUninstall = NULL;
static HWND g_hBtnCancel = NULL;

static HICON g_hHeaderIcon = NULL;
static HFONT g_hFontTitle = NULL;
static HFONT g_hFontNormal = NULL;
static HBRUSH g_hBgBrush = NULL;
static int g_working = 0;
static int g_guiExitCode = 0;
static UninstallTask *g_activeTask = NULL;

/* ---------------- DPI 与错误输出 ---------------- */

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
    const wchar_t *msg = (reason != NULL && reason[0] != L'\0') ? reason : L"未知卸载错误";
    LmssWBuf line = { NULL, 0, 0 };
    lmss_wb_append(&line, L"UNINSTALL_ERROR=");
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

/* ---------------- 路径定位与安全辅助 ---------------- */

static int contains_subpath_ci(const wchar_t *haystack, const wchar_t *needle)
{
    if (haystack == NULL || needle == NULL || needle[0] == L'\0') return 0;
    size_t hLen = wcslen(haystack);
    size_t nLen = wcslen(needle);
    if (nLen > hLen) return 0;
    for (size_t i = 0; i <= hLen - nLen; i++) {
        if (_wcsnicmp(haystack + i, needle, nLen) == 0) return 1;
    }
    return 0;
}

static int resolve_self_paths(wchar_t *outSelfExe, size_t selfCap,
                              wchar_t *outInstallDir, size_t dirCap)
{
    wchar_t rawExe[LMSS_MAX_PATH_BUF];
    DWORD n = GetModuleFileNameW(NULL, rawExe, ARRAYSIZE(rawExe));
    if (n == 0 || n >= ARRAYSIZE(rawExe)) return 0;

    DWORD fl = GetFullPathNameW(rawExe, (DWORD)selfCap, outSelfExe, NULL);
    if (fl == 0 || fl >= selfCap) return 0;

    wchar_t dirBuf[LMSS_MAX_PATH_BUF];
    wcscpy_s(dirBuf, ARRAYSIZE(dirBuf), outSelfExe);
    wchar_t *lastSep = NULL;
    for (wchar_t *p = dirBuf; *p != L'\0'; p++) {
        if (*p == L'\\' || *p == L'/') lastSep = p;
    }
    if (lastSep == NULL) return 0;
    *lastSep = L'\0';

    return lmss_normalize_target_dir(dirBuf, outInstallDir, dirCap);
}

static void delete_file_with_retry(const wchar_t *absFile)
{
    if (absFile == NULL || absFile[0] == L'\0') return;
    wchar_t longBuf[LMSS_MAX_PATH_BUF];
    const wchar_t *lp = lmss_to_long_path(absFile, longBuf, ARRAYSIZE(longBuf));

    DWORD attrs = GetFileAttributesW(lp);
    if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_DIRECTORY)) return;
    if (attrs & FILE_ATTRIBUTE_READONLY) {
        SetFileAttributesW(lp, attrs & ~FILE_ATTRIBUTE_READONLY);
    }

    for (int attempt = 0; attempt < 6; attempt++) {
        if (DeleteFileW(lp)) return;
        DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return;
        Sleep(100u);
    }
}

/* ---------------- 步骤 2：调用 CLI uninstall-cleanup ---------------- */

static void run_cli_uninstall_cleanup(const wchar_t *installDir, int purgeAll)
{
    wchar_t cliJs[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(cliJs, ARRAYSIZE(cliJs), installDir, L"dist\\cli\\index.js") ||
        !lmss_file_exists(cliJs)) {
        return;
    }

    /*
     * 测试隔离模式下必须显式设置隔离 LMSS_DATA_DIR 才允许调用 CLI 清理，
     * 防止未设 LMSS_DATA_DIR 的测试回落到宿主机真实 %LOCALAPPDATA%\let-me-see-see！
     */
    if (g_testMode && !lmss_has_nonempty_env(L"LMSS_DATA_DIR")) {
        return;
    }

    LmssNodeSearch ns;
    lmss_find_qualified_node(installDir, g_testMode, &ns);
    if (!ns.found) return;

    LmssWBuf cmd = { NULL, 0, 0 };
    lmss_wb_append_quoted_arg(&cmd, ns.nodePath);
    lmss_wb_push(&cmd, L' ');
    lmss_wb_append_quoted_arg(&cmd, cliJs);
    lmss_wb_append(&cmd, L" uninstall-cleanup");
    if (purgeAll) {
        lmss_wb_append(&cmd, L" --purge-integration --purge-data");
    }
    if (cmd.buf == NULL) return;

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));

    /* lpEnvironment = NULL：原样透传 LMSS_INSTALLER_TEST=1、LMSS_DATA_DIR 等隔离环境变量 */
    BOOL created = CreateProcessW(ns.nodePath, cmd.buf, NULL, NULL, FALSE, CREATE_NO_WINDOW,
                                  NULL, installDir, &si, &pi);
    free(cmd.buf);
    if (!created) return;

    if (WaitForSingleObject(pi.hProcess, 30000u) != WAIT_OBJECT_0) {
        TerminateProcess(pi.hProcess, 1u);
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
}

/* ---------------- 步骤 3：清理 <installDir>\ 下残留锁文件进程 ---------------- */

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
    return _wcsnicmp(checkPath, dirPrefix, prefixLen) == 0;
}

static void terminate_residual_processes_in_dir(const wchar_t *installDir)
{
    wchar_t prefix[LMSS_MAX_PATH_BUF];
    if (swprintf_s(prefix, ARRAYSIZE(prefix), L"%ls\\", installDir) <= 0) return;
    size_t prefixLen = wcslen(prefix);
    DWORD selfPid = GetCurrentProcessId();

    /* 第一遍探测是否存在残留进程；若存在先给 1s 优雅退出宽限期 */
    int hasResidual = 0;
    HANDLE snap1 = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap1 != INVALID_HANDLE_VALUE) {
        PROCESSENTRY32W pe;
        ZeroMemory(&pe, sizeof(pe));
        pe.dwSize = sizeof(pe);
        if (Process32FirstW(snap1, &pe)) {
            do {
                if (pe.th32ProcessID == 0 || pe.th32ProcessID == selfPid) continue;
                HANDLE hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
                if (hp != NULL) {
                    if (is_proc_strictly_inside_dir(hp, prefix, prefixLen)) {
                        hasResidual = 1;
                    }
                    CloseHandle(hp);
                    if (hasResidual) break;
                }
            } while (Process32NextW(snap1, &pe));
        }
        CloseHandle(snap1);
    }

    if (!hasResidual) return;
    Sleep(1000u);

    /* 第二遍兜底强杀仍驻留在 <installDir>\ 下的进程并等待句柄释放 */
    HANDLE snap2 = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap2 == INVALID_HANDLE_VALUE) return;

    PROCESSENTRY32W pe2;
    ZeroMemory(&pe2, sizeof(pe2));
    pe2.dwSize = sizeof(pe2);
    if (Process32FirstW(snap2, &pe2)) {
        do {
            if (pe2.th32ProcessID == 0 || pe2.th32ProcessID == selfPid) continue;
            HANDLE hp = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
                                    FALSE, pe2.th32ProcessID);
            if (hp != NULL) {
                if (is_proc_strictly_inside_dir(hp, prefix, prefixLen)) {
                    if (TerminateProcess(hp, 1u)) {
                        WaitForSingleObject(hp, 2000u);
                    }
                }
                CloseHandle(hp);
            }
        } while (Process32NextW(snap2, &pe2));
    }
    CloseHandle(snap2);
}

/* ---------------- 步骤 4 & 5：清理注册表与快捷方式 ---------------- */

static void cleanup_host_registry(const wchar_t *installDir)
{
    if (g_testMode) return;

    RegDeleteTreeW(HKEY_CURRENT_USER, UNINSTALL_REG_KEY);

    HKEY hRun = NULL;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, RUN_REG_KEY, 0, KEY_READ | KEY_SET_VALUE, &hRun) == ERROR_SUCCESS) {
        wchar_t val[LMSS_MAX_PATH_BUF];
        DWORD type = 0;
        DWORD cb = (DWORD)((ARRAYSIZE(val) - 1) * sizeof(wchar_t));
        LSTATUS st = RegQueryValueExW(hRun, RUN_REG_VALUE, NULL, &type, (LPBYTE)val, &cb);
        if (st == ERROR_SUCCESS && (type == REG_SZ || type == REG_EXPAND_SZ)) {
            val[cb / sizeof(wchar_t)] = L'\0';
            if (contains_subpath_ci(val, installDir)) {
                RegDeleteValueW(hRun, RUN_REG_VALUE);
            }
        }
        RegCloseKey(hRun);
    }
}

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

static void remove_shortcuts(void)
{
    HRESULT comHr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);

    for (int isDesk = 0; isDesk <= 1; isDesk++) {
        wchar_t dir[LMSS_MAX_PATH_BUF];
        if (resolve_shortcut_dir(isDesk, dir, ARRAYSIZE(dir))) {
            wchar_t lnkPath[LMSS_MAX_PATH_BUF];
            if (lmss_join_path(lnkPath, ARRAYSIZE(lnkPath), dir, SHORTCUT_FILE_NAME)) {
                delete_file_with_retry(lnkPath);
            }
        }
    }

    if (SUCCEEDED(comHr)) CoUninitialize();
}

/* ---------------- 步骤 6：按 .lmss-installed-files.txt 清单精确删除 ---------------- */

static void free_reldir_list(RelDirList *list)
{
    for (size_t i = 0; i < list->count; i++) {
        free(list->items[i]);
    }
    free(list->items);
    list->items = NULL;
    list->count = 0;
    list->cap = 0;
}

static void record_ancestor_reldirs(RelDirList *list, const wchar_t *normRelFile)
{
    wchar_t buf[LMSS_ARCHIVE_MAX_REL_CHARS + 4];
    wcscpy_s(buf, ARRAYSIZE(buf), normRelFile);

    for (;;) {
        wchar_t *lastSep = wcsrchr(buf, L'\\');
        if (lastSep == NULL) break;
        *lastSep = L'\0';
        if (buf[0] == L'\0') break;

        int exists = 0;
        for (size_t i = 0; i < list->count; i++) {
            if (_wcsicmp(list->items[i], buf) == 0) {
                exists = 1;
                break;
            }
        }
        if (!exists) {
            if (list->count + 1u > list->cap) {
                size_t newCap = list->cap == 0 ? 64u : list->cap * 2u;
                wchar_t **np = (wchar_t **)realloc(list->items, newCap * sizeof(wchar_t *));
                if (np == NULL) break;
                list->items = np;
                list->cap = newCap;
            }
            size_t slen = wcslen(buf) + 1u;
            wchar_t *copy = (wchar_t *)malloc(slen * sizeof(wchar_t));
            if (copy != NULL) {
                memcpy(copy, buf, slen * sizeof(wchar_t));
                list->items[list->count++] = copy;
            }
        }
    }
}

static int count_path_depth(const wchar_t *relDir)
{
    int depth = 1;
    for (const wchar_t *p = relDir; *p != L'\0'; p++) {
        if (*p == L'\\') depth++;
    }
    return depth;
}

static int cmp_reldir_deepest_first(const void *a, const void *b)
{
    const wchar_t *da = *(const wchar_t *const *)a;
    const wchar_t *db = *(const wchar_t *const *)b;
    int depthA = count_path_depth(da);
    int depthB = count_path_depth(db);
    if (depthA != depthB) return (depthB - depthA);
    size_t lenA = wcslen(da);
    size_t lenB = wcslen(db);
    if (lenA != lenB) return (lenB > lenA) ? 1 : -1;
    return _wcsicmp(da, db);
}

static int remove_files_by_manifest(const wchar_t *installDir, const wchar_t *selfExePath,
                                    const wchar_t *manifestPath,
                                    wchar_t *errBuf, size_t errCap)
{
    wchar_t longManifest[LMSS_MAX_PATH_BUF];
    const wchar_t *lpManifest = lmss_to_long_path(manifestPath, longManifest, ARRAYSIZE(longManifest));

    HANDLE hFile = CreateFileW(lpManifest, GENERIC_READ, FILE_SHARE_READ, NULL,
                               OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hFile == INVALID_HANDLE_VALUE) {
        swprintf_s(errBuf, errCap, L"无法读取安装清单文件（错误 %lu）", (unsigned long)GetLastError());
        return 0;
    }

    LARGE_INTEGER li;
    ZeroMemory(&li, sizeof(li));
    if (!GetFileSizeEx(hFile, &li) || li.QuadPart < 0 || li.QuadPart > (32LL * 1024LL * 1024LL)) {
        CloseHandle(hFile);
        wcscpy_s(errBuf, errCap, L"安装清单文件大小异常");
        return 0;
    }

    size_t byteSize = (size_t)li.QuadPart;
    char *buf = (char *)malloc(byteSize + 1u);
    if (buf == NULL) {
        CloseHandle(hFile);
        wcscpy_s(errBuf, errCap, L"读取安装清单内存不足");
        return 0;
    }

    DWORD got = 0;
    BOOL readOk = (byteSize == 0) ? TRUE : ReadFile(hFile, buf, (DWORD)byteSize, &got, NULL);
    CloseHandle(hFile);
    if (!readOk || (size_t)got != byteSize) {
        free(buf);
        wcscpy_s(errBuf, errCap, L"读取安装清单内容失败");
        return 0;
    }
    buf[byteSize] = '\0';

    size_t offset = 0;
    if (byteSize >= 3u &&
        (unsigned char)buf[0] == 0xEFu &&
        (unsigned char)buf[1] == 0xBBu &&
        (unsigned char)buf[2] == 0xBFu) {
        offset = 3u;
    }

    RelDirList dirList;
    ZeroMemory(&dirList, sizeof(dirList));

    size_t cur = offset;
    while (cur < byteSize) {
        size_t lineEnd = cur;
        while (lineEnd < byteSize && buf[lineEnd] != '\n' && buf[lineEnd] != '\r') {
            lineEnd++;
        }
        size_t lineLen = lineEnd - cur;
        if (lineLen > 0) {
            wchar_t normRelW[LMSS_ARCHIVE_MAX_REL_CHARS + 4];
            /* 每行同样严格过防目录穿越安全校验；跳过任何非法路径与 uninstall.exe 自身 */
            if (lmss_validate_rel_path_utf8(buf + cur, lineLen, normRelW, ARRAYSIZE(normRelW), NULL, 0)) {
                record_ancestor_reldirs(&dirList, normRelW);

                if (_wcsicmp(normRelW, L"uninstall.exe") != 0) {
                    wchar_t targetFile[LMSS_MAX_PATH_BUF];
                    if (lmss_join_path(targetFile, ARRAYSIZE(targetFile), installDir, normRelW) &&
                        _wcsicmp(targetFile, selfExePath) != 0) {
                        delete_file_with_retry(targetFile);
                    }
                }
            }
        }
        cur = lineEnd;
        while (cur < byteSize && (buf[cur] == '\r' || buf[cur] == '\n')) {
            cur++;
        }
    }

    free(buf);

    /* 删除运行时/安装期附加生成的根文件 */
    static const wchar_t *const kExtraFiles[] = {
        L"lmss.ini",
        LMSS_TEST_RECEIPT_NAME,
        LMSS_INSTALLED_FILES_NAME
    };
    for (size_t i = 0; i < ARRAYSIZE(kExtraFiles); i++) {
        wchar_t extraPath[LMSS_MAX_PATH_BUF];
        if (lmss_join_path(extraPath, ARRAYSIZE(extraPath), installDir, kExtraFiles[i])) {
            delete_file_with_retry(extraPath);
        }
    }

    /* 按目录深度从深到浅调用 RemoveDirectoryW（非空目录天然保留，绝不误删用户私人文件） */
    if (dirList.count > 1) {
        qsort(dirList.items, dirList.count, sizeof(wchar_t *), cmp_reldir_deepest_first);
    }
    for (size_t i = 0; i < dirList.count; i++) {
        wchar_t subAbs[LMSS_MAX_PATH_BUF];
        if (lmss_join_path(subAbs, ARRAYSIZE(subAbs), installDir, dirList.items[i])) {
            wchar_t longSub[LMSS_MAX_PATH_BUF];
            const wchar_t *lpSub = lmss_to_long_path(subAbs, longSub, ARRAYSIZE(longSub));
            RemoveDirectoryW(lpSub);
        }
    }

    free_reldir_list(&dirList);
    return 1;
}

/* ---------------- 步骤 7：延迟自删除 ---------------- */

static void schedule_self_delete(const wchar_t *selfExePath, const wchar_t *installDir)
{
    if (wcschr(selfExePath, L'"') != NULL || wcschr(installDir, L'"') != NULL) return;

    wchar_t sysDir[MAX_PATH];
    UINT sn = GetSystemDirectoryW(sysDir, ARRAYSIZE(sysDir));
    if (sn == 0 || sn >= ARRAYSIZE(sysDir)) {
        wcscpy_s(sysDir, ARRAYSIZE(sysDir), L"C:\\Windows\\System32");
    }

    /* 先将当前进程的工作目录切出 <installDir>，避免子进程继承目录句柄导致 rmdir 失败 */
    SetCurrentDirectoryW(sysDir);

    wchar_t cmdExe[MAX_PATH];
    if (!lmss_join_path(cmdExe, ARRAYSIZE(cmdExe), sysDir, L"cmd.exe")) return;

    LmssWBuf cmdLine = { NULL, 0, 0 };
    lmss_wb_append_quoted_arg(&cmdLine, cmdExe);
    lmss_wb_append(&cmdLine, L" /d /c ping 127.0.0.1 -n 2 >nul & del /f /q \"");
    lmss_wb_append(&cmdLine, selfExePath);
    lmss_wb_append(&cmdLine, L"\" & rmdir \"");
    lmss_wb_append(&cmdLine, installDir);
    lmss_wb_push(&cmdLine, L'"');
    if (cmdLine.buf == NULL) return;

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));

    BOOL ok = CreateProcessW(cmdExe, cmdLine.buf, NULL, NULL, FALSE,
                             CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP,
                             NULL, sysDir, &si, &pi);
    free(cmdLine.buf);
    if (ok) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }
}

/* ---------------- 卸载主流程 ---------------- */

static int perform_uninstallation(UninstallTask *task)
{
    task->exitCode = 0;
    task->errMsg[0] = L'\0';

    wchar_t selfExePath[LMSS_MAX_PATH_BUF];
    wchar_t installDir[LMSS_MAX_PATH_BUF];
    if (!resolve_self_paths(selfExePath, ARRAYSIZE(selfExePath), installDir, ARRAYSIZE(installDir))) {
        task->exitCode = EXIT_REFUSED_OR_ARGS;
        wcscpy_s(task->errMsg, ARRAYSIZE(task->errMsg), L"无法定位有效的卸载程序所在目录，已拒绝执行卸载。");
        return 0;
    }

    wchar_t manifestPath[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(manifestPath, ARRAYSIZE(manifestPath), installDir, LMSS_INSTALLED_FILES_NAME) ||
        !lmss_file_exists(manifestPath)) {
        task->exitCode = EXIT_REFUSED_OR_ARGS;
        wcscpy_s(task->errMsg, ARRAYSIZE(task->errMsg),
                 L"当前目录缺少安装清单（.lmss-installed-files.txt），为保护您的其他文件已拒绝卸载。");
        return 0;
    }

    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_UNINSTALL_STATUS, USTAGE_CLEANUP, 0);
    }

    /* 2) 调用 CLI 停止后台服务、清理开机自启项及可选移除受管接入与数据目录 */
    run_cli_uninstall_cleanup(installDir, task->purgeAll);

    /* 3) 兜底结束仍驻留在 <installDir>\ 下的进程以释放文件锁 */
    terminate_residual_processes_in_dir(installDir);

    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_UNINSTALL_STATUS, USTAGE_FILES, 0);
    }

    /* 4) 非测试隔离模式下清理宿主机注册表 Uninstall 与 Run 项 */
    cleanup_host_registry(installDir);

    /* 5) 删除桌面与开始菜单快捷方式 */
    remove_shortcuts();

    /* 6) 按清单精确删除文件并自深向浅移除空子目录 */
    if (!remove_files_by_manifest(installDir, selfExePath, manifestPath,
                                  task->errMsg, ARRAYSIZE(task->errMsg))) {
        task->exitCode = EXIT_UNINSTALL_ERROR;
        return 0;
    }

    /* 7) 启动后台延迟自删除；图形模式留到用户关掉“已卸载”提示后再做（提示框开着时本程序还占用着文件） */
    if (!task->noSelfDelete && task->notifyHwnd == NULL) {
        schedule_self_delete(selfExePath, installDir);
    }

    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_UNINSTALL_STATUS, USTAGE_COMPLETE, 0);
    }
    task->exitCode = 0;
    return 1;
}

static DWORD WINAPI uninstaller_worker_thread(LPVOID param)
{
    UninstallTask *task = (UninstallTask *)param;
    int ok = perform_uninstallation(task);
    if (task->notifyHwnd != NULL) {
        PostMessageW(task->notifyHwnd, WM_APP_UNINSTALL_DONE, (WPARAM)ok, 0);
    }
    return 0;
}

/* ---------------- 图形卸载对话框 ---------------- */

static void set_dialog_enabled(int enabled)
{
    BOOL en = enabled ? TRUE : FALSE;
    EnableWindow(g_hChkPurge, en);
    EnableWindow(g_hBtnUninstall, en);
    EnableWindow(g_hBtnCancel, en);
}

static void rebuild_uninstall_layout(HWND hwnd, UINT dpi)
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
    int winW = scale_px(490, dpi);
    int contentW = winW - pad * 2;
    int textLeft = pad + iconPx + scale_px(14, dpi);
    int textW = winW - pad - textLeft;

    MoveWindow(g_hTitle, textLeft, scale_px(20, dpi), textW, scale_px(26, dpi), TRUE);
    MoveWindow(g_hDesc, textLeft, scale_px(48, dpi), textW, scale_px(40, dpi), TRUE);

    MoveWindow(g_hChkPurge, pad, scale_px(108, dpi), contentW, scale_px(26, dpi), TRUE);
    MoveWindow(g_hStatus, pad, scale_px(148, dpi), contentW, scale_px(20, dpi), TRUE);

    int btnW = scale_px(96, dpi);
    int btnH = scale_px(32, dpi);
    int gap = scale_px(8, dpi);
    int btnY = scale_px(182, dpi);
    MoveWindow(g_hBtnCancel, pad + contentW - btnW, btnY, btnW, btnH, TRUE);
    MoveWindow(g_hBtnUninstall, pad + contentW - btnW * 2 - gap, btnY, btnW, btnH, TRUE);

    SendMessageW(g_hTitle, WM_SETFONT, (WPARAM)g_hFontTitle, TRUE);
    HWND normalCtrls[] = { g_hDesc, g_hChkPurge, g_hStatus, g_hBtnUninstall, g_hBtnCancel };
    for (size_t i = 0; i < ARRAYSIZE(normalCtrls); i++) {
        SendMessageW(normalCtrls[i], WM_SETFONT, (WPARAM)g_hFontNormal, TRUE);
    }

    InvalidateRect(hwnd, NULL, TRUE);
}

static void start_gui_uninstall(HWND hwnd, int noSelfDelete)
{
    if (g_working) return;

    UninstallTask *task = (UninstallTask *)calloc(1, sizeof(UninstallTask));
    if (task == NULL) return;

    task->purgeAll = (SendMessageW(g_hChkPurge, BM_GETCHECK, 0, 0) == BST_CHECKED) ? 1 : 0;
    task->noSelfDelete = noSelfDelete;
    task->notifyHwnd = hwnd;

    g_working = 1;
    g_activeTask = task;
    set_dialog_enabled(0);
    SetWindowTextW(g_hStatus, L"正在停止后台服务与清理配置…");

    HANDLE hThread = CreateThread(NULL, 0, uninstaller_worker_thread, task, 0, NULL);
    if (hThread == NULL) {
        g_working = 0;
        g_activeTask = NULL;
        free(task);
        set_dialog_enabled(1);
        MessageBoxW(hwnd, L"无法创建卸载工作线程。", UNINSTALL_WIN_TITLE, MB_OK | MB_ICONERROR);
        return;
    }
    CloseHandle(hThread);
}

static int g_optNoSelfDeleteGui = 0;

static LRESULT CALLBACK uninstall_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    switch (msg) {
    case WM_CREATE: {
        HINSTANCE inst = ((LPCREATESTRUCTW)lp)->hInstance;

        g_hTitle = CreateWindowExW(0, L"STATIC", L"卸载 让我看看 (let-me-see-see)",
                                   WS_CHILD | WS_VISIBLE, 0, 0, 0, 0, hwnd, NULL, inst, NULL);
        g_hDesc = CreateWindowExW(0, L"STATIC",
                                  L"将停止后台服务，并卸载「让我看看」程序文件与桌面/开始菜单快捷方式。",
                                  WS_CHILD | WS_VISIBLE, 0, 0, 0, 0, hwnd, NULL, inst, NULL);

        g_hChkPurge = CreateWindowExW(0, L"BUTTON",
                                      L"同时从已接入的 AI 软件中移除 lmss 配置，并删除本地历史任务数据",
                                      WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
                                      0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_CHK_PURGE_ALL, inst, NULL);
        SendMessageW(g_hChkPurge, BM_SETCHECK, BST_UNCHECKED, 0);

        g_hStatus = CreateWindowExW(0, L"STATIC", L"",
                                    WS_CHILD | WS_VISIBLE, 0, 0, 0, 0,
                                    hwnd, (HMENU)(INT_PTR)IDC_LBL_STATUS, inst, NULL);

        g_hBtnUninstall = CreateWindowExW(0, L"BUTTON", L"卸载",
                                          WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
                                          0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_BTN_UNINSTALL, inst, NULL);
        /* 默认焦点与默认按钮均设为 [取消] 防止误触 */
        g_hBtnCancel = CreateWindowExW(0, L"BUTTON", L"取消",
                                       WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_DEFPUSHBUTTON,
                                       0, 0, 0, 0, hwnd, (HMENU)(INT_PTR)IDC_BTN_CANCEL, inst, NULL);

        rebuild_uninstall_layout(hwnd, query_system_dpi(hwnd));
        SetFocus(g_hBtnCancel);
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
        rebuild_uninstall_layout(hwnd, newDpi);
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
        if (id == IDC_BTN_UNINSTALL && !g_working) {
            start_gui_uninstall(hwnd, g_optNoSelfDeleteGui);
        } else if ((id == IDC_BTN_CANCEL || id == IDCANCEL || id == IDOK) && !g_working) {
            /* IDOK 在焦点位于默认按钮 [取消] 时同样按取消关闭 */
            if (id == IDOK && GetFocus() == g_hBtnUninstall) {
                start_gui_uninstall(hwnd, g_optNoSelfDeleteGui);
            } else {
                g_guiExitCode = 0;
                DestroyWindow(hwnd);
            }
        }
        return 0;
    }

    case WM_APP_UNINSTALL_STATUS: {
        int st = (int)wp;
        if (st == USTAGE_CLEANUP) {
            SetWindowTextW(g_hStatus, L"正在停止后台服务与清理配置…");
        } else if (st == USTAGE_FILES) {
            SetWindowTextW(g_hStatus, L"正在移除程序文件与快捷方式…");
        } else if (st == USTAGE_COMPLETE) {
            SetWindowTextW(g_hStatus, L"卸载完成！");
        }
        return 0;
    }

    case WM_APP_UNINSTALL_DONE: {
        int ok = (int)wp;
        UninstallTask *doneTask = g_activeTask;
        g_activeTask = NULL;
        g_working = 0;

        if (ok && doneTask != NULL) {
            MessageBoxW(hwnd, L"「让我看看」已成功卸载。", UNINSTALL_WIN_TITLE,
                        MB_OK | MB_ICONINFORMATION);
            g_guiExitCode = 0;
            if (!doneTask->noSelfDelete) {
                wchar_t selfExe[LMSS_MAX_PATH_BUF];
                wchar_t installDir[LMSS_MAX_PATH_BUF];
                if (resolve_self_paths(selfExe, ARRAYSIZE(selfExe), installDir, ARRAYSIZE(installDir))) {
                    schedule_self_delete(selfExe, installDir);
                }
            }
            free(doneTask);
            DestroyWindow(hwnd);
        } else {
            const wchar_t *reason = (doneTask != NULL && doneTask->errMsg[0] != L'\0')
                                        ? doneTask->errMsg
                                        : L"卸载过程中发生错误。";
            int code = (doneTask != NULL && doneTask->exitCode != 0)
                           ? doneTask->exitCode
                           : EXIT_UNINSTALL_ERROR;
            MessageBoxW(hwnd, reason, UNINSTALL_WIN_TITLE, MB_OK | MB_ICONERROR);
            free(doneTask);
            if (code == EXIT_REFUSED_OR_ARGS) {
                g_guiExitCode = code;
                DestroyWindow(hwnd);
            } else {
                SetWindowTextW(g_hStatus, L"");
                set_dialog_enabled(1);
            }
        }
        return 0;
    }

    case WM_CLOSE:
        if (g_working) return 0;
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

static int run_gui_uninstaller(HINSTANCE instance)
{
    /* GUI 启动前同样先校验安装清单存在，避免在未知目录下弹出误导性卸载界面 */
    wchar_t selfExe[LMSS_MAX_PATH_BUF];
    wchar_t installDir[LMSS_MAX_PATH_BUF];
    wchar_t manifestPath[LMSS_MAX_PATH_BUF];
    if (!resolve_self_paths(selfExe, ARRAYSIZE(selfExe), installDir, ARRAYSIZE(installDir)) ||
        !lmss_join_path(manifestPath, ARRAYSIZE(manifestPath), installDir, LMSS_INSTALLED_FILES_NAME) ||
        !lmss_file_exists(manifestPath)) {
        MessageBoxW(NULL,
                    L"当前目录缺少安装清单（.lmss-installed-files.txt），为保护目录内其他文件已拒绝卸载。",
                    UNINSTALL_WIN_TITLE, MB_OK | MB_ICONERROR);
        return EXIT_REFUSED_OR_ARGS;
    }

    INITCOMMONCONTROLSEX icc;
    ZeroMemory(&icc, sizeof(icc));
    icc.dwSize = sizeof(icc);
    icc.dwICC = ICC_STANDARD_CLASSES;
    InitCommonControlsEx(&icc);

    g_hBgBrush = CreateSolidBrush(RGB(255, 255, 255));
    HICON hBig = (HICON)LoadImageW(instance, MAKEINTRESOURCEW(IDI_APP), IMAGE_ICON,
                                   GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON), LR_DEFAULTCOLOR);
    HICON hSmall = (HICON)LoadImageW(instance, MAKEINTRESOURCEW(IDI_APP), IMAGE_ICON,
                                     GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_DEFAULTCOLOR);

    WNDCLASSEXW wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = uninstall_wnd_proc;
    wc.hInstance = instance;
    wc.hIcon = hBig;
    wc.hIconSm = hSmall;
    wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
    wc.hbrBackground = g_hBgBrush;
    wc.lpszClassName = UNINSTALL_WIN_CLASS;

    if (!RegisterClassExW(&wc)) {
        if (g_hBgBrush != NULL) DeleteObject(g_hBgBrush);
        return EXIT_UNINSTALL_ERROR;
    }

    UINT dpi = query_system_dpi(NULL);
    DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
    RECT rc;
    rc.left = 0;
    rc.top = 0;
    rc.right = scale_px(490, dpi);
    rc.bottom = scale_px(232, dpi);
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

    g_hwndMain = CreateWindowExW(0, UNINSTALL_WIN_CLASS, UNINSTALL_WIN_TITLE, style,
                                 posX, posY, outerW, outerH,
                                 NULL, NULL, instance, NULL);
    if (g_hwndMain == NULL) {
        if (g_hBgBrush != NULL) DeleteObject(g_hBgBrush);
        return EXIT_UNINSTALL_ERROR;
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
        return run_gui_uninstaller(instance);
    }

    int optSilent = 0;
    int optPurgeAll = 0;
    int optNoSelfDelete = 0;

    for (int i = 1; i < __argc; i++) {
        const wchar_t *a = __wargv[i];
        if (wcscmp(a, L"--silent") == 0) {
            optSilent = 1;
        } else if (wcscmp(a, L"--purge-all") == 0) {
            optPurgeAll = 1;
        } else if (wcscmp(a, L"--no-self-delete") == 0) {
            optNoSelfDelete = 1;
        } else {
            wchar_t msg[256];
            swprintf_s(msg, ARRAYSIZE(msg), L"未知命令行参数：%ls", a);
            write_stderr_error(msg);
            return EXIT_REFUSED_OR_ARGS;
        }
    }

    if (!optSilent) {
        g_optNoSelfDeleteGui = optNoSelfDelete;
        return run_gui_uninstaller(instance);
    }

    UninstallTask task;
    ZeroMemory(&task, sizeof(task));
    task.purgeAll = optPurgeAll;
    task.noSelfDelete = optNoSelfDelete;
    task.notifyHwnd = NULL;

    if (!perform_uninstallation(&task)) {
        write_stderr_error(task.errMsg);
        return task.exitCode != 0 ? task.exitCode : EXIT_UNINSTALL_ERROR;
    }
    return 0;
}
