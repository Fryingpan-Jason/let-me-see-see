/*
 * native/pack-lzms.c：构建期 LZMS 归档打包工具（纯 Win32 API + Cabinet.dll）。
 * 用法：pack-lzms.exe <stageDir> <outPayload.lzms>
 *
 * 递归遍历 <stageDir> 下全部文件（自动跳过 .lmss-installed-files.txt），
 * 按 UTF-8 相对路径字典序排序后拼装 LMSSAR01 字节流，经 COMPRESS_ALGORITHM_LZMS 压缩写出 <outPayload.lzms>。
 */

#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <wchar.h>

#include "lmss-archive.h"

typedef struct {
    wchar_t *absPath;
    char *relUtf8;
} PackEntry;

typedef struct {
    PackEntry *items;
    size_t count;
    size_t cap;
} PackList;

typedef struct {
    unsigned char *data;
    size_t len;
    size_t cap;
} ArchiveBuf;

static void write_stream_w(DWORD stdHandleId, const wchar_t *text)
{
    if (text == NULL || text[0] == L'\0') return;
    HANDLE h = GetStdHandle(stdHandleId);
    if (h == NULL || h == INVALID_HANDLE_VALUE) return;

    DWORD mode = 0;
    if (GetFileType(h) == FILE_TYPE_CHAR && GetConsoleMode(h, &mode)) {
        DWORD written = 0;
        WriteConsoleW(h, text, (DWORD)wcslen(text), &written, NULL);
        return;
    }

    int needed = WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL);
    if (needed <= 1) return;
    char *utf8 = (char *)malloc((size_t)needed);
    if (utf8 == NULL) return;
    int conv = WideCharToMultiByte(CP_UTF8, 0, text, -1, utf8, needed, NULL, NULL);
    if (conv > 1) {
        DWORD written = 0;
        WriteFile(h, utf8, (DWORD)(conv - 1), &written, NULL);
    }
    free(utf8);
}

static wchar_t *dup_wstr(const wchar_t *s)
{
    size_t n = wcslen(s) + 1u;
    wchar_t *p = (wchar_t *)malloc(n * sizeof(wchar_t));
    if (p != NULL) memcpy(p, s, n * sizeof(wchar_t));
    return p;
}

static char *dup_cstr(const char *s)
{
    size_t n = strlen(s) + 1u;
    char *p = (char *)malloc(n);
    if (p != NULL) memcpy(p, s, n);
    return p;
}

static void free_pack_list(PackList *list)
{
    if (list == NULL) return;
    for (size_t i = 0; i < list->count; i++) {
        free(list->items[i].absPath);
        free(list->items[i].relUtf8);
    }
    free(list->items);
    list->items = NULL;
    list->count = 0;
    list->cap = 0;
}

static int push_pack_entry(PackList *list, const wchar_t *absPath, const char *relUtf8)
{
    if (list->count >= 0xFFFFFFFFull) return 0;
    if (list->count + 1u > list->cap) {
        size_t newCap = list->cap == 0 ? 128u : list->cap * 2u;
        PackEntry *np = (PackEntry *)realloc(list->items, newCap * sizeof(PackEntry));
        if (np == NULL) return 0;
        list->items = np;
        list->cap = newCap;
    }
    wchar_t *aw = dup_wstr(absPath);
    char *ru = dup_cstr(relUtf8);
    if (aw == NULL || ru == NULL) {
        free(aw);
        free(ru);
        return 0;
    }
    list->items[list->count].absPath = aw;
    list->items[list->count].relUtf8 = ru;
    list->count++;
    return 1;
}

static int cmp_pack_entry(const void *a, const void *b)
{
    const PackEntry *ea = (const PackEntry *)a;
    const PackEntry *eb = (const PackEntry *)b;
    return strcmp(ea->relUtf8, eb->relUtf8);
}

static int collect_stage_files(const wchar_t *absDir, const wchar_t *relPrefix,
                               PackList *list, wchar_t *errBuf, size_t errCap)
{
    wchar_t pattern[LMSS_MAX_PATH_BUF];
    if (!lmss_join_path(pattern, ARRAYSIZE(pattern), absDir, L"*")) {
        swprintf_s(errBuf, errCap, L"目录路径过长：%ls", absDir);
        return 0;
    }

    wchar_t longPattern[LMSS_MAX_PATH_BUF];
    const wchar_t *usePattern = lmss_to_long_path(pattern, longPattern, ARRAYSIZE(longPattern));

    WIN32_FIND_DATAW fd;
    ZeroMemory(&fd, sizeof(fd));
    HANDLE hFind = FindFirstFileW(usePattern, &fd);
    if (hFind == INVALID_HANDLE_VALUE) {
        swprintf_s(errBuf, errCap, L"无法遍历目录（错误 %lu）：%ls", (unsigned long)GetLastError(), absDir);
        return 0;
    }

    for (;;) {
        const wchar_t *name = fd.cFileName;
        if (wcscmp(name, L".") != 0 && wcscmp(name, L"..") != 0 &&
            _wcsicmp(name, LMSS_INSTALLED_FILES_NAME) != 0) {

            wchar_t childAbs[LMSS_MAX_PATH_BUF];
            if (!lmss_join_path(childAbs, ARRAYSIZE(childAbs), absDir, name)) {
                FindClose(hFind);
                swprintf_s(errBuf, errCap, L"文件路径过长：%ls\\%ls", absDir, name);
                return 0;
            }

            wchar_t childRel[LMSS_MAX_PATH_BUF];
            if (relPrefix[0] == L'\0') {
                wcscpy_s(childRel, ARRAYSIZE(childRel), name);
            } else if (!lmss_join_path(childRel, ARRAYSIZE(childRel), relPrefix, name)) {
                FindClose(hFind);
                swprintf_s(errBuf, errCap, L"相对路径过长：%ls\\%ls", relPrefix, name);
                return 0;
            }

            if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
                    FindClose(hFind);
                    swprintf_s(errBuf, errCap, L"打包目录内不允许存在目录重解析点/符号链接：%ls", childAbs);
                    return 0;
                }
                if (!collect_stage_files(childAbs, childRel, list, errBuf, errCap)) {
                    FindClose(hFind);
                    return 0;
                }
            } else {
                wchar_t normW[LMSS_ARCHIVE_MAX_REL_CHARS + 4];
                if (!lmss_validate_rel_path_w(childRel, wcslen(childRel), normW, ARRAYSIZE(normW))) {
                    FindClose(hFind);
                    swprintf_s(errBuf, errCap, L"相对路径未通过安全/长度校验（<=240 字符）：%ls", childRel);
                    return 0;
                }

                char relUtf8[LMSS_ARCHIVE_MAX_REL_CHARS * 4 + 8];
                int ulen = WideCharToMultiByte(CP_UTF8, 0, normW, -1, relUtf8, (int)sizeof(relUtf8), NULL, NULL);
                if (ulen <= 1) {
                    FindClose(hFind);
                    swprintf_s(errBuf, errCap, L"UTF-8 编码路径失败：%ls", normW);
                    return 0;
                }

                if (!push_pack_entry(list, childAbs, relUtf8)) {
                    FindClose(hFind);
                    wcscpy_s(errBuf, errCap, L"内存不足：无法收集打包文件列表");
                    return 0;
                }
            }
        }

        if (!FindNextFileW(hFind, &fd)) {
            DWORD ferr = GetLastError();
            FindClose(hFind);
            if (ferr != ERROR_NO_MORE_FILES) {
                swprintf_s(errBuf, errCap, L"读取目录项失败（错误 %lu）：%ls", (unsigned long)ferr, absDir);
                return 0;
            }
            break;
        }
    }

    return 1;
}

static int ab_reserve(ArchiveBuf *b, size_t extra)
{
    if (b->len + extra <= b->cap) return 1;
    if ((uint64_t)b->len + (uint64_t)extra > LMSS_ARCHIVE_MAX_UNCOMPRESSED_BYTES) return 0;
    size_t newCap = b->cap == 0 ? (1024u * 1024u) : b->cap;
    while (newCap < b->len + extra) {
        if (newCap > (size_t)(LMSS_ARCHIVE_MAX_UNCOMPRESSED_BYTES / 2u)) {
            newCap = b->len + extra;
            break;
        }
        newCap *= 2u;
    }
    unsigned char *np = (unsigned char *)realloc(b->data, newCap);
    if (np == NULL) return 0;
    b->data = np;
    b->cap = newCap;
    return 1;
}

static int ab_append_bytes(ArchiveBuf *b, const void *src, size_t n)
{
    if (n == 0) return 1;
    if (!ab_reserve(b, n)) return 0;
    memcpy(b->data + b->len, src, n);
    b->len += n;
    return 1;
}

static int append_file_record(ArchiveBuf *arch, const PackEntry *entry, uint64_t *ioTotalFileBytes,
                              wchar_t *errBuf, size_t errCap)
{
    wchar_t longPath[LMSS_MAX_PATH_BUF];
    const wchar_t *lp = lmss_to_long_path(entry->absPath, longPath, ARRAYSIZE(longPath));

    HANDLE hFile = CreateFileW(lp, GENERIC_READ, FILE_SHARE_READ, NULL,
                               OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hFile == INVALID_HANDLE_VALUE) {
        swprintf_s(errBuf, errCap, L"无法打开待打包文件（错误 %lu）：%ls",
                   (unsigned long)GetLastError(), entry->absPath);
        return 0;
    }

    LARGE_INTEGER liSize;
    ZeroMemory(&liSize, sizeof(liSize));
    if (!GetFileSizeEx(hFile, &liSize) || liSize.QuadPart < 0) {
        DWORD serr = GetLastError();
        CloseHandle(hFile);
        swprintf_s(errBuf, errCap, L"读取文件大小失败（错误 %lu）：%ls",
                   (unsigned long)serr, entry->absPath);
        return 0;
    }

    uint64_t fsize = (uint64_t)liSize.QuadPart;
    size_t relLen = strlen(entry->relUtf8);
    if (fsize > LMSS_ARCHIVE_MAX_UNCOMPRESSED_BYTES ||
        (uint64_t)arch->len + 4ULL + (uint64_t)relLen + 8ULL + fsize > LMSS_ARCHIVE_MAX_UNCOMPRESSED_BYTES) {
        CloseHandle(hFile);
        swprintf_s(errBuf, errCap, L"归档总体积超出上限：%ls", entry->absPath);
        return 0;
    }

    unsigned char lenHdr[4];
    lmss_write_u32_le(lenHdr, (uint32_t)relLen);
    unsigned char sizeHdr[8];
    lmss_write_u64_le(sizeHdr, fsize);

    if (!ab_append_bytes(arch, lenHdr, sizeof(lenHdr)) ||
        !ab_append_bytes(arch, entry->relUtf8, relLen) ||
        !ab_append_bytes(arch, sizeHdr, sizeof(sizeHdr)) ||
        !ab_reserve(arch, (size_t)fsize)) {
        CloseHandle(hFile);
        wcscpy_s(errBuf, errCap, L"扩展归档内存缓冲失败");
        return 0;
    }

    unsigned char *dst = arch->data + arch->len;
    uint64_t remaining = fsize;
    while (remaining > 0) {
        DWORD chunk = remaining > (4u * 1024u * 1024u) ? (4u * 1024u * 1024u) : (DWORD)remaining;
        DWORD got = 0;
        if (!ReadFile(hFile, dst, chunk, &got, NULL) || got != chunk) {
            DWORD rerr = GetLastError();
            CloseHandle(hFile);
            swprintf_s(errBuf, errCap, L"读取文件内容失败（错误 %lu）：%ls",
                       (unsigned long)rerr, entry->absPath);
            return 0;
        }
        dst += chunk;
        remaining -= chunk;
    }

    CloseHandle(hFile);
    arch->len += (size_t)fsize;
    *ioTotalFileBytes += fsize;
    return 1;
}

int wmain(int argc, wchar_t **argv)
{
    if (argc != 3) {
        write_stream_w(STD_ERROR_HANDLE, L"用法: pack-lzms.exe <stageDir> <outPayload.lzms>\n");
        return 2;
    }

    wchar_t stageDir[LMSS_MAX_PATH_BUF];
    DWORD sLen = GetFullPathNameW(argv[1], ARRAYSIZE(stageDir), stageDir, NULL);
    if (sLen == 0 || sLen >= ARRAYSIZE(stageDir)) {
        write_stream_w(STD_ERROR_HANDLE, L"pack-lzms: 无效的 stageDir 路径\n");
        return 2;
    }
    lmss_strip_trailing_sep(stageDir);
    if (!lmss_dir_exists(stageDir)) {
        wchar_t msg[LMSS_MAX_PATH_BUF + 64];
        swprintf_s(msg, ARRAYSIZE(msg), L"pack-lzms: 目录不存在：%ls\n", stageDir);
        write_stream_w(STD_ERROR_HANDLE, msg);
        return 2;
    }

    wchar_t outFile[LMSS_MAX_PATH_BUF];
    DWORD oLen = GetFullPathNameW(argv[2], ARRAYSIZE(outFile), outFile, NULL);
    if (oLen == 0 || oLen >= ARRAYSIZE(outFile)) {
        write_stream_w(STD_ERROR_HANDLE, L"pack-lzms: 无效的输出文件路径\n");
        return 2;
    }

    PackList list;
    ZeroMemory(&list, sizeof(list));
    wchar_t errBuf[1024];
    errBuf[0] = L'\0';

    if (!collect_stage_files(stageDir, L"", &list, errBuf, ARRAYSIZE(errBuf))) {
        wchar_t msg[1200];
        swprintf_s(msg, ARRAYSIZE(msg), L"pack-lzms: %ls\n", errBuf);
        write_stream_w(STD_ERROR_HANDLE, msg);
        free_pack_list(&list);
        return 1;
    }

    if (list.count > 1) {
        qsort(list.items, list.count, sizeof(PackEntry), cmp_pack_entry);
    }

    ArchiveBuf arch;
    ZeroMemory(&arch, sizeof(arch));

    unsigned char countHdr[4];
    lmss_write_u32_le(countHdr, (uint32_t)list.count);
    if (!ab_append_bytes(&arch, LMSS_ARCHIVE_MAGIC, LMSS_ARCHIVE_MAGIC_LEN) ||
        !ab_append_bytes(&arch, countHdr, sizeof(countHdr))) {
        write_stream_w(STD_ERROR_HANDLE, L"pack-lzms: 内存不足\n");
        free(arch.data);
        free_pack_list(&list);
        return 1;
    }

    uint64_t totalFileBytes = 0;
    for (size_t i = 0; i < list.count; i++) {
        if (!append_file_record(&arch, &list.items[i], &totalFileBytes, errBuf, ARRAYSIZE(errBuf))) {
            wchar_t msg[1200];
            swprintf_s(msg, ARRAYSIZE(msg), L"pack-lzms: %ls\n", errBuf);
            write_stream_w(STD_ERROR_HANDLE, msg);
            free(arch.data);
            free_pack_list(&list);
            return 1;
        }
    }

    void *compBuf = NULL;
    size_t compSize = 0;
    if (!lmss_lzms_compress_buffer(arch.data, arch.len, &compBuf, &compSize, errBuf, ARRAYSIZE(errBuf))) {
        wchar_t msg[1200];
        swprintf_s(msg, ARRAYSIZE(msg), L"pack-lzms: %ls\n", errBuf);
        write_stream_w(STD_ERROR_HANDLE, msg);
        free(arch.data);
        free_pack_list(&list);
        return 1;
    }

    size_t rawArchiveBytes = arch.len;
    free(arch.data);
    arch.data = NULL;

    if (!lmss_ensure_parent_dir(outFile) ||
        !lmss_write_all_bytes(outFile, compBuf, (uint64_t)compSize, errBuf, ARRAYSIZE(errBuf))) {
        wchar_t msg[1200];
        swprintf_s(msg, ARRAYSIZE(msg), L"pack-lzms: 写出失败：%ls\n",
                   errBuf[0] != L'\0' ? errBuf : outFile);
        write_stream_w(STD_ERROR_HANDLE, msg);
        free(compBuf);
        free_pack_list(&list);
        return 1;
    }

    free(compBuf);

    wchar_t summary[LMSS_MAX_PATH_BUF + 256];
    swprintf_s(summary, ARRAYSIZE(summary),
               L"pack-lzms: files=%zu raw_bytes=%llu archive_bytes=%zu compressed_bytes=%zu out=%ls\n",
               list.count, (unsigned long long)totalFileBytes, rawArchiveBytes, compSize, outFile);
    write_stream_w(STD_OUTPUT_HANDLE, summary);

    free_pack_list(&list);
    return 0;
}
