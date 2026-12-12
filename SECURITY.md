# Security

Rack Dashboard is built for a **trusted home or lab network**. It speaks plain
HTTP and is not meant to face the internet. This document says what is
protected, what is deliberately not, and how to report a problem.

## Reporting a vulnerability

Please **don't open a public issue** for a security problem. Use GitHub's
private reporting: *Security → Report a vulnerability* on this repository.
Include what you found, how to reproduce it and the version/commit. This is a
hobby project: expect a reply within a few days, not hours.

## Model

| Who | What they can do |
|---|---|
| The device itself (the kiosk, requests from `127.0.0.1` / `::1`) | Everything, no login. |
| Anyone on the LAN, not logged in | Read-only status: `/api/health`, metrics, screen list and content, the kiosk page. The admin pages redirect to the login. |
| Logged-in admin | Everything else: edit screens, data sources (which can hold API keys), restart services, shut down the device. |
| A machine with the agent token | Push stats to `/api/devices/<id>/report`. Nothing else. |
| A webhook source's token | Push values to that one source (`/api/ingest/<id>`). |

## What is in place

- **No default credentials.** The first admin account needs a 6-digit setup code that is shown only on the panel and in the device log, so another device on the network cannot claim it first. Setup attempts are rate-limited per IP.
- Passwords are hashed with scrypt (stdlib), compared in constant time; a login for an unknown user takes the same time as a wrong password.
- Session cookie: signed (HMAC-SHA-256), `HttpOnly`, `SameSite=Strict`, 7 days sliding; changing the password logs out every other session.
- **CSRF:** every write needs the `X-Requested-With: rackdash` header, which another website cannot send, on top of `SameSite=Strict`.
- Every API write needs a login except the two token-protected push endpoints. The policy is one place: `AuthGate` in `api/main.py`.
- **Agent token:** generated randomly by `scripts/install.sh` into `/etc/rack-dashboard.env` (mode 0600, root-only; unit files are world-readable, so it is not put there). With no or a placeholder token the push endpoint refuses everything. Compared in constant time.
- Data-source secrets (API keys, tokens, webhook tokens) are masked in the UI and API; the database is `chmod 600`. Webhook tokens are stored hashed. They are **not encrypted at rest**: anyone with root on the device can read them.
- **Least privilege for the admin buttons:** the API user may run exactly six `sudo` commands (restart the two services, power off, reboot, and a validating helper for the boot video mode), installed after a `visudo -c` check. See `scripts/install.sh`.
- Uploads: type allow-lists, size caps, per-file names generated or sanitised, SVG excluded (it can carry script), zip import checks every entry for path traversal and total size, atomic writes.
- Add-on HTTP: http/https only, response size and time limits, API keys kept out of error messages.
- The widget/skin formula language is a hand-written parser, never `eval`; skin text is inserted as text, not HTML.

## Known limitations (by design, for now)

- **Plain HTTP.** The admin password and session cookie cross the LAN unencrypted. Anyone who can sniff your LAN can take them. HTTPS is planned.
- **Imported screens run code.** A custom-HTML screen is a web page served from the same origin as the admin UI. A malicious screen zip could act as you when you open it. Only import screens you trust. (Widget-layout screens, media and Rainmeter skins do not execute code.)
- **The "device itself is trusted" rule** means a reverse proxy running on the Pi that forwards to `localhost` without `X-Forwarded-For` would make every visitor look local, i.e. logged in. Don't do that; if you want HTTPS, terminate it in a way that preserves the client address, or wait for built-in support.
- **Data sources can make the hub fetch URLs** you (the admin) choose, including LAN addresses. That's the feature (Glances, Home Assistant, UniFi), so treat admin access as network-trusted.
- Redirects are followed by data-source fetches, including to other hosts with the configured headers. Prefer URLs you control.
- Failed-login counters live in memory per IP; behind NAT everyone shares one counter.
- Read endpoints are open: hostname, IP addresses, CPU/memory and device names are visible to anyone on the LAN.

## Hardening checklist

1. Keep port 8000 off the internet: no port forwarding. Prefer a VPN (WireGuard/Tailscale) for remote access.
2. Put the Pi on a trusted VLAN/SSID, not the guest network.
3. Choose a long unique admin password.
4. Keep Raspberry Pi OS updated (`sudo apt update && sudo apt full-upgrade`).
5. Use SSH keys and disable password login on the Pi.
6. Keep `/etc/rack-dashboard.env` at mode 0600; rotate the agent token if a machine is lost (edit the file on the hub and the agent's env, restart both).
7. Run the optional persistent logs only if you need them (`scripts/persistent-logs.sh`); logs contain the setup code until an admin exists.
