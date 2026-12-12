#!/usr/bin/env python3
"""
Runs on each machine you want stats FROM (not on the hub Pi). Shells out
to `docker stats` rather than using the Docker SDK, so the only external
dependency is `requests` - keeps this easy to drop onto any host that
already has Docker installed, without a Python venv per machine.

Configure via environment variables (e.g. in the systemd unit that runs
this, or a .env loaded by your process manager of choice):
    HUB_URL          e.g. http://192.168.1.50:8000
    DEVICE_ID        stable id for this machine, e.g. "nas" or "docker-host-1"
    DEVICE_NAME      display name shown on the dashboard
    AGENT_TOKEN      must match AGENT_SHARED_TOKEN on the hub
    REPORT_INTERVAL  seconds between reports (default 10)
"""
import json
import os
import subprocess
import time

import requests

HUB_URL = os.environ["HUB_URL"].rstrip("/")
DEVICE_ID = os.environ["DEVICE_ID"]
DEVICE_NAME = os.environ.get("DEVICE_NAME", DEVICE_ID)
AGENT_TOKEN = os.environ["AGENT_TOKEN"]
REPORT_INTERVAL = float(os.environ.get("REPORT_INTERVAL", 10))


def get_docker_stats() -> list[dict]:
    """
    One JSON object per container via `docker stats --no-stream`. Returns
    [] (not an error) if Docker isn't installed/running here - a device
    can report host health without running any containers.
    """
    try:
        out = subprocess.run(
            ["docker", "stats", "--no-stream", "--format", "{{json .}}"],
            capture_output=True, text=True, timeout=8, check=True,
        )
    except (FileNotFoundError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return []
    containers = []
    for line in out.stdout.strip().splitlines():
        if line:
            containers.append(json.loads(line))
    return containers


def get_host_health() -> dict:
    load1, load5, load15 = os.getloadavg()
    uptime_seconds = None
    try:
        with open("/proc/uptime") as f:
            uptime_seconds = float(f.read().split()[0])
    except FileNotFoundError:
        pass  # non-Linux host
    return {"load1": load1, "load5": load5, "load15": load15, "uptime_seconds": uptime_seconds}


def build_payload() -> dict:
    return {
        "host": get_host_health(),
        "docker_containers": get_docker_stats(),
    }


def report_once() -> None:
    body = {"name": DEVICE_NAME, "payload": build_payload()}
    resp = requests.post(
        f"{HUB_URL}/api/devices/{DEVICE_ID}/report",
        json=body,
        headers={"Authorization": f"Bearer {AGENT_TOKEN}"},
        timeout=5,
    )
    resp.raise_for_status()


def main() -> None:
    while True:
        try:
            report_once()
        except requests.RequestException as exc:
            print(f"[device_agent] report failed: {exc}")
        time.sleep(REPORT_INTERVAL)


if __name__ == "__main__":
    main()
