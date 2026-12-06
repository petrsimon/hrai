#!/usr/bin/env bash
# Opens ufw's DOCKER-USER chain for the hrai stack's Caddy: the internet may reach it on 80/tcp,
# 443/tcp and 443/udp, and it may reach out for DNS and, on 443/tcp, Let's Encrypt. Docker's
# embedded DNS sends outside lookups from the container's own network, so they pass this chain too.
# The rules match the edge network's bridge, hrai-edge, so other containers' published ports stay
# closed. Where the file already ends DOCKER-USER with a DROP, the rules go in before it.
# Safe to run again: every DOCKER-USER rule naming hrai-edge is this script's, and is replaced.
# Run on the VPS as root from this directory: sudo ./ufw-docker-user.sh
set -euo pipefail

rules="-A DOCKER-USER -o hrai-edge -p tcp -m multiport --dports 80,443 -j ACCEPT
-A DOCKER-USER -o hrai-edge -p udp --dport 443 -j ACCEPT
-A DOCKER-USER -i hrai-edge -p tcp -m multiport --dports 53,443 -j ACCEPT
-A DOCKER-USER -i hrai-edge -p udp --dport 53 -j ACCEPT"

for file in /etc/ufw/after.rules /etc/ufw/after6.rules; do
	grep -v -e '^-A DOCKER-USER .*hrai-edge' -e '^# hrai-public:' "$file" >"$file.old" || true
	if grep -qxF -- '-A DOCKER-USER -j DROP' "$file.old"; then
		RULES=$rules awk '$0 == "-A DOCKER-USER -j DROP" { print ENVIRON["RULES"] } { print }' \
			"$file.old" >"$file.new"
	elif grep -qxF -- ':DOCKER-USER - [0:0]' "$file.old"; then
		RULES=$rules awk '{ print } $0 == ":DOCKER-USER - [0:0]" { print ENVIRON["RULES"] }' \
			"$file.old" >"$file.new"
	else
		{ printf '*filter\n:DOCKER-USER - [0:0]\n%s\nCOMMIT\n' "$rules"; cat "$file.old"; } >"$file.new"
	fi
	rm "$file.old"
	if cmp -s "$file" "$file.new"; then
		rm "$file.new"
		continue
	fi
	cp -a "$file" "$file.$(date +%Y%m%d_%H%M%S)"
	chmod --reference="$file" "$file.new"
	mv "$file.new" "$file"
done

ufw reload
