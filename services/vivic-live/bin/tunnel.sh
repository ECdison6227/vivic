#!/bin/zsh
# Keep a reverse SSH tunnel: server 127.0.0.1:18790 -> this Mac 127.0.0.1:18790 (nginx /duplex/ proxies to it).
export SSH_ASKPASS="$HOME/.secrets/bin/server-askpass" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
while true; do
  ssh -N -o BindInterface=en0 -o ConnectTimeout=15 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o StrictHostKeyChecking=accept-new -o PreferredAuthentications=password,keyboard-interactive -o PubkeyAuthentication=no \
    -R 127.0.0.1:18790:127.0.0.1:18790 root@47.108.117.1
  echo "$(date) tunnel exited, retrying in 5s"; sleep 5
done
