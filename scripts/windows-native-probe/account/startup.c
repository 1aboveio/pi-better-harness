#include <windows.h>

// No CRT. Both images have the same console entry point and write the same marker.
void entry(void) {
    DWORD written = 0;
    WCHAR library[MAX_PATH];
    DWORD length = GetEnvironmentVariableW(L"PI344_PROBE_SYSTEM_DLL", library, MAX_PATH);
    if (length >= MAX_PATH) ExitProcess(ERROR_INVALID_PARAMETER);
    if (length && !LoadLibraryExW(library, NULL, LOAD_LIBRARY_SEARCH_SYSTEM32)) {
        ExitProcess(GetLastError());
    }
#ifdef WITH_USER32
    if (!GetProcessWindowStation()) ExitProcess(41);
#endif
    if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "entry", 5, &written, NULL) || written != 5)
        ExitProcess(42);
    ExitProcess(29);
}
