#!/usr/bin/env bash
# Descarga BookBuddy CSV desde el Worker (KV) y actualiza library-details.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"

API="${BOOKLOC_API:-https://booklocation-worker.booklocation-jorgezuluaga.workers.dev}"
TOKEN="${BOOKLOC_TOKEN:-}"
if [[ -z "$TOKEN" && -f .secrets/booklocation-token ]]; then
  TOKEN="$(tr -d '[:space:]' < .secrets/booklocation-token)"
fi
if [[ -z "$TOKEN" ]]; then
  echo "Falta BOOKLOC_TOKEN o .secrets/booklocation-token" >&2
  exit 1
fi

auth=(-H "Authorization: Bearer ${TOKEN}")
mkdir -p update

echo ">>> Estado BookBuddy en Worker…"
status_json="$(curl -fsS "${auth[@]}" "${API}/bookbuddy/status")"
python3 - "$status_json" <<'PY'
import json, sys
meta = json.loads(sys.argv[1]).get("meta") or {}
csv_meta = meta.get("csv")
print("  csv :", "sí" if csv_meta else "no", f"({csv_meta.get('originalName','')})" if csv_meta else "")
if not csv_meta:
    raise SystemExit("No hay CSV subido en el Worker.")
PY

echo ">>> Descargando update/bookbuddy.csv…"
curl -fsS "${auth[@]}" "${API}/bookbuddy/file/csv" -o update/bookbuddy.csv

echo ">>> Import BookBuddy → library-details…"
make library-bookbuddy-update

echo ">>> Listo. Portadas HTML: make library-bookbuddy-covers (local). Luego commit/push de info/."
