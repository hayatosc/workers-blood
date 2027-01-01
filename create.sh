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

for command_name in curl tar node npm; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Missing required command: $command_name" >&2
    exit 1
  fi
done

if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)'; then
  echo "Node.js 22.19 or later is required" >&2
  exit 1
fi

if ! command -v blood >/dev/null 2>&1; then
  echo "Installing Blood..."
  curl -fsSL https://raw.githubusercontent.com/anomalyco/blood/HEAD/tools/install/install.sh | sh
  blood_root=${BLOOD_HOME:-$HOME/.blood}
  PATH="$blood_root/bin:$PATH"
fi

if ! command -v blood >/dev/null 2>&1; then
  echo "Blood installation did not provide the blood command" >&2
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
  temporary=$(mktemp -d)
  trap 'rm -rf "$temporary"' EXIT
  trap 'exit 1' HUP INT TERM
  curl -fsSL https://github.com/hayatosc/workers-blood/archive/refs/heads/main.tar.gz -o "$temporary/workers-blood.tar.gz"
  tar -xzf "$temporary/workers-blood.tar.gz" -C "$temporary"
  cp -R "$temporary/workers-blood-main/_templates/cloudflare/worker-blood/." "$target/"
fi

cd "$target"
npm install --no-audit --no-fund --no-update-notifier

node <<'NODE'
const fs = require('node:fs')

let compatibilityDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
try {
  const cli = fs.readFileSync('node_modules/wrangler/wrangler-dist/cli.js', 'utf8')
  const match = cli.match(/DEFAULT_COMPAT_DATE = "(\d{4}-\d{2}-\d{2})"/)
  if (match) compatibilityDate = match[1]
} catch {}

const path = 'cloudflare.config.ts'
const source = fs.readFileSync(path, 'utf8')
fs.writeFileSync(path, source.replace('__COMPATIBILITY_DATE__', compatibilityDate))
NODE

blood pkg lock
blood pkg fetch

printf '\nCreated %s\n\nNext steps:\n  cd %s\n  npm start\n' "$target" "$target"
