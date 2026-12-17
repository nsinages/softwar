//go:build !linux

package main

// freeBytes on development machines (Windows/macOS): unknown, report plenty.
func freeBytes(string) (uint64, error) { return 1 << 40, nil }
