#!/usr/bin/env bash
# Pull recent 3-sided WebRTC diagnostic bundles from the ArenaInfra droplet over SSH.
#
# Usage:
#   ./infra/pull-diag.sh              # List recent saved diagnostic bundles (failures + TURN fallbacks)
#   ./infra/pull-diag.sh relay        # List only connections that fell back to TURN relay
#   ./infra/pull-diag.sh latest       # Print the most recent bundle JSON
#   ./infra/pull-diag.sh <id>         # Print a specific session/bundle JSON
#
# Override host with DROPLET_HOST=user@host ./infra/pull-diag.sh

set -euo pipefail

DROPLET_HOST="${DROPLET_HOST:-root@einark.duckdns.org}"
CONTAINER="${TELEMETRY_CONTAINER:-arena-telemetry-server}"
ARG="${1:-list}"

list_bundles() {
    local filter="$1"
    ssh "$DROPLET_HOST" "docker exec '$CONTAINER' node -e '
const fs = require(\"node:fs\");
const path = require(\"node:path\");
const dir = \"/data/telemetry/webrtc\";
if (!fs.existsSync(dir)) { console.log(\"No diagnostic bundles recorded yet.\"); process.exit(0); }
const items = fs.readdirSync(dir).filter(f => f.endsWith(\".json\")).map(f => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, f), \"utf8\")); } catch { return null; }
}).filter(Boolean).sort((a, b) => (b.updatedAt || \"\").localeCompare(a.updatedAt || \"\"));
const filtered = \"${filter}\" === \"relay\"
  ? items.filter(x => x.hostReport?.outcome === \"connected_via_relay\" || x.clientReport?.outcome === \"connected_via_relay\")
  : items;
if (filtered.length === 0) { console.log(\"No matching diagnostic bundles recorded yet.\"); process.exit(0); }
for (const x of filtered.slice(0, 20)) {
  const h = x.hostReport?.outcome || \"-\";
  const c = x.clientReport?.outcome || \"-\";
  const reasons = [...new Set([...(x.hostReport?.turnSummary?.likelyReasons || []), ...(x.clientReport?.turnSummary?.likelyReasons || [])])];
  console.log([x.updatedAt || \"-\", x.id, \"room=\" + (x.roomCode || \"-\"), \"host=\" + h, \"client=\" + c, reasons.length ? \"reasons=\" + reasons.join(\",\") : \"\"].filter(Boolean).join(\"  \"));
}
'"
}

case "$ARG" in
    list)
        list_bundles "all"
        ;;
    relay)
        list_bundles "relay"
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
