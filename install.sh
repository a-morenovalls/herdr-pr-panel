#!/bin/sh
# Install (or update) the pr-panel mod into Herdr.app. Herdr hot-reloads it.
set -eu
src=$(cd "$(dirname "$0")/mod" && pwd)
dest="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/pr-panel"
[ -L "$dest" ] && rm "$dest"
mkdir -p "$dest"
for f in "$src"/*.js "$src"/mod.json; do
  cmp -s "$f" "$dest/$(basename "$f")" 2>/dev/null || cp "$f" "$dest/"
done
herdr-app check "$dest"
