#!/usr/bin/env bash
# Backs up the public hrai stack to the restic repository named in /etc/hrai-backup/env.
# The services holding SQLite and JSON state stop for the copy, so the snapshot is consistent;
# they start again even when the backup fails.
set -euo pipefail

set -a
. /etc/hrai-backup/env
set +a

stateful=(hrai pocket-id tinyauth)
compose=(docker compose --project-directory /srv/hrai/deploy)

"${compose[@]}" stop "${stateful[@]}"
trap '"${compose[@]}" start "${stateful[@]}"' EXIT
restic backup --tag hrai /srv/hrai/data /srv/hrai/games /srv/hrai/secrets /srv/hrai/deploy/.env
"${compose[@]}" start "${stateful[@]}"
trap - EXIT

# The server is append-only, so pruning happens on the Synology (prune.sh), not here.
restic check --read-data-subset 2%
