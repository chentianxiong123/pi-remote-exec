package main

import (
	"log"
	"net/http"

	"github.com/smartdash/internal/server"
	"github.com/smartdash/internal/sysfs"
)

func main() {
	mux := http.NewServeMux()
	mux.Handle("/static/", http.StripPrefix("/static/", http.FileServer(http.Dir("static"))))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "/dashboard" {
			http.ServeFile(w, r, "static/index.html")
			return
		}
		http.NotFound(w, r)
	})

	// 显式组装：构造出站适配 → 注入入站适配 → 挂路由。
	server.RegisterHTTP(mux, server.Deps{
		Src:    sysfs.New(),
		Runner: sysfs.NewRunner(),
	})

	log.Println("SmartDash -> http://localhost:8080")
	log.Fatal(http.ListenAndServe(":8080", mux))
}
