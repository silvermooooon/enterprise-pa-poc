package vsock

import (
	"net"
	"testing"
)

func TestFrameRoundTripAndCallConn(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	go func() {
		var req Request
		if err := ReadFrame(c2, &req); err != nil {
			return
		}
		_ = WriteFrame(c2, &Response{
			ID:     req.ID,
			OK:     true,
			Result: []byte(`{"ok":true,"pid":42,"hostname":"vm-test"}`),
		})
	}()

	var res HealthResult
	if err := CallConn(c1, "health", nil, &res); err != nil {
		t.Fatalf("CallConn: %v", err)
	}
	if !res.OK || res.PID != 42 || res.Hostname != "vm-test" {
		t.Fatalf("unexpected health result: %+v", res)
	}
}
