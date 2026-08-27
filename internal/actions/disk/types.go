package disk

// Disk 硬盘基础信息（来自 /sys/block，不含 SMART）。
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

// SmartData SMART 健康数据。
type SmartData struct {
	DiskName     string             `json:"diskName"`
	Model        string             `json:"model"`
	SizeGB       float64           `json:"sizeGb"`
	Type         string             `json:"type"`
	Health       string             `json:"health"`
	Temperature  float64            `json:"temperature"`
	PowerOnHours float64            `json:"powerOnHours"`
	TotalWritesGB float64           `json:"totalWritesGb"`
	Reallocated  uint64             `json:"reallocated"`
	WearLevel    uint16             `json:"wearLevel"`
	RdCnt        uint64             `json:"ioReadCnt"`
	RdBytes      uint64             `json:"ioReadBytes"`
	WrCnt        uint64             `json:"ioWriteCnt"`
	WrBytes      uint64             `json:"ioWriteBytes"`
	RawAttributes map[string]RawAttr `json:"rawAttributes"`
}

// RawAttr 单条 SMART 属性。
type RawAttr struct {
	ID      uint16 `json:"id"`
	Name    string `json:"name"`
	Value   int    `json:"value"`
	Worst   int    `json:"worst"`
	Raw     string `json:"raw"`
	Failure bool   `json:"failure"`
}

// DiskSource 出站适配契约：读 /sys/block 的能力。
// 实现者在 sysfs 包；测试可 mock，不碰真文件系统。
type DiskSource interface {
	ReadDir(path string) ([]string, error)
	ReadFile(path string) (string, error)
}

// SmartctlRunner 出站适配契约：调 smartctl 的能力。
type SmartctlRunner interface {
	Available() bool
	RunJSON(dev string) ([]byte, error)
}
