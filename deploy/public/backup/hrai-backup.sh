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

# zavlaha shares the host and keeps running: SQLite's online backup copies its database
# consistently while it writes.
extra=()
if [ -f /opt/zavlaha/data/zavlaha.db ]; then
	install -d -m 0700 /var/backups/zavlaha
	sqlite3 /opt/zavlaha/data/zavlaha.db ".backup /var/backups/zavlaha/zavlaha.db"
	extra=(/var/backups/zavlaha /opt/zavlaha/config.yaml /opt/zavlaha/docker-compose.yml)
fi

"${compose[@]}" stop "${stateful[@]}"
trap '"${compose[@]}" start "${stateful[@]}"' EXIT
restic backup --tag hrai /srv/hrai/data /srv/hrai/games /srv/hrai/secrets /srv/hrai/deploy/.env \
	"${extra[@]}"
"${compose[@]}" start "${stateful[@]}"
trap - EXIT

# The server is append-only, so pruning happens on the Synology (prune.sh), not here.
restic check --read-data-subset 2%
