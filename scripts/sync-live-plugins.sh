#!/bin/sh
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
exec python3 - "$repo" "${VIVIC_LIVE_DIR:-$HOME/Vivic}" "$@" <<'PY'
import ctypes
import datetime
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

repo, root = map(Path, sys.argv[1:3])
args = sys.argv[3:]
if set(args) - {"--dry-run", "--allow-dirty"}:
    sys.exit("用法：sync-live-plugins.sh [--dry-run] [--allow-dirty]")
names = ["space", "voice", "replies", "relay", "maps", "home"]
manifest = ".vivic-release-manifest.json"
source = repo / "plugins"
root = root.resolve()
live = root / "plugins"
if live.is_symlink() or live == source or live in source.parents or source in live.parents:
    sys.exit("目标必须是独立的安装目录")
git = ["git", "--no-optional-locks", "-C", repo]
paths = ["plugins/" + name for name in names]
sha = subprocess.check_output([*git, "rev-parse", "--verify", "HEAD"], text=True).strip()
status = subprocess.check_output([*git, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", *paths])
dirty = bool(status)
if dirty and "--allow-dirty" not in args:
    sys.exit("六个插件目录中存在未提交改动，请先提交，或显式传入 --allow-dirty。")
for name in names:
    spec = source / name / "openclaw.plugin.json"
    if not spec.is_file() or json.loads(spec.read_text()).get("id") != "vivic-" + name:
        sys.exit("插件不完整：" + name)
if "--dry-run" in args:
    print(f"预览 {live}，同步 {', '.join(names)}，清理 phone、migrate，写入 {manifest}，版本 {sha}，dirty={str(dirty).lower()}")
    sys.exit(0)

def exchange(stage, live):
    # Both names stay present throughout activation, even for an existing nonempty directory.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        rc = libc.renamex_np(os.fsencode(stage), os.fsencode(live), 2)  # RENAME_SWAP
    elif sys.platform.startswith("linux"):
        rc = libc.renameat2(-100, os.fsencode(stage), -100, os.fsencode(live), 2)  # RENAME_EXCHANGE
    else:
        sys.exit("此系统不支持原子交换插件目录")
    if rc != 0:
        raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))

root.mkdir(parents=True, exist_ok=True)
lock = os.open(root, os.O_RDONLY)
try:
    fcntl.flock(lock, fcntl.LOCK_EX)
    if live.is_symlink() or (live.exists() and not live.is_dir()):
        sys.exit("目标 plugins 必须是目录")
    with tempfile.TemporaryDirectory(prefix=".vivic-sync-", dir=root) as staging:
        stage = Path(staging) / "plugins"
        stage.mkdir()
        if live.exists():
            # Preserve unrelated plugins, their symlinks and local files.
            managed = set(names) | {"phone", "migrate", manifest}
            for item in live.iterdir():
                if item.name in managed:
                    continue
                dest = stage / item.name
                if item.is_symlink():
                    dest.symlink_to(os.readlink(item))
                elif item.is_dir():
                    shutil.copytree(item, dest, symlinks=True)
                else:
                    shutil.copy2(item, dest)
        if dirty:
            ignored = subprocess.check_output([*git, "ls-files", "--others", "--ignored", "--exclude-standard",
                                               "--directory", "-z", "--", *paths])
            ignored_paths = {repo / os.fsdecode(path) for path in ignored.split(b"\0") if path}
            def ignore(directory, entries):
                return [entry for entry in entries if Path(directory) / entry in ignored_paths or entry == ".git"]
            for name in names:
                shutil.copytree(source / name, stage / name, symlinks=True, ignore=ignore)
        else:
            # Read the recorded commit so concurrent edits and ignored local files cannot enter a clean release.
            with subprocess.Popen([*git, "archive", "--format=tar", sha, "--", *paths], stdout=subprocess.PIPE) as archive:
                subprocess.run(["tar", "-xf", "-", "-C", staging], stdin=archive.stdout, check=True)
                if archive.wait():
                    sys.exit("无法读取插件的已提交版本")
        (stage / manifest).write_text(json.dumps({
            "commit": sha,
            "dirty": dirty,
            "syncedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "plugins": names,
        }, indent=2) + "\n")
        if live.exists():
            shutil.copystat(live, stage)
            exchange(stage, live)
        else:
            stage.rename(live)
finally:
    os.close(lock)
print(f"已同步 {live}（{sha}）")
PY
