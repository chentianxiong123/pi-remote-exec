#!/usr/bin/env bash
# Provision a throwaway alpine:3.20 (musl) SSH target and run the full remote-exec test suite
# against it — first with bash installed, then with bash removed (busybox ash fallback).
#
# Usage: bash test/musl-suite.sh [port=2222]
# Requires: docker, an SSH public key (SSH_PUBKEY, default ~/.ssh/id_ed25519.pub).
# The container is removed on exit.
set -euo pipefail

PORT="${1:-2222}"
NAME="pire-musl-suite-$$"
PUBKEY="${SSH_PUBKEY:-$HOME/.ssh/id_ed25519.pub}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

[ -f "$PUBKEY" ] || { echo "missing public key: $PUBKEY (set SSH_PUBKEY)" >&2; exit 1; }

echo "==> starting alpine:3.20 container ($NAME) on port $PORT"
docker run -d --name "$NAME" -p "$PORT:22" --tmpfs /tmp:rw,exec alpine:3.20 sleep infinity >/dev/null
docker exec "$NAME" sh -c 'apk add --no-cache openssh bash ripgrep >/dev/null 2>&1'
docker exec "$NAME" ssh-keygen -A >/dev/null
# stdin MUST go through `docker exec -i` — without it authorized_keys ends up empty and ssh
# falls back to password auth (pops a GUI prompt on some clients).
docker exec -i "$NAME" sh -c 'mkdir -p /root/.ssh && cat > /root/.ssh/authorized_keys && chmod 700 /root/.ssh && chmod 600 /root/.ssh/authorized_keys' < "$PUBKEY"
docker exec -d "$NAME" sh -c 'mkdir -p /run/sshd && exec /usr/sbin/sshd -D -o PermitRootLogin=yes -o PasswordAuthentication=no'

echo "==> waiting for sshd"
ready=0
for _ in $(seq 1 30); do
	if ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -p "$PORT" root@localhost true 2>/dev/null; then
		ready=1
		break
	fi
	sleep 1
done
if [ "$ready" != 1 ]; then
	echo "sshd did not become ready" >&2
	exit 1
fi

target="root@localhost"
cd "$REPO"

echo "==> musl suite WITH bash"
node test/smoke-readonly.ts "$target" "$PORT" | tail -1
node test/smoke-remote-ops.ts "$target" "$PORT" | tail -1
node test/smoke-file-ops.ts "$target" "$PORT" | tail -1
node test/smoke-profile.ts "$target" "$PORT" | tail -1
node test/smoke-mcp.ts "$target" "$PORT" | tail -1
node test/smoke-extension.ts "$target" "$PORT" | tail -1
node test/integration-pi-e2e.ts "$target" "$PORT" | tail -1

echo "==> musl suite WITHOUT bash (busybox ash fallback)"
docker exec "$NAME" sh -c 'apk del bash >/dev/null 2>&1'
node test/smoke-readonly.ts "$target" "$PORT" | tail -1
node test/smoke-remote-ops.ts "$target" "$PORT" | tail -1
node test/smoke-file-ops.ts "$target" "$PORT" | tail -1
node test/integration-pi-e2e.ts "$target" "$PORT" | tail -1

echo "==> musl suite passed"
