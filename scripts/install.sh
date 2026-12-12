#!/usr/bin/env bash
# Run this ON THE PI, from the repo root: sudo bash scripts/install.sh
set -euo pipefail

if [ "$EUID" -ne 0 ]; then
  echo "Run as root (sudo bash scripts/install.sh)" >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_USER="${SUDO_USER:-pi}"
if ! id "$RUN_USER" > /dev/null 2>&1; then
  echo "User '$RUN_USER' does not exist - run via sudo from the account the services should run as" >&2
  exit 1
fi

echo "== Installing OS packages =="
apt-get update
# fonts-dejavu-core: Lite ships no desktop fonts, and the dashboard pages
# ask for DejaVu Sans first.
# libgles2: cog's package doesn't pull it in on Trixie, and without it
# WPE's renderer crashes on every page load ("Couldn't open
# libGLESv2.so.2") - found on the real Pi 2.
apt-get install -y python3-venv python3-pip python3-lgpio cog fonts-dejavu-core libgles2
# Video in media cards: WPE plays <video> through GStreamer, and the image
# only ships plugins-base. -good carries the v4l2 decoders that use the
# Pi's hardware H.264 block (/dev/video10) plus mp4/webm demuxers; -bad
# has the H.264 parser; -libav is the software fallback.
apt-get install -y --no-install-recommends gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav

echo "== Setting up Python venv =="
cd "$REPO_DIR/api"
# --system-site-packages so the venv sees apt's python3-lgpio - gpiozero's
# preferred backend on Bookworm/Trixie. It isn't reliably pip-installable on armv7.
python3 -m venv --system-site-packages .venv
"$REPO_DIR/api/.venv/bin/pip" install --upgrade pip
# Pi 2 is armv7 - PyPI has no wheels for pydantic-core/uvloop/etc there, and
# building them (Rust/C) on 1GB RAM is slow or fails. piwheels has prebuilt
# armv7 wheels; --prefer-binary picks an older wheel over a newer sdist for
# unpinned transitive deps (uvicorn[standard] extras) piwheels hasn't built yet.
"$REPO_DIR/api/.venv/bin/pip" install --prefer-binary \
  --extra-index-url https://www.piwheels.org/simple -r requirements.txt

echo "== Making runtime dirs writable by $RUN_USER =="
# The API runs as $RUN_USER and writes the SQLite DB, imported screens and
# uploaded backgrounds here - make sure root didn't end up owning them.
mkdir -p "$REPO_DIR/data" "$REPO_DIR/screens" "$REPO_DIR/backgrounds"
chown -R "$RUN_USER": "$REPO_DIR/data" "$REPO_DIR/screens" "$REPO_DIR/backgrounds"

echo "== Granting $RUN_USER access to display, touch input and GPIO =="
# Cog in DRM mode needs video/render (/dev/dri) and input (/dev/input for
# the touch panel); gpiozero needs gpio. Newer Pi OS images don't create
# a default "pi" user, so this can't be assumed.
for grp in video render input gpio; do
  if getent group "$grp" > /dev/null; then
    usermod -aG "$grp" "$RUN_USER"
  fi
done

echo "== Allowing $RUN_USER to restart the dashboard services and shut down / reboot (admin UI) =="
# Exactly these commands, nothing else - see api/routers/system.py and
# api/profiles.py (boot video mode from a display profile).
# Validated with visudo before it's put in place: a broken sudoers file
# can lock everyone out of sudo.
SUDOERS_TMP="$(mktemp)"
cat > "$SUDOERS_TMP" <<EOF
# Installed by rack-dashboard scripts/install.sh: lets the API restart its
# own services from the admin UI.
$RUN_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart --no-block dashboard-kiosk.service, /usr/bin/systemctl restart --no-block api-server.service, /usr/bin/systemctl poweroff --no-block, /usr/bin/systemctl reboot --no-block, /usr/local/sbin/rackdash-bootcfg set-video *, /usr/local/sbin/rackdash-bootcfg clear-video
EOF
# The boot-command-line helper the rule above allows (it validates its input).
install -m 0755 -o root -g root "$REPO_DIR/scripts/rackdash-bootcfg" /usr/local/sbin/rackdash-bootcfg
if visudo -cf "$SUDOERS_TMP" > /dev/null; then
  install -m 0440 -o root -g root "$SUDOERS_TMP" /etc/sudoers.d/020-rack-dashboard
else
  echo "WARNING: generated sudoers rule failed validation - restart buttons won't work" >&2
fi
rm -f "$SUDOERS_TMP"

echo "== Hardware brightness (DDC/CI over HDMI) =="
# ddcutil talks to the panel over the HDMI DDC bus (/dev/i2c-N). i2c-dev
# must be loaded for that device node to exist, and the udev rule lets
# the i2c group (which $RUN_USER is in) use it without sudo. Panels that
# don't support DDC/CI fall back to software dimming - see api/brightness.py.
apt-get install -y --no-install-recommends ddcutil
echo "i2c-dev" > /etc/modules-load.d/rack-dashboard-i2c.conf
modprobe i2c-dev
echo 'KERNEL=="i2c-[0-9]*", GROUP="i2c", MODE="0660"' > /etc/udev/rules.d/60-rack-dashboard-i2c.rules
udevadm control --reload-rules
udevadm trigger --subsystem-match=i2c-dev
getent group i2c > /dev/null && usermod -aG i2c "$RUN_USER"

echo "== Keeping kernel messages off the panel =="
# The console is what the panel shows whenever the kiosk isn't drawing
# (boot, kiosk restarts). With a marginal PSU it filled with
# "Undervoltage detected!" lines. Only emerg/alert still print there;
# everything stays in the journal and /api/health.
echo "kernel.printk = 2 4 1 3" > /etc/sysctl.d/90-rack-dashboard-console.conf
sysctl -q -p /etc/sysctl.d/90-rack-dashboard-console.conf

echo "== Installing systemd units =="
# Units are written for user "pi" at /home/pi/rack-dashboard; rewrite both
# to the actual install user and repo location.
for unit in api-server.service dashboard-kiosk.service; do
  sed -e "s#/home/pi/rack-dashboard#$REPO_DIR#g" \
      -e "s#^User=pi\$#User=$RUN_USER#" \
      "$REPO_DIR/systemd/$unit" > "/etc/systemd/system/$unit"
done

echo "== Agent token =="
# Other machines running agent/ authenticate with this shared secret. It is
# generated here (never a default), kept in a root-only file (0600) rather
# than the world-readable unit, and left alone on re-runs. A token that an
# older install put in the unit itself is moved over, so agents keep working.
ENV_FILE=/etc/rack-dashboard.env
if [ ! -s "$ENV_FILE" ]; then
  OLD_TOKEN="$(grep -hoP '^Environment=AGENT_SHARED_TOKEN=\K\S+' /etc/systemd/system/api-server.service 2>/dev/null || true)"
  case "$OLD_TOKEN" in ""|REPLACE_ME*|change-me) OLD_TOKEN="";; esac
  umask 077
  echo "AGENT_SHARED_TOKEN=${OLD_TOKEN:-$(python3 -c "import secrets; print(secrets.token_hex(24))")}" > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi
echo "Agent token is in $ENV_FILE (root-only). Show it with: sudo cat $ENV_FILE"
echo

systemctl daemon-reload
systemctl enable api-server.service dashboard-kiosk.service

echo "== Done =="
echo "Start now with: sudo systemctl start api-server dashboard-kiosk"
echo "Watch logs with: journalctl -u api-server -f"
