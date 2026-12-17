#!/bin/sh
set -eu
cd "$(dirname "$0")"
docker compose up -d --build studio
echo "PitchPerfectly at http://127.0.0.1:${PITCH_PORT:-8081}"
