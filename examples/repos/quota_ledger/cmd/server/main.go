package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"quota_ledger/internal/ledger"
	"runtime"
	"strings"
	"time"
)

// Set by the protected tag build. The environment cannot change build identity.
var version, revision string

func main() {
	// Linux production attests the running inode even if its path is replaced.
	path := "/proc/self/exe"
	if runtime.GOOS != "linux" {
		var err error
		path, err = os.Executable()
		if err != nil {
			log.Fatal("missing executable path")
		}
	}
	binary, err := os.ReadFile(path)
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
	address := os.Getenv("QUOTA_LISTEN_ADDR")
	if address == "" {
		address = ":8082"
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(listener.Addr().String())
	s := http.Server{ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(s.Serve(listener))
}
