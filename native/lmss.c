/*
 * native/lmss.c：「让我看看」（let-me-see-see / lmss）Windows 无黑框原生启动器（纯 Win32 API，零第三方依赖）。
 * 编译：pwsh -NoProfile -File scripts\build-job-guard.ps1 -Only launcher
 * 输出：<repo>\lmss.exe（/SUBSYSTEM:WINDOWS，/MT 静态链接 CRT）
 *
 * 退出码：
 *   0  正常启动或已有启动器实例运行中或激活已有面板窗口
 *   1  缺少程序文件、启动后台超时或 CLI 返回错误
 *   2  命令行参数非法，或处于子代理环境（LMSS_CHILD=1 / AGENTHUB_CHILD=1 防递归）
 *   3  未找到合格 Node.js（需要 >= 22.15）
 */

#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <shellapi.h>
#include <winver.h>
#include <winreg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <wctype.h>
#include <io.h>
#include <fcntl.h>

#include "lmss-window.h"

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "version.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(linker, "/manifestdependency:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\"")

#define APP_TITLE L"让我看看"
#define MIN_NODE_MAJOR 22
#define MIN_NODE_MINOR 15
#define LAUNCH_TIMEOUT_MS 30000

#define EXIT_LAUNCH_ERROR 1
#define EXIT_BAD_ARGS 2
#define EXIT_NO_NODE 3
#define CLI_EXIT_FOCUS_WINDOW 10

#define MAX_PATH_BUF 4096
#define MAX_CAPTURE_BYTES (256 * 1024)

static int g_testMode = 0;

/* ---------------- 动态字符串缓冲 ---------------- */

typedef struct {
    wchar_t *buf;
    size_t len;
    size_t cap;
} WBuf;

static int wb_reserve(WBuf *b, size_t extra)
{
    if (b->len + extra + 1 <= b->cap) return 1;
    size_t newCap = b->cap == 0 ? 256 : b->cap;
    while (newCap < b->len + extra + 1) newCap *= 2;
    wchar_t *p = (wchar_t *)realloc(b->buf, newCap * sizeof(wchar_t));
    if (p == NULL) return 0;
    b->buf = p;
    b->cap = newCap;
    return 1;
}

static void wb_push(WBuf *b, wchar_t c)
{
    if (!wb_reserve(b, 1)) return;
    b->buf[b->len++] = c;
    b->buf[b->len] = L'\0';
}

static void wb_append(WBuf *b, const wchar_t *s)
{
    if (s == NULL || s[0] == L'\0') return;
    size_t n = wcslen(s);
    if (!wb_reserve(b, n)) return;
    memcpy(b->buf + b->len, s, n * sizeof(wchar_t));
    b->len += n;
    b->buf[b->len] = L'\0';
}

static void wb_repeat(WBuf *b, wchar_t c, size_t n)
{
    for (size_t i = 0; i < n; i++) wb_push(b, c);
}

/* 按 MSVC CommandLineToArgvW 规则强制加双引号转义路径参数。 */
static void append_always_quoted_arg(WBuf *b, const wchar_t *arg)
{
    wb_push(b, L'"');
    size_t backslashes = 0;
    for (const wchar_t *p = arg; *p != L'\0'; p++) {
        if (*p == L'\\') {
            backslashes++;
            continue;
        }
        if (*p == L'"') {
            wb_repeat(b, L'\\', backslashes * 2 + 1);
        } else {
            wb_repeat(b, L'\\', backslashes);
        }
        wb_push(b, *p);
        backslashes = 0;
    }
    wb_repeat(b, L'\\', backslashes * 2);
    wb_push(b, L'"');
}

typedef struct {
    char *buf;
    size_t len;
    size_t cap;
} ByteBuf;

static void bb_append(ByteBuf *b, const char *data, size_t n)
{
    if (n == 0 || b->len >= MAX_CAPTURE_BYTES) return;
    if (b->len + n > MAX_CAPTURE_BYTES) n = MAX_CAPTURE_BYTES - b->len;
    if (b->len + n + 1 > b->cap) {
        size_t newCap = b->cap == 0 ? 1024 : b->cap;
        while (newCap < b->len + n + 1) newCap *= 2;
        char *p = (char *)realloc(b->buf, newCap);
        if (p == NULL) return;
        b->buf = p;
        b->cap = newCap;
    }
    memcpy(b->buf + b->len, data, n);
    b->len += n;
    b->buf[b->len] = '\0';
}

/* ---------------- DPI、输出与弹窗（含测试模式） ---------------- */

static void enable_dpi_awareness(void)
{
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (user32 != NULL) {
        typedef BOOL (WINAPI *SetDpiCtxFn)(HANDLE);
        SetDpiCtxFn fn = (SetDpiCtxFn)GetProcAddress(user32, "SetProcessDpiAwarenessContext");
        if (fn != NULL && fn((HANDLE)(LONG_PTR)-4)) { /* DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 */
            return;
        }
    }
    SetProcessDPIAware();
}

static void write_stdout_w(const wchar_t *text)
{
    if (text == NULL || text[0] == L'\0') return;

    HANDLE hOut = GetStdHandle(STD_OUTPUT_HANDLE);
    if (hOut == NULL || hOut == INVALID_HANDLE_VALUE) {
        if (AttachConsole(ATTACH_PARENT_PROCESS)) {
            hOut = GetStdHandle(STD_OUTPUT_HANDLE);
        }
    }
    if (hOut == NULL || hOut == INVALID_HANDLE_VALUE) return;

    DWORD consoleMode = 0;
    if (GetFileType(hOut) == FILE_TYPE_CHAR && GetConsoleMode(hOut, &consoleMode)) {
        DWORD written = 0;
        WriteConsoleW(hOut, text, (DWORD)wcslen(text), &written, NULL);
        return;
    }

    int needed = WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL);
    if (needed <= 1) return;
    char *utf8 = (char *)malloc((size_t)needed);
    if (utf8 == NULL) return;
    int converted = WideCharToMultiByte(CP_UTF8, 0, text, -1, utf8, needed, NULL, NULL);
    if (converted > 1) {
        size_t byteLen = (size_t)(converted - 1);
        int fd = _fileno(stdout);
        if (fd >= 0) {
            _setmode(fd, _O_BINARY);
            fwrite(utf8, 1, byteLen, stdout);
            fflush(stdout);
        } else {
            DWORD written = 0;
            WriteFile(hOut, utf8, (DWORD)byteLen, &written, NULL);
        }
    }
    free(utf8);
}

static int show_dialog(const wchar_t *text, const wchar_t *title, UINT flags)
{
    if (g_testMode) {
        WBuf line = { NULL, 0, 0 };
        wb_append(&line, L"DIALOG=");
        wb_append(&line, title);
        wb_append(&line, L": ");
        wb_append(&line, text);
        wb_push(&line, L'\n');
        if (line.buf != NULL) {
            write_stdout_w(line.buf);
            free(line.buf);
        }
        return ((flags & 0x0Fu) == MB_YESNO) ? IDNO : IDOK;
    }
    return MessageBoxW(NULL, text, title, flags);
}

/* ---------------- 环境与路径辅助 ---------------- */

static int env_is_one(const wchar_t *name)
{
    wchar_t buf[8];
    DWORD n = GetEnvironmentVariableW(name, buf, ARRAYSIZE(buf));
    return n == 1 && buf[0] == L'1';
}

static wchar_t *alloc_env_var(const wchar_t *name)
{
    DWORD needed = GetEnvironmentVariableW(name, NULL, 0);
    if (needed == 0) return NULL;
    wchar_t *buf = (wchar_t *)malloc((size_t)needed * sizeof(wchar_t));
    if (buf == NULL) return NULL;
    DWORD got = GetEnvironmentVariableW(name, buf, needed);
    if (got == 0 || got >= needed) {
        free(buf);
        return NULL;
    }
    return buf;
}

static int file_exists(const wchar_t *path)
{
    if (path == NULL || path[0] == L'\0') return 0;
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static int dir_exists(const wchar_t *path)
{
    if (path == NULL || path[0] == L'\0') return 0;
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static void strip_trailing_sep(wchar_t *path)
{
    size_t len = wcslen(path);
    while (len > 0 && (path[len - 1] == L'\\' || path[len - 1] == L'/')) {
        if (len == 3 && iswalpha(path[0]) && path[1] == L':') break; /* 保留盘符根如 C:\ */
        path[--len] = L'\0';
    }
}

static int join_path(wchar_t *out, size_t outCap, const wchar_t *dir, const wchar_t *rel)
{
    if (dir == NULL || dir[0] == L'\0') return 0;
    size_t dlen = wcslen(dir);
    int hasSep = (dir[dlen - 1] == L'\\' || dir[dlen - 1] == L'/');
    int rc = swprintf_s(out, outCap, hasSep ? L"%ls%ls" : L"%ls\\%ls", dir, rel);
    return rc > 0;
}

static void trim_token_into(const wchar_t *src, size_t srcLen, wchar_t *out, size_t outCap)
{
    size_t start = 0;
    size_t end = srcLen;
    while (start < end && (src[start] == L' ' || src[start] == L'\t' || src[start] == L'\r' || src[start] == L'\n')) {
        start++;
    }
    while (end > start && (src[end - 1] == L' ' || src[end - 1] == L'\t' || src[end - 1] == L'\r' || src[end - 1] == L'\n')) {
        end--;
    }
    if (end - start >= 2 && src[start] == L'"' && src[end - 1] == L'"') {
        start++;
        end--;
    }
    size_t n = end - start;
    if (n == 0 || n >= outCap) {
        out[0] = L'\0';
        return;
    }
    memcpy(out, src + start, n * sizeof(wchar_t));
    out[n] = L'\0';
}

/* 两层自适应定位仓库根目录：先查 <exeDir>\dist\cli\index.js，再查 <exeDir>\..\dist\cli\index.js。 */
static int resolve_repo_layout(wchar_t *exeDir, size_t exeDirCap,
                               wchar_t *rootDir, size_t rootCap,
                               wchar_t *cliJs, size_t cliCap)
{
    wchar_t rawExe[MAX_PATH_BUF];
    DWORD n = GetModuleFileNameW(NULL, rawExe, ARRAYSIZE(rawExe));
    if (n == 0 || n >= ARRAYSIZE(rawExe)) return 0;

    wchar_t fullExe[MAX_PATH_BUF];
    DWORD fullLen = GetFullPathNameW(rawExe, ARRAYSIZE(fullExe), fullExe, NULL);
    const wchar_t *useExe = (fullLen > 0 && fullLen < ARRAYSIZE(fullExe)) ? fullExe : rawExe;

    const wchar_t *lastSep = NULL;
    for (const wchar_t *p = useExe; *p != L'\0'; p++) {
        if (*p == L'\\' || *p == L'/') lastSep = p;
    }
    if (lastSep == NULL) return 0;

    size_t dirLen = (size_t)(lastSep - useExe);
    if (dirLen == 2 && iswalpha(useExe[0]) && useExe[1] == L':') {
        dirLen = 3; /* 包含盘符后的反斜杠 */
    }
    if (dirLen == 0 || dirLen >= exeDirCap) return 0;
    memcpy(exeDir, useExe, dirLen * sizeof(wchar_t));
    exeDir[dirLen] = L'\0';
    strip_trailing_sep(exeDir);

    if (join_path(cliJs, cliCap, exeDir, L"dist\\cli\\index.js") && file_exists(cliJs)) {
        wcscpy_s(rootDir, rootCap, exeDir);
        return 1;
    }

    wchar_t parentRel[MAX_PATH_BUF];
    if (!join_path(parentRel, ARRAYSIZE(parentRel), exeDir, L"..")) return 0;
    DWORD pLen = GetFullPathNameW(parentRel, (DWORD)rootCap, rootDir, NULL);
    if (pLen == 0 || pLen >= rootCap) return 0;
    strip_trailing_sep(rootDir);

    if (join_path(cliJs, cliCap, rootDir, L"dist\\cli\\index.js") && file_exists(cliJs)) {
        return 1;
    }
    return 0;
}

/* ---------------- Node.js 探测与版本校验 ---------------- */

typedef struct {
    int found;
    wchar_t nodePath[MAX_PATH_BUF];
    DWORD major;
    DWORD minor;
    DWORD patch;

    int hasLow;
    wchar_t lowPath[MAX_PATH_BUF];
    DWORD lowMajor;
    DWORD lowMinor;
    DWORD lowPatch;
} NodeSearch;

/* Scoop shim 解包：若同目录存在 <stem>.shim，解析其中的 `path = ...` 行提取真实可执行文件路径。 */
static int resolve_scoop_shim(const wchar_t *exePath, wchar_t *outReal, size_t outCap)
{
    size_t len = wcslen(exePath);
    if (len < 5 || len + 2 >= MAX_PATH_BUF || _wcsicmp(exePath + len - 4, L".exe") != 0) {
        return 0;
    }
    wchar_t shimPath[MAX_PATH_BUF];
    memcpy(shimPath, exePath, (len - 4) * sizeof(wchar_t));
    wcscpy_s(shimPath + (len - 4), ARRAYSIZE(shimPath) - (len - 4), L".shim");

    if (!file_exists(shimPath)) return 0;

    HANDLE hFile = CreateFileW(shimPath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                               NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hFile == INVALID_HANDLE_VALUE) return 0;

    unsigned char raw[8192];
    DWORD bytesRead = 0;
    BOOL readOk = ReadFile(hFile, raw, (DWORD)(sizeof(raw) - 2), &bytesRead, NULL);
    CloseHandle(hFile);
    if (!readOk || bytesRead == 0) return 0;

    wchar_t text[8192];
    text[0] = L'\0';
    if (bytesRead >= 2 && raw[0] == 0xFF && raw[1] == 0xFE) {
        size_t wlen = (size_t)(bytesRead - 2) / sizeof(wchar_t);
        if (wlen >= ARRAYSIZE(text)) wlen = ARRAYSIZE(text) - 1;
        memcpy(text, raw + 2, wlen * sizeof(wchar_t));
        text[wlen] = L'\0';
    } else {
        DWORD offset = (bytesRead >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF) ? 3u : 0u;
        raw[bytesRead] = 0;
        int conv = MultiByteToWideChar(CP_UTF8, 0, (const char *)(raw + offset), -1, text, ARRAYSIZE(text));
        if (conv <= 0) {
            conv = MultiByteToWideChar(CP_ACP, 0, (const char *)(raw + offset), -1, text, ARRAYSIZE(text));
        }
        if (conv <= 0) return 0;
    }

    const wchar_t *cur = text;
    while (*cur != L'\0') {
        const wchar_t *lineEnd = cur;
        while (*lineEnd != L'\0' && *lineEnd != L'\r' && *lineEnd != L'\n') lineEnd++;

        const wchar_t *p = cur;
        while (p < lineEnd && (*p == L' ' || *p == L'\t')) p++;
        if ((size_t)(lineEnd - p) >= 5 && _wcsnicmp(p, L"path", 4) == 0) {
            p += 4;
            while (p < lineEnd && (*p == L' ' || *p == L'\t')) p++;
            if (p < lineEnd && *p == L'=') {
                p++;
                wchar_t extracted[MAX_PATH_BUF];
                trim_token_into(p, (size_t)(lineEnd - p), extracted, ARRAYSIZE(extracted));
                if (extracted[0] != L'\0') {
                    int isAbs = (wcslen(extracted) >= 3 && iswalpha(extracted[0]) && extracted[1] == L':' &&
                                 (extracted[2] == L'\\' || extracted[2] == L'/')) ||
                                (wcslen(extracted) >= 2 && extracted[0] == L'\\' && extracted[1] == L'\\');
                    if (isAbs) {
                        wcscpy_s(outReal, outCap, extracted);
                        return 1;
                    }
                    /* 便携式 Scoop 相对路径：相对于 shim 所在目录解析 */
                    wchar_t shimDir[MAX_PATH_BUF];
                    wcscpy_s(shimDir, ARRAYSIZE(shimDir), shimPath);
                    wchar_t *sep = NULL;
                    for (wchar_t *q = shimDir; *q != L'\0'; q++) {
                        if (*q == L'\\' || *q == L'/') sep = q;
                    }
                    if (sep != NULL) {
                        *sep = L'\0';
                        wchar_t combined[MAX_PATH_BUF];
                        if (join_path(combined, ARRAYSIZE(combined), shimDir, extracted)) {
                            DWORD fl = GetFullPathNameW(combined, (DWORD)outCap, outReal, NULL);
                            if (fl > 0 && fl < outCap) return 1;
                        }
                    }
                }
            }
        }

        cur = lineEnd;
        while (*cur == L'\r' || *cur == L'\n') cur++;
    }
    return 0;
}

static int inspect_node_candidate(const wchar_t *rawCandidate, NodeSearch *ns)
{
    if (rawCandidate == NULL || rawCandidate[0] == L'\0') return 0;

    wchar_t clean[MAX_PATH_BUF];
    trim_token_into(rawCandidate, wcslen(rawCandidate), clean, ARRAYSIZE(clean));
    if (clean[0] == L'\0') return 0;

    wchar_t unwrapped[MAX_PATH_BUF];
    const wchar_t *target = resolve_scoop_shim(clean, unwrapped, ARRAYSIZE(unwrapped)) ? unwrapped : clean;
    if (!file_exists(target)) return 0;

    wchar_t fullPath[MAX_PATH_BUF];
    DWORD fullLen = GetFullPathNameW(target, ARRAYSIZE(fullPath), fullPath, NULL);
    const wchar_t *finalPath = (fullLen > 0 && fullLen < ARRAYSIZE(fullPath)) ? fullPath : target;

    DWORD verHandle = 0;
    DWORD verSize = GetFileVersionInfoSizeW(finalPath, &verHandle);
    if (verSize == 0) return 0;

    void *verBuf = malloc(verSize);
    if (verBuf == NULL) return 0;

    int qualified = 0;
    VS_FIXEDFILEINFO *ffi = NULL;
    UINT ffiLen = 0;
    if (GetFileVersionInfoW(finalPath, 0, verSize, verBuf) &&
        VerQueryValueW(verBuf, L"\\", (LPVOID *)&ffi, &ffiLen) &&
        ffi != NULL && ffiLen >= sizeof(VS_FIXEDFILEINFO)) {
        DWORD major = HIWORD(ffi->dwFileVersionMS);
        DWORD minor = LOWORD(ffi->dwFileVersionMS);
        DWORD patch = HIWORD(ffi->dwFileVersionLS);

        if (major > MIN_NODE_MAJOR || (major == MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR)) {
            ns->found = 1;
            ns->major = major;
            ns->minor = minor;
            ns->patch = patch;
            wcscpy_s(ns->nodePath, ARRAYSIZE(ns->nodePath), finalPath);
            qualified = 1;
        } else if (major > 0) {
            int higher = !ns->hasLow ||
                         major > ns->lowMajor ||
                         (major == ns->lowMajor && minor > ns->lowMinor) ||
                         (major == ns->lowMajor && minor == ns->lowMinor && patch > ns->lowPatch);
            if (higher) {
                ns->hasLow = 1;
                ns->lowMajor = major;
                ns->lowMinor = minor;
                ns->lowPatch = patch;
                wcscpy_s(ns->lowPath, ARRAYSIZE(ns->lowPath), finalPath);
            }
        }
    }

    free(verBuf);
    return qualified;
}

static int try_registry_node(HKEY hive, NodeSearch *ns)
{
    HKEY hKey = NULL;
    if (RegOpenKeyExW(hive, L"SOFTWARE\\Node.js", 0, KEY_READ | KEY_WOW64_64KEY, &hKey) != ERROR_SUCCESS) {
        return 0;
    }

    wchar_t rawVal[MAX_PATH_BUF];
    DWORD type = 0;
    DWORD cb = (DWORD)((ARRAYSIZE(rawVal) - 1) * sizeof(wchar_t));
    LSTATUS st = RegQueryValueExW(hKey, L"InstallPath", NULL, &type, (LPBYTE)rawVal, &cb);
    RegCloseKey(hKey);
    if (st != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ)) return 0;

    rawVal[cb / sizeof(wchar_t)] = L'\0';
    wchar_t installDir[MAX_PATH_BUF];
    if (type == REG_EXPAND_SZ) {
        DWORD exp = ExpandEnvironmentStringsW(rawVal, installDir, ARRAYSIZE(installDir));
        if (exp == 0 || exp >= ARRAYSIZE(installDir)) return 0;
    } else {
        trim_token_into(rawVal, wcslen(rawVal), installDir, ARRAYSIZE(installDir));
    }
    if (installDir[0] == L'\0') return 0;
    strip_trailing_sep(installDir);

    wchar_t candidate[MAX_PATH_BUF];
    if (!join_path(candidate, ARRAYSIZE(candidate), installDir, L"node.exe")) return 0;
    return inspect_node_candidate(candidate, ns);
}

static int try_env_dir_node(const wchar_t *envName, const wchar_t *relExe, NodeSearch *ns)
{
    wchar_t *base = alloc_env_var(envName);
    if (base == NULL) return 0;

    wchar_t cleanDir[MAX_PATH_BUF];
    trim_token_into(base, wcslen(base), cleanDir, ARRAYSIZE(cleanDir));
    free(base);
    if (cleanDir[0] == L'\0') return 0;
    strip_trailing_sep(cleanDir);

    wchar_t candidate[MAX_PATH_BUF];
    if (!join_path(candidate, ARRAYSIZE(candidate), cleanDir, relExe)) return 0;
    return inspect_node_candidate(candidate, ns);
}

static void find_qualified_node(const wchar_t *exeDir, const wchar_t *rootDir, NodeSearch *ns)
{
    ZeroMemory(ns, sizeof(*ns));

    /* 1) 环境变量 LMSS_NODE */
    wchar_t *envNode = alloc_env_var(L"LMSS_NODE");
    if (envNode != NULL) {
        int ok = inspect_node_candidate(envNode, ns);
        free(envNode);
        if (ok) return;
    }

    /* 2) <exeDir>\lmss.ini（若不存在则查 <root>\lmss.ini） */
    wchar_t iniPath[MAX_PATH_BUF];
    int hasIni = join_path(iniPath, ARRAYSIZE(iniPath), exeDir, L"lmss.ini") && file_exists(iniPath);
    if (!hasIni) {
        hasIni = join_path(iniPath, ARRAYSIZE(iniPath), rootDir, L"lmss.ini") && file_exists(iniPath);
    }
    if (hasIni) {
        wchar_t iniNode[MAX_PATH_BUF];
        iniNode[0] = L'\0';
        DWORD got = GetPrivateProfileStringW(L"lmss", L"node", L"", iniNode, ARRAYSIZE(iniNode), iniPath);
        if (got > 0 && inspect_node_candidate(iniNode, ns)) return;
    }

    /* 3) 环境变量 PATH 按 ';' 切分逐项找 node.exe（含 Scoop node.shim 解包） */
    wchar_t *pathEnv = alloc_env_var(L"PATH");
    if (pathEnv != NULL) {
        const wchar_t *p = pathEnv;
        while (*p != L'\0') {
            const wchar_t *semi = wcschr(p, L';');
            size_t segLen = semi != NULL ? (size_t)(semi - p) : wcslen(p);
            if (segLen > 0) {
                wchar_t dir[MAX_PATH_BUF];
                trim_token_into(p, segLen, dir, ARRAYSIZE(dir));
                if (dir[0] != L'\0') {
                    strip_trailing_sep(dir);
                    wchar_t candidate[MAX_PATH_BUF];
                    if (join_path(candidate, ARRAYSIZE(candidate), dir, L"node.exe") &&
                        inspect_node_candidate(candidate, ns)) {
                        free(pathEnv);
                        return;
                    }
                }
            }
            if (semi == NULL) break;
            p = semi + 1;
        }
        free(pathEnv);
    }

    /* 4) 注册表 HKCU\SOFTWARE\Node.js -> HKLM\SOFTWARE\Node.js 的 InstallPath（测试隔离模式下跳过宿主机注册表） */
    if (!g_testMode) {
        if (try_registry_node(HKEY_CURRENT_USER, ns)) return;
        if (try_registry_node(HKEY_LOCAL_MACHINE, ns)) return;
    }

    /* 5) 常见版本管理器与标准安装路径 */
    if (try_env_dir_node(L"NVM_SYMLINK", L"node.exe", ns)) return;
    if (try_env_dir_node(L"VOLTA_HOME", L"bin\\node.exe", ns)) return;
    if (try_env_dir_node(L"SCOOP", L"apps\\nodejs\\current\\node.exe", ns)) return;
    if (try_env_dir_node(L"USERPROFILE", L"scoop\\apps\\nodejs\\current\\node.exe", ns)) return;
    if (try_env_dir_node(L"ProgramFiles", L"nodejs\\node.exe", ns)) return;
}

/* ---------------- 子进程拉起与输出解析 ---------------- */

static LPPROC_THREAD_ATTRIBUTE_LIST make_handle_whitelist(HANDLE *handles, DWORD count)
{
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    if (size == 0) return NULL;
    LPPROC_THREAD_ATTRIBUTE_LIST attr = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(GetProcessHeap(), 0, size);
    if (attr == NULL) return NULL;
    if (!InitializeProcThreadAttributeList(attr, 1, 0, &size)) {
        HeapFree(GetProcessHeap(), 0, attr);
        return NULL;
    }
    if (!UpdateProcThreadAttribute(attr, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   handles, count * sizeof(HANDLE), NULL, NULL)) {
        DeleteProcThreadAttributeList(attr);
        HeapFree(GetProcessHeap(), 0, attr);
        return NULL;
    }
    return attr;
}

static void free_handle_whitelist(LPPROC_THREAD_ATTRIBUTE_LIST attr)
{
    if (attr == NULL) return;
    DeleteProcThreadAttributeList(attr);
    HeapFree(GetProcessHeap(), 0, attr);
}

static void drain_pipe_available(HANDLE hRead, ByteBuf *out)
{
    for (;;) {
        DWORD avail = 0;
        if (!PeekNamedPipe(hRead, NULL, 0, NULL, &avail, NULL) || avail == 0) break;
        char chunk[4096];
        DWORD toRead = avail < (DWORD)sizeof(chunk) ? avail : (DWORD)sizeof(chunk);
        DWORD got = 0;
        if (!ReadFile(hRead, chunk, toRead, &got, NULL) || got == 0) break;
        bb_append(out, chunk, (size_t)got);
    }
}

static void parse_cli_failure_output(const ByteBuf *captured,
                                     wchar_t *outError, size_t errCap,
                                     wchar_t *outLogDir, size_t logCap)
{
    outError[0] = L'\0';
    outLogDir[0] = L'\0';
    if (captured->buf == NULL || captured->len == 0) return;

    int wlen = MultiByteToWideChar(CP_UTF8, 0, captured->buf, (int)captured->len, NULL, 0);
    if (wlen <= 0) return;
    wchar_t *wtext = (wchar_t *)malloc(((size_t)wlen + 1) * sizeof(wchar_t));
    if (wtext == NULL) return;
    int conv = MultiByteToWideChar(CP_UTF8, 0, captured->buf, (int)captured->len, wtext, wlen);
    if (conv <= 0) {
        free(wtext);
        return;
    }
    wtext[conv] = L'\0';

    const wchar_t *cur = wtext;
    while (*cur != L'\0') {
        const wchar_t *end = cur;
        while (*end != L'\0' && *end != L'\r' && *end != L'\n') end++;
        size_t len = (size_t)(end - cur);

        if (len > 11 && wcsncmp(cur, L"LMSS_ERROR=", 11) == 0 && outError[0] == L'\0') {
            size_t vlen = len - 11;
            if (vlen >= errCap) vlen = errCap - 1;
            memcpy(outError, cur + 11, vlen * sizeof(wchar_t));
            outError[vlen] = L'\0';
        } else if (len > 13 && wcsncmp(cur, L"LMSS_LOG_DIR=", 13) == 0 && outLogDir[0] == L'\0') {
            trim_token_into(cur + 13, len - 13, outLogDir, logCap);
        }

        cur = end;
        while (*cur == L'\r' || *cur == L'\n') cur++;
    }

    free(wtext);
}

static int run_cli_launch(const wchar_t *nodeExe,
                          const wchar_t *cliJs,
                          const wchar_t *rootDir,
                          int optBackground,
                          int optSetup,
                          HWND existingWnd)
{
    WBuf cmd = { NULL, 0, 0 };
    append_always_quoted_arg(&cmd, nodeExe);
    wb_push(&cmd, L' ');
    append_always_quoted_arg(&cmd, cliJs);
    wb_append(&cmd, L" launch");
    if (optBackground) wb_append(&cmd, L" --background");
    if (optSetup) wb_append(&cmd, L" --setup");
    if (existingWnd != NULL) wb_append(&cmd, L" --window-found");

    if (cmd.buf == NULL || cmd.len >= 32767) {
        free(cmd.buf);
        if (!optBackground) {
            show_dialog(L"启动「让我看看」失败：安装路径过长。", APP_TITLE, MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
        }
        return EXIT_LAUNCH_ERROR;
    }

    SECURITY_ATTRIBUTES sa;
    ZeroMemory(&sa, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE hRead = NULL;
    HANDLE hWrite = NULL;
    if (!CreatePipe(&hRead, &hWrite, &sa, 65536)) {
        free(cmd.buf);
        if (!optBackground) {
            show_dialog(L"启动「让我看看」失败：无法创建通信管道。", APP_TITLE, MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
        }
        return EXIT_LAUNCH_ERROR;
    }
    SetHandleInformation(hRead, HANDLE_FLAG_INHERIT, 0);

    HANDLE hNulIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                &sa, OPEN_EXISTING, 0, NULL);

    HANDLE inheritHandles[2];
    DWORD inheritCount = 0;
    inheritHandles[inheritCount++] = hWrite;
    if (hNulIn != INVALID_HANDLE_VALUE) {
        inheritHandles[inheritCount++] = hNulIn;
    }

    STARTUPINFOEXW si;
    ZeroMemory(&si, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = (hNulIn != INVALID_HANDLE_VALUE) ? hNulIn : NULL;
    si.StartupInfo.hStdOutput = hWrite;
    si.StartupInfo.hStdError = hWrite;
    si.lpAttributeList = make_handle_whitelist(inheritHandles, inheritCount);

    DWORD createFlags = CREATE_NO_WINDOW | (si.lpAttributeList != NULL ? EXTENDED_STARTUPINFO_PRESENT : 0);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    BOOL created = CreateProcessW(nodeExe, cmd.buf, NULL, NULL, TRUE, createFlags,
                                  NULL, dir_exists(rootDir) ? rootDir : NULL,
                                  &si.StartupInfo, &pi);

    free_handle_whitelist(si.lpAttributeList);
    free(cmd.buf);
    CloseHandle(hWrite);
    if (hNulIn != INVALID_HANDLE_VALUE) CloseHandle(hNulIn);

    if (!created) {
        DWORD err = GetLastError();
        CloseHandle(hRead);
        if (!optBackground) {
            wchar_t msg[256];
            swprintf_s(msg, ARRAYSIZE(msg), L"启动「让我看看」失败（Win32 错误 %lu）", (unsigned long)err);
            show_dialog(msg, APP_TITLE, MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
        }
        return EXIT_LAUNCH_ERROR;
    }

    ByteBuf captured = { NULL, 0, 0 };
    ULONGLONG deadline = GetTickCount64() + LAUNCH_TIMEOUT_MS;
    DWORD waitRes = WAIT_TIMEOUT;
    for (;;) {
        drain_pipe_available(hRead, &captured);
        ULONGLONG now = GetTickCount64();
        if (now >= deadline) {
            waitRes = WaitForSingleObject(pi.hProcess, 0);
            if (waitRes == WAIT_OBJECT_0) drain_pipe_available(hRead, &captured);
            break;
        }
        ULONGLONG rem = deadline - now;
        DWORD slice = rem > 100 ? 100u : (DWORD)rem;
        waitRes = WaitForSingleObject(pi.hProcess, slice);
        if (waitRes == WAIT_OBJECT_0) {
            drain_pipe_available(hRead, &captured);
            break;
        }
        if (waitRes != WAIT_TIMEOUT) break;
    }

    CloseHandle(hRead);

    if (waitRes != WAIT_OBJECT_0) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        free(captured.buf);
        if (!optBackground) {
            show_dialog(L"启动「让我看看」后台服务超时，请稍后再试。", APP_TITLE,
                        MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
        }
        return EXIT_LAUNCH_ERROR;
    }

    DWORD exitCode = 1;
    if (!GetExitCodeProcess(pi.hProcess, &exitCode)) exitCode = 1;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);

    if (exitCode == CLI_EXIT_FOCUS_WINDOW) {
        free(captured.buf);
        HWND wnd = existingWnd != NULL ? existingWnd : find_lmss_browser_window();
        focus_lmss_window(wnd);
        return 0;
    }
    if (exitCode == 0) {
        free(captured.buf);
        return 0;
    }

    if (optBackground) {
        free(captured.buf);
        return EXIT_LAUNCH_ERROR;
    }

    wchar_t errReason[1024];
    wchar_t logDir[MAX_PATH_BUF];
    parse_cli_failure_output(&captured, errReason, ARRAYSIZE(errReason), logDir, ARRAYSIZE(logDir));
    free(captured.buf);

    if (errReason[0] == L'\0') {
        swprintf_s(errReason, ARRAYSIZE(errReason), L"启动「让我看看」失败（代码 %lu）", (unsigned long)exitCode);
    }

    if (logDir[0] != L'\0' && dir_exists(logDir)) {
        wchar_t promptMsg[1280];
        swprintf_s(promptMsg, ARRAYSIZE(promptMsg), L"%ls\n\n是否打开日志文件夹查看详情？", errReason);
        if (show_dialog(promptMsg, APP_TITLE, MB_YESNO | MB_ICONERROR | MB_SETFOREGROUND) == IDYES) {
            ShellExecuteW(NULL, L"open", logDir, NULL, NULL, SW_SHOWNORMAL);
        }
    } else {
        show_dialog(errReason, APP_TITLE, MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
    }
    return EXIT_LAUNCH_ERROR;
}

/* ---------------- 入口 ---------------- */

int WINAPI wWinMain(_In_ HINSTANCE instance, _In_opt_ HINSTANCE prev, _In_ PWSTR cmdLine, _In_ int show)
{
    UNREFERENCED_PARAMETER(instance);
    UNREFERENCED_PARAMETER(prev);
    UNREFERENCED_PARAMETER(cmdLine);
    UNREFERENCED_PARAMETER(show);

    /* 防递归：被子代理误调用时直接静默退出 2 */
    if (env_is_one(L"LMSS_CHILD") || env_is_one(L"AGENTHUB_CHILD")) {
        return EXIT_BAD_ARGS;
    }

    enable_dpi_awareness();
    g_testMode = env_is_one(L"LMSS_LAUNCHER_TEST");

    int optBackground = 0;
    int optSetup = 0;
    int optDryRun = 0;
    for (int i = 1; i < __argc; i++) {
        const wchar_t *a = __wargv[i];
        if (wcscmp(a, L"--background") == 0) optBackground = 1;
        else if (wcscmp(a, L"--setup") == 0) optSetup = 1;
        else if (wcscmp(a, L"--dry-run") == 0) optDryRun = 1;
        else return EXIT_BAD_ARGS;
    }

    wchar_t exeDir[MAX_PATH_BUF];
    wchar_t rootDir[MAX_PATH_BUF];
    wchar_t cliJs[MAX_PATH_BUF];
    if (!resolve_repo_layout(exeDir, ARRAYSIZE(exeDir), rootDir, ARRAYSIZE(rootDir), cliJs, ARRAYSIZE(cliJs))) {
        if (!optBackground && !optDryRun) {
            show_dialog(L"找不到「让我看看」程序文件（dist\\cli\\index.js），请确认文件完整。",
                        APP_TITLE, MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
        }
        return EXIT_LAUNCH_ERROR;
    }

    NodeSearch ns;
    find_qualified_node(exeDir, rootDir, &ns);

    if (optDryRun) {
        int hasWin = find_lmss_browser_window() != NULL ? 1 : 0;
        WBuf out = { NULL, 0, 0 };
        wb_append(&out, L"ROOT=");
        wb_append(&out, rootDir);
        wb_append(&out, L"\nNODE=");
        if (ns.found) wb_append(&out, ns.nodePath);
        wb_append(&out, L"\nNODE_VERSION=");
        if (ns.found) {
            wchar_t ver[64];
            swprintf_s(ver, ARRAYSIZE(ver), L"%lu.%lu.%lu",
                       (unsigned long)ns.major, (unsigned long)ns.minor, (unsigned long)ns.patch);
            wb_append(&out, ver);
        }
        wb_append(&out, L"\nWINDOW=");
        wb_push(&out, hasWin ? L'1' : L'0');
        wb_push(&out, L'\n');
        if (out.buf != NULL) {
            write_stdout_w(out.buf);
            free(out.buf);
        }
        return ns.found ? 0 : EXIT_NO_NODE;
    }

    /* 单实例防连点互斥 */
    HANDLE mutex = CreateMutexW(NULL, TRUE, L"Local\\let-me-see-see.launcher");
    if (mutex != NULL && GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(mutex);
        return 0;
    }

    AllowSetForegroundWindow(ASFW_ANY);

    if (!ns.found) {
        if (!optBackground) {
            if (ns.hasLow) {
                wchar_t msg[MAX_PATH_BUF + 256];
                swprintf_s(msg, ARRAYSIZE(msg),
                           L"「让我看看」需要 Node.js 22.15 或更高版本（当前检测到 v%lu.%lu.%lu：%ls）。\n\n是否打开 Node.js 官网下载更新？",
                           (unsigned long)ns.lowMajor, (unsigned long)ns.lowMinor, (unsigned long)ns.lowPatch, ns.lowPath);
                if (show_dialog(msg, APP_TITLE, MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND) == IDYES) {
                    ShellExecuteW(NULL, L"open", L"https://nodejs.org/", NULL, NULL, SW_SHOWNORMAL);
                }
            } else {
                const wchar_t *msg =
                    L"未检测到 Node.js（需要 22.15 或更高版本）。\n\n"
                    L"请先从 nodejs.org 安装 Node.js 后再双击打开「让我看看」。是否现在打开官网？";
                if (show_dialog(msg, APP_TITLE, MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND) == IDYES) {
                    ShellExecuteW(NULL, L"open", L"https://nodejs.org/", NULL, NULL, SW_SHOWNORMAL);
                }
            }
        }
        if (mutex != NULL) {
            ReleaseMutex(mutex);
            CloseHandle(mutex);
        }
        return EXIT_NO_NODE;
    }

    HWND existingWnd = optBackground ? NULL : find_lmss_browser_window();
    int rc = run_cli_launch(ns.nodePath, cliJs, rootDir, optBackground, optSetup, existingWnd);

    if (mutex != NULL) {
        ReleaseMutex(mutex);
        CloseHandle(mutex);
    }
    return rc;
}
