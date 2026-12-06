#!/usr/bin/env bash
# Opens ufw's DOCKER-USER chain for the hrai stack's Caddy: the internet may reach it on 80/tcp,
# 443/tcp and 443/udp, and it may reach out on 443/tcp for Let's Encrypt. The rules match the edge
# network's bridge, hrai-edge, so other containers' published ports stay closed. Where the file
# already ends DOCKER-USER with a DROP, the rules go in before it. Safe to run again.
# Run on the VPS as root from this directory: sudo ./ufw-docker-user.sh
set -euo pipefail

marker='# hrai-public: Caddy on the hrai-edge bridge'
rules="$marker
-A DOCKER-USER -o hrai-edge -p tcp -m multiport --dports 80,443 -j ACCEPT
-A DOCKER-USER -o hrai-edge -p udp --dport 443 -j ACCEPT
-A DOCKER-USER -i hrai-edge -p tcp --dport 443 -j ACCEPT"

for file in /etc/ufw/after.rules /etc/ufw/after6.rules; do
	if grep -qxF -- "$marker" "$file"; then
		continue
	fi
	cp -a "$file" "$file.$(date +%Y%m%d_%H%M%S)"
	if grep -qxF -- '-A DOCKER-USER -j DROP' "$file"; then
		RULES=$rules awk '$0 == "-A DOCKER-USER -j DROP" { print ENVIRON["RULES"] } { print }' \
			"$file" >"$file.new"
	else
		{ printf '*filter\n:DOCKER-USER - [0:0]\n%s\nCOMMIT\n' "$rules"; cat "$file"; } >"$file.new"
	fi
	chmod --reference="$file" "$file.new"
	mv "$file.new" "$file"
done

ufw reload
