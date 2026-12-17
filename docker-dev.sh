#!/bin/sh
set -eu
cd "$(dirname "$0")"
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build studio
cd frontend
npm ci
VITE_PROXY_TARGET="http://127.0.0.1:${PITCH_PORT:-8081}" npm run dev
