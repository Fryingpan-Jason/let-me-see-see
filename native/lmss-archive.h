/*
 * native/lmss-archive.h：单文件安装器（方案 B）的 LMSSAR01 + Windows 原生 LZMS（Cabinet.dll）归档格式、
 * 防目录穿越路径安全校验、目录递归创建、解压释放及 .lmss-installed-files.txt 精确安装清单写出。
 *
 * 未压缩归档字节流格式 LMSSAR01：
 *   - 8 字节魔数 "LMSSAR01"
 *   - uint32_t entryCount（小端）
 *   - 每条记录：
 *       uint32_t relPathLen（小端）
 *       relPathLen 字节 UTF-8 相对路径（统一以 '\' 分隔，如 "lmss.exe"、"bin\job-guard.exe"）
 *       uint64_t fileSize（小端）
 *       fileSize 字节文件原始内容
 */

#ifndef LMSS_ARCHIVE_H
#define LMSS_ARCHIVE_H

#include <windows.h>
#include <compressapi.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <wctype.h>

#include "lmss-node.h"

#pragma comment(lib, "Cabinet.lib")

#define LMSS_ARCHIVE_MAGIC "LMSSAR01"
#define LMSS_ARCHIVE_MAGIC_LEN 8u
#define LMSS_ARCHIVE_MAX_REL_CHARS 240u
#define LMSS_ARCHIVE_MAX_UNCOMPRESSED_BYTES (512ULL * 1024ULL * 1024ULL)

#define LMSS_INSTALLED_FILES_NAME L".lmss-installed-files.txt"
#define LMSS_INSTALLED_FILES_UTF8 ".lmss-installed-files.txt"
#define LMSS_TEST_RECEIPT_NAME L".lmss-test-receipt.txt"

typedef void (*LmssArchiveProgressFn)(uint32_t currentEntry, uint32_t totalEntries, void *userData);

/* ---------------- 小端整数编解码（避免非对齐访问） ---------------- */

static __inline void lmss_write_u32_le(unsigned char *dst, uint32_t v)
{
    dst[0] = (unsigned char)(v & 0xFFu);
    dst[1] = (unsigned char)((v >> 8) & 0xFFu);
    dst[2] = (unsigned char)((v >> 16) & 0xFFu);
    dst[3] = (unsigned char)((v >> 24) & 0xFFu);
}

static __inline void lmss_write_u64_le(unsigned char *dst, uint64_t v)
{
    dst[0] = (unsigned char)(v & 0xFFu);
    dst[1] = (unsigned char)((v >> 8) & 0xFFu);
    dst[2] = (unsigned char)((v >> 16) & 0xFFu);
    dst[3] = (unsigned char)((v >> 24) & 0xFFu);
    dst[4] = (unsigned char)((v >> 32) & 0xFFu);
    dst[5] = (unsigned char)((v >> 40) & 0xFFu);
    dst[6] = (unsigned char)((v >> 48) & 0xFFu);
    dst[7] = (unsigned char)((v >> 56) & 0xFFu);
}

static __inline uint32_t lmss_read_u32_le(const unsigned char *src)
{
    return (uint32_t)src[0] |
           ((uint32_t)src[1] << 8) |
           ((uint32_t)src[2] << 16) |
           ((uint32_t)src[3] << 24);
}

static __inline uint64_t lmss_read_u64_le(const unsigned char *src)
{
    return (uint64_t)src[0] |
           ((uint64_t)src[1] << 8) |
           ((uint64_t)src[2] << 16) |
           ((uint64_t)src[3] << 24) |
           ((uint64_t)src[4] << 32) |
           ((uint64_t)src[5] << 40) |
           ((uint64_t)src[6] << 48) |
           ((uint64_t)src[7] << 56);
}

/* ---------------- 防目录穿越相对路径严格校验 ---------------- */

/*
 * 校验相对路径：
 * - 禁止为空、禁止超过 240 字符
 * - 禁止以 '\' 或 '/' 开头或结尾
 * - 禁止含 ':'、'*'、'?'、'"'、'<'、'>'、'|'、NUL 及任何控制字符 (< 0x20)
 * - 禁止空路径段（"\\"）、"." 段、".." 段，以及末尾带空格或句点的路径段
 * 通过时将分隔符统一归一化为 '\' 写入 normOut。
 */
static __inline int lmss_validate_rel_path_w(const wchar_t *rawRel, size_t rawLen,
                                             wchar_t *normOut, size_t normCap)
{
    if (rawRel == NULL || normOut == NULL) return 0;
    if (rawLen == 0 || rawLen > LMSS_ARCHIVE_MAX_REL_CHARS || rawLen >= normCap) return 0;
    if (rawRel[0] == L'\\' || rawRel[0] == L'/') return 0;
    if (rawRel[rawLen - 1] == L'\\' || rawRel[rawLen - 1] == L'/') return 0;

    for (size_t i = 0; i < rawLen; i++) {
        wchar_t c = rawRel[i];
        if (c < 0x20) return 0;
        if (c == L':' || c == L'*' || c == L'?' || c == L'"' ||
            c == L'<' || c == L'>' || c == L'|') {
            return 0;
        }
        normOut[i] = (c == L'/') ? L'\\' : c;
    }
    normOut[rawLen] = L'\0';

    size_t segStart = 0;
    for (size_t i = 0; i <= rawLen; i++) {
        if (i == rawLen || normOut[i] == L'\\') {
            size_t segLen = i - segStart;
            if (segLen == 0) return 0;
            const wchar_t *seg = normOut + segStart;
            if (segLen == 1 && seg[0] == L'.') return 0;
            if (segLen == 2 && seg[0] == L'.' && seg[1] == L'.') return 0;
            if (seg[segLen - 1] == L' ' || seg[segLen - 1] == L'.') return 0;
            segStart = i + 1;
        }
    }
    return 1;
}

static __inline int lmss_validate_rel_path_utf8(const char *utf8, size_t byteLen,
                                                wchar_t *normWideOut, size_t wideCap,
                                                char *normUtf8Out, size_t utf8Cap)
{
    if (utf8 == NULL || byteLen == 0 || byteLen > LMSS_ARCHIVE_MAX_REL_CHARS * 4u) return 0;
    if (memchr(utf8, '\0', byteLen) != NULL) return 0;

    wchar_t tempW[LMSS_ARCHIVE_MAX_REL_CHARS + 16];
    int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, (int)byteLen,
                                   tempW, (int)(ARRAYSIZE(tempW) - 1));
    if (wlen <= 0 || (size_t)wlen > LMSS_ARCHIVE_MAX_REL_CHARS) return 0;
    tempW[wlen] = L'\0';

    if (!lmss_validate_rel_path_w(tempW, (size_t)wlen, normWideOut, wideCap)) {
        return 0;
    }

    if (normUtf8Out != NULL && utf8Cap > 0) {
        int ulen = WideCharToMultiByte(CP_UTF8, 0, normWideOut, -1, normUtf8Out, (int)utf8Cap, NULL, NULL);
        if (ulen <= 1) return 0;
    }
    return 1;
}

/* ---------------- 绝对路径校验、递归建目录与原子/全量写文件 ---------------- */

/* 校验并规范化绝对目标安装目录（拒绝空路径、相对路径和裸盘符根目录如 C:\）。 */
static __inline int lmss_normalize_target_dir(const wchar_t *rawDir, wchar_t *outDir, size_t outCap)
{
    if (rawDir == NULL || outDir == NULL || outCap < 16) return 0;
    wchar_t trimmed[LMSS_MAX_PATH_BUF];
    lmss_trim_token_into(rawDir, wcslen(rawDir), trimmed, ARRAYSIZE(trimmed));
    if (trimmed[0] == L'\0') return 0;

    size_t tlen = wcslen(trimmed);
    int isDriveAbs = (tlen >= 3 && iswalpha(trimmed[0]) && trimmed[1] == L':' &&
                      (trimmed[2] == L'\\' || trimmed[2] == L'/'));
    int isUncAbs = (tlen >= 5 && (trimmed[0] == L'\\' || trimmed[0] == L'/') &&
                    (trimmed[1] == L'\\' || trimmed[1] == L'/'));
    if (!isDriveAbs && !isUncAbs) return 0;

    for (size_t i = 0; i < tlen; i++) {
        wchar_t c = trimmed[i];
        if (c < 0x20 || c == L'*' || c == L'?' || c == L'"' || c == L'<' || c == L'>' || c == L'|') {
            return 0;
        }
        if (c == L':' && !(isDriveAbs && i == 1)) return 0;
    }

    DWORD fullLen = GetFullPathNameW(trimmed, (DWORD)outCap, outDir, NULL);
    if (fullLen == 0 || fullLen >= outCap) return 0;
    lmss_strip_trailing_sep(outDir);

    size_t flen = wcslen(outDir);
    /* 拒绝裸盘符根目录（如 C:\） */
    if (flen <= 3 && iswalpha(outDir[0]) && outDir[1] == L':') return 0;
    /* 若是 UNC 路径 \\server\share，必须至少包含一层子目录 \\server\share\sub */
    if (flen >= 2 && outDir[0] == L'\\' && outDir[1] == L'\\') {
        int slashCount = 0;
        for (size_t i = 2; i < flen; i++) {
            if (outDir[i] == L'\\') slashCount++;
        }
        if (slashCount < 2) return 0;
    }
    return 1;
}

static __inline int lmss_create_dir_single(const wchar_t *absDir)
{
    if (lmss_dir_exists(absDir)) return 1;
    wchar_t longBuf[LMSS_MAX_PATH_BUF];
    const wchar_t *lp = lmss_to_long_path(absDir, longBuf, ARRAYSIZE(longBuf));
    if (CreateDirectoryW(lp, NULL)) return 1;
    DWORD err = GetLastError();
    if (err == ERROR_ALREADY_EXISTS && lmss_dir_exists(absDir)) return 1;
    return 0;
}

static __inline int lmss_mkdir_p(const wchar_t *absDir)
{
    if (absDir == NULL || absDir[0] == L'\0') return 0;
    if (lmss_dir_exists(absDir)) return 1;

    wchar_t work[LMSS_MAX_PATH_BUF];
    if (wcslen(absDir) >= ARRAYSIZE(work)) return 0;
    wcscpy_s(work, ARRAYSIZE(work), absDir);
    for (wchar_t *p = work; *p != L'\0'; p++) {
        if (*p == L'/') *p = L'\\';
    }
    lmss_strip_trailing_sep(work);

    size_t startIdx = 0;
    if (wcslen(work) >= 3 && iswalpha(work[0]) && work[1] == L':' && work[2] == L'\\') {
        startIdx = 3;
    } else if (wcslen(work) >= 2 && work[0] == L'\\' && work[1] == L'\\') {
        /* 跳过 \\server\share\ */
        int slashes = 0;
        size_t i = 2;
        while (work[i] != L'\0') {
            if (work[i] == L'\\') {
                slashes++;
                if (slashes == 2) {
                    startIdx = i + 1;
                    break;
                }
            }
            i++;
        }
        if (startIdx == 0) return 0;
    } else {
        return 0;
    }

    for (size_t i = startIdx; work[i] != L'\0'; i++) {
        if (work[i] == L'\\') {
            work[i] = L'\0';
            if (!lmss_create_dir_single(work)) return 0;
            work[i] = L'\\';
        }
    }
    return lmss_create_dir_single(work);
}

static __inline int lmss_ensure_parent_dir(const wchar_t *absFilePath)
{
    wchar_t parent[LMSS_MAX_PATH_BUF];
    if (wcslen(absFilePath) >= ARRAYSIZE(parent)) return 0;
    wcscpy_s(parent, ARRAYSIZE(parent), absFilePath);

    wchar_t *lastSep = NULL;
    for (wchar_t *p = parent; *p != L'\0'; p++) {
        if (*p == L'\\' || *p == L'/') lastSep = p;
    }
    if (lastSep == NULL) return 0;
    if ((size_t)(lastSep - parent) == 2 && iswalpha(parent[0]) && parent[1] == L':') {
        return 1;
    }
    *lastSep = L'\0';
    return lmss_mkdir_p(parent);
}

static __inline int lmss_write_all_bytes(const wchar_t *absFilePath,
                                         const void *data, uint64_t size,
                                         wchar_t *errBuf, size_t errCap)
{
    wchar_t longBuf[LMSS_MAX_PATH_BUF];
    const wchar_t *lp = lmss_to_long_path(absFilePath, longBuf, ARRAYSIZE(longBuf));

    DWORD attrs = GetFileAttributesW(lp);
    if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY)) {
        SetFileAttributesW(lp, attrs & ~FILE_ATTRIBUTE_READONLY);
    }

    HANDLE hFile = INVALID_HANDLE_VALUE;
    DWORD lastErr = 0;
    for (int attempt = 0; attempt < 6; attempt++) {
        hFile = CreateFileW(lp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
        if (hFile != INVALID_HANDLE_VALUE) break;
        lastErr = GetLastError();
        if (lastErr != ERROR_SHARING_VIOLATION && lastErr != ERROR_ACCESS_DENIED) break;
        Sleep(100);
    }

    if (hFile == INVALID_HANDLE_VALUE) {
        if (errBuf != NULL && errCap > 0) {
            swprintf_s(errBuf, errCap, L"无法写入文件（错误 %lu）：%ls", (unsigned long)lastErr, absFilePath);
        }
        return 0;
    }

    const unsigned char *ptr = (const unsigned char *)data;
    uint64_t remaining = size;
    while (remaining > 0) {
        DWORD chunk = remaining > (4u * 1024u * 1024u) ? (4u * 1024u * 1024u) : (DWORD)remaining;
        DWORD written = 0;
        if (!WriteFile(hFile, ptr, chunk, &written, NULL) || written != chunk) {
            DWORD werr = GetLastError();
            CloseHandle(hFile);
            if (errBuf != NULL && errCap > 0) {
                swprintf_s(errBuf, errCap, L"写入文件失败（错误 %lu）：%ls", (unsigned long)werr, absFilePath);
            }
            return 0;
        }
        ptr += chunk;
        remaining -= chunk;
    }

    CloseHandle(hFile);
    return 1;
}

/* ---------------- Windows Cabinet.dll LZMS 压缩与解压 ---------------- */

static __inline int lmss_lzms_compress_buffer(const void *raw, size_t rawSize,
                                              void **outCompressed, size_t *outCompressedSize,
                                              wchar_t *errBuf, size_t errCap)
{
    *outCompressed = NULL;
    *outCompressedSize = 0;

    COMPRESSOR_HANDLE hComp = NULL;
    if (!CreateCompressor(COMPRESS_ALGORITHM_LZMS, NULL, &hComp)) {
        if (errBuf != NULL && errCap > 0) {
            swprintf_s(errBuf, errCap, L"CreateCompressor(LZMS) 失败（错误 %lu）", (unsigned long)GetLastError());
        }
        return 0;
    }

    SIZE_T needed = 0;
    BOOL qOk = Compress(hComp, raw, rawSize, NULL, 0, &needed);
    DWORD qErr = GetLastError();
    if (!qOk && qErr != ERROR_INSUFFICIENT_BUFFER) {
        CloseCompressor(hComp);
        if (errBuf != NULL && errCap > 0) {
            swprintf_s(errBuf, errCap, L"计算 LZMS 压缩大小失败（错误 %lu）", (unsigned long)qErr);
        }
        return 0;
    }
    if (needed == 0) needed = 64;

    void *compBuf = malloc(needed);
    if (compBuf == NULL) {
        CloseCompressor(hComp);
        if (errBuf != NULL && errCap > 0) {
            wcscpy_s(errBuf, errCap, L"分配 LZMS 压缩缓冲区内存不足");
        }
        return 0;
    }

    SIZE_T actual = 0;
    if (!Compress(hComp, raw, rawSize, compBuf, needed, &actual)) {
        DWORD cerr = GetLastError();
        free(compBuf);
        CloseCompressor(hComp);
        if (errBuf != NULL && errCap > 0) {
            swprintf_s(errBuf, errCap, L"LZMS Compress 失败（错误 %lu）", (unsigned long)cerr);
        }
        return 0;
    }

    CloseCompressor(hComp);
    *outCompressed = compBuf;
    *outCompressedSize = (size_t)actual;
    return 1;
}

static __inline int lmss_lzms_decompress_buffer(const void *comp, size_t compSize,
                                                void **outRaw, size_t *outRawSize,
                                                wchar_t *errBuf, size_t errCap)
{
    *outRaw = NULL;
    *outRawSize = 0;

    if (comp == NULL || compSize == 0) {
        if (errBuf != NULL && errCap > 0) {
            wcscpy_s(errBuf, errCap, L"安装载荷为空");
        }
        return 0;
    }

    DECOMPRESSOR_HANDLE hDecomp = NULL;
    if (!CreateDecompressor(COMPRESS_ALGORITHM_LZMS, NULL, &hDecomp)) {
        if (errBuf != NULL && errCap > 0) {
            swprintf_s(errBuf, errCap, L"CreateDecompressor(LZMS) 失败（错误 %lu）", (unsigned long)GetLastError());
        }
        return 0;
    }

    SIZE_T needed = 0;
    BOOL qOk = Decompress(hDecomp, comp, compSize, NULL, 0, &needed);
    DWORD qErr = GetLastError();
    if (!qOk && qErr != ERROR_INSUFFICIENT_BUFFER) {
        CloseDecompressor(hDecomp);
        if (errBuf != NULL && errCap > 0) {
            swprintf_s(errBuf, errCap, L"读取 LZMS 解压尺寸失败（错误 %lu）", (unsigned long)qErr);
        }
        return 0;
    }

    if (needed < LMSS_ARCHIVE_MAGIC_LEN + 4u || (uint64_t)needed > LMSS_ARCHIVE_MAX_UNCOMPRESSED_BYTES) {
        CloseDecompressor(hDecomp);
        if (errBuf != NULL && errCap > 0) {
            wcscpy_s(errBuf, errCap, L"安装载荷解压尺寸异常");
        }
        return 0;
    }

    void *rawBuf = malloc(needed);
    if (rawBuf == NULL) {
        CloseDecompressor(hDecomp);
        if (errBuf != NULL && errCap > 0) {
            wcscpy_s(errBuf, errCap, L"分配解压内存失败");
        }
        return 0;
    }

    SIZE_T actual = 0;
    if (!Decompress(hDecomp, comp, compSize, rawBuf, needed, &actual) || actual != needed) {
        DWORD derr = GetLastError();
        free(rawBuf);
        CloseDecompressor(hDecomp);
        if (errBuf != NULL && errCap > 0) {
            swprintf_s(errBuf, errCap, L"LZMS 解压失败（错误 %lu）", (unsigned long)derr);
        }
        return 0;
    }

    CloseDecompressor(hDecomp);
    *outRaw = rawBuf;
    *outRawSize = (size_t)actual;
    return 1;
}

/* ---------------- 升级时清掉旧版遗留文件 ---------------- */

/* 读入 targetDir 现有安装清单；没有或读不了返回 NULL（按全新安装处理）。 */
static __inline char *lmss_read_installed_manifest(const wchar_t *targetDir, size_t *outLen)
{
    *outLen = 0;
    wchar_t path[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(path, ARRAYSIZE(path), targetDir, LMSS_INSTALLED_FILES_NAME)) return NULL;
    wchar_t longBuf[LMSS_MAX_PATH_BUF];
    HANDLE hFile = CreateFileW(lmss_to_long_path(path, longBuf, ARRAYSIZE(longBuf)), GENERIC_READ,
                               FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hFile == INVALID_HANDLE_VALUE) return NULL;

    char *buf = NULL;
    LARGE_INTEGER li;
    if (GetFileSizeEx(hFile, &li) && li.QuadPart > 0 && li.QuadPart <= 32LL * 1024LL * 1024LL) {
        DWORD want = (DWORD)li.QuadPart;
        DWORD got = 0;
        buf = (char *)malloc((size_t)want);
        if (buf != NULL && (!ReadFile(hFile, buf, want, &got, NULL) || got != want)) {
            free(buf);
            buf = NULL;
        }
        if (buf != NULL) *outLen = (size_t)want;
    }
    CloseHandle(hFile);
    return buf;
}

/* 从 *cursor 起取清单下一条合法相对路径；无更多返回 0。非法行直接跳过，绝不越出安装目录。 */
static __inline int lmss_next_manifest_entry(const char *buf, size_t len, size_t *cursor,
                                             wchar_t *outW, size_t outCap,
                                             size_t *lineStart, size_t *lineLen)
{
    while (*cursor < len) {
        size_t start = *cursor;
        size_t end = start;
        while (end < len && buf[end] != '\n' && buf[end] != '\r') end++;
        *cursor = end + 1u;
        if (end > start && lmss_validate_rel_path_utf8(buf + start, end - start, outW, outCap, NULL, 0)) {
            *lineStart = start;
            *lineLen = end - start;
            return 1;
        }
    }
    return 0;
}

static __inline int __cdecl lmss_cmp_wstr_ci(const void *a, const void *b)
{
    return _wcsicmp(*(const wchar_t *const *)a, *(const wchar_t *const *)b);
}

/*
 * 删除“旧清单里有、新清单里没有”的文件，并顺手移除因此变空的子目录（非空目录天然保留）。
 * 只动旧清单登记过的文件，用户自己放进来的一概不碰。删不掉的补记进新清单，留给下次升级或卸载。
 * keepBuf 容量须不小于 keepLen + oldLen + 1。
 */
static __inline void lmss_prune_stale_files(const wchar_t *targetDir, const char *oldBuf, size_t oldLen,
                                            char *keepBuf, size_t *keepLen)
{
    const size_t slot = LMSS_ARCHIVE_MAX_REL_CHARS + 4u;
    size_t lines = 0;
    for (size_t i = 0; i < *keepLen; i++) {
        if (keepBuf[i] == '\n') lines++;
    }
    if (lines == 0) return;

    wchar_t *pool = (wchar_t *)calloc(lines, slot * sizeof(wchar_t));
    wchar_t **sorted = (wchar_t **)calloc(lines, sizeof(wchar_t *));
    if (pool == NULL || sorted == NULL) {
        free(pool);
        free(sorted);
        return;
    }

    size_t count = 0;
    size_t cursor = 0;
    size_t ls = 0;
    size_t ll = 0;
    while (count < lines &&
           lmss_next_manifest_entry(keepBuf, *keepLen, &cursor, pool + count * slot, slot, &ls, &ll)) {
        sorted[count] = pool + count * slot;
        count++;
    }
    qsort(sorted, count, sizeof(wchar_t *), lmss_cmp_wstr_ci);

    wchar_t rel[LMSS_ARCHIVE_MAX_REL_CHARS + 4];
    cursor = 0;
    while (lmss_next_manifest_entry(oldBuf, oldLen, &cursor, rel, ARRAYSIZE(rel), &ls, &ll)) {
        const wchar_t *key = rel;
        if (bsearch(&key, sorted, count, sizeof(wchar_t *), lmss_cmp_wstr_ci) != NULL) continue;

        wchar_t absPath[LMSS_MAX_PATH_BUF];
        wchar_t longBuf[LMSS_MAX_PATH_BUF];
        if (!lmss_join_path(absPath, ARRAYSIZE(absPath), targetDir, rel)) continue;
        const wchar_t *lp = lmss_to_long_path(absPath, longBuf, ARRAYSIZE(longBuf));
        DWORD attrs = GetFileAttributesW(lp);
        if (attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY)) {
            if (attrs & FILE_ATTRIBUTE_READONLY) SetFileAttributesW(lp, attrs & ~FILE_ATTRIBUTE_READONLY);
            if (!DeleteFileW(lp)) {
                memcpy(keepBuf + *keepLen, oldBuf + ls, ll);
                *keepLen += ll;
                keepBuf[(*keepLen)++] = '\n';
                continue;
            }
        }

        for (wchar_t *sep = wcsrchr(rel, L'\\'); sep != NULL; sep = wcsrchr(rel, L'\\')) {
            *sep = L'\0';
            if (!lmss_join_path(absPath, ARRAYSIZE(absPath), targetDir, rel) ||
                !RemoveDirectoryW(lmss_to_long_path(absPath, longBuf, ARRAYSIZE(longBuf)))) {
                break;
            }
        }
    }

    free(pool);
    free(sorted);
}

/* ---------------- 解压 LMSSAR01 并写出精确安装清单 ---------------- */

static __inline int lmss_extract_lzms_archive(const void *compData, size_t compSize,
                                              const wchar_t *targetDir,
                                              LmssArchiveProgressFn progressFn, void *progressCtx,
                                              uint32_t *outEntryCount, uint64_t *outTotalRawBytes,
                                              wchar_t *errBuf, size_t errCap)
{
    if (outEntryCount != NULL) *outEntryCount = 0;
    if (outTotalRawBytes != NULL) *outTotalRawBytes = 0;

    void *rawVoid = NULL;
    size_t rawSize = 0;
    if (!lmss_lzms_decompress_buffer(compData, compSize, &rawVoid, &rawSize, errBuf, errCap)) {
        return 0;
    }

    const unsigned char *raw = (const unsigned char *)rawVoid;
    if (rawSize < LMSS_ARCHIVE_MAGIC_LEN + 4u ||
        memcmp(raw, LMSS_ARCHIVE_MAGIC, LMSS_ARCHIVE_MAGIC_LEN) != 0) {
        free(rawVoid);
        if (errBuf != NULL && errCap > 0) {
            wcscpy_s(errBuf, errCap, L"安装载荷格式无效（魔数不匹配）");
        }
        return 0;
    }

    uint32_t entryCount = lmss_read_u32_le(raw + LMSS_ARCHIVE_MAGIC_LEN);

    /* 第一遍：在写盘前全量校验归档边界与每条相对路径安全性，任一非法立即中止！ */
    size_t cursor = LMSS_ARCHIVE_MAGIC_LEN + 4u;
    uint64_t totalFileBytes = 0;
    size_t manifestCapHint = 64;

    for (uint32_t i = 0; i < entryCount; i++) {
        if (rawSize - cursor < 4u) {
            free(rawVoid);
            if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"安装载荷已损坏（路径长度截断）");
            return 0;
        }
        uint32_t relLen = lmss_read_u32_le(raw + cursor);
        cursor += 4u;

        if (relLen == 0 || relLen > LMSS_ARCHIVE_MAX_REL_CHARS * 4u || rawSize - cursor < (size_t)relLen + 8u) {
            free(rawVoid);
            if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"安装载荷已损坏（路径记录异常）");
            return 0;
        }

        wchar_t normW[LMSS_ARCHIVE_MAX_REL_CHARS + 4];
        if (!lmss_validate_rel_path_utf8((const char *)(raw + cursor), (size_t)relLen,
                                         normW, ARRAYSIZE(normW), NULL, 0) ||
            _wcsicmp(normW, LMSS_INSTALLED_FILES_NAME) == 0) {
            free(rawVoid);
            if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"安装载荷包含非法相对路径，已拒绝释放");
            return 0;
        }
        cursor += (size_t)relLen;
        manifestCapHint += (size_t)relLen + 2u;

        uint64_t fsize = lmss_read_u64_le(raw + cursor);
        cursor += 8u;
        if (fsize > (uint64_t)(rawSize - cursor)) {
            free(rawVoid);
            if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"安装载荷已损坏（文件数据截断）");
            return 0;
        }
        cursor += (size_t)fsize;
        totalFileBytes += fsize;
    }

    if (cursor != rawSize) {
        free(rawVoid);
        if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"安装载荷尾部存在多余损坏字节");
        return 0;
    }

    if (!lmss_mkdir_p(targetDir)) {
        free(rawVoid);
        if (errBuf != NULL && errCap > 0) {
            swprintf_s(errBuf, errCap, L"无法创建安装目录：%ls", targetDir);
        }
        return 0;
    }

    char *manifestBuf = (char *)malloc(manifestCapHint);
    if (manifestBuf == NULL) {
        free(rawVoid);
        if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"分配安装清单内存失败");
        return 0;
    }
    size_t manifestLen = 0;

    /* 第二遍：按条创建父目录、写出文件，并记录进 .lmss-installed-files.txt */
    cursor = LMSS_ARCHIVE_MAGIC_LEN + 4u;
    for (uint32_t i = 0; i < entryCount; i++) {
        uint32_t relLen = lmss_read_u32_le(raw + cursor);
        cursor += 4u;

        wchar_t normW[LMSS_ARCHIVE_MAX_REL_CHARS + 4];
        char normUtf8[LMSS_ARCHIVE_MAX_REL_CHARS * 4 + 8];
        if (!lmss_validate_rel_path_utf8((const char *)(raw + cursor), (size_t)relLen,
                                         normW, ARRAYSIZE(normW), normUtf8, sizeof(normUtf8))) {
            free(manifestBuf);
            free(rawVoid);
            if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"校验相对路径失败");
            return 0;
        }
        cursor += (size_t)relLen;

        uint64_t fsize = lmss_read_u64_le(raw + cursor);
        cursor += 8u;
        const unsigned char *fdata = raw + cursor;
        cursor += (size_t)fsize;

        wchar_t dstPath[LMSS_MAX_PATH_BUF];
        if (!lmss_join_path(dstPath, ARRAYSIZE(dstPath), targetDir, normW)) {
            free(manifestBuf);
            free(rawVoid);
            if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"目标文件路径过长");
            return 0;
        }

        if (!lmss_ensure_parent_dir(dstPath)) {
            free(manifestBuf);
            free(rawVoid);
            if (errBuf != NULL && errCap > 0) {
                swprintf_s(errBuf, errCap, L"无法创建子目录：%ls", dstPath);
            }
            return 0;
        }

        if (!lmss_write_all_bytes(dstPath, fdata, fsize, errBuf, errCap)) {
            free(manifestBuf);
            free(rawVoid);
            return 0;
        }

        size_t ulen = strlen(normUtf8);
        if (manifestLen + ulen + 2u > manifestCapHint) {
            size_t newCap = (manifestCapHint + ulen + 2u) * 2u;
            char *nb = (char *)realloc(manifestBuf, newCap);
            if (nb == NULL) {
                free(manifestBuf);
                free(rawVoid);
                if (errBuf != NULL && errCap > 0) wcscpy_s(errBuf, errCap, L"扩展安装清单内存失败");
                return 0;
            }
            manifestBuf = nb;
            manifestCapHint = newCap;
        }
        memcpy(manifestBuf + manifestLen, normUtf8, ulen);
        manifestLen += ulen;
        manifestBuf[manifestLen++] = '\n';

        if (progressFn != NULL) {
            progressFn(i + 1u, entryCount, progressCtx);
        }
    }

    size_t oldLen = 0;
    char *oldManifest = lmss_read_installed_manifest(targetDir, &oldLen);
    if (oldManifest != NULL) {
        char *grown = (char *)realloc(manifestBuf, manifestLen + oldLen + 1u);
        if (grown != NULL) {
            manifestBuf = grown;
            lmss_prune_stale_files(targetDir, oldManifest, oldLen, manifestBuf, &manifestLen);
        }
        free(oldManifest);
    }

    wchar_t manifestPath[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(manifestPath, ARRAYSIZE(manifestPath), targetDir, LMSS_INSTALLED_FILES_NAME) ||
        !lmss_write_all_bytes(manifestPath, manifestBuf, (uint64_t)manifestLen, errBuf, errCap)) {
        free(manifestBuf);
        free(rawVoid);
        return 0;
    }

    free(manifestBuf);
    free(rawVoid);
    if (outEntryCount != NULL) *outEntryCount = entryCount;
    if (outTotalRawBytes != NULL) *outTotalRawBytes = totalFileBytes;
    return 1;
}

#endif /* LMSS_ARCHIVE_H */
