#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Groundvolume contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Sets one value in /opt/groundvolume/.env without ever showing it, then restarts the app.
#   scripts/set-secret.sh PERPLEXITY_API_KEY
# The value is typed (or pasted) at the prompt and is not echoed or stored in your shell history.
set -euo pipefail
cd "$(dirname "$0")/.."
name="${1:-}"
if ! [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
  echo "usage: $0 NAME   (for example PERPLEXITY_API_KEY, OPENAI_API_KEY, BING_WEBMASTER_API_KEY, DATAFORSEO_PASSWORD, GOOGLE_SERVICE_ACCOUNT_JSON)"
  exit 2
fi
read -r -s -p "Value for ${name} (hidden): " value
echo
if [ -z "$value" ]; then echo "empty value: nothing changed"; exit 1; fi
case "$value" in
  *$'\n'* | *\"* | *\'* | *' '*) echo "the value must be one line with no spaces or quotes (for a JSON file, paste its base64 instead)"; exit 1 ;;
esac
umask 077
{ grep -v "^${name}=" .env || true; printf '%s=%s\n' "$name" "$value"; } > .env.new
mv .env.new .env
chmod 600 .env
docker compose up -d app > /dev/null 2>&1
echo "${name} saved; the app was restarted. Check:  docker logs --tail 6 groundvolume-app-1"
