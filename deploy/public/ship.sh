#!/usr/bin/env bash
# Builds the editor and hrai server images here and copies them, with the stack's config and the
# placeholder games, to the VPS. The VPS never builds: an editor build needs more memory than the
# shared host should spare.
#
#   deploy/public/ship.sh [ssh-host]      (default host: assistant)
#
# Then on the VPS: cd /srv/hrai/deploy && docker compose up -d
set -euo pipefail

host=${1:-assistant}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
tag=$(git -C "$repo" rev-parse --short HEAD)

if [ -n "$(git -C "$repo" status --porcelain)" ]; then
	echo "Working tree is dirty; commit first so the image tag names what is inside." >&2
	exit 1
fi

docker build -f "$repo/docker/editor.Dockerfile" -t "hrai-editor:$tag" "$repo"
docker build -f "$repo/docker/hrai.Dockerfile" -t "hrai-server:$tag" "$repo"
docker save "hrai-editor:$tag" "hrai-server:$tag" | gzip | ssh "$host" 'gunzip | docker load'

rsync -rlt --chmod=D2770,F0640 "$here/compose.yaml" "$here/Caddyfile" "$host:/srv/hrai/deploy/"
rsync -rlt --ignore-existing --chmod=D2770,F0644 "$here/games/" "$host:/srv/hrai/games/"
ssh "$host" "sed -i 's/^HRAI_TAG=.*/HRAI_TAG=$tag/' /srv/hrai/deploy/.env"
echo "Shipped $tag. On $host: cd /srv/hrai/deploy && docker compose up -d"
