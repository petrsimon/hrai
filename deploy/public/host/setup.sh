#!/usr/bin/env bash
# One-time host preparation for the public hrai stack. Safe to run again.
# Run on the VPS as root from this directory: sudo ./setup.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=/srv/hrai
admin=${SUDO_USER:?run through sudo so the admin user is known}

if ! id hrai >/dev/null 2>&1; then
	useradd --system --home-dir "$root" --no-create-home --shell /usr/sbin/nologin hrai
fi
usermod -aG hrai "$admin"

# The admin (group hrai) updates deploy/ and games/; only the containers' user reads data/.
install -d -o hrai -g hrai -m 0750 "$root"
install -d -o hrai -g hrai -m 2770 "$root/deploy" "$root/games"
install -d -o hrai -g hrai -m 0700 "$root/data" \
	"$root/data/caddy" "$root/data/hrai" "$root/data/pocket-id" "$root/data/tinyauth"
install -d -o hrai -g hrai -m 0700 "$root/secrets"

secret() {
	local file=$root/secrets/$1
	if [ ! -s "$file" ]; then
		umask 077
		openssl rand -base64 32 | tr -d '\n' >"$file"
	fi
	chown hrai:hrai "$file"
	chmod 0400 "$file"
}
secret pocket_id_encryption_key
# Placeholder until the Tinyauth client exists in Pocket ID; replace with the real secret then.
secret tinyauth_pocketid_client_secret

install -m 0755 "$here/docker-guard.sh" /usr/local/sbin/hrai-docker-guard
install -m 0644 "$here/hrai-docker-guard.service" /etc/systemd/system/hrai-docker-guard.service
systemctl daemon-reload
systemctl enable --now hrai-docker-guard.service

if ufw status | grep -q '^Status: active'; then
	"$here/ufw-docker-user.sh"
fi

echo "hrai uid=$(id -u hrai) gid=$(id -g hrai); put them in $root/deploy/.env."
echo "$admin was added to group hrai; log in again for it to apply."
