#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: sh create.sh <directory>" >&2
  exit 1
fi

target=$1
if [ -e "$target" ] && [ ! -d "$target" ]; then
  echo "Not a directory: $target" >&2
  exit 1
fi
if [ -d "$target" ] && [ -n "$(ls -A "$target" 2>/dev/null)" ]; then
  echo "Directory is not empty: $target" >&2
  exit 1
fi

mkdir -p "$target"
script_dir=
if [ -f "$0" ]; then
  script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd || true)
fi
local_template="$script_dir/_templates/cloudflare/worker-blood"
if [ -d "$local_template" ]; then
  cp -R "$local_template/." "$target/"
else
  for command_name in curl tar; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
      echo "Missing required command: $command_name" >&2
      exit 1
    fi
  done
  temporary=$(mktemp -d)
  trap 'rm -rf "$temporary"' EXIT
  trap 'exit 1' HUP INT TERM
  curl -fsSL https://github.com/hayatosc/workers-blood/archive/refs/heads/main.tar.gz -o "$temporary/workers-blood.tar.gz"
  tar -xzf "$temporary/workers-blood.tar.gz" -C "$temporary"
  cp -R "$temporary/workers-blood-main/_templates/cloudflare/worker-blood/." "$target/"
fi

# The newest local runtime lags behind the date by some days.
if compatibility_date=$(date -u -d '7 days ago' +%F 2>/dev/null); then
  :
elif compatibility_date=$(date -u -v-7d +%F 2>/dev/null); then
  :
else
  echo "Could not determine a recent UTC date" >&2
  exit 1
fi

config="$target/cloudflare.config.ts"
temporary_config="$target/.cloudflare.config.ts.tmp"
sed "s/__COMPATIBILITY_DATE__/$compatibility_date/" "$config" > "$temporary_config"
mv "$temporary_config" "$config"

printf '\nCreated %s\n\nNext steps:\n  cd %s\n  npm install\n  blood pkg lock\n  blood pkg fetch\n  npm start\n' "$target" "$target"
