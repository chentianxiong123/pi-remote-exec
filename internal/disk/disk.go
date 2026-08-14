package disk

import (
	"os"
	"strconv"
	"strings"
)

type Disk struct {
	Name    string  `json:"name"`
	Model   string  `json:"model"`
	SizeGB  float64 `json:"sizeGb"`
	Type    string  `json:"type"`
	RdCnt   uint64  `json:"rdCnt"`
	RdBytes uint64  `json:"rdBytes"`
	WrCnt   uint64  `json:"wrCnt"`
	WrBytes uint64  `json:"wrBytes"`
	Temp    float64 `json:"temp"`
}

func Enumerate() []Disk {
	entries, err := os.ReadDir("/sys/block")
	if err != nil { return nil }
	var out []Disk
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "loop") || strings.HasPrefix(e.Name(), "zram") {
			continue
		}
		if d, ok := parse(e.Name()); ok {
			out = append(out, d)
		}
	}
	return out
}

func parse(name string) (Disk, bool) {
	b := "/sys/block/" + name
	model, _ := read(b + "/device/model")
	size, _ := read(b + "/size")
	rot, _ := read(b + "/queue/rotational")
	stat, _ := read(b + "/stat")

	sz := uint64(0)
	if v, _ := strconv.ParseUint(strings.TrimSpace(size), 10, 64); true { sz = v }
	d := Disk{
		Name:  name,
		Model: strings.TrimSpace(model),
		SizeGB: float64(sz) * 512 / (1024 * 1024 * 1024),
		Type:  func() string { if rot == "1" { return "hdd" }; return "ssd" }(),
	}

	f := strings.Fields(stat)
	if len(f) >= 11 {
		d.RdCnt, _ = strconv.ParseUint(f[0], 10, 64)
		d.RdBytes, _ = strconv.ParseUint(f[2], 10, 64)
		d.RdBytes *= 512
		d.WrCnt, _ = strconv.ParseUint(f[4], 10, 64)
		d.WrBytes, _ = strconv.ParseUint(f[6], 10, 64)
		d.WrBytes *= 512
	}

	// NVMe temperature from sysfs hwmon
	if hw, err := os.ReadDir(b + "/device"); err == nil {
		for _, h := range hw {
			if strings.HasPrefix(h.Name(), "hwmon") {
				if t, err := read(b + "/device/" + h.Name() + "/temp1_input"); err == nil {
					if v, _ := strconv.ParseFloat(t, 64); v > 0 { d.Temp = v / 1000 }
					break
				}
			}
		}
	}

	if d.SizeGB == 0 { return d, false }
	return d, true
}

func read(p string) (string, error) {
	b, err := os.ReadFile(p)
	if err != nil { return "", err }
	return strings.TrimSpace(string(b)), nil
}
