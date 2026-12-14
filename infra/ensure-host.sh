#!/usr/bin/env bash
# Idempotent host-hardening script for the ArenaInfra DigitalOcean droplet.
# Safe to run on every deploy and on fresh droplets:
# - Only writes files when content actually differs.
# - Only restarts dockerd / journald when their config actually changed.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$(id -u)" -eq 0 ]; then
    SUDO=""
elif sudo -n true 2>/dev/null; then
    SUDO="sudo"
else
    echo "ERROR: infra/ensure-host.sh requires root or passwordless sudo." >&2
    echo "Run once on the droplet: echo \"$(whoami) ALL=(ALL) NOPASSWD: $(realpath "$0")\" | sudo tee /etc/sudoers.d/arena-ensure-host" >&2
    exit 1
fi

DOCKER_CHANGED=0
SYSTEMD_CHANGED=0
JOURNALD_CHANGED=0

# Writes stdin to $1 only if the file is absent or its content differs.
# Prints "changed" to stdout when written so callers can track restarts.
write_if_changed() {
    local target="$1"
    local tmp
    tmp=$(mktemp)
    cat > "$tmp"

    $SUDO mkdir -p "$(dirname "$target")"
    if $SUDO test -f "$target" && $SUDO cmp -s "$tmp" "$target"; then
        rm -f "$tmp"
        return 1
    fi

    $SUDO install -m 0644 "$tmp" "$target"
    rm -f "$tmp"
    return 0
}

# 1. Cap Docker container logs globally (merges into existing daemon.json if present)
ensure_docker_daemon_json() {
    local target="/etc/docker/daemon.json"
    local desired
    if $SUDO test -f "$target" && command -v python3 >/dev/null 2>&1; then
        desired=$($SUDO python3 - "$target" <<'PY'
import json, sys
path = sys.argv[1]
try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception:
    data = {}
if not isinstance(data, dict):
    data = {}
data["log-driver"] = "json-file"
log_opts = data.get("log-opts")
if not isinstance(log_opts, dict):
    log_opts = {}
log_opts["max-size"] = "10m"
log_opts["max-file"] = "3"
data["log-opts"] = log_opts
print(json.dumps(data, indent=2, sort_keys=True))
PY
)
    else
        desired=$(cat <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": {
    "max-file": "3",
    "max-size": "10m"
  }
}
EOF
)
    fi

    if printf '%s\n' "$desired" | write_if_changed "$target"; then
        echo "[ensure-host] Updated $target"
        DOCKER_CHANGED=1
    fi
}

ensure_docker_daemon_json

# 2. Ensure dockerd automatically restarts if it crashes or is OOM-killed
if write_if_changed "/etc/systemd/system/docker.service.d/restart.conf" <<'EOF'
[Service]
Restart=always
RestartSec=5s
EOF
then
    echo "[ensure-host] Updated docker.service restart override"
    SYSTEMD_CHANGED=1
fi

# 3. Cap systemd journal disk usage at 200 MB
if write_if_changed "/etc/systemd/journald.conf.d/size.conf" <<'EOF'
[Journal]
SystemMaxUse=200M
EOF
then
    echo "[ensure-host] Updated journald size limit"
    JOURNALD_CHANGED=1
fi

# 4. Ensure a 2 GB swap file exists so brief memory spikes don't OOM-kill dockerd
if [ -z "$($SUDO swapon --show --noheadings)" ]; then
    if [ ! -f /swapfile ]; then
        echo "[ensure-host] Creating 2 GB /swapfile"
        $SUDO fallocate -l 2G /swapfile
        $SUDO chmod 600 /swapfile
        $SUDO mkswap /swapfile >/dev/null
    fi
    $SUDO swapon /swapfile
    echo "[ensure-host] Enabled /swapfile"
fi
if [ -f /swapfile ] && ! grep -q '^/swapfile ' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
    echo "[ensure-host] Persisted /swapfile in /etc/fstab"
fi

# 5. Weekly automatic cleanup of unused Docker images, stopped containers, and build cache (>7d)
if write_if_changed "/etc/systemd/system/docker-prune.service" <<'EOF'
[Unit]
Description=Prune unused Docker images, stopped containers, and build cache older than 7 days
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
ExecStart=/usr/bin/docker system prune -af --filter "until=168h"
EOF
then
    echo "[ensure-host] Updated docker-prune.service"
    SYSTEMD_CHANGED=1
fi

if write_if_changed "/etc/systemd/system/docker-prune.timer" <<'EOF'
[Unit]
Description=Run weekly Docker cleanup

[Timer]
OnCalendar=weekly
Persistent=true

[Install]
WantedBy=timers.target
EOF
then
    echo "[ensure-host] Updated docker-prune.timer"
    SYSTEMD_CHANGED=1
fi

# 6. Enforce host firewall (UFW): allow SSH, HTTP (Let's Encrypt), and HTTPS only.
# Allow rules are always added before enabling so SSH can never be cut off.
ensure_ufw() {
    if ! command -v ufw >/dev/null 2>&1; then
        echo "[ensure-host] Installing ufw"
        $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq
        $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ufw
    fi

    $SUDO ufw allow 22/tcp >/dev/null
    $SUDO ufw allow 80/tcp >/dev/null
    $SUDO ufw allow 443/tcp >/dev/null
    $SUDO ufw default deny incoming >/dev/null
    $SUDO ufw default allow outgoing >/dev/null

    if ! $SUDO ufw status | grep -q '^Status: active'; then
        echo "[ensure-host] Enabling ufw"
        $SUDO ufw --force enable >/dev/null
    fi
}

ensure_ufw

# 7. Enforce key-only SSH login (never disables password auth unless an authorized_keys file exists).
# Named 00-* because OpenSSH applies the FIRST matching directive across sshd_config.d/*.conf.
ensure_ssh_hardening() {
    local has_key=0
    local candidate
    for candidate in /root/.ssh/authorized_keys "${HOME}/.ssh/authorized_keys"; do
        if $SUDO test -s "$candidate"; then
            has_key=1
            break
        fi
    done

    if [ "$has_key" -ne 1 ]; then
        echo "[ensure-host] WARNING: No non-empty authorized_keys found; skipping SSH hardening to prevent lockout." >&2
        return 0
    fi

    local target="/etc/ssh/sshd_config.d/00-arena-hardening.conf"
    if write_if_changed "$target" <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
    then
        if $SUDO sshd -t; then
            echo "[ensure-host] Updated $target; reloading sshd"
            $SUDO systemctl reload ssh 2>/dev/null || $SUDO systemctl reload sshd
        else
            echo "[ensure-host] ERROR: sshd -t failed after writing $target; reverting" >&2
            $SUDO rm -f "$target"
            return 1
        fi
    fi
}

ensure_ssh_hardening

# 8. Enforce automatic OS security updates and periodic apt cache cleanup.
ensure_unattended_upgrades() {
    if ! dpkg -s unattended-upgrades >/dev/null 2>&1; then
        echo "[ensure-host] Installing unattended-upgrades"
        $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq
        $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends unattended-upgrades
    fi

    if write_if_changed "/etc/apt/apt.conf.d/20auto-upgrades" <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
    then
        echo "[ensure-host] Enabled automatic security upgrades"
    fi
}

ensure_unattended_upgrades

# 9. Sync and validate version-controlled Nginx site config (with automatic rollback on nginx -t failure).
ensure_nginx_config() {
    local src="$SCRIPT_DIR/nginx/einark.duckdns.org.conf"
    local available="/etc/nginx/sites-available/einark.duckdns.org"
    local enabled="/etc/nginx/sites-enabled/einark.duckdns.org"
    local cert="/etc/letsencrypt/live/einark.duckdns.org/fullchain.pem"

    if ! command -v nginx >/dev/null 2>&1 || [ ! -f "$src" ]; then
        return 0
    fi
    if ! $SUDO test -f "$cert"; then
        echo "[ensure-host] Skipping Nginx site sync: TLS cert $cert not present yet."
        return 0
    fi

    local backup=""
    local changed=0
    if $SUDO test -f "$available"; then
        backup=$(mktemp)
        $SUDO cp "$available" "$backup"
    fi

    if write_if_changed "$available" < "$src"; then
        echo "[ensure-host] Updated $available"
        changed=1
    fi

    if ! $SUDO test -L "$enabled" || [ "$($SUDO readlink -f "$enabled")" != "$available" ]; then
        $SUDO ln -sfn "$available" "$enabled"
        echo "[ensure-host] Linked $enabled -> $available"
        changed=1
    fi

    # Disable any legacy enabled site symlink/file that also claims einark.duckdns.org
    # (e.g., /etc/nginx/sites-enabled/default) so it cannot shadow the version-controlled config.
    local other
    for other in /etc/nginx/sites-enabled/*; do
        [ -e "$other" ] || [ -L "$other" ] || continue
        [ "$other" = "$enabled" ] && continue
        if $SUDO grep -q 'einark\.duckdns\.org' "$other" 2>/dev/null; then
            echo "[ensure-host] Disabling conflicting enabled site $other (shadowed einark.duckdns.org)"
            $SUDO rm -f "$other"
            changed=1
        fi
    done

    if [ "$changed" -eq 1 ]; then
        local nginx_test_out
        if nginx_test_out=$($SUDO nginx -t 2>&1) && ! printf '%s\n' "$nginx_test_out" | grep -qi 'conflicting server name'; then
            echo "[ensure-host] Reloading nginx"
            $SUDO systemctl reload nginx
        else
            echo "[ensure-host] ERROR: nginx -t failed or reported conflicting server names:" >&2
            printf '%s\n' "$nginx_test_out" >&2
            if [ -n "$backup" ]; then
                $SUDO install -m 0644 "$backup" "$available"
            else
                $SUDO rm -f "$enabled" "$available"
            fi
            rm -f "$backup"
            return 1
        fi
    fi

    [ -n "$backup" ] && rm -f "$backup"
    $SUDO systemctl enable --now nginx >/dev/null
}

ensure_nginx_config

# 10. Apply only what changed
if [ "$JOURNALD_CHANGED" -eq 1 ]; then
    $SUDO systemctl restart systemd-journald
    $SUDO journalctl --vacuum-size=200M
fi

if [ "$SYSTEMD_CHANGED" -eq 1 ]; then
    $SUDO systemctl daemon-reload
fi

$SUDO systemctl enable --now docker docker-prune.timer >/dev/null

if [ "$DOCKER_CHANGED" -eq 1 ]; then
    echo "[ensure-host] Restarting dockerd to apply daemon.json changes"
    $SUDO systemctl restart docker
fi

echo "[ensure-host] Host hardening verified."
