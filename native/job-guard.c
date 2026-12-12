/*
 * native/job-guard.c：Windows 专属小看门人（纯 Win32 API，零第三方依赖）。
 * 编译：scripts/build-job-guard.ps1（MSVC，/MT 静态链接 CRT）。
 *
 * 模式一（每任务进程笼子）：
 *   job-guard.exe --parent-pid <pid> [--job-name <name>] -- <real.exe> [args...]
 *   1. 自检父进程：parentCreationTime < selfCreationTime（防 PID 复用），且父进程仍在运行；
 *   2. 建不可继承的 Job Object（KILL_ON_JOB_CLOSE）；目标进程只继承三个 stdio 句柄（HANDLE_LIST 白名单）；
 *   3. 只启动真实 .exe 绝对路径；按 MSVC 规则重新转义命令行；
 *      CREATE_SUSPENDED | CREATE_NO_WINDOW -> AssignProcessToJobObject -> ResumeThread（零竞态窗口）；
 *   4. 主线程等目标退出，结束 Job 内残余子孙后以目标的精确退出码退出；
 *      监控线程等父 Daemon 退出，父进程一死立即结束整棵树并退出。
 *   传 --job-name 时 Job 带名字（供模式四按名打开查询）；限制标志不变，刻意不设 BREAKAWAY_OK。
 *
 * 模式二（独立脱离启动 Daemon）：
 *   job-guard.exe --detach-launch -- <node.exe> <daemon_entry.js>
 *   1. 目标 stdin/stdout/stderr 全部指向 NUL；
 *   2. 先带 DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB 启动；
 *   3. 若父 Job 不允许脱离（ERROR_ACCESS_DENIED），去掉 BREAKAWAY 重试并输出 DETACH_FALLBACK=1；
 *   4. 输出 CHILD_PID=<pid> 后立即退出（退出码 0）。
 *
 * 模式三（独立新控制台，接手终端的兜底拉起方式）：
 *   job-guard.exe --new-console [--hidden] -- <real.exe> [args...]
 *   1. 目标开自己的新控制台，不继承任何句柄；输出 CHILD_PID=<pid> 后本进程立即退出；
 *   2. 为什么要经这一层：Node（libuv）把非 detached 子进程放进“父死即杀”的 Job，Daemon 一退出接手终端就跟着没了；
 *      detached 又会让目标没有控制台。该 Job 允许子进程的子进程脱离，所以由本进程代为启动即可独立存活；
 *   3. 与模式二相同：父 Job 不允许脱离时去掉 BREAKAWAY 重试；--hidden 仅供测试（有控制台但不显示窗口）。
 *
 * 模式四（入站连接进程组守卫，常驻行协议）：
 *   job-guard.exe --conn-guard <listenPort>
 *   stdin 每行一条命令，stdout 每条回一行：
 *     ADD <jobName>      记进活动表（不长期持有 Job 句柄，原因见实现处注释） -> OK
 *     DEL <jobName>      移出活动表 -> OK
 *     CHECK <remotePort> 在 TCP 表里找“127.0.0.1:<remotePort> -> 127.0.0.1:<listenPort>”这条连接的客户端 PID，
 *                        属于任一活动 Job -> BLOCK <pid>；否则 ALLOW <pid>（查不到连接时 pid=0）
 *   CHECK 时对每个活动名字 OpenJobObjectW(JOB_OBJECT_QUERY) + IsProcessInJob，查完立即关闭。
 *   出错回 ERR <原因>。stdin EOF 时退出（父进程一死管道即断，不留僵尸）。
 *   已知死角：经 WMI / 计划任务等由系统服务代为启动的进程不在 Job 内，拦不住。
 *
 * 模式五（进程快照枚举，替代慢速 PowerShell/WMI 查询）：
 *   job-guard.exe --list-processes
 *   经 CreateToolhelp32Snapshot 遍历当前系统进程表，每行向 stdout 输出 UTF-8：
 *     <pid>\t<ppid>\t<exeName>\n
 *
 * job-guard 自身出错：向 stderr 输出一行 "job-guard: ..." 并以 125 退出。
 */

#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <winsock2.h>
#include <windows.h>
#include <iphlpapi.h>
#include <tlhelp32.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include <wctype.h>

#define EXIT_GUARD_ERROR 125

/* ---------------- 通用小工具 ---------------- */

static __declspec(noreturn) void die(const char *msg, DWORD win32Error)
{
    if (win32Error != 0) {
        fprintf(stderr, "job-guard: %s (Win32 error %lu)\n", msg, (unsigned long)win32Error);
    } else {
        fprintf(stderr, "job-guard: %s\n", msg);
    }
    fflush(stderr);
    ExitProcess(EXIT_GUARD_ERROR);
}

typedef struct {
    wchar_t *buf;
    size_t len;
    size_t cap;
} WBuf;

static void wb_push(WBuf *b, wchar_t c)
{
    if (b->len + 1 >= b->cap) {
        size_t newCap = b->cap == 0 ? 256 : b->cap * 2;
        wchar_t *p = (wchar_t *)realloc(b->buf, newCap * sizeof(wchar_t));
        if (p == NULL) die("out of memory", 0);
        b->buf = p;
        b->cap = newCap;
    }
    b->buf[b->len++] = c;
    b->buf[b->len] = L'\0';
}

static void wb_repeat(WBuf *b, wchar_t c, size_t n)
{
    for (size_t i = 0; i < n; i++) wb_push(b, c);
}

/*
 * 按 MSVC CRT / CommandLineToArgvW 规则追加一个参数（与 src/shared/protocol-utils.ts 的 escapeWinMsvcArg 同一算法）：
 * 不含空白和双引号的非空参数原样追加；否则整体加双引号，紧挨双引号的反斜杠加倍再加一个，末尾反斜杠加倍。
 */
static void append_quoted_arg(WBuf *b, const wchar_t *arg)
{
    if (arg[0] != L'\0' && wcspbrk(arg, L" \t\n\v\"") == NULL) {
        for (const wchar_t *p = arg; *p; p++) wb_push(b, *p);
        return;
    }
    wb_push(b, L'"');
    size_t backslashes = 0;
    for (const wchar_t *p = arg; *p; p++) {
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

/* 由 argv 组装目标命令行：程序路径 + 各参数，全部按 MSVC 规则转义。 */
static wchar_t *build_command_line(wchar_t **targetArgv, int targetArgc)
{
    WBuf b = { NULL, 0, 0 };
    for (int i = 0; i < targetArgc; i++) {
        if (i > 0) wb_push(&b, L' ');
        append_quoted_arg(&b, targetArgv[i]);
    }
    if (b.len >= 32767) die("command line too long (max 32767 chars)", 0);
    return b.buf;
}

/* 只接受真实 .exe 的绝对路径，且文件存在（拒绝 .cmd/.bat 等，防 BatBadBut 注入）。 */
static void require_real_exe(const wchar_t *path)
{
    size_t n = wcslen(path);
    int absolute = (n >= 3 && iswalpha(path[0]) && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/')) ||
                   (n >= 2 && path[0] == L'\\' && path[1] == L'\\');
    if (!absolute) die("target must be an absolute path", 0);
    if (n < 4 || _wcsicmp(path + n - 4, L".exe") != 0) die("target must be a real .exe (.cmd/.bat refused)", 0);
    DWORD attrs = GetFileAttributesW(path);
    if (attrs == INVALID_FILE_ATTRIBUTES) die("target .exe not found", GetLastError());
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) die("target is a directory", 0);
}

/* 准备只含指定句柄的继承白名单；返回 NULL 表示无可继承句柄。调用方负责 free_attr_list。 */
static LPPROC_THREAD_ATTRIBUTE_LIST make_handle_list_attr(HANDLE *handles, DWORD count)
{
    if (count == 0) return NULL;
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    LPPROC_THREAD_ATTRIBUTE_LIST attr = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(GetProcessHeap(), 0, size);
    if (attr == NULL) die("out of memory", 0);
    if (!InitializeProcThreadAttributeList(attr, 1, 0, &size)) die("InitializeProcThreadAttributeList failed", GetLastError());
    if (!UpdateProcThreadAttribute(attr, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, count * sizeof(HANDLE), NULL, NULL)) {
        die("UpdateProcThreadAttribute failed", GetLastError());
    }
    return attr;
}

static void free_attr_list(LPPROC_THREAD_ATTRIBUTE_LIST attr)
{
    if (attr == NULL) return;
    DeleteProcThreadAttributeList(attr);
    HeapFree(GetProcessHeap(), 0, attr);
}

/* 把句柄设为可继承并加入白名单（去重；控制台伪句柄等设不上的直接跳过）。 */
static void add_inheritable(HANDLE h, HANDLE *list, DWORD *count)
{
    if (h == NULL || h == INVALID_HANDLE_VALUE) return;
    for (DWORD i = 0; i < *count; i++) {
        if (list[i] == h) return;
    }
    if (!SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) return;
    list[(*count)++] = h;
}

/* ---------------- 模式一：每任务进程笼子 ---------------- */

typedef struct {
    HANDLE parent;
    HANDLE job;
} WatchCtx;

static DWORD WINAPI watch_parent(LPVOID param)
{
    WatchCtx *ctx = (WatchCtx *)param;
    WaitForSingleObject(ctx->parent, INFINITE);
    TerminateJobObject(ctx->job, 1);
    ExitProcess(1);
}

static DWORD parse_pid(const wchar_t *s)
{
    if (s[0] == L'\0') die("--parent-pid needs a number", 0);
    unsigned long long v = 0;
    for (const wchar_t *p = s; *p; p++) {
        if (*p < L'0' || *p > L'9') die("--parent-pid must be digits", 0);
        v = v * 10 + (unsigned long long)(*p - L'0');
        if (v > 0xFFFFFFFFull) die("--parent-pid out of range", 0);
    }
    if (v == 0) die("--parent-pid must be > 0", 0);
    return (DWORD)v;
}

static int run_guarded(DWORD parentPid, const wchar_t *jobName, wchar_t **targetArgv, int targetArgc)
{
    require_real_exe(targetArgv[0]);

    /* 1. 父进程自检：仍在运行，且早于自身创建（PID 未被复用）。 */
    HANDLE parent = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, parentPid);
    if (parent == NULL) die("cannot open parent process", GetLastError());
    FILETIME pc, pe, pk, pu, sc, se, sk, su;
    if (!GetProcessTimes(parent, &pc, &pe, &pk, &pu)) die("GetProcessTimes(parent) failed", GetLastError());
    if (!GetProcessTimes(GetCurrentProcess(), &sc, &se, &sk, &su)) die("GetProcessTimes(self) failed", GetLastError());
    if (CompareFileTime(&pc, &sc) >= 0) die("parent pid was reused (parent created after job-guard)", 0);
    if (WaitForSingleObject(parent, 0) == WAIT_OBJECT_0) die("parent process already exited", 0);

    /* 2. 不可继承的 Job：句柄只在本进程，job-guard 一死 Job 关闭，KILL_ON_JOB_CLOSE 必定触发。 */
    HANDLE job = CreateJobObjectW(NULL, jobName);
    if (job == NULL) die("CreateJobObjectW failed", GetLastError());
    /* 同名对象已存在时拿到的是别人的 Job：绝不往里塞目标进程。 */
    if (jobName != NULL && GetLastError() == ERROR_ALREADY_EXISTS) die("job name already in use", 0);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
    ZeroMemory(&limits, sizeof(limits));
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
        die("SetInformationJobObject failed", GetLastError());
    }

    /* 3. 目标只继承三个 stdio 句柄。 */
    HANDLE stdHandles[3] = { GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE) };
    HANDLE inheritList[3];
    DWORD inheritCount = 0;
    for (int i = 0; i < 3; i++) add_inheritable(stdHandles[i], inheritList, &inheritCount);

    STARTUPINFOEXW si;
    ZeroMemory(&si, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = stdHandles[0];
    si.StartupInfo.hStdOutput = stdHandles[1];
    si.StartupInfo.hStdError = stdHandles[2];
    si.lpAttributeList = make_handle_list_attr(inheritList, inheritCount);

    wchar_t *cmdLine = build_command_line(targetArgv, targetArgc);
    DWORD flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | (si.lpAttributeList ? EXTENDED_STARTUPINFO_PRESENT : 0);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    if (!CreateProcessW(targetArgv[0], cmdLine, NULL, NULL, inheritCount > 0, flags, NULL, NULL, &si.StartupInfo, &pi)) {
        die("CreateProcessW(target) failed", GetLastError());
    }
    free_attr_list(si.lpAttributeList);
    free(cmdLine);

    if (!AssignProcessToJobObject(job, pi.hProcess)) {
        DWORD err = GetLastError();
        TerminateProcess(pi.hProcess, EXIT_GUARD_ERROR);
        die("AssignProcessToJobObject failed", err);
    }
    if (ResumeThread(pi.hThread) == (DWORD)-1) {
        DWORD err = GetLastError();
        TerminateJobObject(job, EXIT_GUARD_ERROR);
        die("ResumeThread failed", err);
    }
    CloseHandle(pi.hThread);

    /* 4. 监控父进程；主线程等目标退出并透传退出码。 */
    static WatchCtx ctx;
    ctx.parent = parent;
    ctx.job = job;
    HANDLE watcher = CreateThread(NULL, 0, watch_parent, &ctx, 0, NULL);
    if (watcher == NULL) {
        DWORD err = GetLastError();
        TerminateJobObject(job, EXIT_GUARD_ERROR);
        die("CreateThread(watch_parent) failed", err);
    }

    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD exitCode = 1;
    if (!GetExitCodeProcess(pi.hProcess, &exitCode)) exitCode = 1;
    TerminateJobObject(job, exitCode); /* 目标已退出：清掉它留下的子孙 */
    ExitProcess(exitCode);
}

/* ---------------- 模式二：独立脱离启动 ---------------- */

static int run_detached(wchar_t **targetArgv, int targetArgc)
{
    require_real_exe(targetArgv[0]);

    SECURITY_ATTRIBUTES sa = { sizeof(SECURITY_ATTRIBUTES), NULL, TRUE };
    HANDLE nulIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
    HANDLE nulOut = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
    if (nulIn == INVALID_HANDLE_VALUE || nulOut == INVALID_HANDLE_VALUE) die("cannot open NUL", GetLastError());

    HANDLE inheritList[2] = { nulIn, nulOut };
    STARTUPINFOEXW si;
    ZeroMemory(&si, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = nulIn;
    si.StartupInfo.hStdOutput = nulOut;
    si.StartupInfo.hStdError = nulOut;
    si.lpAttributeList = make_handle_list_attr(inheritList, 2);

    wchar_t *cmdLine = build_command_line(targetArgv, targetArgc);
    DWORD baseFlags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT;
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    int fallback = 0;
    BOOL ok = CreateProcessW(targetArgv[0], cmdLine, NULL, NULL, TRUE, baseFlags | CREATE_BREAKAWAY_FROM_JOB, NULL, NULL,
                             &si.StartupInfo, &pi);
    if (!ok && GetLastError() == ERROR_ACCESS_DENIED) {
        fallback = 1;
        ok = CreateProcessW(targetArgv[0], cmdLine, NULL, NULL, TRUE, baseFlags, NULL, NULL, &si.StartupInfo, &pi);
    }
    if (!ok) die("CreateProcessW(detached target) failed", GetLastError());
    free_attr_list(si.lpAttributeList);
    free(cmdLine);

    if (fallback) printf("DETACH_FALLBACK=1\n");
    printf("CHILD_PID=%lu\n", (unsigned long)pi.dwProcessId);
    fflush(stdout);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
}

/* ---------------- 模式三：独立新控制台 ---------------- */

static int run_new_console(wchar_t **targetArgv, int targetArgc, int hidden)
{
    require_real_exe(targetArgv[0]);

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);

    wchar_t *cmdLine = build_command_line(targetArgv, targetArgc);
    DWORD baseFlags = hidden ? CREATE_NO_WINDOW : CREATE_NEW_CONSOLE; /* 不加进程组标志：原生 CLI 要能收到 Ctrl+C */
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    BOOL ok = CreateProcessW(targetArgv[0], cmdLine, NULL, NULL, FALSE, baseFlags | CREATE_BREAKAWAY_FROM_JOB, NULL, NULL, &si, &pi);
    if (!ok && GetLastError() == ERROR_ACCESS_DENIED) {
        ok = CreateProcessW(targetArgv[0], cmdLine, NULL, NULL, FALSE, baseFlags, NULL, NULL, &si, &pi);
    }
    if (!ok) die("CreateProcessW(new console target) failed", GetLastError());
    free(cmdLine);

    printf("CHILD_PID=%lu\n", (unsigned long)pi.dwProcessId);
    fflush(stdout);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
}

/* ---------------- 模式四：入站连接进程组守卫 ---------------- */

#define MAX_JOB_NAME 200
#define MAX_ACTIVE_JOBS 1024
#define MAX_LINE 512
#define LOOPBACK_ADDR 0x0100007Fu /* 127.0.0.1 的网络字节序 */

/*
 * 活动表只记名字，不长期持有句柄：KILL_ON_JOB_CLOSE 要等 Job 的最后一个句柄关闭才触发，
 * 守卫若常驻握着查询句柄，强杀 job-guard 后整棵子进程树就不会被销毁。CHECK 时临时打开、查完即关。
 * 顺带消除竞态：ADD 可以早于 Job 创建（那时目标进程还不存在，也就不可能发起连接）。
 */
static wchar_t g_jobs[MAX_ACTIVE_JOBS][MAX_JOB_NAME + 1];
static size_t g_jobCount = 0;

static size_t find_job(const wchar_t *name)
{
    for (size_t i = 0; i < g_jobCount; i++) {
        if (wcscmp(g_jobs[i], name) == 0) return i;
    }
    return (size_t)-1;
}

static void reply_line(const char *text)
{
    fputs(text, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static void reply_error(const char *what, DWORD win32Error)
{
    printf("ERR %s (Win32 error %lu)\n", what, (unsigned long)win32Error);
    fflush(stdout);
}

static int parse_job_name(const char *arg, wchar_t *name)
{
    return MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, arg, -1, name, MAX_JOB_NAME + 1) > 1;
}

static void cmd_add(const char *arg)
{
    wchar_t name[MAX_JOB_NAME + 1];
    if (!parse_job_name(arg, name)) {
        reply_error("bad job name", GetLastError());
        return;
    }
    if (find_job(name) == (size_t)-1) {
        if (g_jobCount >= MAX_ACTIVE_JOBS) {
            reply_error("too many jobs", 0);
            return;
        }
        wcscpy_s(g_jobs[g_jobCount++], MAX_JOB_NAME + 1, name);
    }
    reply_line("OK");
}

static void cmd_del(const char *arg)
{
    wchar_t name[MAX_JOB_NAME + 1];
    if (parse_job_name(arg, name)) {
        size_t i = find_job(name);
        if (i != (size_t)-1 && i != --g_jobCount) wcscpy_s(g_jobs[i], MAX_JOB_NAME + 1, g_jobs[g_jobCount]);
    }
    reply_line("OK");
}

/* 找发起这条回环连接的一端：localPort == 客户端端口且 remotePort == 我们的监听端口。返回 0 表示没找到。 */
static DWORD find_client_pid(DWORD clientPort, DWORD listenPort, DWORD *error)
{
    *error = NO_ERROR;
    DWORD size = 0;
    MIB_TCPTABLE_OWNER_PID *table = NULL;
    DWORD rc = ERROR_INSUFFICIENT_BUFFER;
    /* 连接表在两次调用之间可能变大，重试几次。 */
    for (int attempt = 0; attempt < 8 && rc == ERROR_INSUFFICIENT_BUFFER; attempt++) {
        free(table);
        table = NULL;
        if (size > 0) {
            size += 4096;
            table = (MIB_TCPTABLE_OWNER_PID *)malloc(size);
            if (table == NULL) die("out of memory", 0);
        }
        rc = GetExtendedTcpTable(table, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
    }
    if (rc != NO_ERROR || table == NULL) {
        *error = rc != NO_ERROR ? rc : ERROR_INVALID_DATA;
        free(table);
        return 0;
    }
    DWORD pid = 0;
    for (DWORD i = 0; i < table->dwNumEntries; i++) {
        const MIB_TCPROW_OWNER_PID *row = &table->table[i];
        if (row->dwLocalAddr == LOOPBACK_ADDR && row->dwRemoteAddr == LOOPBACK_ADDR &&
            (DWORD)ntohs((u_short)row->dwLocalPort) == clientPort &&
            (DWORD)ntohs((u_short)row->dwRemotePort) == listenPort) {
            pid = row->dwOwningPid;
            break;
        }
    }
    free(table);
    return pid;
}

static DWORD parse_port(const char *s)
{
    DWORD v = 0;
    if (*s == '\0') return 0;
    for (; *s; s++) {
        if (*s < '0' || *s > '9') return 0;
        v = v * 10 + (DWORD)(*s - '0');
        if (v > 65535) return 0;
    }
    return v;
}

static void cmd_check(const char *arg, DWORD listenPort)
{
    DWORD clientPort = parse_port(arg);
    if (clientPort == 0) {
        reply_error("bad port", 0);
        return;
    }
    DWORD error = NO_ERROR;
    DWORD pid = find_client_pid(clientPort, listenPort, &error);
    if (error != NO_ERROR) {
        reply_error("GetExtendedTcpTable failed", error);
        return;
    }
    int blocked = 0;
    if (pid != 0 && g_jobCount > 0) {
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        DWORD openError = process == NULL ? GetLastError() : NO_ERROR;
        DWORD exitCode = STILL_ACTIVE;
        /* 发完请求就退出的进程无从核实：按查不到连接处理（pid=0），由调用方拒绝。 */
        if (openError == ERROR_INVALID_PARAMETER ||
            (process != NULL && GetExitCodeProcess(process, &exitCode) && exitCode != STILL_ACTIVE)) {
            pid = 0;
        }
        if (process != NULL) { /* 打不开的（拒绝访问）是别的用户 / 受保护进程，不可能是我们的子代理 */
            for (size_t i = 0; i < g_jobCount && !blocked; i++) {
                HANDLE job = OpenJobObjectW(JOB_OBJECT_QUERY, FALSE, g_jobs[i]);
                if (job == NULL) {
                    DWORD err = GetLastError();
                    if (err == ERROR_FILE_NOT_FOUND) continue; /* 尚未创建或已销毁 */
                    CloseHandle(process);
                    reply_error("OpenJobObjectW failed", err);
                    return;
                }
                BOOL inJob = FALSE;
                if (IsProcessInJob(process, job, &inJob) && inJob) blocked = 1;
                CloseHandle(job);
            }
            CloseHandle(process);
        }
    }
    printf("%s %lu\n", blocked ? "BLOCK" : "ALLOW", (unsigned long)pid);
    fflush(stdout);
}

static int run_conn_guard(const wchar_t *portArg)
{
    DWORD listenPort = 0;
    for (const wchar_t *p = portArg; *p; p++) {
        if (*p < L'0' || *p > L'9') die("--conn-guard needs a port number", 0);
        listenPort = listenPort * 10 + (DWORD)(*p - L'0');
        if (listenPort > 65535) die("--conn-guard port out of range", 0);
    }
    if (listenPort == 0) die("--conn-guard port must be > 0", 0);

    char line[MAX_LINE];
    while (fgets(line, sizeof(line), stdin) != NULL) {
        line[strcspn(line, "\r\n")] = '\0';
        if (strncmp(line, "ADD ", 4) == 0) cmd_add(line + 4);
        else if (strncmp(line, "DEL ", 4) == 0) cmd_del(line + 4);
        else if (strncmp(line, "CHECK ", 6) == 0) cmd_check(line + 6, listenPort);
        else reply_error("unknown command", 0);
    }
    return 0;
}

/* ---------------- 模式五：进程快照枚举 ---------------- */

static int run_list_processes(void)
{
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) {
        die("CreateToolhelp32Snapshot failed", GetLastError());
    }

    PROCESSENTRY32W pe;
    ZeroMemory(&pe, sizeof(pe));
    pe.dwSize = sizeof(pe);
    if (!Process32FirstW(snap, &pe)) {
        DWORD err = GetLastError();
        CloseHandle(snap);
        if (err == ERROR_NO_MORE_FILES) {
            fflush(stdout);
            return 0;
        }
        die("Process32FirstW failed", err);
    }

    do {
        char exeUtf8[MAX_PATH * 4];
        int n = WideCharToMultiByte(CP_UTF8, 0, pe.szExeFile, -1, exeUtf8, (int)sizeof(exeUtf8), NULL, NULL);
        if (n <= 0) {
            exeUtf8[0] = '\0';
        }
        printf("%lu\t%lu\t%s\n",
               (unsigned long)pe.th32ProcessID,
               (unsigned long)pe.th32ParentProcessID,
               exeUtf8);
    } while (Process32NextW(snap, &pe));

    DWORD lastErr = GetLastError();
    CloseHandle(snap);
    if (lastErr != ERROR_NO_MORE_FILES && lastErr != NO_ERROR) {
        die("Process32NextW failed", lastErr);
    }
    fflush(stdout);
    return 0;
}

/* ---------------- 入口 ---------------- */

static __declspec(noreturn) void usage(void)
{
    die("usage: job-guard.exe --parent-pid <pid> [--job-name <name>] -- <real.exe> [args...]  |  job-guard.exe --conn-guard <port>  |  job-guard.exe --detach-launch -- <real.exe> [args...]  |  job-guard.exe --new-console [--hidden] -- <real.exe> [args...]  |  job-guard.exe --list-processes", 0);
}

int wmain(int argc, wchar_t **argv)
{
    if (argc == 2 && wcscmp(argv[1], L"--list-processes") == 0) {
        return run_list_processes();
    }
    if (argc >= 4 && wcscmp(argv[1], L"--detach-launch") == 0 && wcscmp(argv[2], L"--") == 0) {
        return run_detached(argv + 3, argc - 3);
    }
    if (argc >= 4 && wcscmp(argv[1], L"--new-console") == 0) {
        int hidden = wcscmp(argv[2], L"--hidden") == 0;
        int sep = hidden ? 3 : 2;
        if (argc >= sep + 2 && wcscmp(argv[sep], L"--") == 0) {
            return run_new_console(argv + sep + 1, argc - sep - 1, hidden);
        }
    }
    if (argc == 3 && wcscmp(argv[1], L"--conn-guard") == 0) {
        return run_conn_guard(argv[2]);
    }
    if (argc >= 5 && wcscmp(argv[1], L"--parent-pid") == 0) {
        if (wcscmp(argv[3], L"--") == 0) return run_guarded(parse_pid(argv[2]), NULL, argv + 4, argc - 4);
        if (argc >= 7 && wcscmp(argv[3], L"--job-name") == 0 && wcscmp(argv[5], L"--") == 0) {
            if (argv[4][0] == L'\0') die("--job-name must not be empty", 0);
            return run_guarded(parse_pid(argv[2]), argv[4], argv + 6, argc - 6);
        }
    }
    usage();
}
