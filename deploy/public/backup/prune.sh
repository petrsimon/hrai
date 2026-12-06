#!/bin/sh
# Thins out the VPS backups on the Synology. Run monthly from DSM Task Scheduler as root.
# The repository password sits next to the repository, readable by root only.
set -eu
docker run --rm \
	-v /volume1/backup/restic/hrai-backup:/repo \
	-v /volume1/backup/hrai-backup.password:/password:ro \
	restic/restic:0.20.0 -r /repo --password-file /password \
	forget --tag hrai --prune --keep-daily 7 --keep-weekly 5 --keep-monthly 12
