#!/usr/bin/env bash
# 合并进 main 并推送后运行：把 origin/main 打成代码包，和一行安装脚本一起传到服务器。
# 一行安装 curl -fsSL https://vivic.example.com/install | bash 下载的就是这个代码包。
set -euo pipefail
cd "$(dirname "$0")/.."

KEY="${VIVIC_SSH_KEY:-$HOME/.ssh/id_ed25519}"
HOST="${VIVIC_DEPLOY_HOST:-user@your-server.example.com}"
PUBLIC_BASE_URL="${VIVIC_PUBLIC_BASE_URL:-https://vivic.example.com}"
DIR=/var/www/vivic-host

git fetch -q origin main
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git archive --prefix=vivic/ origin/main | gzip -9 > "$tmp/vivic.tar.gz"
git show origin/main:scripts/bootstrap.sh > "$tmp/install.sh"

# 先传成临时文件再改名，下载中的人不会拿到半个文件。
scp -i "$KEY" -q "$tmp/vivic.tar.gz" "$HOST:$DIR/download/.vivic.tar.gz.$$"
scp -i "$KEY" -q "$tmp/install.sh" "$HOST:$DIR/install/.install.sh.$$"
ssh -i "$KEY" "$HOST" "chmod 644 $DIR/download/.vivic.tar.gz.$$ $DIR/install/.install.sh.$$ \
  && mv $DIR/download/.vivic.tar.gz.$$ $DIR/download/vivic.tar.gz \
  && mv $DIR/install/.install.sh.$$ $DIR/install/install.sh"

curl -fsSL "${PUBLIC_BASE_URL%/}/install" | cmp - "$tmp/install.sh"
curl -fsSL "${PUBLIC_BASE_URL%/}/download/vivic.tar.gz" | cmp - "$tmp/vivic.tar.gz"
echo "已发布 origin/main $(git rev-parse --short origin/main)：安装脚本和代码包都和线上一致。"
