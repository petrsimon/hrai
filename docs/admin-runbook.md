# hrai public instance: admin runbook

How the public hrai instance at `hrai.cloud` is built, started, checked, backed up and restored.
Everything for it lives in [`deploy/public/`](../deploy/public). The local GPU stack in
`docker-compose.yml` is a different deployment and is not covered here.

## What runs where

The public stack shares the Hetzner Cloud VPS `assistant` (Ubuntu, 4 vCPU, 8 GB) with zavlaha,
which is private: tailnet only.

| Name | Serves | Container |
|------|--------|-----------|
| `hrai.cloud` | Scratch editor; `/api` and `/socket.io` go to the hrai server | `editor`, `hrai` |
| `id.hrai.cloud` | Pocket ID: passkey sign-in, users, groups | `pocket-id` |
| `auth.hrai.cloud` | Tinyauth: sign-in gate for the games, signs in through Pocket ID | `tinyauth` |
| `hry.hrai.cloud` | Games. `/` and `/public/` are open, everything else needs group `hry` | `caddy` (static files) |

Caddy is the only container with published ports (80/tcp, 443/tcp, 443/udp). It terminates TLS
with Let's Encrypt certificates, prefers the post-quantum hybrid key exchange X25519MLKEM768, and
serves HTTP/3.

AI is off: the stack has no model and `HRAI_AI_PROVIDERS` is unset.

### Containment

The public stack is the part of the VPS most likely to be attacked. These measures limit what an
attacker who breaks into it can reach:

- **Tailscale:** the node carries `tag:public-host` and may only open opensprinkler's API, which
  zavlaha needs, and the Synology's append-only backup server. It cannot reach any other tailnet
  device or port. Policy:
  [`tailscale-policy.hujson`](../deploy/public/tailscale-policy.hujson).
- **Docker networks:**
  - Only Caddy is on `edge`, the network with internet access.
  - The editor, hrai, Pocket ID and Tinyauth sit on `backend`, which is `internal: true` and has
    no route out.
  - `hrai-docker-guard` drops traffic from both networks to any host address and from `edge` to
    the tailnet.
- **Containers:**
  - Every container runs as the unprivileged system user `hrai`, not as `petr` (uid 1000).
  - Each has a read-only root filesystem, `cap_drop: ALL` and `no-new-privileges`, plus memory,
    CPU and PID limits.
  - The stack uses no Docker socket and no host networking.
- **Files:** data, secrets and games live under `/srv/hrai`, owned by `hrai`. The admin (`petr`)
  is in group `hrai` and can update `deploy/` and `games/`, but cannot read `data/`.
- **Public firewall, two layers:**
  - The Hetzner Cloud Firewall `assistant-public` allows only 22/tcp, 80/tcp, 443/tcp, 443/udp
    and ICMP.
  - `ufw` on the host (default deny in and forward, SSH allowed) covers the host's own services,
    such as zavlaha on 8090, should the cloud firewall ever be detached.
  - Docker's published ports bypass ufw's own rules, so `/etc/ufw/after.rules` drops all
    forwarded traffic to containers in the `DOCKER-USER` chain, except from the tailnet.
    `host/ufw-docker-user.sh` adds the one exception the stack needs, before that drop:
    - The internet may reach Caddy on the `hrai-edge` bridge on 80/tcp, 443/tcp and 443/udp.
    - Caddy may reach out on 443/tcp, for Let's Encrypt, and on 53, for DNS: Docker's embedded
      DNS sends outside lookups from the container's own network.
    - Nothing else on the stack's networks gets out.

Isolation is not complete. Docker group membership is root-equivalent, and a kernel or Docker
escape is a host compromise. If the public stack grows beyond an experiment, move it to its own
VPS (see [Moving to another server](#moving-to-another-server)).

## One-time host preparation

All `sudo` steps need the admin's password. Run long steps inside `tmux` so a dropped SSH
connection does not kill them.

### 1. Snapshot, updates, release upgrade

1. In the Hetzner Console, create a snapshot of `assistant` (Server → Snapshots). It costs about
   €0.01 per GB per month. Delete it once the upgraded system has run cleanly for a week.
2. Patch and reboot:

   ```sh
   sudo apt update && sudo apt full-upgrade -y && sudo apt autoremove -y && sudo reboot
   ```

3. Check the private services came back:

   ```sh
   docker ps; curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/   # zavlaha: 200
   ```

4. Upgrade to Ubuntu 26.04 LTS. This brings OpenSSH 10 with ML-KEM key exchange by default and
   OpenSSL 3.5:

   ```sh
   tmux new -s upgrade
   sudo do-release-upgrade
   ```

   When asked about `sshd_config`, keeping the installed version is fine. The hardening lives in
   `/etc/ssh/sshd_config.d/10-hardening.conf`.

5. The upgrade disables the third-party apt sources (`docker.list.disabled`,
   `tailscale.list.disabled`). Write them again in the deb822 format 26.04 uses, then finish:

   ```sh
   sudo tee /etc/apt/sources.list.d/docker.sources <<'EOF'
   Types: deb
   URIs: https://download.docker.com/linux/ubuntu
   Suites: resolute
   Components: stable
   Architectures: amd64
   Signed-By: /etc/apt/keyrings/docker.gpg
   EOF
   sudo tee /etc/apt/sources.list.d/tailscale.sources <<'EOF'
   Types: deb
   URIs: https://pkgs.tailscale.com/stable/ubuntu
   Suites: resolute
   Components: main
   Signed-By: /usr/share/keyrings/tailscale-archive-keyring.gpg
   EOF
   sudo rm /etc/apt/sources.list.d/*.list.disabled /etc/apt/sources.list.d/tailscale.list
   sudo apt update && sudo apt full-upgrade -y && sudo reboot
   ```

   When the upgrade asks about `/etc/default/grub`, keep the local version: it holds Hetzner's
   `console=ttyS0`, which the Hetzner web console needs.

### 2. fail2ban for SSH

```sh
sudo apt install -y fail2ban python3-systemd
sudo tee /etc/fail2ban/jail.d/sshd.local >/dev/null <<'EOF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
bantime.increment = true
ignoreip = 127.0.0.1/8 ::1 100.64.0.0/10 fd7a:115c:a1e0::/48
EOF
sudo systemctl enable --now fail2ban
sudo fail2ban-client status sshd
```

### 3. Tailscale tag and policy

1. In the admin console's Access controls, merge
   [`tailscale-policy.hujson`](../deploy/public/tailscale-policy.hujson) into the policy. The
   `tests` block must pass before the console saves it. Use `autogroup:member` throughout: the
   console refuses a policy that mixes it with the older `autogroup:members`.
2. Tag the node in the admin console: Machines → `assistant` → ⋯ → Edit ACL tags →
   `tag:public-host`. Tagging replaces its user owner with the tag and turns off key expiry.
   (`tailscale up --advertise-tags` does the same from the host, but resets any `up` flag not
   repeated on the command line.)

3. Verify:
   - From a laptop, `ssh assistant` still works and the Tailscale Serve URL still opens.
   - On the VPS, `curl -m 5 http://100.115.149.31:8080` answers, but
     `nc -zw3 100.118.158.7 8123` (Home Assistant) times out.
   - zavlaha still switches valves.

### 4. The `hrai` user, directories and the network guard

Copy `deploy/public/host/` to the VPS and run it:

```sh
rsync -r deploy/public/host/ assistant:hrai-host/
ssh -t assistant 'cd hrai-host && sudo ./setup.sh'
```

`setup.sh` is safe to re-run. It does the following:

- Creates the system user `hrai`.
- Creates `/srv/hrai/{deploy,games,data,secrets}`.
- Generates the Pocket ID encryption key.
- Installs and starts `hrai-docker-guard.service`.
- If ufw is active, runs `ufw-docker-user.sh`. It backs up `/etc/ufw/after.rules` and
  `after6.rules`, adds the `DOCKER-USER` rules for Caddy and reloads ufw.
- Prints the uid and gid that go into `.env`.

Log out and in again so the new `hrai` group membership applies.

### 5. DNS

DNS for `hrai.cloud` is on Cloudflare (`courtney.ns.cloudflare.com`, `kyrie.ns.cloudflare.com`), with
the registrar at Forpsi. Every record is **DNS only**
(not proxied), so Caddy terminates TLS itself and the key exchange stays end to end.

| Type | Name | Value |
|------|------|-------|
| A | `hrai.cloud` | `46.224.188.242` |
| AAAA | `hrai.cloud` | `2a01:4f8:1c1b:c8d2::1` |
| CNAME | `id`, `auth`, `hry` | `hrai.cloud` |
| CAA | `hrai.cloud` | `0 issue "letsencrypt.org"`, `0 issuewild ";"` |
| TXT | `hrai.cloud` | `v=spf1 -all` (the domain sends no mail) |
| TXT | `_dmarc` | `v=DMARC1; p=reject; adkim=s; aspf=s` |

There is no wildcard record. Add a name only when a service needs it.

DNSSEC is not active. Cloudflare signs the zone (key tag 2371, algorithm 13), but Forpsi accepts DS
records only for domains on its own nameservers, so the registry has no DS. Forpsi support could
add it by hand, or the domain could move to Cloudflare Registrar, which sets DNSSEC up itself.

Universal SSL is disabled in Cloudflare (SSL/TLS → Edge Certificates). Nothing is proxied, so it
serves no purpose, and while it is on Cloudflare adds CAA records for its own certificate
authorities, wildcards included, which overrides the CAA records above.

The same records, ready for Cloudflare's *Import DNS records*:
[`dns/hrai.cloud.zone`](../deploy/public/dns/hrai.cloud.zone).

To move nameservers when DNSSEC is on, follow this order. Changing nameservers while the old DS
record is still published breaks resolution for validating resolvers.

1. Turn DNSSEC off at the registrar.
2. Wait at least the DS TTL (1 hour).
3. Change the nameservers.
4. Once Cloudflare shows the zone active, enable DNSSEC there.
5. Enter Cloudflare's DS values at the registrar.

## First deployment

1. **Configuration.** Create the `.env` on the VPS from
   [`env.example`](../deploy/public/env.example):

   ```sh
   scp deploy/public/env.example assistant:/srv/hrai/deploy/.env
   ssh assistant 'chmod 640 /srv/hrai/deploy/.env && $EDITOR /srv/hrai/deploy/.env'
   ```

   Fill in `HRAI_UID` and `HRAI_GID`. Leave the OIDC values empty for now.

2. **Images and config.** From a clean checkout of the commit to deploy:

   ```sh
   deploy/public/ship.sh
   ```

   The script does the following:
   - Builds both images locally.
   - Streams them to the VPS with `docker save | docker load`.
   - Copies `compose.yaml` and `Caddyfile`.
   - Copies the placeholder games without overwriting existing files.
   - Sets `HRAI_TAG` to the commit hash.

3. **Firewall.** The Hetzner Cloud Firewall `assistant-public` (free) is attached to `assistant`.
   Its inbound rules:

   | Protocol | Port | Source | Why |
   |----------|------|--------|-----|
   | TCP | 22 | any | SSH |
   | ICMP | — | any | ping, path MTU discovery |
   | TCP | 80 | any | Let's Encrypt's HTTP check, and the redirect from `http://` to `https://` |
   | TCP | 443 | any | HTTPS |
   | UDP | 443 | any | HTTP/3 |

   There are no outbound rules, so outgoing traffic is allowed. 8090 stays closed.
   Behind it, ufw's `DOCKER-USER` rules from `setup.sh` let the same traffic through to Caddy;
   without them the ports time out from outside even though Caddy answers on the VPS itself.

4. **Start the stack:**

   ```sh
   ssh assistant 'cd /srv/hrai/deploy && docker compose up -d && docker compose ps'
   ```

5. **Pocket ID first admin.** Until the first admin exists, whoever opens the setup page becomes
   the admin, and new certificates are public (Certificate Transparency), so scanners find a new
   site within minutes. Caddy therefore answers the setup page only for `HRAI_SETUP_IP`.
   - Before starting the stack, set `HRAI_SETUP_IP` in `.env` to your current public address
     (`curl -s https://1.1.1.1/cdn-cgi/trace | grep ip=`). A provider address shared by many
     customers (CGNAT) still narrows it a lot.
   - Open `https://id.hrai.cloud/setup`, then create the admin account and register a passkey.
   - Clear `HRAI_SETUP_IP` and run `docker compose up -d caddy`. Then, in the Pocket ID admin UI:
   - Create the groups `hrai` (may use the editor), `hrai-parents` and `hry` (may open the
     friends' games).
   - Create the OIDC client **hrai**, with callback `https://hrai.cloud/api/auth/oidc/callback`
     and allowed groups `hrai` and `hrai-parents`. Put its id and secret into `.env` as
     `HRAI_OIDC_CLIENT_ID` and `HRAI_OIDC_CLIENT_SECRET`.
   - Create the OIDC client **tinyauth**, with callback
     `https://auth.hrai.cloud/api/oauth/callback/pocketid` and allowed group `hry`.
     - Put its id into `.env` as `TINYAUTH_POCKETID_CLIENT_ID`.
     - Write its secret into `/srv/hrai/secrets/tinyauth_pocketid_client_secret` with no trailing
       newline. Use `sudo -u hrai`, then `chmod 400` the file.
   - Apply the changes with `docker compose up -d`.

6. Run [Verification](#verification).

## Verification

Run these from a machine outside the tailnet, or with Tailscale off. `curl` needs HTTP/3
support, and `openssl` needs version 3.5 or later for ML-KEM.

```sh
# Ports: only these four are reachable.
for p in 22 80 443 8080 8090; do nc -zw3 hrai.cloud $p && echo "$p open" || echo "$p closed"; done
nc -zuw3 hrai.cloud 443

# HTTPS, HSTS, redirect from HTTP.
curl -sI http://hrai.cloud | head -3
curl -sI https://hrai.cloud | grep -iE '^(HTTP|strict-transport)'
curl -sI --http3-only https://hrai.cloud | head -1

# Post-quantum key exchange: must print "Negotiated TLS1.3 group: X25519MLKEM768".
openssl s_client -connect hrai.cloud:443 -servername hrai.cloud </dev/null 2>/dev/null | grep -i 'group'

# Login gate: friends' games redirect to auth, public ones do not.
curl -sI https://hry.hrai.cloud/friends/ | grep -iE '^(HTTP|location)'
curl -sI https://hry.hrai.cloud/public/ | head -1
```

Run these on the VPS. Every line must fail:

```sh
cd /srv/hrai/deploy
docker compose exec caddy wget -qT3 -O- http://172.31.249.1:8090 && echo LEAK
docker compose exec caddy wget -qT3 -O- http://100.115.149.31:8080 && echo LEAK
docker run --rm --network hrai-public_backend alpine wget -qT3 -O- http://1.1.1.1 && echo LEAK
docker compose exec caddy id   # uid must be hrai's, not 0 or 1000
```

## Accounts

- **A new child or parent:**
  1. Create the user in Pocket ID and add them to `hrai`, `hrai-parents` or `hry`.
  2. Under the user, create a one-time login link. Hand it over in person.
  3. On their device they register a passkey with that link.
  4. The link expires after one use.
- **An hrai invite**, for an account without Pocket ID:

  ```sh
  docker compose exec hrai node --experimental-strip-types packages/hrai-server/scripts/invite.ts [--parent]
  ```

- **A lost device:** delete that passkey in Pocket ID and create a new one-time link.

## Updates

- **hrai and editor:** commit, then run `deploy/public/ship.sh`, then on the VPS
  `docker compose up -d`. The old images stay loaded. To roll back, set `HRAI_TAG` to the
  previous hash and run `docker compose up -d`.
- **Caddy, Pocket ID, Tinyauth:**
  1. Read the release notes.
  2. Bump the pinned tag in `compose.yaml` and commit.
  3. Ship, then run `docker compose pull && docker compose up -d`.
  4. Never use `latest`.
- **Host:** unattended-upgrades installs security fixes. Reboot when `/var/run/reboot-required`
  exists.
- **Games:** copy files into `/srv/hrai/games/public/<game>/` or `/srv/hrai/games/friends/<game>/`,
  and link them from the index pages:

  ```sh
  rsync -r --chmod=D2770,F0644 mygame/ assistant:/srv/hrai/games/friends/mygame/
  ```

## Taking it offline fast

If something looks wrong, stop the stack:

```sh
ssh assistant 'cd /srv/hrai/deploy && docker compose down'
```

For something stronger, remove the 80 and 443 rules in the Hetzner Cloud Firewall. The private
services are unaffected either way, and data stays in `/srv/hrai/data`.

## Backups

restic copies `/srv/hrai/{data,games,secrets}` and `deploy/.env` every night at 03:30 to the home
Synology (`synology220`), over the tailnet, into a restic REST server running in Container
Manager. `hrai`, `pocket-id` and `tinyauth` stop for the copy so their SQLite and JSON state is
consistent; that takes well under a minute. Each run also verifies 2 % of the data. Everything is
encrypted by restic on the VPS before it leaves.

The REST server is **append-only**: the VPS can add snapshots but cannot delete or rewrite them,
so whoever takes over the VPS cannot destroy its backups. Old snapshots are removed on the
Synology itself, monthly, keeping 7 daily, 5 weekly and 12 monthly. The Tailscale policy lets the
public host reach the Synology on port 8000 only.

### Setup

1. On the Synology, create the shared folder `backup` and the folder `backup/restic`.
2. In Container Manager → Project → Create, use
   [`backup/synology-compose.yaml`](../deploy/public/backup/synology-compose.yaml).
3. Create the backup user. The server reads its user file only at start, so restart it:

   ```sh
   sudo docker exec -it <rest-server container> create_user hrai-backup
   sudo docker restart <rest-server container>
   ```

   Generate a long random password for it and keep it in the password manager.
4. On the VPS, install restic and create the repository password. Keep a copy of it in the
   password manager too: without it the backups cannot be read.

   ```sh
   sudo apt install -y restic
   sudo install -d -m 700 /etc/hrai-backup
   sudo sh -c 'umask 077; openssl rand -base64 33 > /etc/hrai-backup/password'
   ```

5. Copy [`backup/env.example`](../deploy/public/backup/env.example) to `/etc/hrai-backup/env`
   with mode 600, and fill in `RESTIC_REST_PASSWORD`.
6. Initialise the repository and install the timer:

   ```sh
   sudo sh -c 'set -a; . /etc/hrai-backup/env; restic init'
   sudo install -m 755 hrai-backup.sh /usr/local/sbin/hrai-backup
   sudo install -m 644 hrai-backup.service hrai-backup.timer /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now hrai-backup.timer
   sudo systemctl start hrai-backup.service && journalctl -u hrai-backup -n 30
   ```

7. Pruning on the Synology:
   - Save the repository password as `/volume1/backup/hrai-backup.password`, owned by root, mode
     600.
   - Copy [`backup/prune.sh`](../deploy/public/backup/prune.sh) to the Synology.
   - In DSM → Control Panel → Task Scheduler, add a monthly user-defined script that runs as
     root: `sh /volume1/backup/prune.sh`.
8. Check that deleting is refused from the VPS. This must fail with an error:

   ```sh
   sudo sh -c 'set -a; . /etc/hrai-backup/env; restic forget --keep-last 1'
   ```

The Synology's own disks are the only copy. Hyper Backup of the `backup` folder to an external
disk or another place adds a second one.

### Restore test

Run this after setup and then every few months:

```sh
sudo sh -c 'set -a; . /etc/hrai-backup/env; restic snapshots; restic restore latest --target /tmp/hrai-restore'
sudo diff -r /tmp/hrai-restore/srv/hrai/games /srv/hrai/games && echo games-identical
sudo ls -l /tmp/hrai-restore/srv/hrai/data/pocket-id /tmp/hrai-restore/srv/hrai/data/hrai
sudo rm -rf /tmp/hrai-restore
```

A full restore follows the same steps:

1. Restore into `/` while the stack is down.
2. Check the ownership is `hrai:hrai`.
3. Run `docker compose up -d`.

## Moving to another server

1. Prepare the new host:
   - Install Docker.
   - Run `host/setup.sh`. Skip `hrai-docker-guard` if the host runs nothing else. If the new
     host's ufw filters `DOCKER-USER` differently, check `ufw-docker-user.sh` against it.
   - Restore the latest backup into `/srv/hrai` (allow the new host to reach the Synology in the
     Tailscale policy first).
2. Run `ship.sh newhost`.
3. Lower the DNS TTL a day ahead, then point the A and AAAA records at the new host.
4. Start the stack and run [Verification](#verification).
5. Stop the old stack, and remove `tag:public-host` from the old node if nothing public remains
   on it.
