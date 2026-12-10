package main

import (
	"flag"
	"log"
	"net/http"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:18082", "HTTP/WS listen address for cdp-proxy")
	upstream := flag.String("upstream", "ws://127.0.0.1:9222/devtools/browser", "Upstream Browser Cell CDP WebSocket URL")
	flag.Parse()

	log.SetPrefix("[cdp-proxy] ")
	p := NewCDPProxy(*upstream)
	log.Printf("listening on %s -> upstream %s (mode=%s)", *listen, *upstream, p.Mode())
	if err := http.ListenAndServe(*listen, p.Handler()); err != nil {
		log.Fatalf("cdp-proxy failed: %v", err)
	}
}
