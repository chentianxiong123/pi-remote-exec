package sysfs

import "os/exec"

// Runner 调 smartctl 的真实实现。
type Runner struct{}

func NewRunner() Runner { return Runner{} }

func (Runner) Available() bool {
	_, err := exec.LookPath("smartctl")
	return err == nil
}

func (Runner) RunJSON(dev string) ([]byte, error) {
	return exec.Command("smartctl", "--json", dev).CombinedOutput()
}
