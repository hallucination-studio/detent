package ledger

import "testing"

func TestSingle(t *testing.T) {
	if !Verify([]string{"上海"}) {
		t.Fatal("single settlement failed")
	}
}
