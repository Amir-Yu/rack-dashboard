#!/usr/bin/env bash
# Run this ON EACH DEVICE you want to monitor (NOT on the hub Pi).
# Usage:
#   sudo bash install.sh HUB_URL DEVICE_ID DEVICE_NAME AGENT_TOKEN
# Example:
#   sudo bash install.sh http://192.168.1.50:8000 nas "Synology NAS" a1b2c3...
set -euo pipefail

if [ "$EUID" -ne 0 ]; then
  echo "Run as root (sudo bash install.sh ...)" >&2
  exit 1
fi

if [ "$#" -ne 4 ]; then
  echo "Usage: sudo bash install.sh HUB_URL DEVICE_ID DEVICE_NAME AGENT_TOKEN" >&2
  echo 'Example: sudo bash install.sh http://192.168.1.50:8000 nas "Synology NAS" a1b2c3...' >&2
  exit 1
fi

HUB_URL="$1"
DEVICE_ID="$2"
DEVICE_NAME="$3"
AGENT_TOKEN="$4"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/rack-dashboard-agent"

echo "== Installing to $INSTALL_DIR =="
mkdir -p "$INSTALL_DIR"
cp "$SCRIPT_DIR/device_agent.py" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/requirements.txt" "$INSTALL_DIR/"

command -v python3 >/dev/null || { echo "python3 is required but not found" >&2; exit 1; }

echo "== Setting up venv =="
python3 -m venv "$INSTALL_DIR/.venv"
"$INSTALL_DIR/.venv/bin/pip" install --upgrade pip -q
"$INSTALL_DIR/.venv/bin/pip" install -q -r "$INSTALL_DIR/requirements.txt"

if ! command -v docker >/dev/null; then
  echo "NOTE: docker not found on this machine - the agent will still run and"
  echo "      report host health, just with an empty docker_containers list."
fi

echo "== Writing /etc/rack-dashboard-agent.env =="
cat > /etc/rack-dashboard-agent.env << EOF
HUB_URL=$HUB_URL
DEVICE_ID=$DEVICE_ID
DEVICE_NAME=$DEVICE_NAME
AGENT_TOKEN=$AGENT_TOKEN
REPORT_INTERVAL=10
EOF
chmod 600 /etc/rack-dashboard-agent.env

echo "== Installing systemd unit =="
cp "$SCRIPT_DIR/device-agent.service" /etc/systemd/system/device-agent.service
systemctl daemon-reload
systemctl enable --now device-agent.service

echo
echo "== Done =="
echo "Check status with: systemctl status device-agent"
echo "Watch logs with:    journalctl -u device-agent -f"
