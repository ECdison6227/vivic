#!/usr/bin/env bash
# 一行命令安装 Vivic：curl -fsSL https://vivic.edsionc.top/install | bash
# 把最新代码下载到 ~/Vivic，再运行里面的 install.sh（装 Node.js、OpenClaw，打开安装向导）。
# 重跑同一条命令就是更新。不使用 sudo。
# 整个脚本包在 main 里，下载到一半断掉时不会执行半截命令。
set -euo pipefail

main() {
  local repo="ECdison6227/vivic"
  local branch="main"
  local target="${VIVIC_DIR:-$HOME/Vivic}"
  local url="https://codeload.github.com/${repo}/tar.gz/refs/heads/${branch}"

  case "$(uname -s)" in
    Darwin|Linux) ;;
    *) echo "Vivic 目前只支持 macOS 和 Linux 电脑。"; exit 1 ;;
  esac
  if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
    echo "这台电脑缺少 curl 或 tar，装好后再运行这条命令。"
    exit 1
  fi
  if ! (exec < /dev/tty) 2>/dev/null; then
    echo "安装向导需要你在终端里回答几个问题，请直接在终端窗口里运行这条命令。"
    exit 1
  fi

  local preview=0 arg
  for arg in "$@"; do
    [ "$arg" = "--dry-run" ] && preview=1
  done

  # 只替换以前由 Vivic 装好的目录，别的同名文件夹一律不动。
  if [ -e "$target" ] && ! is_vivic_dir "$target"; then
    echo "${target} 已经存在，但不是 Vivic 的目录。请改名或挪走它，再重新运行这条命令。"
    exit 1
  fi

  echo "① 下载 Vivic 最新版 ..."
  # 临时目录和 ~/Vivic 放在同一块磁盘上，替换时只是改名，瞬间完成。
  VIVIC_TMP="$(mktemp -d "${target}.download.XXXXXX")"
  trap 'rm -rf "$VIVIC_TMP"' EXIT
  local tmp="$VIVIC_TMP"
  if ! curl -fsSL "$url" -o "$tmp/vivic.tar.gz"; then
    echo "下载失败，请检查网络后重新运行这条命令。"
    exit 1
  fi
  mkdir -p "$tmp/src"
  tar -xzf "$tmp/vivic.tar.gz" -C "$tmp/src" --strip-components 1
  if [ ! -x "$tmp/src/install.sh" ] || ! is_vivic_dir "$tmp/src"; then
    echo "下载的文件不完整，请重新运行这条命令。"
    exit 1
  fi

  if [ "$preview" = 1 ]; then
    echo "② 预览模式：不改动 ${target}，只列出安装向导会做的事 ..."
    "$tmp/src/install.sh" "$@" < /dev/tty
    return
  fi

  # 旧版先挪到备份里，新版装不成功就原样换回来。
  local backup=""
  if [ -e "$target" ]; then
    backup="$(mktemp -d "${target}.old.XXXXXX")"
    mv "$target" "$backup/Vivic"
  fi
  mv "$tmp/src" "$target"

  echo "② 打开安装向导（第一次大约 10 分钟，跟着提示按回车即可）..."
  cd "$target"
  if ./install.sh "$@" < /dev/tty; then
    [ -n "$backup" ] && rm -rf "$backup"
    return 0
  fi
  if [ -n "$backup" ]; then
    cd "$HOME"
    rm -rf "$target"
    mv "$backup/Vivic" "$target"
    rm -rf "$backup"
    echo "这次没装完，已经换回原来的版本。解决上面提示的问题后，重新运行这条命令。"
  fi
  exit 1
}

is_vivic_dir() {
  [ -f "$1/install.sh" ] && grep -q '"name": "vivic"' "$1/package.json" 2>/dev/null
}

main "$@"
