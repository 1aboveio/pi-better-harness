#include <windows.h>

// No CRT. Both images have the same console entry point and write the same marker.
void entry(void) {
    DWORD written = 0;
#ifdef WITH_USER32
    if (!GetProcessWindowStation()) ExitProcess(41);
#endif
    if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "entry", 5, &written, NULL) || written != 5)
        ExitProcess(42);
    ExitProcess(29);
}
