# Rack Dashboard

**A touch-screen dashboard for a Raspberry Pi: live stats, graphs, clocks and your own screens on a small HDMI bar, designed and edited from any browser.**

[![License: GPL v3+](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Raspberry%20Pi%202%20%C2%B7%203%20%C2%B7%204%20%C2%B7%205-c51a4a)
![Python](https://img.shields.io/badge/python-3.10%2B-3776ab)
![No cloud](https://img.shields.io/badge/cloud-none%20required-success)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/R5W72C4HNU)

![Main Stats on a 1280x400 panel](docs/images/panel-main-stats.png)

<sub>Rendered at the panel's real 1280×400 size in a desktop browser, with the built-in demo data (no real devices shown).</sub>

Rack Dashboard turns a Raspberry Pi and a cheap HDMI touch bar (built for a
1280×400 rack-mount screen, works with any panel shape) into a small
always-on information display: CPU, temperature, network, Docker hosts,
weather, news, Home Assistant, UniFi and anything else that can send JSON.
Screens rotate on their own; you design them in a browser with a live,
pixel-identical preview. Nothing leaves your network unless you add a
data source that says it will.

## Contents

[Features](#features) · [Why a Pi](#why-a-standalone-pi) · [Screenshots](#screenshots) · [Hardware](#hardware) · [Quick start](#quick-start) · [Admin login](#admin-login) · [Using it](#admin-sections) · [Security](#security) · [Project layout](#project-layout) · [Known issues](#known-issues--status) · [Support](#support-the-project) · [License](#license)

## Features

- **Widget-grid screens + a browser editor.** Numbers with sparklines, graphs (7 days of history), gauges, clocks, device lists, text, images / GIFs / short videos, web pages. Drag, resize, style, add rules and formulas. Nothing reaches the panel until you press Save.
- **Custom-HTML screens.** A screen can be its own web page with a small [Screen API](docs/SCREEN-API.md) for touch, panel control and live data (examples: world clock, a day/night Earth, a CSS-only neon scene).
- **Any panel shape.** Auto-detects size from the screen's EDID, rotates 0/90/180/270, has wide and tall presets. Known screens and boards live in editable [hardware profiles](#screens-and-boards-hardware-profiles).
- **Data sources as add-ons.** Weather (Open-Meteo), RSS/Atom news, TomTom traffic, Glances, Home Assistant, UniFi, Uptime Kuma (with its own monitor-wall screen), any JSON URL, and a webhook for scripts to push to. Each add-on says what it contacts, and a measured CPU budget keeps them from starving the Pi.
- **Monitors other machines.** A tiny [agent](agent/) pushes load and Docker stats from your servers/NAS.
- **Touch gestures.** Tap, long-press, swipes, two-finger tap and hot zones, all configurable.
- **Use ready-made external widgets.** Import [Rainmeter](https://www.rainmeter.net/) skins (`.rmskin` / `.zip`, single widgets or whole themes) and they are drawn on a screen with *your* live data points. Only the look is reused, the skin's code never runs. Windows Vista/7 desktop gadgets are planned next (not built yet). See [Imported skins](#imported-skins-rainmeter).
- **Built for a 1 GB Pi 2.** Lightweight WPE WebKit (Cog) renders straight to the display: no desktop environment, about 240 MB RAM in use for the whole system.
- **Login-protected admin**, first-run setup code shown on the panel itself, scrypt-hashed password, no default credentials. See [Security](#security).
- **Brightness, power and service controls** (restart, shut down) from the admin UI.

## Why a standalone Pi?

- **A real watchdog.** It runs entirely on the Pi: no cloud, no account, no server to host it, and it works offline. Graphs and 7 days of history live on the device, so when your NAS or Docker host goes down the dashboard stays up and shows it as offline. It also watches itself (temperature, memory, under-voltage, display, kiosk state at `/api/health`), restarts its services on failure, and shuts down cleanly from the admin UI to protect the SD card.
- **Use the Pi's GPIO.** Temperature-driven PWM fan control and a generic GPIO read/write API for sensors, relays and LEDs, in the same process so nothing fights over the pins (GPIO 18 is reserved for the fan). *Supported, but not yet tested on real hardware: the fan is off by default.*
- **Runs on old, low-power Pis.** Sized for a 2014 Pi 2 with 1 GB RAM and a 32-bit OS: about 240 MB RAM and ~4% CPU for the whole system, a lightweight WebKit (Cog/WPE) drawing straight to the display with no desktop, prebuilt piwheels packages (nothing compiled), graphs averaged to one point per pixel and one small SD write per minute. Profiles for Pi 1, Zero, 3, 4 and 5 are included (estimates, untested).

## Screenshots

| | |
|---|---|
| ![World clock](docs/images/panel-world-clock.png) | ![Earth](docs/images/panel-earth.png) |
| **World Clock**: custom-HTML screen with SVG dial and live CPU heartbeat | **Earth**: live day/night globe + map, drag to spin |
| ![Neon Motion](docs/images/panel-neon-motion.png) | ![Editor](docs/images/admin-editor.png) |
| **Neon Motion**: every movement is pure CSS | **Editor**: live preview, properties panel, JSON tab |
| ![Widgets](docs/images/admin-widgets.png) | ![Data](docs/images/admin-data.png) |
| **Widget gallery**: every widget type with sample data | **Data sources**: add-ons, CPU budget, global values |

All images are rendered with the built-in demo data and a throwaway instance,
so they show no real devices, addresses or accounts.

## Hardware

| | Used and verified | Notes |
|---|---|---|
| **Board** | Raspberry Pi 2 Model B, Raspberry Pi OS Lite 32-bit (Trixie) | The smallest board it is meant for. Pi 3 / 4 / 5 and Zero have profiles but are **untested** (profile says so). |
| **Screen** | Wisecoco 7.84" 1280×400 HDMI + USB touch | Touch is a generic USB HID device (no driver). No DDC/CI, so brightness is software dimming. |
| **Screen (display only)** | 480×1920 "ZeroMOD" bar | Used to develop the any-shape support; touch never tested. |
| **Power** | A separate charger for the screen | Powering the screen from the Pi's USB port tripped under-voltage and USB over-current. Use a USB "Y" cable: power from a charger, data to the Pi. |

Measured on the Pi 2 (while it was also under-voltage, so a pessimistic
figure): the renderer used about 135 MB RAM and a fifth of one core
rotating two screens; the whole system used 240 MB.
Cog/WPE is the renderer; Kivy was the considered fallback and has not been needed.

## Quick start

On a fresh Raspberry Pi OS Lite (32-bit, Trixie) with network access:

```bash
git clone https://github.com/Amir-Yu/rack-dashboard.git ~/rack-dashboard
cd ~/rack-dashboard
sudo bash scripts/install.sh
sudo systemctl start api-server dashboard-kiosk
journalctl -u api-server -f        # watch the logs
```

The installer sets up a Python venv (from piwheels, nothing is compiled),
the services, a narrow sudoers rule for the admin UI's restart/shutdown
buttons, and a **randomly generated agent token** in `/etc/rack-dashboard.env`
(root-only). The kiosk opens `http://localhost:8000/player/` through Cog in
DRM mode.

On first boot you get a *Clock* screen and **Main Stats**, a copy of a
preset that is yours from then on: it's never reset, even if you delete it.
Open `http://<pi>:8000/` from a PC or phone to edit.

**Try it on a PC first** (no Pi needed, no real data): the same code runs
anywhere with Python 3.10+. GPIO falls back to simulation.

```bash
cd api
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
RACKDASH_DATA_DIR=/tmp/rd/data RACKDASH_SCREENS_DIR=/tmp/rd/screens \
RACKDASH_BACKGROUNDS_DIR=/tmp/rd/bg .venv/bin/uvicorn main:app --port 8000
# open http://localhost:8000/  (the machine itself needs no login)
```

## Admin login

The admin pages and every change through the API need a login; the
panel itself (the kiosk, running on the device) never does, and neither
do read-only status calls like `/api/health`.

- **First time:** open `http://<pi>:8000/` - you land on "Create the
  admin account". Enter the **6-digit setup code shown on the panel**
  (also in `journalctl -u api-server`), a username and a password (8+
  characters). The code proves you have the device in front of you, so
  nobody else on the network can claim it first.
- **Change password:** System → Account. This logs out every other
  browser using the account.
- **Forgot the password:** on the device,
  `cd ~/rack-dashboard/api && .venv/bin/python manage.py reset-admin`,
  then `sudo systemctl restart api-server` and create the account again
  with the new setup code on the panel.
- Plain HTTP only for now: the password crosses your LAN unencrypted.
  Optional HTTPS is planned (`docs/DESIGN-platform.md` §14 Q2).


## Admin sections

| URL | What |
|---|---|
| `/admin/screens/` | Screen list and the layout designer (`?screen=<id>` opens one) |
| `/admin/data/` | Data points the hub has, live; data-source add-ons come next |
| `/admin/widgets/` | Every widget type drawn live with made-up sample data, plus its options |
| `/admin/system/` | Tabs: **Screen** (model, rotation/size, brightness) · **Touch** (gestures, hot zones) · **Device** (restart/shut down, services, board model) · **Account** |


## Screens and boards: hardware profiles

What's known about a screen or board model lives in `profiles/`:

```
profiles/displays/  generic, wisecoco-7.84-1280x400, zeromod-8.8-480x1920
profiles/boards/    generic, raspberry-pi-1-zero, -2, -3, -4, -5
```

The hub picks one automatically (screen: by the name it reports over
HDMI/EDID; board: by its model) and shows which and why on System →
Screen and System → Device; pick one there if the guess is wrong. A profile supplies the
screen's size and default rotation, whether it supports hardware
brightness, its touch abilities, and the CPU budget for data sources;
your own settings always win over it. Profiles marked "not tested" are
estimates.

If a screen with a profile doesn't report its resolution (no EDID), the
hub adds the right `video=` mode to `/boot/firmware/cmdline.txt` by itself
(through `/usr/local/sbin/rackdash-bootcfg`, which keeps a
`cmdline.txt.rackdash-backup`) and shows a notice asking for a restart.

**Adding your screen:** copy `profiles/displays/generic.json` to
`<your-screen>.json`, set `id` to the file name and `match` to
`{"edid_name": "<name>", "native": [width, height]}` (the name is
`display.primary.name` in `/api/health`), and fill in what you've
checked - `profiles/displays/wisecoco-7.84-1280x400.json` is a complete
example. Leave `verified` null for anything you haven't tested.

## Custom-HTML screens and the screen API

A screen can be its own web page instead of a widget layout - animation,
custom graphics, touch, its own data. Edit its files in Screens → Edit →
Code. Pages include `/runtime/screen-api.js` to control the panel, own
their touches (`data-touch`), react to events and read the hub's data:
see **[docs/SCREEN-API.md](docs/SCREEN-API.md)**. They're listed under
Widgets → Custom HTML. Examples: *World Clock* (`screens/clock-worldtime`),
*Earth* (globe and world map with live day/night, drag to spin -
`screens/earth`, land outlines from Natural Earth, public domain), *Neon
Motion* (`screens/neon-motion`: everything that moves is CSS - keyframes,
a 3D cube, a perspective grid, masks, `@property`; CPU drives the ring
and equaliser, Pause/Theme buttons), *API Example*
(`screens/api-example`) and *Uptime Kuma* (`screens/uptime-kuma`: one card per
monitor, problems first; needs the Uptime Kuma data source); all but World
Clock ship switched off.

## Imported skins (Rainmeter)

Widgets → **Imported skins** → *Import .rmskin / .zip*. A Rainmeter skin
suite (e.g. from visualskins.com) becomes a package of skins; add one to
a screen with the **Imported skin** widget and pick which data point
feeds each of its measures (CPU → `local.cpu`, memory → `local.mem_used`,
disk, network and uptime are pre-filled).

- **Single widgets vs themes:** a theme (a suite that ships a saved
  Rainmeter layout) can go on a screen as a whole - one widget with all
  its skins where the author put them - via *New screen with this theme*,
  or pick its skins one by one. Settings panels meant for Windows are
  listed separately.
- Only the *look* is used: images, fonts and the `.ini` layout. Plugins
  (`.dll`), Lua scripts and mouse actions are never run; the import lists
  what each skin loses (e.g. a WebParser weather measure - bind it to one
  of your data sources instead).
- Supported meters: String (incl. InlineSetting), Image (incl.
  ScaleMargins), Bar, Bitmap (incl. digits), Rotator, Roundline, Line,
  Histogram, Shape (rectangle/ellipse/line/arc, Extend), Button
  (drawn, not clickable). Measures: CPU, PhysicalMemory/Memory/SwapMemory,
  FreeDiskSpace, NetIn/NetOut/NetTotal, Uptime, Time, Calc, String, Loop.
- Skins are their authors' work under their own licenses; none ship with
  this project. A screen's export zip includes the skin packages it uses.
- Library: `skins/<package>/` (`RACKDASH_SKINS_DIR` to move it).

## Shutting down

System → Device → **Shut down** (or **Restart device**), two clicks to
confirm. Use it instead of pulling the plug: cutting power while the SD
card is being written can damage it. The hub saves its in-memory data
first. A Raspberry Pi has no power button - after a shutdown, wait until
the green light stops blinking, then unplug; plug back in to start it.

## Data sources

Data → *Add a source*. Each source produces data points named
`<source id>.<name>` (e.g. `gold.xau_usd`, `pc-office.cpu`) that any
widget can show; numbers also get graph history. Each add-on card says
what it contacts; nothing is contacted until you add a source.

Ready-made presets (the help text on each form lists its data points):

| Add-on | Talks to | Needs | Gives |
|---|---|---|---|
| **Weather** | Open-Meteo (internet) | nothing - place name or lat/lon | temp, feels-like, humidity, wind, conditions, today/tomorrow, sunrise/sunset |
| **News** | any RSS/Atom feed URL | nothing | `headline_1..N`, ages, `headlines` (joined, for a ticker) |
| **Traffic** | TomTom Routing (internet) | free TomTom API key | travel minutes now vs no traffic, delay, distance, arrival, clear/slow/heavy |
| **Glances** | Glances `-w` on another machine (LAN) | Glances 3/4 | CPU, memory, swap, load, disks, network, sensors, containers |
| **Home Assistant** | your HA (LAN) | long-lived access token | chosen entities' states (ids or `sensor.*` patterns) |
| **Uptime Kuma** | your Uptime Kuma (LAN) | API key (metrics) or a public status-page slug | up/down/pending per monitor, response time, 24 h uptime, certificate days; feeds the bundled **Uptime Kuma** screen |
| **UniFi Network** | your UniFi console (LAN) | Network 9+ API key | clients wired/wireless/guest, devices online/offline, per-device CPU/mem/uplink |

Keys and tokens are stored masked (`********` in the UI) in a `chmod 600`
database, never shown again. Home Assistant / UniFi / Glances can accept
a self-signed certificate (a tick box, on by default only for UniFi).

- **URL fetch (JSON):** a URL that answers with JSON, checked every N
  seconds (min 30). Pick values with paths like `rates.USD` or
  `data[0].price`, or leave the list empty to take every top-level value
  and see what the URL returns. Headers (e.g. an API key) are kept
  private. *Test* runs it immediately.
- **Webhook (receive data):** creating one shows a URL and a token
  (once). Anything can `POST` JSON to it with
  `Authorization: Bearer <token>`:
  `{"values": {"cpu": 12.5, "ip": "192.168.1.20", "disk": {"c": 71}}, "units": {"cpu": "%"}}`
  - nested objects become `disk.c`. Default limit: one post every 5 s.
- **CPU budget:** data sources together may use at most a share of one
  CPU core (20% on a Pi 2, measured per source). A source that doesn't
  fit is refused; adjust the cap on the Data page.
- **Writing an add-on:** a folder in `api/addons/` with `manifest.json`
  and `addon.py` - see `api/addons/__init__.py` and the bundled add-ons
  (`weather` is a short, complete example). `ctx.http(...)`,
  `ctx.http_get_json(...)`, `ctx.http_get_text(...)` do size- and
  time-limited requests and keep API keys out of error messages.

## Customizing the screen

Open `http://<pi>:8000/` in a browser and log in. For a layout screen:
- drag widgets to move them, drag the corner to resize, click one to
  edit its metric/label/thresholds/sparkline/etc.
- "+ Add widget", grid size, and "Apply preset" are in the toolbar.
- the preview is the real LCD page scaled down, with live data.
- nothing reaches the LCD until you press Save (then within 30 s).
- "{ } JSON" shows the raw layout.json for hand/LLM editing.

Other panel shapes: the panel size is auto-detected. Under **Display**
in the editor you can rotate the dashboard 90/180/270° (e.g. to use a
tall 480×1920 panel as a 1920×480 bar) or override the size for panels
that don't report one. Each layout remembers the display size it was
made for and warns on a mismatch; presets come in wide and tall versions.

Graphs can plot any series listed in the metric picker: `local.*` for
the hub itself, and `dev.<device>.load1` / `dev.<device>.ctr.<name>.cpu|mem`
for machines running the agent.

## Monitoring other machines (the agent)

Copy the [`agent/`](agent/) folder to each Docker host, NAS or other Pi you
want stats from (not the hub), then run its installer with the hub address,
a unique device id, a display name and the hub's token:

```bash
# on the hub:  sudo cat /etc/rack-dashboard.env      (shows AGENT_SHARED_TOKEN=...)
# on the other machine:
sudo bash install.sh http://<hub-ip>:8000 nas "Synology NAS" <token>
```

It installs a small systemd service that reports load, uptime and Docker
container stats every 10 s. Details in [agent/README.md](agent/README.md).
Machines that can't run the agent can push through a **Webhook** data
source instead (see [Data sources](#data-sources)).

## API

Every endpoint, with examples: **[docs/API.md](docs/API.md)**. The running hub also serves interactive docs at `/docs`.

## Security

Short version: **built for a trusted home LAN, not the internet.**

- Admin pages and every API write need a login (scrypt password, signed `HttpOnly` + `SameSite=Strict` cookie, CSRF header, brute-force slowdown). There is no default account: the first one is created with a 6-digit code shown **only on the panel** and in the device's log.
- The kiosk on `localhost` is trusted without a login, so don't put a reverse proxy in front that forwards to `localhost` without setting `X-Forwarded-For`.
- The agent push endpoint uses a random per-install token (constant-time compared); with no token set it refuses everything.
- Imported screens and uploaded skins are code or content from someone else: an imported *screen* runs JavaScript in your admin's origin. **Only import screens you trust.** Rainmeter skins never run code; media uploads exclude SVG.
- Plain HTTP only for now, so the admin password crosses your LAN unencrypted. Do not expose port 8000 to the internet.
- Read-only status (`/api/health`, metrics, screen list) is open on the LAN by design.

Full model, hardening checklist and how to report a vulnerability: **[SECURITY.md](SECURITY.md)**.

## Project layout

```
api/              FastAPI server: SQLite, GPIO/fan, all endpoints, data-source engine
  routers/        screens, stats, devices, gpio, metrics, settings, sources, skins, system ...
  addons/         data-source add-ons (weather, news, traffic, glances, home_assistant, unifi, uptime_kuma, http_json, webhook)
player/           the kiosk page: rotates screens, applies backgrounds, handles touch
runtime/          renders widget-layout screens (layout.json -> widgets); presets/ + vendored uPlot
admin/            the browser UI (Screens, Data, Widgets, System)
login/            login / first-run account setup
screens/          one folder per screen (index.html or layout.json) = exactly the import/export zip format
profiles/         hardware profiles: displays/ and boards/
agent/            device_agent.py for the OTHER machines you want stats from
systemd/          unit files (hub); scripts/ install + helper scripts
docs/             SCREEN-API.md, API.md, DESIGN-platform.md (design log), images/
tools/            Windows PowerShell dev helpers (deploy/CDP), optional
```

## Known issues / status

Honest list of what is and isn't proven:

- **Touch** is verified on a Wisecoco panel (tap, long-press, swipes, two fingers); the gesture engine is also tested with simulated touch in a desktop browser.
- **The renderer crashes occasionally** (WPE web process segfault, systemd restarts it within seconds). Cause not found yet.
- **Swapping the screen while the Pi is running** leaves the kiosk blank until a reboot.
- **Never run on real hardware:** a physical fan (fan control is off by default), UniFi / Home Assistant / TomTom / Uptime Kuma add-ons were written against API docs (Uptime Kuma: tested only against a mock server) and need real-world reports.
- No read-only root filesystem / SD-card hardening yet; no HTTPS yet; no active ping loop for devices without the agent.
- Pi 1 / 3 / 4 / 5 profiles are estimates.

Issues and pull requests are welcome. For anything security-related see [SECURITY.md](SECURITY.md) first.

## Support the project

I build this in my spare time, and hardware is where the real cost is. Software
is free to iterate on; screens and Pis are not. To get a dashboard that works
on *your* kind of panel, I have bought and tried several LCD bars and more than
one Raspberry Pi, and not every one survived the experiments:

| Device | What it was for | How it went |
|---|---|---|
| Raspberry Pi 2 Model B | the hub; the baseline the whole project is sized for | works; needed a better power setup (see [Hardware](#hardware)) |
| Wisecoco 7.84" 1280×400 touch bar | the target panel, touch gestures | works; one unit's front glass cracked and its touch layer began reporting phantom taps |
| "ZeroMOD" 480×1920 bar | any-panel-shape / rotation support | display works; touch never tested |

Every coffee goes straight into the next test panel or Pi, which means
profiles and fixes for more hardware, so you don't have to buy the wrong
screen to find out it doesn't work. Thank you!

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/R5W72C4HNU)

## License

GPL-3.0-or-later - see [`LICENSE`](LICENSE). You may use, study, change
and share this project; if you distribute a modified version, you must
release its source under the same license.

Third-party code used (all GPL-3.0-compatible):

| Component | License | Where |
|---|---|---|
| uPlot 1.6.32 (charts) | MIT | vendored in `runtime/vendor/` (licence file alongside) |
| Natural Earth 1:110m land (Earth example screen) | public domain | simplified into `screens/earth/land.js` |
| FastAPI, pydantic, anyio, httptools, watchfiles | MIT | installed by `scripts/install.sh` (pip) |
| Starlette, uvicorn, websockets, psutil, gpiozero | BSD | pip |
| docker, python-multipart, requests | Apache-2.0 | pip |
| uvloop | MIT / Apache-2.0 | pip |
| lgpio | Unlicense | apt |

Cog, WPE WebKit, GStreamer, ffmpeg and ddcutil are separate programs
installed from the OS packages; they are run, not linked into this
code. Checked 2026-09-28 from the installed package metadata.

Data fetched at run time by the optional data-source presets keeps its
providers' terms - e.g. Open-Meteo weather data is CC BY 4.0 (credit
"Weather data by Open-Meteo.com" where you show it), TomTom data is
under TomTom's developer terms. Nothing is fetched unless you add that
source.

