#!/usr/bin/env bash
# Met l'application à jour sur le VPS. Lancé par GitHub Actions, ou à la main.
# Si la nouvelle version ne démarre pas, la précédente est remise en place.
set -euo pipefail

# Dans une fonction : bash lit tout le script avant que git ne remplace ce fichier.
main() {
  cd "$(dirname "$(readlink -f "$0")")"
  exec 9> .git/deploy.lock
  flock -w 900 9 || { echo "Un autre déploiement est en cours."; exit 1; }

  local previous target
  previous=$(git rev-parse HEAD)
  git fetch --quiet origin main
  target=$(git rev-parse FETCH_HEAD)
  echo "Déploiement de ${target:0:7} (version actuelle : ${previous:0:7})"
  git checkout --quiet --detach "$target"

  if start; then
    docker image prune --force --filter label=com.docker.compose.project=socialnetworkkit > /dev/null || true
    echo "En ligne : ${target:0:7}"
    return
  fi

  echo "La version ${target:0:7} ne démarre pas. Journaux :"
  docker compose logs --tail 40 || true
  git checkout --quiet --detach "$previous"
  if start; then echo "Version précédente rétablie : ${previous:0:7}"; else echo "La version précédente ne démarre pas non plus : interviens sur le serveur."; fi
  exit 1
}

start() { docker compose up --detach --build --remove-orphans --wait --wait-timeout 120; }

main "$@"
exit
