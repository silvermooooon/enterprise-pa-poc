package vault

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strings"
)

// AWSSecretsManagerBackend adapts SecretBackend to AWS Secrets Manager + AWS KMS
// for production deployment on AWS EC2 / EKS Nitro Sandboxes.
type AWSSecretsManagerBackend struct {
	Region   string
	Prefix   string
	KMSKeyID string
}

func (a *AWSSecretsManagerBackend) secretName(secretID string) string {
	prefix := strings.Trim(a.Prefix, "/")
	if prefix == "" {
		return "pa-agent/" + secretID
	}
	return prefix + "/" + secretID
}

func (a *AWSSecretsManagerBackend) PutSecret(ctx context.Context, secretID string, plaintext []byte) error {
	if a.Region == "" {
		return errors.New("aws region is required")
	}
	name := a.secretName(secretID)
	args := []string{
		"secretsmanager", "create-secret",
		"--region", a.Region,
		"--name", name,
		"--secret-string", string(plaintext),
	}
	if a.KMSKeyID != "" {
		args = append(args, "--kms-key-id", a.KMSKeyID)
	}
	if out, err := exec.CommandContext(ctx, "aws", args...).CombinedOutput(); err != nil {
		// Fall back to put-secret-value if secret already exists
		putArgs := []string{
			"secretsmanager", "put-secret-value",
			"--region", a.Region,
			"--secret-id", name,
			"--secret-string", string(plaintext),
		}
		if out2, err2 := exec.CommandContext(ctx, "aws", putArgs...).CombinedOutput(); err2 != nil {
			return fmt.Errorf("aws secretsmanager put failed: %v (%s) / %v (%s)", err, string(out), err2, string(out2))
		}
	}
	return nil
}

func (a *AWSSecretsManagerBackend) GetSecret(ctx context.Context, secretID string) ([]byte, error) {
	if a.Region == "" {
		return nil, errors.New("aws region is required")
	}
	args := []string{
		"secretsmanager", "get-secret-value",
		"--region", a.Region,
		"--secret-id", a.secretName(secretID),
		"--output", "json",
	}
	out, err := exec.CommandContext(ctx, "aws", args...).CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("aws secretsmanager get failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	var doc struct {
		SecretString string `json:"SecretString"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		return nil, err
	}
	return []byte(doc.SecretString), nil
}

func (a *AWSSecretsManagerBackend) DeleteSecret(ctx context.Context, secretID string) error {
	if a.Region == "" {
		return errors.New("aws region is required")
	}
	args := []string{
		"secretsmanager", "delete-secret",
		"--region", a.Region,
		"--secret-id", a.secretName(secretID),
		"--force-delete-without-recovery",
	}
	if out, err := exec.CommandContext(ctx, "aws", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("aws secretsmanager delete failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}
