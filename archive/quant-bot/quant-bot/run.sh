#!/bin/bash
# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $# -ne 1 ]]; then
  echo "invalid"
  exit 1
fi

if [[ "$1" == "-d" || "$1" == "-dev" ]]; then
  cd "$SCRIPT_DIR/nexus"
  npm i
  npm run dev

elif [[ "$1" == "-b" || "$1" == "-build" ]]; then
  cd "$SCRIPT_DIR/nexus"
  npm i
  npm run build

elif [[ "$1" == "-s" || "$1" == "-start" ]]; then
  cd "$SCRIPT_DIR/nexus"
  npm run start

else
  echo "invalid argument: $1"
  exit 1
fi
