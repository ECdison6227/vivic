#!/bin/zsh
# Run the Duplex Live server forever (restarts on crash). Used by launchd.
cd "$(dirname "$0")/.." || exit 1
export PATH=/opt/homebrew/bin:$HOME/.local/bin:/usr/bin:/bin
while true; do
  with-secrets node --env-file=.env src/server.ts >> logs/server.log 2>&1
  echo "$(date) server exited, restarting in 3s" >> logs/server.log; sleep 3
done
