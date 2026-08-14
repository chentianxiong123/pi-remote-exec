package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/smartdash/internal/disk"
	"github.com/smartdash/internal/smart"
)

var startTime = time.Now()

func main() {
	_, cancel := context.WithCancel(context.Background())
	defer cancel()

	mux := http.NewServeMux()
	mux.Handle("/static/", http.StripPrefix("/static/", http.FileServer(http.Dir("static"))))
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		serveAPI(w, r)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "/dashboard" {
			http.ServeFile(w, r, "static/index.html")
			return
		}
		http.NotFound(w, r)
	})

	log.Println("SmartDash -> http://localhost:8080")
	log.Fatal(http.ListenAndServe(":8080", mux))
}

func serveAPI(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/api/")
	switch {
	case path == "disks" && r.Method == "GET":
		raws := disk.Enumerate()
		results := make([]smart.SmartData, 0, len(raws))
		for _, d := range raws {
			results = append(results, smart.Scan(d))
		}
		json.NewEncoder(w).Encode(results)
	case path == "health" && r.Method == "GET":
		json.NewEncoder(w).Encode(map[string]interface{}{
			"status":   "ok",
			"uptime":   time.Since(startTime).String(),
			"disks":    len(disk.Enumerate()),
			"smartctl": smart.HasSmartctl(),
		})
	case path == "disk" && r.Method == "GET":
		name := r.URL.Query().Get("name")
		for _, d := range disk.Enumerate() {
			if d.Name == name {
				json.NewEncoder(w).Encode(smart.Scan(d))
				return
			}
		}
	default:
		http.NotFound(w, r)
	}
}
