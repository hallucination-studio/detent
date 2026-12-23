package main

import (
	"encoding/json"
	"net/http"
	"os"
	"quota_ledger/internal/ledger"
	"strings"
)

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		size := map[string]int{"/settlements/multi": 137, "/settlements/single": 3}[r.URL.Path]
		if size == 0 && r.URL.Path != "/healthz" {
			http.NotFound(w, r)
			return
		}
		batch := strings.Fields(strings.Repeat("账单 ", size))
		ok := ledger.Verify(batch)
		if !ok {
			w.WriteHeader(422)
		}
		json.NewEncoder(w).Encode(map[string]interface{}{"verified": ok, "count": size, "version": os.Getenv("VERSION"), "pid": os.Getpid()})
	})
	panic(http.ListenAndServe(":8082", nil))
}
