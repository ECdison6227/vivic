#!/usr/bin/env bash
# 从零装好 Node.js（需要时）并打开 Vivic 安装向导。不使用 sudo。
set -euo pipefail

MIN_NODE="24.16.0"
DIST_BASE="https://nodejs.org/dist/latest-v24.x"
NODE_HOME="${HOME}/.vivic/node"
MANUAL_HINT="请到 https://nodejs.org 安装 Node.js 24（24.16 或更高），装好后重新运行安装命令：curl -fsSL https://vivic.edsionc.top/install | bash"

dry_run=0
for arg in "$@"; do
  [ "$arg" = "--dry-run" ] && dry_run=1
done

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

version_ge() {
  local actual="$1" minimum="$2"
  local IFS=.
  local -a actual_parts minimum_parts
  read -r -a actual_parts <<< "$actual"
  read -r -a minimum_parts <<< "$minimum"
  local i actual_n minimum_n
  for i in 0 1 2; do
    actual_n="${actual_parts[$i]:-0}"
    minimum_n="${minimum_parts[$i]:-0}"
    if ((10#$actual_n > 10#$minimum_n)); then
      return 0
    fi
    if ((10#$actual_n < 10#$minimum_n)); then
      return 1
    fi
  done
  return 0
}

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local raw
  raw="$(node -v 2>/dev/null || true)"
  raw="${raw#v}"
  raw="${raw%%$'\r'}"
  case "$raw" in
    ''|*-*) return 1 ;;
  esac
  version_ge "$raw" "$MIN_NODE"
}

ensure_path_in_profile() {
  # Linux 上新开的 Bash 窗口一般不是登录终端，只读 .bashrc，所以两份都写。
  local profiles=() profile line
  case "$(uname -s)" in
    Darwin) profiles=("${HOME}/.zprofile") ;;
    Linux) profiles=("${HOME}/.profile" "${HOME}/.bashrc") ;;
    *) return 0 ;;
  esac
  line='export PATH="$HOME/.vivic/node/bin:$PATH"'
  for profile in "${profiles[@]}"; do
    if [ -f "$profile" ] && grep -qxF "$line" "$profile"; then
      continue
    fi
    printf '\n%s\n' "$line" >> "$profile"
  done
}

install_local_node() {
  local os arch tmp sums filename url tarball extracted
  case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux) os="linux" ;;
    *)
      echo "这个安装脚本只支持 macOS 和 Linux。${MANUAL_HINT}"
      return 1
      ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64) arch="x64" ;;
    *)
      echo "没找到适合这台电脑的 Node.js 安装包。${MANUAL_HINT}"
      return 1
      ;;
  esac
  if ! command -v curl >/dev/null 2>&1; then
    echo "没能自动下载 Node.js（缺少下载工具）。${MANUAL_HINT}"
    return 1
  fi

  tmp="$(mktemp -d)"
  sums="$(mktemp)"
  cleanup() {
    rm -rf "$tmp" "$sums"
  }

  if ! curl -fsSL "${DIST_BASE}/SHASUMS256.txt" -o "$sums"; then
    cleanup
    echo "没能自动下载 Node.js。${MANUAL_HINT}"
    return 1
  fi
  filename="$(grep -E "node-v[0-9.]+-${os}-${arch}\\.tar\\.gz$" "$sums" | awk '{ print $2; exit }' || true)"
  if [ -z "$filename" ]; then
    cleanup
    echo "没找到适合这台电脑的 Node.js 安装包。${MANUAL_HINT}"
    return 1
  fi

  url="${DIST_BASE}/${filename}"
  tarball="${tmp}/${filename}"
  if ! curl -fsSL "$url" -o "$tarball"; then
    cleanup
    echo "没能自动下载 Node.js。${MANUAL_HINT}"
    return 1
  fi

  local expected actual
  expected="$(awk -v name="$filename" '$2 == name { print $1; exit }' "$sums")"
  actual=""
  if command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$tarball" | awk '{ print $1 }')"
  elif command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$tarball" | awk '{ print $1 }')"
  fi
  if [ -n "$actual" ] && [ "$actual" != "$expected" ]; then
    cleanup
    echo "下载的 Node.js 校验没通过。${MANUAL_HINT}"
    return 1
  fi

  if ! tar -xzf "$tarball" -C "$tmp"; then
    cleanup
    echo "下载的 Node.js 没能解开。${MANUAL_HINT}"
    return 1
  fi
  extracted=""
  for dir in "$tmp"/node-*; do
    if [ -d "$dir" ] && [ -x "${dir}/bin/node" ]; then
      extracted="$dir"
      break
    fi
  done
  if [ -z "$extracted" ]; then
    cleanup
    echo "下载的 Node.js 没能解开。${MANUAL_HINT}"
    return 1
  fi

  mkdir -p "${HOME}/.vivic"
  rm -rf "$NODE_HOME"
  mv "$extracted" "$NODE_HOME"
  cleanup
  ensure_path_in_profile
}

if ! node_ok; then
  if [ -x "${NODE_HOME}/bin/node" ]; then
    export PATH="${NODE_HOME}/bin:${PATH}"
    hash -r
    [ "$dry_run" = 1 ] || ensure_path_in_profile
  fi
fi

if ! node_ok; then
  if [ "$dry_run" = 1 ]; then
    echo "[dry-run] 这台电脑还没有可用的 Node.js 24，正式安装时会自动装到 ${NODE_HOME}，并把它加进终端的搜索路径。"
    echo "[dry-run] 装好 Node.js 之后才能继续预览安装向导，预览到此为止。"
    exit 0
  fi
  echo "这台电脑还没有可用的 Node.js 24，正在自动安装..."
  install_local_node
  export PATH="${NODE_HOME}/bin:${PATH}"
  hash -r
fi

if ! node_ok; then
  echo "Node.js 还是用不了。${MANUAL_HINT}"
  exit 1
fi

cd "$script_dir"
npm run setup -- "$@"
