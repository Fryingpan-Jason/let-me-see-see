/*
 * native/lmss-window.h：供 lmss.exe 与 lmss-tray.exe 共用的纯 Win32 找窗与前置激活内联头。
 *
 * 只匹配独立浏览器（Chrome / Edge / Brave / Vivaldi / Chromium / Firefox）中标题以「让我看看」开头的可见顶层窗口，
 * 刻意排除 Antigravity.exe、Code.exe 等 Electron 宿主窗口，避免误激活编辑器主窗口。
 */

#ifndef LMSS_WINDOW_H
#define LMSS_WINDOW_H

#include <windows.h>
#include <wchar.h>

static BOOL CALLBACK lmss_enum_browser_window_cb(HWND hwnd, LPARAM lParam)
{
    if (!IsWindowVisible(hwnd)) return TRUE;

    wchar_t title[256];
    int len = GetWindowTextW(hwnd, title, ARRAYSIZE(title));
    if (len < 4 || wcsncmp(title, L"让我看看", 4) != 0) return TRUE;

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) return TRUE;

    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (proc == NULL) return TRUE;

    wchar_t imagePath[2048];
    DWORD imageLen = ARRAYSIZE(imagePath);
    BOOL ok = QueryFullProcessImageNameW(proc, 0, imagePath, &imageLen);
    CloseHandle(proc);
    if (!ok || imageLen == 0) return TRUE;

    const wchar_t *baseName = imagePath;
    for (const wchar_t *p = imagePath; *p != L'\0'; p++) {
        if (*p == L'\\' || *p == L'/') baseName = p + 1;
    }

    static const wchar_t *const kStandaloneBrowsers[] = {
        L"chrome.exe",
        L"msedge.exe",
        L"brave.exe",
        L"vivaldi.exe",
        L"chromium.exe",
        L"firefox.exe"
    };

    int isBrowser = 0;
    for (size_t i = 0; i < ARRAYSIZE(kStandaloneBrowsers); i++) {
        if (_wcsicmp(baseName, kStandaloneBrowsers[i]) == 0) {
            isBrowser = 1;
            break;
        }
    }
    if (!isBrowser) return TRUE;

    *(HWND *)lParam = hwnd;
    return FALSE;
}

static __inline HWND find_lmss_browser_window(void)
{
    HWND found = NULL;
    EnumWindows(lmss_enum_browser_window_cb, (LPARAM)&found);
    return found;
}

static __inline void focus_lmss_window(HWND hwnd)
{
    if (hwnd == NULL || !IsWindow(hwnd)) return;
    if (IsIconic(hwnd)) {
        ShowWindow(hwnd, SW_RESTORE);
    }
    if (!SetForegroundWindow(hwnd)) {
        FLASHWINFO fwi;
        ZeroMemory(&fwi, sizeof(fwi));
        fwi.cbSize = sizeof(fwi);
        fwi.hwnd = hwnd;
        fwi.dwFlags = FLASHW_ALL | FLASHW_TIMERNOFG;
        fwi.uCount = 3;
        fwi.dwTimeout = 0;
        FlashWindowEx(&fwi);
    }
}

#endif /* LMSS_WINDOW_H */
