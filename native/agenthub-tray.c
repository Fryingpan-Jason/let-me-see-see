/*
 * AgentHub 系统托盘图标（纯 Win32 API，零第三方依赖）。
 * 编译：pwsh -NoProfile -File scripts\build-job-guard.ps1 -Only tray
 *
 * 用法（由 Daemon 拉起，见 src/infra/win-process.ts launchTrayIcon）：
 *   agenthub-tray.exe --parent-pid <daemonPid> --port <port> --node <node.exe> --cli <dist\cli\index.js> [--no-icon]
 *
 * - 悬停提示 / 左键双击打开状态页 / 右键菜单仅两项：打开状态页、退出 AgentHub。
 * - 退出前必须经 MessageBoxW 确认（默认焦点在“取消”）；确认后运行 `node <cli> stop`。
 *   主令牌绝不出现在命令行里：CLI 自己读 runtime.json。
 * - 监视父 Daemon：父进程一退出就删图标并退出，不留幽灵图标。
 * - --no-icon 仅供测试：走同样的参数校验与父进程监视，但不在屏幕上放任何东西。
 *
 * 退出码：0 正常；2 参数不合法或父进程不可用。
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
#include <objbase.h>
#include <stdlib.h>
#include <wchar.h>
#include <wctype.h>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "ole32.lib")
/* 让确认框用系统当前的控件样式（链接时配 /MANIFEST:EMBED）。 */
#pragma comment(linker, "/manifestdependency:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\"")

#define WINDOW_CLASS L"AgentHubTray"
#define CONFIRM_TITLE L"退出 AgentHub？"
#define EXIT_BAD_ARGS 2

#define WM_APP_TRAY (WM_APP + 1)
#define WM_APP_PARENT_GONE (WM_APP + 2)
#define ID_OPEN 101
#define ID_EXIT 102
#define TRAY_UID 1
/* 开机自启时任务栏可能还没就绪：挂图标失败就隔 2 秒再试。 */
#define TIMER_ADD_ICON 1
#define ADD_ICON_RETRY_MS 2000

/* agenthub stop 内部最多等 60 秒响应 + 10 秒确认退出。 */
#define STOP_TIMEOUT_MS 90000
#define PARENT_EXIT_GRACE_MS 5000

static const wchar_t CONFIRM_TEXT[] =
    L"退出后会发生什么：\n\n"
    L"• 后台托管中的子代理会被优雅关闭。当前正在跑的这一轮会中断，但对话记忆保存在各家官方本地，"
    L"下次重启 AgentHub 仍可续聊（刚启动、还没建立会话的任务会记为启动失败，需要重新派发）。\n\n"
    L"• 你点开亲自聊的原生 CLI 终端窗口完全独立，不会关闭或受影响，放心继续用。\n\n"
    L"• 退出后主控将无法收到新的子代理回报。请先确认当前没有正在等待回复的主控任务。\n\n"
    L"确定要退出 AgentHub 吗？";

static HWND g_hwnd;
static HANDLE g_parent;
static HICON g_icon;
static int g_port;
static const wchar_t *g_node;
static const wchar_t *g_cli;
static int g_noIcon;
static int g_iconAdded;
static int g_dialogOpen;
static int g_quitting;
static UINT g_taskbarCreated;

/* ---------------- 图标：运行时现画，不带任何图片资源 ---------------- */

/* 点到线段距离的平方。 */
static double seg_dist2(double px, double py, double ax, double ay, double bx, double by)
{
    double dx = bx - ax, dy = by - ay;
    double t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy);
    if (t < 0) t = 0;
    if (t > 1) t = 1;
    double ex = px - ax - t * dx, ey = py - ay - t * dy;
    return ex * ex + ey * ey;
}

/* 归一化坐标 [0,1]：0 = 透明，1 = 蓝底，2 = 白色“一个中枢连三个节点”。 */
static int sample_logo(double x, double y)
{
    const double r = 0.22; /* 圆角 */
    double cx = x < r ? r : (x > 1 - r ? 1 - r : x);
    double cy = y < r ? r : (y > 1 - r ? 1 - r : y);
    if ((x - cx) * (x - cx) + (y - cy) * (y - cy) > r * r) return 0;

    static const double node[3][2] = { { 0.50, 0.19 }, { 0.21, 0.74 }, { 0.79, 0.74 } };
    const double hx = 0.50, hy = 0.54;
    if ((x - hx) * (x - hx) + (y - hy) * (y - hy) <= 0.17 * 0.17) return 2;
    for (int i = 0; i < 3; i++) {
        double nx = node[i][0], ny = node[i][1];
        if ((x - nx) * (x - nx) + (y - ny) * (y - ny) <= 0.11 * 0.11) return 2;
        if (seg_dist2(x, y, hx, hy, nx, ny) <= 0.045 * 0.045) return 2;
    }
    return 1;
}

static HICON create_logo_icon(int size)
{
    BITMAPINFO bi;
    ZeroMemory(&bi, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(bi.bmiHeader);
    bi.bmiHeader.biWidth = size;
    bi.bmiHeader.biHeight = -size; /* 自上而下 */
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    void *bits = NULL;
    HBITMAP color = CreateDIBSection(NULL, &bi, DIB_RGB_COLORS, &bits, NULL, 0);
    if (color == NULL || bits == NULL) return NULL;

    DWORD *px = (DWORD *)bits;
    const int ss = 4; /* 超采样抗锯齿 */
    for (int y = 0; y < size; y++) {
        for (int x = 0; x < size; x++) {
            int covered = 0, white = 0;
            for (int j = 0; j < ss; j++) {
                for (int i = 0; i < ss; i++) {
                    int s = sample_logo((x + (i + 0.5) / ss) / size, (y + (j + 0.5) / ss) / size);
                    if (s != 0) covered++;
                    if (s == 2) white++;
                }
            }
            DWORD a = (DWORD)(covered * 255 / (ss * ss));
            DWORD red = 0, green = 0, blue = 0;
            if (covered > 0) {
                /* 蓝 #2f6feb 与白按覆盖比例混合 */
                red = (DWORD)(0x2f + (255 - 0x2f) * white / covered);
                green = (DWORD)(0x6f + (255 - 0x6f) * white / covered);
                blue = (DWORD)(0xeb + (255 - 0xeb) * white / covered);
            }
            px[y * size + x] = (a << 24) | (red << 16) | (green << 8) | blue;
        }
    }

    HICON icon = NULL;
    HBITMAP mask = CreateBitmap(size, size, 1, 1, NULL);
    if (mask != NULL) {
        ICONINFO ii;
        ZeroMemory(&ii, sizeof(ii));
        ii.fIcon = TRUE;
        ii.hbmMask = mask;
        ii.hbmColor = color;
        icon = CreateIconIndirect(&ii);
        DeleteObject(mask);
    }
    DeleteObject(color);
    return icon;
}

/* ---------------- 托盘图标 ---------------- */

static void fill_icon_data(NOTIFYICONDATAW *nid, const wchar_t *status)
{
    ZeroMemory(nid, sizeof(*nid));
    nid->cbSize = sizeof(*nid);
    nid->hWnd = g_hwnd;
    nid->uID = TRAY_UID;
    nid->uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    nid->uCallbackMessage = WM_APP_TRAY;
    nid->hIcon = g_icon;
    swprintf_s(nid->szTip, ARRAYSIZE(nid->szTip), L"AgentHub（%ls · 127.0.0.1:%d）", status, g_port);
}

static void add_icon(void)
{
    if (g_noIcon) return;
    NOTIFYICONDATAW nid;
    fill_icon_data(&nid, L"运行中");
    g_iconAdded = Shell_NotifyIconW(NIM_ADD, &nid) ? 1 : 0;
    if (g_iconAdded) KillTimer(g_hwnd, TIMER_ADD_ICON);
    else SetTimer(g_hwnd, TIMER_ADD_ICON, ADD_ICON_RETRY_MS, NULL);
}

static void set_status(const wchar_t *status)
{
    if (!g_iconAdded) return;
    NOTIFYICONDATAW nid;
    fill_icon_data(&nid, status);
    Shell_NotifyIconW(NIM_MODIFY, &nid);
}

static void remove_icon(void)
{
    if (!g_iconAdded) return;
    NOTIFYICONDATAW nid;
    fill_icon_data(&nid, L"运行中");
    Shell_NotifyIconW(NIM_DELETE, &nid);
    g_iconAdded = 0;
}

static __declspec(noreturn) void quit_now(void)
{
    remove_icon();
    ExitProcess(0);
}

/* ---------------- 动作 ---------------- */

/* 打开面板：运行 `"<node>" "<cli>" ui`（按用户默认浏览器开独立小窗，Firefox 等则普通打开），不等它结束；
 * 起不来时退回用默认浏览器打开面板地址。 */
static void open_status_page(void)
{
    size_t cap = wcslen(g_node) + wcslen(g_cli) + 16;
    wchar_t *cmd = (wchar_t *)malloc(cap * sizeof(wchar_t));
    if (cmd != NULL) {
        swprintf_s(cmd, cap, L"\"%ls\" \"%ls\" ui", g_node, g_cli);
        STARTUPINFOW si;
        ZeroMemory(&si, sizeof(si));
        si.cb = sizeof(si);
        PROCESS_INFORMATION pi;
        ZeroMemory(&pi, sizeof(pi));
        BOOL ok = CreateProcessW(g_node, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
        free(cmd);
        if (ok) {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            return;
        }
    }
    wchar_t url[64];
    swprintf_s(url, ARRAYSIZE(url), L"http://127.0.0.1:%d/", g_port);
    ShellExecuteW(NULL, L"open", url, NULL, NULL, SW_SHOWNORMAL);
}

/* 运行 `"<node>" "<cli>" stop` 并等它结束；返回其退出码，起不来或超时返回 -1。 */
static int run_agenthub_stop(void)
{
    size_t cap = wcslen(g_node) + wcslen(g_cli) + 16;
    wchar_t *cmd = (wchar_t *)malloc(cap * sizeof(wchar_t));
    if (cmd == NULL) return -1;
    /* 两个路径已校验过不含引号、不以反斜杠结尾，直接加引号即可。 */
    swprintf_s(cmd, cap, L"\"%ls\" \"%ls\" stop", g_node, g_cli);

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    BOOL ok = CreateProcessW(g_node, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
    free(cmd);
    if (!ok) return -1;

    int result = -1;
    if (WaitForSingleObject(pi.hProcess, STOP_TIMEOUT_MS) == WAIT_OBJECT_0) {
        DWORD code = 1;
        if (GetExitCodeProcess(pi.hProcess, &code)) result = (int)code;
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return result;
}

static void confirm_and_exit(void)
{
    if (g_dialogOpen) return;
    g_dialogOpen = 1;
    int answer = MessageBoxW(g_hwnd, CONFIRM_TEXT, CONFIRM_TITLE,
                             MB_OKCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND | MB_TOPMOST);
    if (answer != IDOK) {
        g_dialogOpen = 0;
        return;
    }

    /* 从这里起由本流程决定何时退出，父进程退出的通知不能打断下面的提示框。 */
    g_quitting = 1;
    set_status(L"正在退出…");
    int code = run_agenthub_stop();

    if (WaitForSingleObject(g_parent, PARENT_EXIT_GRACE_MS) == WAIT_OBJECT_0) {
        remove_icon();
        if (code != 0) {
            MessageBoxW(NULL, L"AgentHub 已退出，但可能有子代理进程没能结束。请在任务管理器里检查。", L"AgentHub",
                        MB_OK | MB_ICONWARNING | MB_SETFOREGROUND | MB_TOPMOST);
        }
        ExitProcess(0);
    }

    g_quitting = 0;
    set_status(L"运行中");
    MessageBoxW(g_hwnd, L"没能停止 AgentHub。请在终端运行 agenthub stop 查看原因。", L"AgentHub",
                MB_OK | MB_ICONERROR | MB_SETFOREGROUND | MB_TOPMOST);
    g_dialogOpen = 0;
}

static void show_menu(void)
{
    if (g_dialogOpen) return;
    HMENU menu = CreatePopupMenu();
    if (menu == NULL) return;
    AppendMenuW(menu, MF_STRING, ID_OPEN, L"打开状态页");
    AppendMenuW(menu, MF_STRING, ID_EXIT, L"退出 AgentHub");
    SetMenuDefaultItem(menu, ID_OPEN, FALSE);
    POINT pt;
    GetCursorPos(&pt);
    SetForegroundWindow(g_hwnd); /* 否则点别处菜单不消失 */
    TrackPopupMenu(menu, TPM_RIGHTBUTTON | TPM_BOTTOMALIGN, pt.x, pt.y, 0, g_hwnd, NULL);
    PostMessageW(g_hwnd, WM_NULL, 0, 0);
    DestroyMenu(menu);
}

static LRESULT CALLBACK wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    if (msg == g_taskbarCreated && g_taskbarCreated != 0) { /* 资源管理器重启后重新挂图标 */
        add_icon();
        return 0;
    }
    switch (msg) {
    case WM_TIMER:
        if (wp == TIMER_ADD_ICON && !g_iconAdded) add_icon();
        return 0;
    case WM_APP_TRAY:
        if (lp == WM_LBUTTONDBLCLK) open_status_page();
        else if (lp == WM_RBUTTONUP) show_menu();
        return 0;
    case WM_COMMAND:
        if (LOWORD(wp) == ID_OPEN) open_status_page();
        else if (LOWORD(wp) == ID_EXIT) confirm_and_exit();
        return 0;
    case WM_APP_PARENT_GONE:
        if (!g_quitting) quit_now();
        return 0;
    case WM_DESTROY:
        remove_icon();
        PostQuitMessage(0);
        return 0;
    default:
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

static DWORD WINAPI watch_parent(LPVOID param)
{
    UNREFERENCED_PARAMETER(param);
    WaitForSingleObject(g_parent, INFINITE);
    PostMessageW(g_hwnd, WM_APP_PARENT_GONE, 0, 0);
    return 0;
}

/* ---------------- 参数 ---------------- */

static int parse_number(const wchar_t *s, unsigned long long max, unsigned long long *out)
{
    if (s == NULL || s[0] == L'\0') return 0;
    unsigned long long v = 0;
    for (const wchar_t *p = s; *p; p++) {
        if (*p < L'0' || *p > L'9') return 0;
        v = v * 10 + (unsigned long long)(*p - L'0');
        if (v > max) return 0;
    }
    if (v == 0) return 0;
    *out = v;
    return 1;
}

/* 绝对路径的现存文件，不含引号、不以反斜杠结尾。 */
static int is_plain_file_path(const wchar_t *path)
{
    if (path == NULL) return 0;
    size_t n = wcslen(path);
    int absolute = (n >= 3 && iswalpha(path[0]) && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/')) ||
                   (n >= 2 && path[0] == L'\\' && path[1] == L'\\');
    if (!absolute || wcschr(path, L'"') != NULL || path[n - 1] == L'\\') return 0;
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static int parse_args(int argc, wchar_t **argv, DWORD *parentPid)
{
    unsigned long long pid = 0, port = 0;
    for (int i = 1; i < argc; i++) {
        const wchar_t *a = argv[i];
        if (wcscmp(a, L"--no-icon") == 0) {
            g_noIcon = 1;
            continue;
        }
        if (i + 1 >= argc) return 0;
        const wchar_t *v = argv[++i];
        if (wcscmp(a, L"--parent-pid") == 0) {
            if (!parse_number(v, 0xFFFFFFFFull, &pid)) return 0;
        } else if (wcscmp(a, L"--port") == 0) {
            if (!parse_number(v, 65535, &port)) return 0;
        } else if (wcscmp(a, L"--node") == 0) {
            g_node = v;
        } else if (wcscmp(a, L"--cli") == 0) {
            g_cli = v;
        } else {
            return 0;
        }
    }
    if (pid == 0 || port == 0 || !is_plain_file_path(g_node) || !is_plain_file_path(g_cli)) return 0;
    size_t n = wcslen(g_node);
    if (n < 4 || _wcsicmp(g_node + n - 4, L".exe") != 0) return 0;
    *parentPid = (DWORD)pid;
    g_port = (int)port;
    return 1;
}

/* 父进程仍在运行，且早于自身创建（PID 未被复用）。 */
static HANDLE open_live_parent(DWORD pid)
{
    HANDLE parent = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (parent == NULL) return NULL;
    FILETIME pc, pe, pk, pu, sc, se, sk, su;
    if (!GetProcessTimes(parent, &pc, &pe, &pk, &pu) || !GetProcessTimes(GetCurrentProcess(), &sc, &se, &sk, &su) ||
        CompareFileTime(&pc, &sc) >= 0 || WaitForSingleObject(parent, 0) == WAIT_OBJECT_0) {
        CloseHandle(parent);
        return NULL;
    }
    return parent;
}

int WINAPI wWinMain(_In_ HINSTANCE instance, _In_opt_ HINSTANCE prev, _In_ PWSTR cmdLine, _In_ int show)
{
    UNREFERENCED_PARAMETER(prev);
    UNREFERENCED_PARAMETER(cmdLine);
    UNREFERENCED_PARAMETER(show);

    DWORD parentPid = 0;
    if (!parse_args(__argc, __wargv, &parentPid)) return EXIT_BAD_ARGS;
    g_parent = open_live_parent(parentPid);
    if (g_parent == NULL) return EXIT_BAD_ARGS;

    SetProcessDPIAware();
    HRESULT com = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);

    WNDCLASSEXW wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = wnd_proc;
    wc.hInstance = instance;
    wc.lpszClassName = WINDOW_CLASS;
    if (!RegisterClassExW(&wc)) return 1;
    /* 不显示的顶层窗口（不用 message-only 窗口：收不到 TaskbarCreated 广播）。 */
    g_hwnd = CreateWindowExW(0, WINDOW_CLASS, L"AgentHub", WS_OVERLAPPED, 0, 0, 0, 0, NULL, NULL, instance, NULL);
    if (g_hwnd == NULL) return 1;

    g_taskbarCreated = RegisterWindowMessageW(L"TaskbarCreated");
    g_icon = create_logo_icon(GetSystemMetrics(SM_CXSMICON));
    if (g_icon == NULL) g_icon = LoadIconW(NULL, IDI_APPLICATION);
    add_icon();

    HANDLE watcher = CreateThread(NULL, 0, watch_parent, NULL, 0, NULL);
    if (watcher == NULL) { /* 监视不了父进程就宁可不放图标，绝不留幽灵图标 */
        remove_icon();
        return 1;
    }
    CloseHandle(watcher);

    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    remove_icon();
    if (SUCCEEDED(com)) CoUninitialize();
    return 0;
}
