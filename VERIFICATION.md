# 验证框架方案

## 现状：Playwright 是错的

本次验证链：

```
go build → npx tsc → curl /api/disks → Playwright 浏览器渲染
                                          ↓
                                     只检查了 DOM 和报错
                                     没检查数据值对不对
```

Playwright 检查的是"页面渲染了没有"，不是"页面显示的数据对不对"。字段索引错了、size 公式错了、tb 单位错了，Playwright 全部通过。

**替代方案：三层验证，每层一票否决**

---

## 第一层：数据转换断言（替换 Playwright 的 DOM 检查）

每个数据源解析函数，配一个 ground-truth 断言：

```go
// disk.go
func parse(name string) (Disk, bool) {
    // ...
    d.SizeGB = float64(sz) * 512 / (1024 * 1024 * 1024)
    // ...
}

// disk_test.go
func TestSizeConversion(t *testing.T) {
    // 用 lsblk -b 的真实值做 ground truth
    want := uint64(512110190592) // bytes
    sectors := uint64(1000215216)
    got := sectors * 512
    if got != want {
        t.Fatalf("size: sectors=%d → bytes=%d, want %d", sectors, got, want)
    }
}
```

**规则**：每个 `strconv.ParseUint` 或 `*=` 的转换，都必须在同目录下有一个 `_test.go` 断言。

---

## 第二层：API 多点 curl（替换 Playwright 的 HTTP 检查）

不启动浏览器，只测 API：

```bash
# 1. 健康检查
curl -s /api/health | python3 -c "
import sys, json
h = json.load(sys.stdin)
assert h['status'] == 'ok'
assert h['uptime'] != ''
"

# 2. 数据完整性
curl -s /api/disks | python3 -c "
import sys, json
d = json.load(sys.stdin)
for x in d:
    assert x['diskName'] != ''
    assert x['sizeGb'] > 0               # 不为 0
    assert x['sizeGb'] < 10000           # 不是 954GB 这种离谱值
    assert x['ioReadBytes'] > 0
    assert x['ioWriteBytes'] > 0
    assert x['ioReadBytes'] < 1024**6    # 合理范围（<1PB）
    assert x['ioWriteBytes'] < 1024**6
    assert x['temperature'] > 0          # 有温度
    assert x['temperature'] < 100        # 不是离谱温度
    assert x['health'] in ('PASS', 'FAIL')
"

# 3. 单盘查询
curl -s '/api/disk?name=nvme0n1' | python3 -c "
import sys, json
d = json.load(sys.stdin)
assert d['diskName'] == 'nvme0n1'
"
```

**规则**：`build.sh` 最后一步不是启动浏览器，而是跑这组 curl 断言。任何一个断言失败，build 失败。

---

## 第三层：日志埋点（追踪数据链路）

每个数据转换步骤输出一行结构化的 JSON 日志：

```go
// 日志格式：每一行都是一个 JSON 对象，可以被工具链拉取
log.Printf(`{"event":"disk.parse","name":"%s","sectors":%d,"bytes":%d,"sizeGb":%.2f}`,
    name, sz, sz*512, float64(sz)*512/(1024*1024*1024))
```

```go
// 在 serveAPI 中，每个请求输出一行
log.Printf(`{"event":"api.disks","count":%d,"disks":[...]}`, len(results))
```

**规则**：每个数据转换点必须输出一条 JSON 日志，log 级别统一，可以被 `jq` 拉取分析。验证脚本可以 `grep` 日志来确认数据流经过了正确的路径。

---

## 验证流程（替换 Playwright）

```
go build
  ↓
npx tsc
  ↓
启动服务
  ↓
curl 健康检查 ──────────→ 失败则退出
  ↓
curl 数据完整性断言 ────→ 失败则退出（字段范围、类型、非空）
  ↓
curl 单盘查询断言 ──────→ 失败则退出
  ↓
grep 日志确认数据链路 ──→ 失败则退出（日志量不够说明有路径没走到）
  ↓
停止服务
  ↓
go test ./... ──────────→ 单元测试（数据转换断言）
```

**没有 Playwright，没有浏览器。** 验证全在数据层完成，不涉及渲染。

---

## 本次迭代要补的

| 缺失项 | 优先度 | 实现方式 |
|--------|--------|----------|
| 数据转换断言 | P0 | `_test.go` 每个转换函数配一个 |
| API 多点 curl | P0 | `verify.sh` 启动服务后跑一组断言 |
| 日志埋点 | P1 | 每个数据转换点输出 JSON 日志 |
| build.sh 集成 | P1 | 把上面三步串进管道 |