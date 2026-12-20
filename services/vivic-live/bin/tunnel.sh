#!/bin/zsh
# Keep a reverse SSH tunnel: server 127.0.0.1:18790 -> this Mac 127.0.0.1:18790 (nginx /duplex/ proxies to it).
key="${VIVIC_SSH_KEY:-$HOME/.ssh/id_ed25519}"
remote_host="${VIVIC_DEPLOY_HOST:-user@your-server.example.com}"
while true; do
  ssh -N -i "$key" -o BatchMode=yes -o ConnectTimeout=15 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o StrictHostKeyChecking=accept-new -R 127.0.0.1:18790:127.0.0.1:18790 "$remote_host"
  echo "$(date) tunnel exited, retrying in 5s"; sleep 5
done
