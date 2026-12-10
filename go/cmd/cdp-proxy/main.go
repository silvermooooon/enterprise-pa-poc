package main

import (
	"flag"
	"log"
	"net/http"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:18082", "HTTP/WS listen address for cdp-proxy")
	upstream := flag.String("upstream", "ws://127.0.0.1:9222/devtools/browser", "Upstream Browser Cell CDP WebSocket URL")
	upstreamHTTP := flag.String("upstream-http", "", "Upstream Browser Cell CDP HTTP host:port (from sandboxd bridge)")
	upstreamVNC := flag.String("upstream-vnc", "", "Upstream Browser Cell RFB/VNC TCP host:port (from sandboxd bridge)")
	flag.Parse()

	log.SetPrefix("[cdp-proxy] ")
	p := NewCDPProxyFull(*upstream, *upstreamHTTP, *upstreamVNC)
	log.Printf("listening on %s (cdp_http=%s vnc=%s mode=%s)", *listen, *upstreamHTTP, *upstreamVNC, p.Mode())
	if err := http.ListenAndServe(*listen, p.Handler()); err != nil {
		log.Fatalf("cdp-proxy failed: %v", err)
	}
}
