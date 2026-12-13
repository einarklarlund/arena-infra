#!/usr/bin/env bash
# Pull recent 3-sided WebRTC diagnostic bundles from the ArenaInfra droplet over SSH.
#
# Usage:
#   ./infra/pull-diag.sh              # List recent saved diagnostic bundles
#   ./infra/pull-diag.sh latest       # Print the most recent bundle JSON
#   ./infra/pull-diag.sh <id>         # Print a specific session/bundle JSON
#
# Override host with DROPLET_HOST=user@host ./infra/pull-diag.sh

set -euo pipefail

DROPLET_HOST="${DROPLET_HOST:-root@einark.duckdns.org}"
CONTAINER="${TELEMETRY_CONTAINER:-arena-telemetry-server}"
ARG="${1:-list}"

case "$ARG" in
    list)
        ssh "$DROPLET_HOST" "docker exec '$CONTAINER' sh -lc 'ls -lt /data/telemetry/webrtc/*.json 2>/dev/null | head -n 20 || echo \"No diagnostic bundles recorded yet.\"'"
        ;;
    latest)
        ssh "$DROPLET_HOST" "docker exec '$CONTAINER' sh -lc 'f=\$(ls -t /data/telemetry/webrtc/*.json 2>/dev/null | head -n 1); [ -n \"\$f\" ] && cat \"\$f\" || { echo \"No diagnostic bundles recorded yet.\" >&2; exit 1; }'"
        ;;
    *)
        if ! [[ "$ARG" =~ ^[A-Za-z0-9_-]{1,80}$ ]]; then
            echo "Invalid bundle id: $ARG" >&2
            exit 1
        fi
        ssh "$DROPLET_HOST" "docker exec '$CONTAINER' cat '/data/telemetry/webrtc/${ARG}.json'"
        ;;
esac
