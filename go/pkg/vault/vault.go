package vault

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// SecretBackend abstracts encrypted secret storage (Local AES-256-GCM store or AWS KMS + Secrets Manager).
type SecretBackend interface {
	PutSecret(ctx context.Context, secretID string, plaintext []byte) error
	GetSecret(ctx context.Context, secretID string) ([]byte, error)
	DeleteSecret(ctx context.Context, secretID string) error
}

// TokenFormat controls format-preserving surrogate token generation.
type TokenFormat string

const (
	FormatGeneric TokenFormat = "generic" // surr_v1_...
	FormatGitHub  TokenFormat = "github"  // ghp_SURR...
	FormatOpenAI  TokenFormat = "openai"  // sk-surr-v1-...
)

// TokenBinding binds a SHA-256 hashed surrogate token to a specific user/sandbox and egress policy.
type TokenBinding struct {
	TokenID                string    `json:"token_id"`
	SurrogateHash          string    `json:"surrogate_hash"` // SHA-256 hex of surrogate token
	SecretID               string    `json:"secret_id"`
	UserID                 string    `json:"user_id"`
	SandboxID              string    `json:"sandbox_id"`
	AllowedHosts           []string  `json:"allowed_hosts"`
	AllowedPathPrefixes    []string  `json:"allowed_path_prefixes,omitempty"`
	AllowedMethods         []string  `json:"allowed_methods,omitempty"`
	DenyPathPatterns       []string  `json:"deny_path_patterns,omitempty"`
	RequireApprovalMethods []string  `json:"require_approval_methods,omitempty"`
	BlockWhenTainted       bool      `json:"block_when_tainted"`
	ExpiresAt              time.Time `json:"expires_at"`
	CreatedAt              time.Time `json:"created_at"`
}

// IssueRequest registers a real secret and issues a bound surrogate token.
type IssueRequest struct {
	UserID                 string      `json:"user_id"`
	SandboxID              string      `json:"sandbox_id"`
	RealSecret             string      `json:"real_secret"`
	Format                 TokenFormat `json:"format,omitempty"`
	CustomSurrogate        string      `json:"custom_surrogate,omitempty"` // optional deterministic token for tests
	AllowedHosts           []string    `json:"allowed_hosts"`
	AllowedPathPrefixes    []string    `json:"allowed_path_prefixes,omitempty"`
	AllowedMethods         []string    `json:"allowed_methods,omitempty"`
	DenyPathPatterns       []string    `json:"deny_path_patterns,omitempty"`
	RequireApprovalMethods []string    `json:"require_approval_methods,omitempty"`
	BlockWhenTainted       bool        `json:"block_when_tainted"`
	TTLSeconds             int64       `json:"ttl_seconds,omitempty"`
}

type IssueResponse struct {
	TokenID        string       `json:"token_id"`
	SurrogateToken string       `json:"surrogate_token"`
	Binding        TokenBinding `json:"binding"`
}

// LocalEncryptedBackend stores secrets encrypted with AES-256-GCM in a local file.
type LocalEncryptedBackend struct {
	mu      sync.RWMutex
	path    string
	key     []byte // 32 bytes
	secrets map[string]string
}

func NewLocalEncryptedBackend(storePath string, masterKey []byte) (*LocalEncryptedBackend, error) {
	if len(masterKey) != 32 {
		sum := sha256.Sum256(masterKey)
		masterKey = sum[:]
	}
	b := &LocalEncryptedBackend{
		path:    storePath,
		key:     append([]byte(nil), masterKey...),
		secrets: make(map[string]string),
	}
	if storePath != "" {
		if err := b.load(); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	return b, nil
}

func (b *LocalEncryptedBackend) PutSecret(_ context.Context, secretID string, plaintext []byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	enc, err := encryptAESGCM(b.key, plaintext)
	if err != nil {
		return err
	}
	b.secrets[secretID] = enc
	return b.persistLocked()
}

func (b *LocalEncryptedBackend) GetSecret(_ context.Context, secretID string) ([]byte, error) {
	b.mu.RLock()
	enc, ok := b.secrets[secretID]
	b.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("secret %q not found", secretID)
	}
	return decryptAESGCM(b.key, enc)
}

func (b *LocalEncryptedBackend) DeleteSecret(_ context.Context, secretID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.secrets, secretID)
	return b.persistLocked()
}

func (b *LocalEncryptedBackend) load() error {
	raw, err := os.ReadFile(b.path)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, &b.secrets)
}

func (b *LocalEncryptedBackend) persistLocked() error {
	if b.path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(b.path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(b.secrets, "", "  ")
	if err != nil {
		return err
	}
	tmp := b.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, b.path)
}

func encryptAESGCM(key, plaintext []byte) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	ct := gcm.Seal(nonce, nonce, plaintext, nil)
	return base64.StdEncoding.EncodeToString(ct), nil
}

func decryptAESGCM(key []byte, encoded string) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(raw) < gcm.NonceSize() {
		return nil, errors.New("ciphertext too short")
	}
	nonce, ct := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	return gcm.Open(nil, nonce, ct, nil)
}

// Vault (authd) manages SHA-256 indexed surrogate tokens and secret resolution.
type Vault struct {
	mu       sync.RWMutex
	backend  SecretBackend
	bindings map[string]*TokenBinding // keyed by SHA-256 hex of surrogate token
	byID     map[string]*TokenBinding // keyed by TokenID
	known    []string                 // registered surrogate tokens (for fast header scanning)
}

func NewVault(backend SecretBackend) *Vault {
	return &Vault{
		backend:  backend,
		bindings: make(map[string]*TokenBinding),
		byID:     make(map[string]*TokenBinding),
	}
}

func HashToken(tok string) string {
	sum := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(sum[:])
}

func GenerateSurrogate(format TokenFormat) (string, error) {
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	b64 := base64.RawURLEncoding.EncodeToString(buf[:])
	alnum := strings.NewReplacer("-", "A", "_", "B").Replace(b64)
	switch format {
	case FormatGitHub:
		return "ghp_SURR" + alnum[:32], nil
	case FormatOpenAI:
		return "sk-surr-v1-" + alnum[:40], nil
	default:
		return "surr_v1_" + b64, nil
	}
}

func (v *Vault) Issue(ctx context.Context, req IssueRequest) (*IssueResponse, error) {
	if req.UserID == "" || req.SandboxID == "" || req.RealSecret == "" {
		return nil, errors.New("user_id, sandbox_id, and real_secret are required")
	}
	surrogate := req.CustomSurrogate
	if surrogate == "" {
		var err error
		surrogate, err = GenerateSurrogate(req.Format)
		if err != nil {
			return nil, err
		}
	}
	hash := HashToken(surrogate)
	idBuf := make([]byte, 8)
	_, _ = rand.Read(idBuf)
	tokID := "tok_" + hex.EncodeToString(idBuf)
	secretID := "sec_" + hex.EncodeToString(idBuf)

	if err := v.backend.PutSecret(ctx, secretID, []byte(req.RealSecret)); err != nil {
		return nil, fmt.Errorf("store secret: %w", err)
	}

	ttl := time.Duration(req.TTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = 24 * time.Hour
	}
	now := time.Now().UTC()
	binding := &TokenBinding{
		TokenID:                tokID,
		SurrogateHash:          hash,
		SecretID:               secretID,
		UserID:                 req.UserID,
		SandboxID:              req.SandboxID,
		AllowedHosts:           normalizeLowerSlice(req.AllowedHosts),
		AllowedPathPrefixes:    req.AllowedPathPrefixes,
		AllowedMethods:         normalizeUpperSlice(req.AllowedMethods),
		DenyPathPatterns:       req.DenyPathPatterns,
		RequireApprovalMethods: normalizeUpperSlice(req.RequireApprovalMethods),
		BlockWhenTainted:       req.BlockWhenTainted,
		CreatedAt:              now,
		ExpiresAt:              now.Add(ttl),
	}

	v.mu.Lock()
	v.bindings[hash] = binding
	v.byID[tokID] = binding
	v.known = append(v.known, surrogate)
	v.mu.Unlock()

	return &IssueResponse{
		TokenID:        tokID,
		SurrogateToken: surrogate,
		Binding:        *binding,
	}, nil
}

// LookupByToken returns the binding for a surrogate token using its SHA-256 hash.
func (v *Vault) LookupByToken(surrogate string) (*TokenBinding, bool) {
	h := HashToken(surrogate)
	v.mu.RLock()
	b, ok := v.bindings[h]
	v.mu.RUnlock()
	if !ok {
		return nil, false
	}
	cp := *b
	return &cp, true
}

// FindSurrogatesInString scans text for any known surrogate token prefix or registered token.
func (v *Vault) FindSurrogatesInString(s string) []string {
	v.mu.RLock()
	defer v.mu.RUnlock()
	var found []string
	for _, tok := range v.known {
		if strings.Contains(s, tok) {
			found = append(found, tok)
		}
	}
	return found
}

// TokenBindingMetadata exposes safe policy metadata without secret material or token hashes.
type TokenBindingMetadata struct {
	TokenID                string    `json:"token_id"`
	UserID                 string    `json:"user_id"`
	SandboxID              string    `json:"sandbox_id"`
	AllowedHosts           []string  `json:"allowed_hosts"`
	AllowedPathPrefixes    []string  `json:"allowed_path_prefixes,omitempty"`
	AllowedMethods         []string  `json:"allowed_methods,omitempty"`
	DenyPathPatterns       []string  `json:"deny_path_patterns,omitempty"`
	RequireApprovalMethods []string  `json:"require_approval_methods,omitempty"`
	BlockWhenTainted       bool      `json:"block_when_tainted"`
	ExpiresAt              time.Time `json:"expires_at"`
	CreatedAt              time.Time `json:"created_at"`
}

// ListBindings returns safe non-secret metadata for active token bindings (optionally filtered by userID).
func (v *Vault) ListBindings(userID string) []TokenBindingMetadata {
	v.mu.RLock()
	defer v.mu.RUnlock()
	out := make([]TokenBindingMetadata, 0, len(v.byID))
	for _, b := range v.byID {
		if userID != "" && b.UserID != userID {
			continue
		}
		out = append(out, TokenBindingMetadata{
			TokenID:                b.TokenID,
			UserID:                 b.UserID,
			SandboxID:              b.SandboxID,
			AllowedHosts:           append([]string(nil), b.AllowedHosts...),
			AllowedPathPrefixes:    append([]string(nil), b.AllowedPathPrefixes...),
			AllowedMethods:         append([]string(nil), b.AllowedMethods...),
			DenyPathPatterns:       append([]string(nil), b.DenyPathPatterns...),
			RequireApprovalMethods: append([]string(nil), b.RequireApprovalMethods...),
			BlockWhenTainted:       b.BlockWhenTainted,
			ExpiresAt:              b.ExpiresAt,
			CreatedAt:              b.CreatedAt,
		})
	}
	return out
}

// UpdateBindingPolicy updates egress policy mode ("ALLOW", "ESCALATE", "DENY") for a binding
// without ever returning or mutating underlying secret material.
func (v *Vault) UpdateBindingPolicy(tokenID, policy string) (*TokenBindingMetadata, error) {
	p := strings.ToUpper(strings.TrimSpace(policy))
	if p != "ALLOW" && p != "ESCALATE" && p != "DENY" {
		return nil, fmt.Errorf("invalid policy %q (must be ALLOW, ESCALATE, or DENY)", policy)
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	b, ok := v.byID[tokenID]
	if !ok {
		return nil, fmt.Errorf("binding %q not found", tokenID)
	}
	switch p {
	case "ALLOW":
		b.RequireApprovalMethods = nil
		b.AllowedMethods = []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"}
	case "ESCALATE":
		b.AllowedMethods = []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"}
		b.RequireApprovalMethods = []string{"POST", "PUT", "PATCH", "DELETE"}
	case "DENY":
		b.RequireApprovalMethods = nil
		b.AllowedMethods = []string{"__NONE__"}
	}
	meta := TokenBindingMetadata{
		TokenID:                b.TokenID,
		UserID:                 b.UserID,
		SandboxID:              b.SandboxID,
		AllowedHosts:           append([]string(nil), b.AllowedHosts...),
		AllowedPathPrefixes:    append([]string(nil), b.AllowedPathPrefixes...),
		AllowedMethods:         append([]string(nil), b.AllowedMethods...),
		DenyPathPatterns:       append([]string(nil), b.DenyPathPatterns...),
		RequireApprovalMethods: append([]string(nil), b.RequireApprovalMethods...),
		BlockWhenTainted:       b.BlockWhenTainted,
		ExpiresAt:              b.ExpiresAt,
		CreatedAt:              b.CreatedAt,
	}
	return &meta, nil
}

// ResolveRealSecret retrieves the decrypted real secret for a validated TokenBinding.
func (v *Vault) ResolveRealSecret(ctx context.Context, binding *TokenBinding) (string, error) {
	if binding == nil {
		return "", errors.New("nil binding")
	}
	if time.Now().UTC().After(binding.ExpiresAt) {
		return "", errors.New("surrogate token expired")
	}
	sec, err := v.backend.GetSecret(ctx, binding.SecretID)
	if err != nil {
		return "", err
	}
	return string(sec), nil
}

func normalizeLowerSlice(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if t := strings.ToLower(strings.TrimSpace(s)); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func normalizeUpperSlice(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if t := strings.ToUpper(strings.TrimSpace(s)); t != "" {
			out = append(out, t)
		}
	}
	return out
}
