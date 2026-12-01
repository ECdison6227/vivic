#!/usr/bin/env bash
# 合并进 main 并推送后运行：把 origin/main 打成代码包，和一行安装脚本一起传到服务器。
# 一行安装 curl -fsSL https://vivic.edsionc.top/install | bash 下载的就是这个代码包。
set -euo pipefail
cd "$(dirname "$0")/.."

KEY="$HOME/.ssh/vivic_api_tunnel_ed25519"
HOST=root@47.108.117.1
DIR=/var/www/vivic-host

git fetch -q origin main
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git archive --prefix=vivic/ origin/main | gzip -9 > "$tmp/vivic.tar.gz"
git show origin/main:scripts/bootstrap.sh > "$tmp/install.sh"

# 先传成临时文件再改名，下载中的人不会拿到半个文件。
scp -i "$KEY" -q "$tmp/vivic.tar.gz" "$HOST:$DIR/download/.vivic.tar.gz.new"
scp -i "$KEY" -q "$tmp/install.sh" "$HOST:$DIR/install/.install.sh.new"
ssh -i "$KEY" "$HOST" "chmod 644 $DIR/download/.vivic.tar.gz.new $DIR/install/.install.sh.new \
  && mv $DIR/download/.vivic.tar.gz.new $DIR/download/vivic.tar.gz \
  && mv $DIR/install/.install.sh.new $DIR/install/install.sh"

curl -fsS https://vivic.edsionc.top/install | cmp - "$tmp/install.sh"
curl -fsS https://vivic.edsionc.top/download/vivic.tar.gz | cmp - "$tmp/vivic.tar.gz"
echo "已发布 origin/main $(git rev-parse --short origin/main)：安装脚本和代码包都和线上一致。"
