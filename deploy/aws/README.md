# AWS Production Deployment (Firecracker + S3 + KMS/Secrets Manager)

Primary production target: **AWS EC2 `c8i`/`m8i` (Nitro nested KVM) or `.metal` (`c7i.metal`, `m7g.metal`, `i4i.metal`)** running Ubuntu 24.04 / Amazon Linux 2023 with NVMe instance store (XFS/Btrfs reflink or `dm-thin`), Firecracker v1.15–v1.18+, AWS S3 cold snapshot store, and AWS KMS + Secrets Manager for `authd`.

## Files
- `ec2-firecracker-host-setup.sh`: Provisions `/dev/kvm`, `firecracker` v1.15+, `cgroup v2` hierarchy `/sys/fs/cgroup/pa-sandboxes`, NVMe thin/reflink storage, and builds Linux `sandboxd` + `sentinel-proxy` + `cdp-proxy`.
- `systemd-sandboxd.service`: Systemd unit running `sandboxd` with `FirecrackerDriver`, UFFD/File snapshots, and AWS S3 cold offload env vars.
- `iam-policy-s3-kms.json`: Least-privilege EC2 instance profile IAM policy for S3 cold snapshots (`SSE-KMS`) and AWS Secrets Manager (`pa-agent/*`).

## Cross-Compilation Check (from macOS)
```bash
cd go
GOOS=linux GOARCH=amd64 go build ./...
GOOS=linux GOARCH=arm64 go build ./...
```
