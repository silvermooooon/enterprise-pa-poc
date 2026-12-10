package vault

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func TestVaultIssueResolveAndFormats(t *testing.T) {
	ctx := context.Background()
	store := filepath.Join(t.TempDir(), "vault.enc.json")
	be, err := NewLocalEncryptedBackend(store, []byte("test-master-key-32-bytes-minimum"))
	if err != nil {
		t.Fatalf("NewLocalEncryptedBackend: %v", err)
	}
	v := NewVault(be)

	cases := []struct {
		format TokenFormat
		prefix string
	}{
		{FormatGeneric, "surr_v1_"},
		{FormatGitHub, "ghp_SURR"},
		{FormatOpenAI, "sk-surr-v1-"},
	}

	for _, tc := range cases {
		resp, err := v.Issue(ctx, IssueRequest{
			UserID:                 "user_a",
			SandboxID:              "sb_a",
			RealSecret:             "REAL_SECRET_" + string(tc.format),
			Format:                 tc.format,
			AllowedHosts:           []string{"api.good.local"},
			AllowedMethods:         []string{"GET"},
			RequireApprovalMethods: []string{"POST"},
		})
		if err != nil {
			t.Fatalf("Issue(%s): %v", tc.format, err)
		}
		if !strings.HasPrefix(resp.SurrogateToken, tc.prefix) {
			t.Fatalf("expected prefix %q, got %q", tc.prefix, resp.SurrogateToken)
		}
		if resp.Binding.SurrogateHash != HashToken(resp.SurrogateToken) {
			t.Fatalf("hash mismatch")
		}
		b, ok := v.LookupByToken(resp.SurrogateToken)
		if !ok {
			t.Fatalf("LookupByToken failed")
		}
		sec, err := v.ResolveRealSecret(ctx, b)
		if err != nil {
			t.Fatalf("ResolveRealSecret: %v", err)
		}
		if sec != "REAL_SECRET_"+string(tc.format) {
			t.Fatalf("unexpected secret: %q", sec)
		}
	}

	// Verify encrypted persistence on disk does NOT contain plaintext secret
	be2, err := NewLocalEncryptedBackend(store, []byte("test-master-key-32-bytes-minimum"))
	if err != nil {
		t.Fatalf("reload backend: %v", err)
	}
	if len(be2.secrets) != 3 {
		t.Fatalf("expected 3 encrypted secrets, got %d", len(be2.secrets))
	}
	for _, ct := range be2.secrets {
		if strings.Contains(ct, "REAL_SECRET_") {
			t.Fatalf("plaintext secret leaked into encrypted store!")
		}
	}
}
