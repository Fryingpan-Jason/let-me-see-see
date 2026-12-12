/*
 * native/lmss-node.h：供安装器（lmss-setup.exe）与卸载器（uninstall.exe）共用的纯 Win32 辅助与 Node.js >= 22.15 探测内联头。
 *
 * 与 native/lmss.c 保持同一套探测优先级与 VS_FIXEDFILEINFO 版本校验（零子进程开销）：
 *   1) 环境变量 LMSS_NODE
 *   2) <installDir>\lmss.ini（[lmss] node=...）
 *   3) 环境变量 PATH（含 Scoop .shim 解包）
 *   4) 注册表 HKCU/HKLM\SOFTWARE\Node.js InstallPath（测试隔离模式下跳过）
 *   5) 常见版本管理器与标准安装路径（NVM_SYMLINK / VOLTA_HOME / SCOOP / USERPROFILE\scoop / ProgramFiles\nodejs）
 */

#ifndef LMSS_NODE_H
#define LMSS_NODE_H

#include <windows.h>
#include <winver.h>
#include <winreg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <wctype.h>

#pragma comment(lib, "version.lib")
#pragma comment(lib, "advapi32.lib")

#define LMSS_MIN_NODE_MAJOR 22
#define LMSS_MIN_NODE_MINOR 15
#define LMSS_MAX_PATH_BUF 4096

/* ---------------- 动态宽字符缓冲与 MSVC 参数转义 ---------------- */

typedef struct {
    wchar_t *buf;
    size_t len;
    size_t cap;
} LmssWBuf;

static __inline int lmss_wb_reserve(LmssWBuf *b, size_t extra)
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

static __inline void lmss_wb_push(LmssWBuf *b, wchar_t c)
{
    if (!lmss_wb_reserve(b, 1)) return;
    b->buf[b->len++] = c;
    b->buf[b->len] = L'\0';
}

static __inline void lmss_wb_append(LmssWBuf *b, const wchar_t *s)
{
    if (s == NULL || s[0] == L'\0') return;
    size_t n = wcslen(s);
    if (!lmss_wb_reserve(b, n)) return;
    memcpy(b->buf + b->len, s, n * sizeof(wchar_t));
    b->len += n;
    b->buf[b->len] = L'\0';
}

static __inline void lmss_wb_repeat(LmssWBuf *b, wchar_t c, size_t n)
{
    for (size_t i = 0; i < n; i++) lmss_wb_push(b, c);
}

static __inline void lmss_wb_append_quoted_arg(LmssWBuf *b, const wchar_t *arg)
{
    lmss_wb_push(b, L'"');
    size_t backslashes = 0;
    for (const wchar_t *p = arg; *p != L'\0'; p++) {
        if (*p == L'\\') {
            backslashes++;
            continue;
        }
        if (*p == L'"') {
            lmss_wb_repeat(b, L'\\', backslashes * 2 + 1);
        } else {
            lmss_wb_repeat(b, L'\\', backslashes);
        }
        lmss_wb_push(b, *p);
        backslashes = 0;
    }
    lmss_wb_repeat(b, L'\\', backslashes * 2);
    lmss_wb_push(b, L'"');
}

/* ---------------- 环境变量、长路径与路径拼接 ---------------- */

static __inline int lmss_env_is_one(const wchar_t *name)
{
    wchar_t buf[8];
    DWORD n = GetEnvironmentVariableW(name, buf, ARRAYSIZE(buf));
    return n == 1 && buf[0] == L'1';
}

static __inline wchar_t *lmss_alloc_env_var(const wchar_t *name)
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

static __inline int lmss_has_nonempty_env(const wchar_t *name)
{
    wchar_t *val = lmss_alloc_env_var(name);
    if (val == NULL) return 0;
    int nonEmpty = val[0] != L'\0';
    free(val);
    return nonEmpty;
}

/* 将超长绝对路径转为 \\?\ 扩展路径，确保深层目录与 node_modules 子树不受 MAX_PATH 限制。 */
static __inline const wchar_t *lmss_to_long_path(const wchar_t *absPath, wchar_t *outBuf, size_t outCap)
{
    if (absPath == NULL) return NULL;
    size_t len = wcslen(absPath);
    if (len < 240 || wcsncmp(absPath, L"\\\\?\\", 4) == 0) {
        return absPath;
    }
    if (len >= 3 && iswalpha(absPath[0]) && absPath[1] == L':' && absPath[2] == L'\\') {
        if (swprintf_s(outBuf, outCap, L"\\\\?\\%ls", absPath) > 0) return outBuf;
    } else if (len >= 2 && absPath[0] == L'\\' && absPath[1] == L'\\') {
        if (swprintf_s(outBuf, outCap, L"\\\\?\\UNC\\%ls", absPath + 2) > 0) return outBuf;
    }
    return absPath;
}

static __inline int lmss_file_exists(const wchar_t *path)
{
    if (path == NULL || path[0] == L'\0') return 0;
    wchar_t longBuf[LMSS_MAX_PATH_BUF];
    const wchar_t *lp = lmss_to_long_path(path, longBuf, ARRAYSIZE(longBuf));
    DWORD attrs = GetFileAttributesW(lp);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static __inline int lmss_dir_exists(const wchar_t *path)
{
    if (path == NULL || path[0] == L'\0') return 0;
    wchar_t longBuf[LMSS_MAX_PATH_BUF];
    const wchar_t *lp = lmss_to_long_path(path, longBuf, ARRAYSIZE(longBuf));
    DWORD attrs = GetFileAttributesW(lp);
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static __inline void lmss_strip_trailing_sep(wchar_t *path)
{
    size_t len = wcslen(path);
    while (len > 0 && (path[len - 1] == L'\\' || path[len - 1] == L'/')) {
        if (len == 3 && iswalpha(path[0]) && path[1] == L':') break;
        path[--len] = L'\0';
    }
}

static __inline int lmss_join_path(wchar_t *out, size_t outCap, const wchar_t *dir, const wchar_t *rel)
{
    if (dir == NULL || dir[0] == L'\0' || rel == NULL) return 0;
    size_t dlen = wcslen(dir);
    size_t rlen = wcslen(rel);
    int hasSep = (dir[dlen - 1] == L'\\' || dir[dlen - 1] == L'/');
    size_t need = dlen + (hasSep ? 0 : 1) + rlen + 1;
    if (need > outCap) return 0;
    int rc = swprintf_s(out, outCap, hasSep ? L"%ls%ls" : L"%ls\\%ls", dir, rel);
    return rc > 0;
}

static __inline void lmss_trim_token_into(const wchar_t *src, size_t srcLen, wchar_t *out, size_t outCap)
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

/* ---------------- Node.js >= 22.15 查找 ---------------- */

typedef struct {
    int found;
    wchar_t nodePath[LMSS_MAX_PATH_BUF];
    DWORD major;
    DWORD minor;
    DWORD patch;

    int hasLow;
    wchar_t lowPath[LMSS_MAX_PATH_BUF];
    DWORD lowMajor;
    DWORD lowMinor;
    DWORD lowPatch;
} LmssNodeSearch;

static __inline int lmss_resolve_scoop_shim(const wchar_t *exePath, wchar_t *outReal, size_t outCap)
{
    size_t len = wcslen(exePath);
    if (len < 5 || len + 2 >= LMSS_MAX_PATH_BUF || _wcsicmp(exePath + len - 4, L".exe") != 0) {
        return 0;
    }
    wchar_t shimPath[LMSS_MAX_PATH_BUF];
    memcpy(shimPath, exePath, (len - 4) * sizeof(wchar_t));
    wcscpy_s(shimPath + (len - 4), ARRAYSIZE(shimPath) - (len - 4), L".shim");

    if (!lmss_file_exists(shimPath)) return 0;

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
                wchar_t extracted[LMSS_MAX_PATH_BUF];
                lmss_trim_token_into(p, (size_t)(lineEnd - p), extracted, ARRAYSIZE(extracted));
                if (extracted[0] != L'\0') {
                    int isAbs = (wcslen(extracted) >= 3 && iswalpha(extracted[0]) && extracted[1] == L':' &&
                                 (extracted[2] == L'\\' || extracted[2] == L'/')) ||
                                (wcslen(extracted) >= 2 && extracted[0] == L'\\' && extracted[1] == L'\\');
                    if (isAbs) {
                        wcscpy_s(outReal, outCap, extracted);
                        return 1;
                    }
                    wchar_t shimDir[LMSS_MAX_PATH_BUF];
                    wcscpy_s(shimDir, ARRAYSIZE(shimDir), shimPath);
                    wchar_t *sep = NULL;
                    for (wchar_t *q = shimDir; *q != L'\0'; q++) {
                        if (*q == L'\\' || *q == L'/') sep = q;
                    }
                    if (sep != NULL) {
                        *sep = L'\0';
                        wchar_t combined[LMSS_MAX_PATH_BUF];
                        if (lmss_join_path(combined, ARRAYSIZE(combined), shimDir, extracted)) {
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

static __inline int lmss_inspect_node_candidate(const wchar_t *rawCandidate, LmssNodeSearch *ns)
{
    if (rawCandidate == NULL || rawCandidate[0] == L'\0') return 0;

    wchar_t clean[LMSS_MAX_PATH_BUF];
    lmss_trim_token_into(rawCandidate, wcslen(rawCandidate), clean, ARRAYSIZE(clean));
    if (clean[0] == L'\0') return 0;

    wchar_t unwrapped[LMSS_MAX_PATH_BUF];
    const wchar_t *target = lmss_resolve_scoop_shim(clean, unwrapped, ARRAYSIZE(unwrapped)) ? unwrapped : clean;
    if (!lmss_file_exists(target)) return 0;

    wchar_t fullPath[LMSS_MAX_PATH_BUF];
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

        if (major > LMSS_MIN_NODE_MAJOR || (major == LMSS_MIN_NODE_MAJOR && minor >= LMSS_MIN_NODE_MINOR)) {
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

static __inline int lmss_try_registry_node(HKEY hive, LmssNodeSearch *ns)
{
    HKEY hKey = NULL;
    if (RegOpenKeyExW(hive, L"SOFTWARE\\Node.js", 0, KEY_READ | KEY_WOW64_64KEY, &hKey) != ERROR_SUCCESS) {
        return 0;
    }

    wchar_t rawVal[LMSS_MAX_PATH_BUF];
    DWORD type = 0;
    DWORD cb = (DWORD)((ARRAYSIZE(rawVal) - 1) * sizeof(wchar_t));
    LSTATUS st = RegQueryValueExW(hKey, L"InstallPath", NULL, &type, (LPBYTE)rawVal, &cb);
    RegCloseKey(hKey);
    if (st != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ)) return 0;

    rawVal[cb / sizeof(wchar_t)] = L'\0';
    wchar_t installDir[LMSS_MAX_PATH_BUF];
    if (type == REG_EXPAND_SZ) {
        DWORD exp = ExpandEnvironmentStringsW(rawVal, installDir, ARRAYSIZE(installDir));
        if (exp == 0 || exp >= ARRAYSIZE(installDir)) return 0;
    } else {
        lmss_trim_token_into(rawVal, wcslen(rawVal), installDir, ARRAYSIZE(installDir));
    }
    if (installDir[0] == L'\0') return 0;
    lmss_strip_trailing_sep(installDir);

    wchar_t candidate[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(candidate, ARRAYSIZE(candidate), installDir, L"node.exe")) return 0;
    return lmss_inspect_node_candidate(candidate, ns);
}

static __inline int lmss_try_env_dir_node(const wchar_t *envName, const wchar_t *relExe, LmssNodeSearch *ns)
{
    wchar_t *base = lmss_alloc_env_var(envName);
    if (base == NULL) return 0;

    wchar_t cleanDir[LMSS_MAX_PATH_BUF];
    lmss_trim_token_into(base, wcslen(base), cleanDir, ARRAYSIZE(cleanDir));
    free(base);
    if (cleanDir[0] == L'\0') return 0;
    lmss_strip_trailing_sep(cleanDir);

    wchar_t candidate[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(candidate, ARRAYSIZE(candidate), cleanDir, relExe)) return 0;
    return lmss_inspect_node_candidate(candidate, ns);
}

static __inline void lmss_find_qualified_node(const wchar_t *installDir, int skipHostRegistry, LmssNodeSearch *ns)
{
    ZeroMemory(ns, sizeof(*ns));

    /* 1) 环境变量 LMSS_NODE */
    wchar_t *envNode = lmss_alloc_env_var(L"LMSS_NODE");
    if (envNode != NULL) {
        int ok = lmss_inspect_node_candidate(envNode, ns);
        free(envNode);
        if (ok) return;
    }

    /* 2) <installDir>\lmss.ini */
    if (installDir != NULL && installDir[0] != L'\0') {
        wchar_t iniPath[LMSS_MAX_PATH_BUF];
        if (lmss_join_path(iniPath, ARRAYSIZE(iniPath), installDir, L"lmss.ini") && lmss_file_exists(iniPath)) {
            wchar_t iniNode[LMSS_MAX_PATH_BUF];
            iniNode[0] = L'\0';
            DWORD got = GetPrivateProfileStringW(L"lmss", L"node", L"", iniNode, ARRAYSIZE(iniNode), iniPath);
            if (got > 0 && lmss_inspect_node_candidate(iniNode, ns)) return;
        }
    }

    /* 3) 环境变量 PATH（含 Scoop node.shim 解包） */
    wchar_t *pathEnv = lmss_alloc_env_var(L"PATH");
    if (pathEnv != NULL) {
        const wchar_t *p = pathEnv;
        while (*p != L'\0') {
            const wchar_t *semi = wcschr(p, L';');
            size_t segLen = semi != NULL ? (size_t)(semi - p) : wcslen(p);
            if (segLen > 0) {
                wchar_t dir[LMSS_MAX_PATH_BUF];
                lmss_trim_token_into(p, segLen, dir, ARRAYSIZE(dir));
                if (dir[0] != L'\0') {
                    lmss_strip_trailing_sep(dir);
                    wchar_t candidate[LMSS_MAX_PATH_BUF];
                    if (lmss_join_path(candidate, ARRAYSIZE(candidate), dir, L"node.exe") &&
                        lmss_inspect_node_candidate(candidate, ns)) {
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

    /* 4) 注册表 HKCU/HKLM\SOFTWARE\Node.js */
    if (!skipHostRegistry) {
        if (lmss_try_registry_node(HKEY_CURRENT_USER, ns)) return;
        if (lmss_try_registry_node(HKEY_LOCAL_MACHINE, ns)) return;
    }

    /* 5) 常见版本管理器与标准路径 */
    if (lmss_try_env_dir_node(L"NVM_SYMLINK", L"node.exe", ns)) return;
    if (lmss_try_env_dir_node(L"VOLTA_HOME", L"bin\\node.exe", ns)) return;
    if (lmss_try_env_dir_node(L"SCOOP", L"apps\\nodejs\\current\\node.exe", ns)) return;
    if (lmss_try_env_dir_node(L"USERPROFILE", L"scoop\\apps\\nodejs\\current\\node.exe", ns)) return;
    if (lmss_try_env_dir_node(L"ProgramFiles", L"nodejs\\node.exe", ns)) return;
}

#endif /* LMSS_NODE_H */
