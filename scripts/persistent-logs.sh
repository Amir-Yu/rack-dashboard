#!/usr/bin/env bash
# Keep the system log across reboots (or go back to RAM-only).
#
#   sudo bash scripts/persistent-logs.sh on     # keep logs, max 50 MB on the SD card
#   sudo bash scripts/persistent-logs.sh off    # back to the Raspberry Pi OS default
#
# Raspberry Pi OS keeps the journal in RAM only (to spare the SD card), so a
# crash or power loss leaves no trace of what happened before it. While
# you're diagnosing a problem, "on" is worth the extra writes.
set -euo pipefail
CONF=/etc/systemd/journald.conf.d/90-rack-dashboard-persistent.conf

if [ "$EUID" -ne 0 ]; then echo "Run with sudo" >&2; exit 1; fi

case "${1:-}" in
  on)
    mkdir -p /etc/systemd/journald.conf.d /var/log/journal
    # Loaded after Raspberry Pi OS's 40-rpi-volatile-storage.conf, so it wins.
    printf '[Journal]\nStorage=persistent\nSystemMaxUse=50M\n' > "$CONF"
    systemctl restart systemd-journald
    journalctl --flush
    echo "Persistent logs ON (max 50 MB). Older boots: journalctl --list-boots"
    ;;
  off)
    rm -f "$CONF"
    systemctl restart systemd-journald
    echo "Persistent logs OFF (RAM only, the OS default). Existing files in /var/log/journal can be removed with: journalctl --vacuum-size=1K"
    ;;
  *)
    echo "usage: sudo bash $0 on|off" >&2; exit 2 ;;
esac
