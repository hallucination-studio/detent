package ledger

import (
	"crypto/sha256"
	"fmt"
	"strings"
)

func Verify(items []string) bool {
	raw := strings.Join(items, "")
	expected := sha256.Sum256([]byte(raw))
	h := sha256.New()
	for cursor := 0; cursor < len(items); cursor += 64 {
		end := cursor + 64
		if end > len(items) {
			end = len(items)
		}
		chunk := []byte(strings.Join(items[cursor:end], ""))
		if end < len(items) {
			chunk = chunk[:len([]rune(string(chunk)))]
		}
		h.Write(chunk)
	}
	return fmt.Sprintf("%x", expected) == fmt.Sprintf("%x", h.Sum(nil))
}
