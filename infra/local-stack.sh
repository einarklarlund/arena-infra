#!/usr/bin/env bash
# Start (or stop) the full ArenaInfra backend locally for solo WebRTC testing:
#   - redis (internal)
#   - main-server      -> http://127.0.0.1:3000
#   - signal-server    -> ws://127.0.0.1:9001/Signal
#   - telemetry-server -> http://127.0.0.1:3001/telemetry/webrtc
#
# Usage:
#   ./infra/local-stack.sh          # Build and start all services, wait for /health
#   ./infra/local-stack.sh down     # Stop and remove local containers
#   ./infra/local-stack.sh logs     # Tail container logs

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

export ENABLE_CORS=true
export CORS_ORIGINS="${CORS_ORIGINS:-http://localhost:8080,http://127.0.0.1:8080}"
export TELEMETRY_ADMIN_TOKEN="${TELEMETRY_ADMIN_TOKEN:-localdev}"

CMD="${1:-up}"

case "$CMD" in
    up)
        docker compose up -d --build --remove-orphans

        wait_health() {
            local name="$1"
            local url="$2"
            for _ in $(seq 1 30); do
                if curl -fsS "$url" >/dev/null 2>&1; then
                    echo "[local-stack] $name ready ($url)"
                    return 0
                fi
                sleep 1
            done
            echo "[local-stack] ERROR: $name did not become healthy at $url" >&2
            docker compose logs --tail=30 "$name" >&2 || true
            return 1
        }

        wait_health main-server http://127.0.0.1:3000/health
        wait_health signal-server http://127.0.0.1:9001/health
        wait_health telemetry-server http://127.0.0.1:3001/health

        echo ""
        echo "ArenaInfra local stack is live:"
        echo "  Main Server:      http://127.0.0.1:3000/Servers"
        echo "  Signal Server:    ws://127.0.0.1:9001/Signal"
        echo "  Telemetry Ingest: http://127.0.0.1:3001/telemetry/webrtc"
        echo "  Telemetry Admin:  curl -H 'Authorization: Bearer $TELEMETRY_ADMIN_TOKEN' http://127.0.0.1:3001/internal/webrtc"
        ;;
    down)
        docker compose down
        ;;
    logs)
        docker compose logs -f
        ;;
    *)
        echo "Usage: $0 [up|down|logs]" >&2
        exit 1
        ;;
esac
