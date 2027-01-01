#!/bin/sh
# Creates .env with a random key, then starts NELVIS POSTE. Usage: ./install.sh https://mail-api.example.com smtp.example.com
set -eu
cd "$(dirname "$0")"
if [ ! -f .env ]; then
  [ $# -eq 2 ] || { echo "Usage: ./install.sh PUBLIC_URL RELAY_HOST"; exit 1; }
  key=poste_$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
  umask 077
  sed -e "s|^POSTE_KEYS=.*|POSTE_KEYS=$key|" -e "s|^PUBLIC_URL=.*|PUBLIC_URL=$1|" -e "s|^RELAY_HOST=.*|RELAY_HOST=$2|" .env.example > .env
  echo "API key: $key (kept in .env). Add RELAY_USER and RELAY_PASS there if your relay needs them, then run: docker compose up -d"
fi
docker compose up -d --build
