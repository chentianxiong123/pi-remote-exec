package disk

import (
	"context"
	"strconv"
	"strings"
)

// Enumerate 枚举所有物理盘（跳过 loop/zram）。
// 纯函数：通过 src 接口读 /sys，不直接碰文件系统。
func Enumerate(ctx context.Context, src DiskSource) []Disk {
	_ = ctx
	entries, err := src.ReadDir("/sys/block")
	if err != nil {
		return nil
	}
	var out []Disk
	for _, name := range entries {
		if strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "zram") {
			continue
		}
		if d, ok := parse(src, name); ok {
			out = append(out, d)
		}
	}
	return out
}

func parse(src DiskSource, name string) (Disk, bool) {
	b := "/sys/block/" + name
	model, _ := src.ReadFile(b + "/device/model")
	size, _ := src.ReadFile(b + "/size")
	rot, _ := src.ReadFile(b + "/queue/rotational")
	stat, _ := src.ReadFile(b + "/stat")

	sz := uint64(0)
	if v, _ := strconv.ParseUint(strings.TrimSpace(size), 10, 64); true {
		sz = v
	}
	d := Disk{
		Name:   name,
		Model:  strings.TrimSpace(model),
		SizeGB: float64(sz) * 512 / (1024 * 1024 * 1024),
	}
	if rot == "1" {
		d.Type = "hdd"
	} else {
		d.Type = "ssd"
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

	// NVMe 温度
	if hw, err := src.ReadDir(b + "/device"); err == nil {
		for _, h := range hw {
			if strings.HasPrefix(h, "hwmon") {
				if t, err := src.ReadFile(b + "/device/" + h + "/temp1_input"); err == nil {
					if v, _ := strconv.ParseFloat(t, 64); v > 0 {
						d.Temp = v / 1000
					}
					break
				}
			}
		}
	}

	if d.SizeGB == 0 {
		return d, false
	}
	return d, true
}
