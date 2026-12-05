package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"time"
)

func main() {
	switch os.Args[1] {
	case "pipe":
		_, readErr := os.ReadFile("private")
		writeErr := os.WriteFile("private", []byte("changed"), 0600)
		if !errors.Is(readErr, os.ErrPermission) || !errors.Is(writeErr, os.ErrPermission) {
			fmt.Fprint(os.Stderr, "unexpected private-file access", readErr, writeErr)
			os.Exit(21)
		}
		if err := os.WriteFile("allowed", []byte("written"), 0600); err != nil {
			panic(err)
		}
		if _, err := io.Copy(os.Stdout, os.Stdin); err != nil {
			panic(err)
		}
		fmt.Fprint(os.Stderr, "checked")
		os.Exit(37)
	case "network":
		c, err := net.DialTimeout("tcp4", "127.0.0.1:"+os.Args[2], 3*time.Second)
		if err != nil {
			fmt.Println("connect failed", err)
			return
		}
		c.Close()
		fmt.Println("connected")
	case "tree":
		c := exec.Command(os.Args[0], "child")
		if err := c.Start(); err != nil {
			panic(err)
		}
		time.Sleep(16 * time.Second)
	case "child":
		if err := os.WriteFile("live", []byte(strconv.Itoa(os.Getppid())+" "+strconv.Itoa(os.Getpid())), 0600); err != nil {
			panic(err)
		}
		time.Sleep(16 * time.Second)
	}
}
