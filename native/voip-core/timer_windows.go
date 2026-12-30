//go:build windows

package main

import "syscall"

func enableHighResTimer() func() {
	winmm := syscall.NewLazyDLL("winmm.dll")
	begin := winmm.NewProc("timeBeginPeriod")
	end := winmm.NewProc("timeEndPeriod")
	if err := winmm.Load(); err != nil {
		return func() {}
	}
	_, _, _ = begin.Call(1)
	return func() {
		_, _, _ = end.Call(1)
	}
}
