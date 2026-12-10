//go:build linux

package main

import (
	"net"

	mdvsock "github.com/mdlayher/vsock"
)

func listenVsock(port uint32) (net.Listener, error) {
	return mdvsock.Listen(port, nil)
}

func dialHostVsock(port uint32) (net.Conn, error) {
	return mdvsock.Dial(mdvsock.Host, port, nil)
}
