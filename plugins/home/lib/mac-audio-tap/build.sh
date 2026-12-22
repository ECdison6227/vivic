#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
mode=${1:---build-only}
case "$mode" in
  --build-only|--install|--upgrade|--uninstall) ;;
  *) echo "usage: $0 [--build-only|--install|--upgrade|--uninstall]" >&2; exit 2 ;;
esac
label=com.example.vivic.audio-tap
app="$PWD/build/VivicAudioTap.app"
bin=Contents/MacOS/VivicAudioTap
target="$HOME/Applications/VivicAudioTap.app"
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"

if [[ "$mode" == --uninstall ]]; then
  launchctl bootout "$domain/$label" 2>/dev/null || true
  rm -f "$plist"
  echo "已卸载 $label"
  exit 0
fi

mkdir -p "$app/Contents/MacOS"
# Do not ship hundreds of MB of SDK module caches with the home plugin.
scratch=$(mktemp -d "$PWD/build/swift.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
export TMPDIR="$scratch"
plutil -lint Info.plist "$label.plist"
cp Info.plist "$app/Contents/Info.plist"
swiftc -target arm64-apple-macosx14.2 -O -module-cache-path "$scratch/cache" \
  -import-objc-header Ring.h Audio.swift Peer.swift main.swift -framework CoreAudio \
  -framework AVFoundation -framework IOKit -o "$app/$bin"

sign_id="${VIVIC_SIGN_IDENTITY:-}"
if [[ -z "$sign_id" ]] && security find-identity -v -p codesigning 2>/dev/null | grep -Fq '"Vivic Local Audio Tap"'; then
  sign_id="Vivic Local Audio Tap"
fi
if [[ -n "$sign_id" ]]; then
  codesign --force --sign "$sign_id" --timestamp=none "$app"
else
  echo "提示：未检测到固定签名证书（Vivic Local Audio Tap），已回退 ad-hoc 签名；重编译后可能需重新确认系统录音权限。" >&2
  codesign --force --sign - --timestamp=none "$app"
fi
codesign --verify --strict "$app"
lipo "$app/$bin" -verify_arch arm64
file "$app/$bin"
if [[ "$mode" == --install || "$mode" == --upgrade ]]; then
  mkdir -p "$HOME/Applications" "$HOME/Library/LaunchAgents"
  if launchctl print "$domain/$label" >/dev/null 2>&1; then
    if [[ "$mode" == --upgrade ]]; then
      launchctl bootout "$domain/$label" 2>/dev/null || true
      sleep 0.5
    else
      echo "收音助手已在运行，请在会议结束后使用 --upgrade 或先 --uninstall 再安装。" >&2
      exit 1
    fi
  fi
  rm -rf "$target"
  ditto "$app" "$target"
  cp "$label.plist" "$plist"
  plutil -replace ProgramArguments.0 -string "$target/$bin" "$plist"
  launchctl bootstrap "$domain" "$plist" || { sleep 1; launchctl bootstrap "$domain" "$plist"; }
fi
