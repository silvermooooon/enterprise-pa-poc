//go:build !linux

package main

import (
	"fmt"
	"net"
)

func listenVsock(port uint32) (net.Listener, error) {
	return nil, fmt.Errorf("guest virtio-vsock listener is only supported on linux (port %d)", port)
}

func dialHostVsock(port uint32) (net.Conn, error) {
	return nil, fmt.Errorf("guest virtio-vsock dial is only supported on linux (port %d)", port)
}
