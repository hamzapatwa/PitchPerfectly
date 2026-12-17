#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -x python/.venv/bin/python ]; then
  if [ -z "${PYTHON:-}" ]; then
    for interpreter in python3.13 python3.12 python3; do
      if command -v "$interpreter" >/dev/null; then PYTHON="$interpreter"; break; fi
    done
  fi
  "${PYTHON:-python3}" -m venv python/.venv
fi
if [ "$(uname)" = Linux ]; then
  python/.venv/bin/python -m pip install --index-url https://download.pytorch.org/whl/cpu torch==2.8.0 torchaudio==2.8.0
fi
python/.venv/bin/python -m pip install -r python/requirements.txt
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix frontend run build
export PORT="${PORT:-8081}"
export PITCH_DATA="${PITCH_DATA:-$PWD/.pitch-data}"
exec node backend/server.js
