package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

func main() {
	var session uint32
	getSession := syscall.NewLazyDLL("kernel32.dll").NewProc("ProcessIdToSessionId")
	ok, _, _ := getSession.Call(uintptr(os.Getpid()), uintptr(unsafe.Pointer(&session)))
	if ok != 0 {
		fmt.Printf("session %d ", session)
	}
	libraries := []string{"crypt32.dll", "ws2_32.dll", "user32.dll", "dbghelp.dll", "advapi32.dll", "iphlpapi.dll", "userenv.dll", "shell32.dll", "ole32.dll", "winmm.dll", "kernel32.dll"}
	for _, name := range libraries {
		if len(os.Args) == 2 && os.Args[1] != name {
			continue
		}
		_, err := syscall.LoadDLL(filepath.Join(os.Getenv("SystemRoot"), "System32", name))
		if err != nil {
			fmt.Println(name, err)
			os.Exit(1)
		}
		fmt.Println(name, "ok")
	}
}
