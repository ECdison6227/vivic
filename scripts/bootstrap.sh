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

  if [ -e "$target" ] && [ ! -f "$target/install.sh" ]; then
    echo "${target} 已经存在，但不是 Vivic 的目录。请改名或挪走它，再重新运行这条命令。"
    exit 1
  fi

  echo "① 下载 Vivic 最新版到 ${target} ..."
  # 临时目录和 ~/Vivic 放在同一块磁盘上，最后一步替换才是瞬间完成的改名。
  VIVIC_TMP="$(mktemp -d "${target}.download.XXXXXX")"
  trap 'rm -rf "$VIVIC_TMP"' EXIT
  local tmp="$VIVIC_TMP"
  if ! curl -fsSL "$url" -o "$tmp/vivic.tar.gz"; then
    echo "下载失败，请检查网络后重新运行这条命令。"
    exit 1
  fi
  mkdir -p "$tmp/src"
  tar -xzf "$tmp/vivic.tar.gz" -C "$tmp/src" --strip-components 1
  if [ ! -x "$tmp/src/install.sh" ]; then
    echo "下载的文件不完整，请重新运行这条命令。"
    exit 1
  fi

  # 新版先完整解开再替换旧版：插件是从这个目录链接安装的，目录必须一直完整。
  if [ -e "$target" ]; then
    rm -rf "${target}.old"
    mv "$target" "${target}.old"
  fi
  mv "$tmp/src" "$target"
  rm -rf "${target}.old"

  echo "② 打开安装向导（第一次大约 10 分钟，跟着提示按回车即可）..."
  cd "$target"
  ./install.sh "$@" < /dev/tty
}

main "$@"
