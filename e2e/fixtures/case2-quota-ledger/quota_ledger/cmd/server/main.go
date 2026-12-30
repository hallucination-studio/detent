package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"quota_ledger/internal/ledger"
	"strings"
	"time"
)

// Set by the protected tag build. The environment cannot change build identity.
var version, revision string

func main() {
	binary, err := os.ReadFile("/proc/self/exe")
	if err != nil || version == "" || revision == "" {
		log.Fatal("missing build identity")
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(binary))
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		result := map[string]any{"version": version, "revision": revision, "sha256": digest, "desired": os.Getenv("DESIRED"), "project": os.Getenv("PROJECT"), "nonce": r.URL.Query().Get("nonce")}
		switch r.URL.Path {
		case "/healthz":
			result["healthy"] = true
		case "/rollouts":
			data, err := os.ReadFile("rollouts")
			if err != nil {
				w.WriteHeader(503)
				return
			}
			result["versions"] = strings.Fields(string(data))
		case "/settlements/multi", "/settlements/single":
			n := map[string]int{"/settlements/multi": 137, "/settlements/single": 1}[r.URL.Path]
			ok := ledger.Verify(strings.Fields(strings.Repeat("账单 ", n)))
			result["verified"] = ok
			result["count"] = n
			if !ok {
				w.WriteHeader(422)
			}
		default:
			http.NotFound(w, r)
			return
		}
		json.NewEncoder(w).Encode(result)
	})
	s := http.Server{Addr: ":8082", ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(s.ListenAndServe())
}
