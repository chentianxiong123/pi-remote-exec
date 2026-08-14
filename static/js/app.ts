interface SmartData {
  diskName: string
  model: string
  sizeGb: number
  type: "hdd" | "ssd"
  health: "PASS" | "FAIL"
  temperature: number
  powerOnHours: number
  totalWritesGb: number
  reallocated: number
  wearLevel: number
  ioReadBytes: number
  ioWriteBytes: number
  rawAttributes: Record<string, RawAttr>
}

interface RawAttr {
  id: number
  name: string
  value: number
  worst: number
  raw: string
  failure: boolean
}

const HC: Record<string, string> = { PASS: "#10b981", FAIL: "#ef4444" }
const TI: Record<string, string> = { hdd: "💾", ssd: "⚡" }
const TL: Record<string, string> = { hdd: "HDD", ssd: "SSD" }
const AN: Record<number | string, string> = {
  5: "重分配扇区", 9: "通电时间", 194: "温度", 201: "磨损剩余",
  Reallocated_Sector_Ct: "重分配扇区", Power_On_Hours: "通电时间",
  Temperature: "温度", Wear_Level: "磨损剩余",
}

function fmt(v: number): string {
  if (v >= 1024) return (v / 1024).toFixed(1) + " TB"
  if (v >= 1) return v.toFixed(1) + " GB"
  return (v * 1024).toFixed(0) + " MB"
}
function fmtH(v: number): string {
  return v >= 8760 ? Math.round(v / 8760) + "y"
    : v >= 24 ? Math.round(v / 24) + "d"
    : v.toFixed(0) + "h"
}
function tb(v: number): string {
  const GB = 1024 * 1024 * 1024, MB = 1024 * 1024
  if (v >= GB * 1024) return (v / GB / 1024).toFixed(2) + " TB"
  if (v >= GB) return (v / GB).toFixed(2) + " GB"
  if (v >= MB) return (v / MB).toFixed(1) + " MB"
  return (v / 1024).toFixed(0) + " KB"
}

function render(sd: SmartData): string {
  const t = sd.temperature || 0
  const tC = t > 70 ? "#ef4444" : t > 55 ? "#f59e0b" : "#10b981"
  const tL = t > 0 ? t.toFixed(1) + "°C" : "--"
  const tc = HC[sd.health] || HC.PASS
  const pct = Math.min(100, Math.max(0, sd.wearLevel))
  const tb_ = (sd.ioReadBytes || 0) + (sd.ioWriteBytes || 0)
  const wP = tb_ > 0 ? Math.round(sd.ioWriteBytes / tb_ * 100) : 0
  const rP = 100 - wP

  const attrs = Object.keys(sd.rawAttributes || {})
    .map(k => {
      const a = sd.rawAttributes![k]
      const n = AN[a.id] || AN[a.name] || a.name
      const c = a.failure ? "danger" : a.value < 60 ? "warning" : ""
      const raw = (a.raw || "").length > 14 ? a.raw.slice(0, 14) + "…" : a.raw
      return `<div class="attr-row ${c}">
        <span class="text-slate-300">${n}</span>
        <span class="font-mono text-xs text-slate-500">${a.value}/${a.worst}</span>
        <span class="font-mono text-[10px] text-slate-600">${raw}</span>
      </div>`
    })
    .join("")

  return `<div class="disk-card glass round-2xl p-5 fade-in" data-disk="${sd.diskName}">
<div class="flex items-start justify-between mb-4">
<div class="flex items-center gap-3">
<span class="text-2xl">${TI[sd.type]}</span>
<div><h3 class="text-sm font-bold text-slate-200">/${sd.diskName}</h3>
<p class="text-xs text-slate-500">${sd.model || "—"}</p></div></div>
<span class="badge badge-sm" style="background:${tc}20;color:${tc};border-color:${tc}40">${sd.health === "PASS" ? "健康" : "故障"}</span>
</div>
<div class="grid grid-cols-3 gap-3 mb-4">
<div class="flex flex-col items-center">
<div class="gauge" style="--p:${pct};--g:${tc}"><div class="gauge-glow"></div>
<div class="text-center"><span class="metric-val text-lg" style="color:${tc}">${pct}%</span>
<div class="text-[9px] text-slate-500 mt-0.5">磨损剩余</div></div></div></div>
<div class="flex flex-col items-center">
<div class="gauge gauge-t" data-t="${t.toFixed(1)}" style="--p:${Math.min(100, t / 80 * 100)};--g:${tC}"><div class="gauge-glow"></div>
<div class="text-center"><span class="metric-val text-lg gauge-tv" style="color:${tC}">${tL}</span>
<div class="text-[9px] text-slate-500 mt-0.5">温度</div></div></div></div>
<div class="flex flex-col items-center">
<div class="gauge" style="--p:${Math.min(100, sd.powerOnHours / 500 * 100)};--g:#38bdf8"><div class="gauge-glow"></div>
<div class="text-center"><span class="metric-val text-lg text-sky-400">${fmtH(sd.powerOnHours || 0)}</span>
<div class="text-[9px] text-slate-500 mt-0.5">通电时间</div></div></div></div>
</div>
<div class="grid grid-cols-2 gap-3 mb-3">
<div class="stat-pill-card"><div class="text-[9px] text-slate-500 mb-1">容量</div>
<span class="text-sm font-bold">${fmt(sd.sizeGb)} <span class="text-[10px] text-slate-500">${TL[sd.type]}</span></span></div>
<div class="stat-pill-card"><div class="text-[9px] text-slate-500 mb-1">读写总字节</div>
<span class="text-sm font-bold stat-io"><span>${tb(sd.ioReadBytes)}</span> R / <span>${tb(sd.ioWriteBytes)}</span> W</span></div>
</div>
<div class="mb-3">
<div class="flex justify-between mb-1">
<span class="text-[10px] text-slate-500">读写比例</span>
<span class="text-[10px] font-mono text-slate-400">${rP}% R / ${wP}% W</span></div>
<div class="io-bar"><div class="io-bar-fill" style="width:${wP}%"></div></div></div>
<details class="details-open"><summary>SMART 原始属性 (${Object.keys(sd.rawAttributes || {}).length} 项)</summary>
<div class="mt-2 space-y-0.5 max-h-48 overflow-y-auto">${attrs}</div></details>
</div>`
}

async function update(): Promise<void> {
  const data: SmartData[] = await (await fetch("/api/disks")).json()
  const g = document.getElementById("disk-grid")!
  document.getElementById("disk-count")!.textContent = `${data.length} disks`

  if (g.querySelector(".disk-card")) {
    for (const d of data) {
      const card = g.querySelector(`[data-disk="${d.diskName}"]`)
      if (!card) continue
      const t = d.temperature || 0
      const tC = t > 70 ? "#ef4444" : t > 55 ? "#f59e0b" : "#10b981"
      const tL = t > 0 ? t.toFixed(1) + "°C" : "--"
      const gauge = card.querySelector<HTMLDivElement>(".gauge-t")
      if (gauge) {
        gauge.style.setProperty("--p", Math.min(100, t / 80 * 100).toString())
        gauge.style.setProperty("--g", tC)
        const tv = card.querySelector<HTMLSpanElement>(".gauge-tv")
        if (tv) { tv.textContent = tL; tv.style.color = tC }
      }
      const io = card.querySelector(".stat-io")
      if (io) {
        const spans = io.querySelectorAll("span")
        if (spans[0]) spans[0].textContent = tb(d.ioReadBytes)
        if (spans[1]) spans[1].textContent = tb(d.ioWriteBytes)
      }
      const total = (d.ioReadBytes || 0) + (d.ioWriteBytes || 0)
      const wP = total > 0 ? Math.round(d.ioWriteBytes / total * 100) : 0
      const bar = card.querySelector<HTMLDivElement>(".io-bar-fill")
      if (bar) bar.style.width = wP + "%"
    }
    const h = await (await fetch("/api/health")).json()
    document.getElementById("uptime")!.textContent = h.uptime
    return
  }

  g.innerHTML = data.map(render).join("")
    || '<div class="glass round-2xl p-8 text-center text-slate-500">未发现磁盘</div>'
  const h2 = await (await fetch("/api/health")).json()
  document.getElementById("uptime")!.textContent = h2.uptime
}

setInterval(update, 3000)
setInterval(() => { document.getElementById("footer-time")!.textContent = new Date().toLocaleTimeString() }, 1000)
update()
