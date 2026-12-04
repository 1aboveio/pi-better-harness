// Disposable x64 test fixture. The Node driver owns the profile and all test paths.
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <userenv.h>
#include <sddl.h>
#include <stdio.h>
#include <string>
#include <vector>
#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "advapi32.lib")

static int fail(const char* api, DWORD error = GetLastError()) {
    fprintf(stderr, "fixture %s: 0x%08lx\n", api, error);
    return 125;
}

// A single kernel call at each name distinguishes a denied namespace from a slow child.
static DWORD pipePair(const wchar_t* prefix) {
    std::wstring name = std::wstring(prefix) + std::to_wstring(GetCurrentProcessId());
    HANDLE server = CreateNamedPipeW(name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE |
        FILE_FLAG_OVERLAPPED | WRITE_DAC, PIPE_TYPE_BYTE | PIPE_WAIT, 1, 65536, 65536, 0, nullptr);
    if (server == INVALID_HANDLE_VALUE) return GetLastError();
    HANDLE client = CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE | WRITE_DAC,
        0, nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr);
    DWORD error = client == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_SUCCESS;
    if (client != INVALID_HANDLE_VALUE) CloseHandle(client);
    CloseHandle(server);
    return error;
}

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && wcscmp(argv[1], L"pipe-test") == 0) {
        HANDLE token;
        DWORD contained = 0, size = 0;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return fail("OpenProcessToken");
        if (!GetTokenInformation(token, TokenIsAppContainer, &contained, sizeof contained, &size))
            return fail("TokenIsAppContainer");
        CloseHandle(token);
        printf("{\"appContainer\":%lu,\"uvPipeError\":%lu,\"localPipeError\":%lu}\n", contained,
            pipePair(L"\\\\?\\pipe\\uv\\harness-"), pipePair(L"\\\\.\\pipe\\LOCAL\\harness-"));
        return 0;
    }
    if (argc < 3) return 125;
    const wchar_t* profile = argv[2];
    PSID sid = nullptr;
    if (wcscmp(argv[1], L"create") == 0) {
        HRESULT hr = CreateAppContainerProfile(profile, profile, profile, nullptr, 0, &sid);
        if (FAILED(hr)) return fail("CreateAppContainerProfile", hr);
        LPWSTR stringSid = nullptr;
        if (!ConvertSidToStringSidW(sid, &stringSid)) return fail("ConvertSidToStringSidW");
        wprintf(L"%ls\n", stringSid);
        LocalFree(stringSid);
        FreeSid(sid);
        return 0;
    }
    if (wcscmp(argv[1], L"delete") == 0) {
        HRESULT hr = DeleteAppContainerProfile(profile);
        return SUCCEEDED(hr) ? 0 : fail("DeleteAppContainerProfile", hr);
    }
    if (argc != 6 || wcscmp(argv[1], L"run") != 0) return 125;
    HRESULT hr = DeriveAppContainerSidFromAppContainerName(profile, &sid);
    if (FAILED(hr)) return fail("DeriveAppContainerSidFromAppContainerName", hr);
    SECURITY_CAPABILITIES capabilities = {};
    capabilities.AppContainerSid = sid;
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) return fail("CreateJobObjectW");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits))
        return fail("SetInformationJobObject");

    STARTUPINFOEXW si = {};
    si.StartupInfo.cb = sizeof si;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    HANDLE handles[] = {GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE)};
    for (HANDLE handle : handles)
        if (!SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) return fail("SetHandleInformation");
    si.StartupInfo.hStdInput = handles[0];
    si.StartupInfo.hStdOutput = handles[1];
    si.StartupInfo.hStdError = handles[2];
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 3, 0, &size);
    std::vector<BYTE> storage(size);
    si.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    if (!InitializeProcThreadAttributeList(si.lpAttributeList, 3, 0, &size)) return fail("InitializeProcThreadAttributeList");
    if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &capabilities, sizeof capabilities, nullptr, nullptr)) return fail("SECURITY_CAPABILITIES");
    if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        handles, sizeof handles, nullptr, nullptr)) return fail("HANDLE_LIST");
    if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
        &job, sizeof job, nullptr, nullptr)) return fail("JOB_LIST");
    // Only the fixed fixture executable, script path and mode enter this command line.
    // Skip Node's main-file realpath walk to measure the workload independently
    // from the denied lstat of the volume root. Only the read-granted fixture is loaded.
    std::wstring command = L"\"" + std::wstring(argv[3]) +
        L"\" --input-type=module -e \"await import('data:text/javascript;base64,' + "
        L"(await import('node:fs')).readFileSync(process.argv[1]).toString('base64'))\" \"" +
        argv[4] + L"\" \"" + argv[5] + L"\"";
    if (wcscmp(argv[5], L"pipe-test") == 0) command = L"\"" + std::wstring(argv[3]) + L"\" pipe-test";
    PROCESS_INFORMATION pi = {};
    BOOL ok = CreateProcessW(argv[3], &command[0], nullptr, nullptr, TRUE, EXTENDED_STARTUPINFO_PRESENT,
                             nullptr, nullptr, &si.StartupInfo, &pi);
    if (!ok) return fail("CreateProcessW");
    DeleteProcThreadAttributeList(si.lpAttributeList);
    FreeSid(sid);
    CloseHandle(pi.hThread);
    DWORD code = 0;
    DWORD wait = WaitForSingleObject(pi.hProcess, 12000);
    if (wait == WAIT_TIMEOUT) code = 124;
    else if (wait != WAIT_OBJECT_0 || !GetExitCodeProcess(pi.hProcess, &code)) return fail("wait/get exit");
    CloseHandle(pi.hProcess);
    CloseHandle(job);
    return static_cast<int>(code);
}
