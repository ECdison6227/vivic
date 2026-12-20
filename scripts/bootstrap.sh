#!/usr/bin/env bash
# 一行命令安装 Vivic：curl -fsSL https://vivic.example.com/install | bash
# 把最新代码下载到 ~/Vivic，再运行里面的 install.sh（装 Node.js、OpenClaw，打开安装向导）。
# 重跑同一条命令就是更新。不使用 sudo。
# 整个脚本包在 main 里，下载到一半断掉时不会执行半截命令。
set -euo pipefail

MARKER=".vivic-oneline-install"

main() {
  local target="${VIVIC_DIR:-$HOME/Vivic}"
  # 代码包由 scripts/publish-install.sh 从 main 打包放到服务器（GitHub 的打包下载不稳定）。
  local base="${VIVIC_PUBLIC_BASE_URL:-https://vivic.example.com}"
  local url="${base%/}/download/vivic.tar.gz"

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
    case "$arg" in
      --dry-run) preview=1 ;;
      --help|-h)
        echo "用法：curl -fsSL https://vivic.example.com/install | bash -s -- [参数]"
        echo "  不加参数    安装或更新 Vivic（装到 ${target}）"
        echo "  --yes       跳过插件安装确认和试用结束后的语音密钥提问"
        echo "  --dry-run   只预览，不改动电脑"
        return 0 ;;
    esac
  done

  # 只替换这条命令以前装好的目录（带标记文件）；自己下载或克隆的代码、别的同名文件夹一律不动。
  if [ -e "$target" ] && [ ! -f "$target/$MARKER" ]; then
    if [ -d "$target/.git" ]; then
      echo "${target} 是 Vivic 的源码仓库，这条命令不会替换它。请在里面用 git pull 更新，再运行 ./install.sh。"
    else
      echo "${target} 已经存在，但不是这条命令装的 Vivic。请改名或挪走它，再重新运行这条命令。"
    fi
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
  if [ ! -x "$tmp/src/install.sh" ] || ! grep -q '"name": "vivic"' "$tmp/src/package.json" 2>/dev/null; then
    echo "下载的文件不完整，请重新运行这条命令。"
    exit 1
  fi

  if [ "$preview" = 1 ]; then
    echo "② 预览模式：不改动 ${target} ..."
    "$tmp/src/install.sh" "$@" < /dev/tty
    return
  fi

  # 旧版先挪到备份里，新版装不成功就原样换回来。
  local backup=""
  if [ -e "$target" ]; then
    backup="$(mktemp -d "${target}.old.XXXXXX")"
    mv "$target" "$backup/Vivic"
  fi
  : > "$tmp/src/$MARKER"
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

main "$@"
