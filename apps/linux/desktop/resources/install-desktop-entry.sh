#!/bin/sh
# For the tarball: adds LinkShell to this user's app menu, pointing at this folder.
# Run it again after moving the folder; `--remove` takes the entry out.
set -eu
here="$(dirname "$(readlink -f "$0")")"
data="${XDG_DATA_HOME:-$HOME/.local/share}"
entry="$data/applications/linkshell.desktop"
icon="$data/icons/hicolor/256x256/apps/linkshell.png"
if [ "${1:-}" = "--remove" ]; then
  rm -f "$entry" "$icon"
  echo "Removed $entry"
  exit 0
fi
case "$here" in
  *[\ \"\'\\\$\`]*) exec_path="\"$(printf '%s' "$here/start-linkshell" | sed 's/[\\"`$]/\\&/g')\"" ;;
  *) exec_path="$here/start-linkshell" ;;
esac
mkdir -p "$(dirname "$entry")" "$(dirname "$icon")"
cp "$here/linkshell.png" "$icon"
sed "s|^Exec=.*|Exec=$exec_path %U|" "$here/linkshell.desktop" > "$entry"
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$data/applications" || true
echo "Added $entry"
