#!/bin/zsh
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
[[ -x node_modules/.bin/electron && -d node_modules/qrcode-generator ]] || npm install --no-audit --no-fund
node scripts/build-mobile.mjs
exec node_modules/.bin/electron build/mobile-main.cjs
