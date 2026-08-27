package server

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/smartdash/internal/actions/disk"
)

var startTime = time.Now()

// Deps 入站适配所需依赖（由 main 显式注入）。
type Deps struct {
	Src    disk.DiskSource
	Runner disk.SmartctlRunner
}

// RegisterHTTP 挂 HTTP 路由（API 路径与原版一致，前端不断）。
func RegisterHTTP(mux *http.ServeMux, deps Deps) {
	mux.HandleFunc("/api/disks", func(w http.ResponseWriter, r *http.Request) {
		disks := disk.Enumerate(r.Context(), deps.Src)
		out := make([]disk.SmartData, 0, len(disks))
		for _, d := range disks {
			out = append(out, disk.Scan(r.Context(), d, deps.Runner))
		}
		writeJSON(w, out)
	})

	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		disks := disk.Enumerate(r.Context(), deps.Src)
		writeJSON(w, map[string]any{
			"status":   "ok",
			"uptime":   time.Since(startTime).String(),
			"disks":    len(disks),
			"smartctl": deps.Runner.Available(),
		})
	})

	mux.HandleFunc("/api/disk", func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Query().Get("name")
		for _, d := range disk.Enumerate(context.Background(), deps.Src) {
			if d.Name == name {
				writeJSON(w, disk.Scan(r.Context(), d, deps.Runner))
				return
			}
		}
		http.NotFound(w, r)
	})
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}
