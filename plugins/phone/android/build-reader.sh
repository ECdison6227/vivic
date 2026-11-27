#!/bin/sh
# Rebuild the bundled Android 15 shell reader with the local SDK and JDK.
set -eu
cd "$(dirname "$0")"
: "${ANDROID_HOME:?Set ANDROID_HOME to the existing SDK}"
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
mkdir "$build/classes" "$build/dex"
platform="$ANDROID_HOME/platforms/android-37.0/android.jar"
javac --release 8 -g:none -cp "$platform" -d "$build/classes" SettingsPane.java AppLabel.java
"$ANDROID_HOME/build-tools/36.0.0/d8" --min-api 35 --lib "$platform" --output "$build/dex" "$build/classes/vivic/phone/"*.class
cp "$build/dex/classes.dex" ../lib/settings-pane.dex
