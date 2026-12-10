package main

import (
	"crypto/x509"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/enterprise-pa/pa-core-poc/pkg/vault"
)

func main() {
	udsPath := flag.String("uds", "/tmp/pa-sentinel.sock", "Unix domain socket path for hypervisor-attested VM egress tunnels")
	adminListen := flag.String("admin-listen", "127.0.0.1:18081", "HTTP listen address for authd/approvals/audit control API")
	caCert := flag.String("ca-cert", "", "Sentinel MITM Root CA certificate PEM path")
	caKey := flag.String("ca-key", "", "Sentinel MITM Root CA private key PEM path")
	vaultPath := flag.String("vault-path", "", "Encrypted local vault JSON path")
	vaultKey := flag.String("vault-key", "pa-local-dev-vault-key-change-in-prod", "Master key for local AES-256-GCM vault")
	tunnelSecret := flag.String("tunnel-secret", "pa-sentinel-tunnel-secret", "Shared secret between sandboxd workers and sentinel-proxy")
	hostOverrides := flag.String("host-override", "", "Comma-separated host=ip:port overrides for test harness (e.g. api.good.local=127.0.0.1:19001)")
	allowUpstreams := flag.String("allow-upstream-addrs", "", "Comma-separated ip:port allowlist exempted from SSRF blocker for designated local test mocks ONLY")
	upstreamCA := flag.String("upstream-ca", "", "Optional extra Root CA PEM for upstream TLS verification")
	upstreamInsecure := flag.Bool("upstream-insecure", false, "Allow self-signed TLS certs on designated local test upstreams")
	approvalTimeout := flag.Duration("approval-timeout", 30*time.Second, "Timeout waiting for ESCALATE approval decision")
	flag.Parse()

	log.SetPrefix("[sentinel-proxy] ")
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)

	backend, err := vault.NewLocalEncryptedBackend(*vaultPath, []byte(*vaultKey))
	if err != nil {
		log.Fatalf("init vault backend: %v", err)
	}
	v := vault.NewVault(backend)

	var mitmCA *MITMCA
	if *caCert != "" && *caKey != "" {
		mitmCA, err = LoadMITMCA(*caCert, *caKey)
		if err != nil {
			log.Fatalf("load MITM CA: %v", err)
		}
	}

	var rootPool *x509.CertPool
	if *upstreamCA != "" {
		rootPool, _ = x509.SystemCertPool()
		if rootPool == nil {
			rootPool = x509.NewCertPool()
		}
		if pemBytes, err := os.ReadFile(*upstreamCA); err == nil {
			rootPool.AppendCertsFromPEM(pemBytes)
		}
	}

	overrides := make(map[string]string)
	for _, entry := range strings.Split(*hostOverrides, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if k, val, ok := strings.Cut(entry, "="); ok {
			overrides[strings.TrimSpace(k)] = strings.TrimSpace(val)
		}
	}

	var allowList []string
	for _, entry := range strings.Split(*allowUpstreams, ",") {
		if t := strings.TrimSpace(entry); t != "" {
			allowList = append(allowList, t)
		}
	}

	sp := NewSentinelProxy(SentinelConfig{
		Vault:            v,
		MITMCA:           mitmCA,
		TunnelSecret:     *tunnelSecret,
		SSRFGuard:        NewSSRFGuard(allowList),
		HostOverrides:    overrides,
		UpstreamRootCAs:  rootPool,
		UpstreamInsecure: *upstreamInsecure,
		ApprovalTimeout:  *approvalTimeout,
	})

	_ = os.Remove(*udsPath)
	udsLn, err := net.Listen("unix", *udsPath)
	if err != nil {
		log.Fatalf("listen uds %s: %v", *udsPath, err)
	}
	defer func() {
		_ = udsLn.Close()
		_ = os.Remove(*udsPath)
	}()

	go func() {
		log.Printf("tunnel UDS listening on %s", *udsPath)
		if err := sp.ServeTunnelUDS(udsLn); err != nil {
			log.Printf("tunnel UDS stopped: %v", err)
		}
	}()

	log.Printf("admin API listening on http://%s", *adminListen)
	if err := http.ListenAndServe(*adminListen, sp.AdminHandler()); err != nil {
		log.Fatalf("admin server error: %v", err)
	}
}
