package ledger

import "testing"

func TestSingle(t *testing.T) {
	if !Verify([]string{"上海", "北京"}) {
		t.Fatal("single page mismatch")
	}
}
