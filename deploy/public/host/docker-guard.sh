#!/usr/bin/env bash
# Keeps the public stack's Docker networks away from the host itself and from the tailnet.
#
# The rules sit in the raw table's PREROUTING chain, which runs before routing and before the
# filter chains that Docker and Tailscale rewrite whenever they restart, so neither can reorder
# a rule ahead of these. Replies to inbound connections are addressed to the client, not to a
# local address, so published ports keep working.
set -euo pipefail

edge4=172.31.249.0/24
backend4=172.31.250.0/24
edge6=fd68:7261:6900:249::/64
tailnet4=100.64.0.0/10
tailnet6=fd7a:115c:a1e0::/48

ensure() {
	local tool=$1
	shift
	"$tool" -t raw -C PREROUTING "$@" 2>/dev/null || "$tool" -t raw -I PREROUTING "$@"
}

for net in "$edge4" "$backend4"; do
	ensure iptables -s "$net" -m addrtype --dst-type LOCAL -j DROP
done
ensure iptables -s "$edge4" -d "$tailnet4" -j DROP
ensure ip6tables -s "$edge6" -m addrtype --dst-type LOCAL -j DROP
ensure ip6tables -s "$edge6" -d "$tailnet6" -j DROP
