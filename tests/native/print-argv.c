/*
 * 测试辅助：把自己收到的 argv[1..] 以 UTF-8 JSON 数组打印到 stdout。
 * 用于“job-guard + 打印 argv 的小 exe”端到端转义测试（蓝图 #7 TODO）。
 * 由 scripts/build-job-guard.ps1 编译到 .local/build/test-bin/print-argv.exe（不进 Git）。
 */
#ifndef UNICODE
#define UNICODE
#endif
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <stdio.h>
#include <stdlib.h>

static void put_json_string(const wchar_t *w)
{
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    char *s = (char *)malloc((size_t)n);
    if (s == NULL) exit(2);
    WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
    putchar('"');
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p == '"' || *p == '\\') {
            putchar('\\');
            putchar(*p);
        } else if (*p < 0x20) {
            printf("\\u%04x", *p);
        } else {
            putchar(*p);
        }
    }
    putchar('"');
    free(s);
}

int wmain(int argc, wchar_t **argv)
{
    _setmode(_fileno(stdout), _O_BINARY);
    putchar('[');
    for (int i = 1; i < argc; i++) {
        if (i > 1) putchar(',');
        put_json_string(argv[i]);
    }
    putchar(']');
    fflush(stdout);
    return 0;
}
