#!/bin/bash
# Comprueba si hay nuevos commits en origin/main; si los hay, baja el código,
# recompila, añade los modelos nuevos a OpenCode y deja el proxy listo.
# Si el repo tiene cambios locales, no tocamos nada.
set -u
REPO="${M365_REPO:-/home/ubuntu/servicios/m365-copilot-proxy}"
LOG="$REPO/auto-update.log"
exec >>"$LOG" 2>&1
echo "=== $(date -Is) ==="

cd "$REPO" || exit 1
git fetch -q origin || { echo "fetch falló"; exit 1; }

LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse origin/main)
if [ "$LOCAL" = "$REMOTE" ]; then
  echo "sin cambios ($LOCAL)"
  exit 0
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "hay cambios locales; no actualizo para no sobrescribirlos"
  exit 1
fi

echo "actualizando $LOCAL -> $REMOTE"
git merge --ff-only origin/main || { echo "merge falló"; exit 1; }

echo "recompilando..."
pnpm build >/dev/null 2>&1 || { echo "build falló"; exit 1; }

if [ -f scripts/sync-opencode-models.mjs ]; then
  echo "sincronizando modelos nuevos en OpenCode..."
  node scripts/sync-opencode-models.mjs --since "$LOCAL" || echo "sync de modelos de OpenCode falló; sigo"
fi

echo "listo: $(git rev-parse --short HEAD) (el proxy arranca con este codigo)"
