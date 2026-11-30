#!/bin/zsh
# Start the service with an API key and expose it through a Cloudflare quick tunnel.
cd "$(dirname "$0")/.." || exit 1
set -a; source ./.env; set +a
pkill -f 'node src/server.ts' 2>/dev/null
with-secrets node src/server.ts >> logs/server.log 2>&1 &
sleep 1.5
exec /opt/homebrew/bin/cloudflared tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:18790 2>&1
