# Design: login, data sources & add-ons, widgets, touch

Status: **proposal for review** (2026-09-28). Nothing here is built yet.
Decisions already made by the user are marked **[decided]**; everything
else is a proposal, and the questions I need answered are collected in
[§14 Open questions](#14-open-questions).

The request this answers (the user's list, numbered as given):

| # | Request | Where |
|---|---------|-------|
| 1 | Protect the admin UI with user + password | §3 |
| 2 | A new "data sources" section: realtime data points, selectable in the designer | §5, §9 |
| 3 | Data sources and screen design separated (own URL / tab) | §4 |
| 4 | Data sources as add-ons, more can be added later | §5 |
| 5 | Two types: URL fetch (currency, gold/silver, stocks) and webhook (remote scripts push data, e.g. a Windows daemon sending name/IP/CPU/mem/GPU/disks) | §6 |
| 6 | More add-ons = more CPU; a Pi 2 can only take so many | §7 |
| 7 | External scripts managed in one place, with compatibility checks | §8 |
| 8 | Touch/swipe event hooks as per-widget properties | §11 |
| 9 | A widget gallery showing each widget's look, plus style add-ons | §10 |
| 10 | Reuse existing widget systems (e.g. old Windows gadgets) | §12 |
| 11 | Home Assistant as a data source and/or widget source | §12 |

---

## 1. Decisions already made

- **[decided] Login scope:** the admin pages and every API call that
  *changes* something require login. The kiosk on the Pi itself
  (requests from localhost) keeps working without it. Device/webhook
  pushes use their own per-source tokens. Read-only status (e.g.
  `/api/health`) stays open on the LAN for monitoring.
- **[decided] Add-ons run inside the API process** as scheduled async
  tasks with timeouts - no extra process per add-on (each would cost
  ~20-40 MB on a 1 GB Pi 2).
- **[decided] CPU budget is measured, with a hard cap:** real cost per
  source is measured; warn when close; refuse new load or slow polling
  past a configurable cap, with defaults per hardware.
- Existing decisions still hold (see `CLAUDE.md`): Cog/WPE kiosk, FastAPI
  single process, SQLite for structure, files for screens, layouts are
  per display shape, graph history 5 s/1 h in memory + 1 min/7 d in SQLite.

## 0. Built for other people, not one install (added 2026-09-28)

This project is meant to be used by others. The owner's own answers
(e.g. "GIPHY and Glances are fine") are **one install's choices**, not
defaults for everyone. Rules for every phase below:

1. **Works fully offline, with no accounts, out of the box.** The core -
   hub stats, device agent, our own senders, webhooks, `http_json`
   pointed at the user's own URLs, all widgets, the editor - needs no
   third-party service, API key or signup.
2. **Third-party services are opt-in add-ons**, disabled until the user
   adds a source. The add-on catalog groups them as *Built-in* vs
   *Uses an external service*, and each external add-on states before
   it's added:
   - which service and company it talks to, and what is sent (e.g. "the
     search tag you enter is sent to GIPHY"),
   - whether it needs a key/signup, its limits, and any attribution
     rule,
   - a link to that service's terms/privacy page.
3. **No telemetry.** The hub never contacts anything the user didn't
   configure. (Existing exception to keep as-is: `apt`/`pip` during
   install.)
4. **Reuse is an option, never the only path.** Where §1a proposes
   reusing someone else's tool, our own equivalent stays first-class:
   e.g. PC stats via Glances *or* our own sender - the user picks, both
   documented and tested. Not "fallback, second class".
5. **Per-install choices live in settings or the setup flow, not in
   code:** HTTPS on/off, login users, which add-ons, budget cap, time
   zones, units. The questions in §14 marked *(per install)* become
   options with a sensible default, not decisions made once for everyone.
6. **Licenses.** The project is **GPL-3.0-or-later**. Anything vendored
   or reused must be GPL-3.0-compatible and credited in the README
   (uPlot: MIT, already included).
7. **Nothing personal in the repo:** no hostnames, IPs, user names or
   tokens of a specific install (dev tools read them from environment
   variables - `tools/deploy.ps1` uses `RACKDASH_PI`).
8. **Hardware range:** the Pi 2 is the floor we test on; anything faster
   must just work. Budget defaults per hardware (§7) already cover this.

## 1a. Reuse before build (added 2026-09-28, at the user's request)

**Principle:** before writing an add-on, client or widget, look for an
existing service, agent or library that already does it, and make the
add-on a thin adapter around it. We build the *glue* (config form,
data points, budget, caching), not the data collection itself.

Checked on 2026-09-28 (sources in §16):

| Need | Reuse | Status / cost | Instead of |
|---|---|---|---|
| Animated GIFs | **GIPHY API** (search, trending, random by tag) | Free "beta" key, instant, **100 calls/hour**; more needs an approved production key; GIPHY attribution required | Building a GIF library |
| Animated GIFs | ~~Tenor API~~ | **Shut down by Google on 2026-06-30** - not an option | - |
| PC stats (Windows *and* Linux: CPU, mem, GPU, disks, network, sensors) | **Glances** in web-server mode (`glances -w`), REST/JSON API (`/api/4/...`) | Open source, `pip install glances` or packages; the Pi *pulls* from it | Our own PowerShell sender (§8 becomes the fallback, see below) |
| Smart home / many devices at once | **Home Assistant** REST/WebSocket API (§12) | Free, needs a long-lived token | Individual integrations |
| Any web dashboard (Grafana, HA views, ...) | **Embed** widget (iframe) | Free | Porting widgets |
| Weather, currency, metals, stocks | Public APIs through the generic `http_json` add-on + ready-made presets | **To verify per API at build time** (keyless vs free key, rate limits, terms) - candidates: Open-Meteo (weather), Frankfurter (ECB currency rates), plus a metals and a stocks provider | Scraping |
| Charts | uPlot (already vendored) | - | - |

**What this changes in the design:**

- **Machine stats: pull from Glances first, push second.** A `glances`
  add-on (kind `poll`) reads `/api/4/cpu`, `/mem`, `/gpu`, `/fs`,
  `/network`, `/sensors` from each PC. Nothing of ours runs on the PC,
  and there is no script to keep compatible. Our own sender (§8) stays
  for machines where installing Glances isn't wanted, or for push-only
  networks (PC can reach the Pi but not the other way round).
- **GIFs are a data source, not a widget.** A `giphy` add-on
  (config: API key, mode = search / trending / random, tag, rating,
  refresh interval) emits a data point of a new type **`media`** (a URL
  plus metadata). The media card's `src` can then be bound to a data
  point (`giphy-cats.current`) instead of a fixed file or URL, and it
  changes whenever the source refreshes.
  - **Pi 2 performance:** GIPHY also offers each GIF as an **MP4**
    rendition. The add-on prefers the MP4, since the Pi 2 decodes H.264
    in hardware (verified present: `/dev/video10`), while WebKit decodes
    animated GIFs frame by frame on the CPU.
  - **Rate limit and caching:** the add-on downloads the chosen file
    into the Pi's media cache and serves it locally, so the panel never
    hits GIPHY directly. One API call per refresh, so a 5-minute refresh
    uses 12 of the 100 calls/hour.
  - **Attribution:** a small "Powered by GIPHY" mark on GIPHY-fed media
    cards (required by their terms).
- **Add-on catalog marks the dependency:** each manifest gets
  `"requires": {"service": "GIPHY", "key": "free beta key", "url": ...}`
  so the UI can say up front what the user needs to sign up for.

## 2. Architecture overview

```
   LAN browser (admin)                     Pi (hub)                                   outside world
  ┌────────────────────┐  login   ┌─────────────────────────────────────┐
  │ /admin/screens     │─────────▶│ FastAPI (one process)               │
  │ /admin/data        │  cookie  │  ├─ auth middleware                 │
  │ /admin/widgets     │          │  ├─ scheduler ──▶ poll add-ons ─────┼──▶ HTTP APIs (rates, metals,
  │ /admin/system      │          │  │                 (http_json, HA)  │     stocks, Home Assistant)
  └────────────────────┘          │  ├─ /api/ingest/<source> ◀──────────┼─── push clients (Windows
                                  │  │     (per-source token)           │     daemon, Linux agent,
  kiosk (Cog, localhost) ────────▶│  ├─ data points: latest + history   │     any script / webhook)
    player → runtime widgets      │  │     (timeseries.py, SQLite)      │
                                  │  ├─ budget meter (CPU per source)   │
                                  │  └─ actions (touch → next screen,   │──▶ webhook / HA service /
                                  │        brightness, webhook, GPIO)   │     GPIO
                                  └─────────────────────────────────────┘
```

Everything a widget shows is a **data point** with a stable key such as
`gold.xau_usd`, `pc-office.cpu` or `local.temp`. Widgets never talk to
the outside world; they read data points from the hub, exactly as graphs
read `local.cpu` today.

## 3. Login (item 1)

**Account.** One admin account (username + password) to start; the
table allows more users later (§14 Q1). Password hashed with
`hashlib.scrypt` (standard library, per-user random salt) - no new
dependency.

**Sessions.** HMAC-signed cookie (`HttpOnly`, `SameSite=Strict`,
7-day sliding expiry). The signing secret is generated on first start
into `data/secret.key` (mode 0600). Logout invalidates by rotating a
per-user session counter.

**What is protected** [decided scope]:

| Request | From LAN | From localhost (kiosk) |
|---|---|---|
| `/admin/*` pages | login → redirect to `/login` | open |
| `GET` API reads (health, metrics, screens, display) | open | open |
| `GET` that would reveal secrets (source configs, tokens) | login; secrets masked even then | open, masked |
| `POST/PUT/PATCH/DELETE` API | login | open |
| `POST /api/ingest/<source>` (webhooks) | per-source bearer token | per-source token |
| `POST /api/devices/<id>/report` (existing agent) | agent token (unchanged) | unchanged |

"Localhost is trusted" relies on nothing else on the Pi being hostile -
true for this appliance; noted in §13.

**CSRF.** `SameSite=Strict` plus: mutating requests must be JSON (or
multipart for uploads) and carry an `X-Requested-With` header the admin
JS sets. A plain HTML form on another site can't do both.

**Brute force.** After 5 failed logins from an IP, 30 s delay per
attempt; failures are logged to the journal.

**First run.** No account exists → `/login` shows "create admin
account", but requires a one-time **setup code** printed to
`journalctl -u api-server` (and shown on the panel). Stops a random LAN
device from claiming the hub first. Alternative in §14 Q3.

**Plain HTTP.** On a LAN without TLS the password crosses the network
in clear text. Optional self-signed HTTPS is §14 Q2.

## 4. Separate sections, own URLs (item 3)

The single editor page becomes four pages sharing a header/nav and a
small shared JS/CSS module (`admin/common.js`, `admin/common.css`):

| URL | Contents |
|---|---|
| `/admin/screens/` | Today's editor: screen list, layout designer, per-screen time, media. The metric picker becomes a **data point picker** (§9). |
| `/admin/data/` | Data sources: add-on catalog, source list with status (last update, errors, cost), per-source config form, live data point browser, client script downloads (§8), budget meter (§7). |
| `/admin/widgets/` | Widget gallery with live samples, style presets and style add-ons (§10). |
| `/admin/system/` | Display (rotation, size, brightness), services, login/account, hardware profile & budget cap, health. |

Each is its own page (real URL, bookmarkable, back button works); no
client-side router needed. `/` redirects to `/admin/screens/`.

## 5. Data sources and add-ons (items 2, 4)

### 5.1 Terms

- **Add-on** - a *type* of data source, installed as a folder:
  `api/addons/<addon_id>/` with `manifest.json` + `addon.py`.
  Examples: `http_json`, `webhook`, `home_assistant`.
- **Source** - a configured *instance* of an add-on, e.g. "Gold price"
  (an `http_json` source) or "Office PC" (a `webhook` source). Has a
  slug (`gold`, `pc-office`) that prefixes its data points.
- **Data point** - one value a source produces: `gold.xau_usd`,
  `pc-office.disk.c.used_pct`. Typed (`number`, `text`, `bool`,
  `media` - a URL to an image/GIF/video, see §1a), with label, unit and
  `updated_at`.

### 5.2 Add-on manifest

```json
{
  "id": "http_json",
  "name": "URL fetch (JSON)",
  "version": "1.0.0",
  "api": 1,
  "kind": "poll",
  "description": "Fetch a JSON URL on a timer and pick values out of it.",
  "min_interval_s": 30,
  "default_interval_s": 300,
  "cost_hint": { "cpu_ms_per_run": 40 },
  "config_schema": [
    { "key": "url", "label": "URL", "type": "url", "required": true },
    { "key": "headers", "label": "Headers (e.g. API key)", "type": "keyvalue", "secret": true },
    { "key": "fields", "label": "Values to extract", "type": "list",
      "item": [ { "key": "path", "label": "Path, e.g. rates.USD", "type": "text" },
                { "key": "name", "label": "Data point name", "type": "slug" },
                { "key": "unit", "label": "Unit", "type": "text" } ] }
  ]
}
```

`config_schema` drives the config form in `/admin/data/` (same field
kinds as the widget property panel, plus `secret`, `keyvalue`, `list`).
`api` is the add-on API version - the loader refuses add-ons written for
an API it doesn't support, instead of crashing at runtime.

### 5.3 Add-on code interface

**As built (phase 2):** plain module-level functions in `addon.py`, each
run in a worker thread - not async methods as first proposed. Reason:
the budget needs each source's CPU time, and `time.thread_time()` can
measure a thread but not an async task sharing the event loop. It's
also simpler to write an add-on this way.

```python
# kind == "poll": called by the scheduler every interval (30 s timeout)
def poll(ctx) -> None: ...
# kind == "push": called for each authenticated POST /api/ingest/<slug>
def on_push(ctx, payload: dict) -> None: ...
# optional: extra validation beyond the schema; return error messages
def validate(config: dict) -> list[str]: ...
```

`ctx` (`sources.SourceContext`) gives the add-on its config, an
`emit(name, value, unit=None, label=None)` to publish data points (type
inferred: number / text / bool), `http_get_json(url, headers=)` (10 s
timeout, 1 MB limit, User-Agent; add-ons don't open raw sockets),
`has_point(name)`, and a logger. Raising an exception marks the run as
failed with that message; values emitted before it are kept.

### 5.4 Storage

```
sources(id TEXT PK, addon TEXT, name TEXT, config_json TEXT, enabled INT,
        interval_s INT, token_hash TEXT, created_at REAL, updated_at REAL)
data_points(key TEXT PK, source_id TEXT, type TEXT, label TEXT, unit TEXT,
            value_num REAL, value_text TEXT, updated_at REAL, stale_after_s INT)
source_runs(source_id TEXT, ts REAL, ok INT, wall_ms REAL, cpu_ms REAL, error TEXT)  -- ring, last N per source
```

Numbers also go through `timeseries.recorder`, so graphs, sparklines
and history work for every source with no extra work. Text/bool keep
latest value only.

### 5.5 Existing things become built-in sources (no breaking changes)

| Today | Becomes | Data point keys |
|---|---|---|
| Hub stats sampler (`routers/stats.py`) | built-in source `local` | unchanged: `local.cpu`, `local.temp`, ... |
| Device agent (`agent/device_agent.py` → `/api/devices/<id>/report`) | built-in add-on `device_agent`, one source per device | unchanged: `dev.<id>.load1`, `dev.<id>.ctr.<name>.cpu` |

Existing layouts keep working untouched.

## 6. The first add-ons (item 5)

### 6.1 `http_json` - URL fetch

Polls a URL, extracts values by a simple path syntax
(`rates.USD`, `data[0].price`, `quote.regularMarketPrice`). Supports
headers for API keys (stored as secrets). Refuses responses over 1 MB,
times out at 10 s, and never polls faster than the manifest minimum.
Currency / gold / silver / stock use cases are *configurations* of
this add-on, and the add-on catalog ships a few ready-made examples.
**Which public APIs are actually free and keyless has to be verified
before shipping examples** - several well-known ones now require keys
(§14 Q7).

A small `http_csv` sibling may be worth it later (some quote services
return CSV); not in phase 2.

### 6.2 `webhook` - generic push

Creating a webhook source generates a random token (shown once, stored
hashed). Clients `POST /api/ingest/<slug>` with
`Authorization: Bearer <token>` and a JSON body:

```json
{
  "client": { "name": "rackdash-win", "version": "1.2.0", "protocol": 1 },
  "values": {
    "hostname": "OFFICE-PC",
    "ip": "192.168.1.20",
    "cpu": 12.5,
    "mem_used_pct": 61.2,
    "gpu": 3.0,
    "disk.c.used_pct": 71.4,
    "disk.d.used_pct": 22.0
  },
  "units": { "cpu": "%", "mem_used_pct": "%", "gpu": "%" }
}
```

Unknown keys are accepted (data points appear on first sight; the UI
shows them as "new"). Per-source rate limit (default: max 1 request /
5 s) protects the Pi from a misbehaving client. `client` is optional
for plain webhooks, required for managed scripts (§8).

### 6.3 Preset add-ons - built 2026-10-06

Asked for by the owner ("news, weather, traffic, and Glances,
home-assistant, unifi"). Owner's choices: traffic = **TomTom** (free
key, 2,500 requests/day), UniFi = the **official API key** (Network 9+,
`X-API-KEY`, read-only) rather than a username/password session.

| Add-on | Service / API | Category | Status |
|---|---|---|---|
| `weather` | Open-Meteo forecast + geocoding, no key, CC BY 4.0 | internet | **verified** live on the Pi (place name, lat/lon, imperial, bad place) + through the engine on a test instance |
| `news` | any RSS 2.0 / RSS 1.0 / Atom feed, parsed with `xml.etree` (DOCTYPE/ENTITY refused) | internet | **verified** (BBC RSS, GitHub releases Atom, an HTML page -> clear error) |
| `traffic` | TomTom Routing `calculateRoute` (+ Search geocode for addresses) | internet | only the bad-key path verified (clean 401, key not in the message); **no real key tried** |
| `glances` | Glances REST v4, falls back to v3 on 404 | network | **verified against Glances 4** (temporary install on the Pi, removed after); v3 path untested |
| `home_assistant` | `GET /api/states[/<id>]`, Bearer token; ≤10 exact ids fetched one by one, patterns read all states | network | **untested** - needs the owner's HA |
| `unifi` | `/proxy/network/integration/v1` (console) or `/integration/v1` (self-hosted): sites, clients, devices, per-device `statistics/latest` | network | **untested** - needs the owner's console; field names from Ubiquiti's docs |

Shared plumbing: `SourceContext.http()` / `http_get_json()` /
`http_get_text()` (method, JSON body, Basic auth, opt-in
`verify_tls=False` for a self-signed LAN device, 1 MB / 10 s limits,
query string - where keys live - stripped from error messages). Network
rates are emitted as `bps` like the hub's own. Manifests carry a
`category` that groups the Data page's catalog (Internet services / On
your network / Build your own).

## 7. CPU budget (item 6)

**Measure, don't guess.** Every poll and every ingest request records
wall time and CPU time (`time.thread_time()` inside the worker thread;
`resource.getrusage(RUSAGE_THREAD)` on Linux). Per source we keep a
rolling average and derive **CPU load = cpu_ms per run × runs per
minute**, expressed as % of one core.

**Budget** = the share of one core that sources may use in total.
Defaults by detected hardware (`/proc/device-tree/model`, CPU count),
editable in `/admin/system/`:

| Hardware | Default cap | Why |
|---|---|---|
| Raspberry Pi 2 (4× Cortex-A7 900 MHz) | 20% of one core | Measured 2026-09-27: the kiosk (WPE) uses ~22% of a core and the API ~4-8%; leaves headroom for rendering |
| Pi 3 / Zero 2 | 35% | ~1.5-2× Pi 2 |
| Pi 4 / 5, x86 | 100% | plenty |

**Enforcement** [decided: hard cap]:
1. Adding or enabling a source: projected load (measured if it has
   run before, else the manifest `cost_hint`) + current load must fit
   the cap, else it's refused with the numbers shown.
2. Running over the cap for 5 minutes: the most expensive sources'
   intervals are doubled (never below their minimum), flagged in the UI.
3. A single run exceeding its timeout is cancelled and counted as an
   error; 5 consecutive errors → back-off (interval × 2, up to 1 h).

The "how many add-ons can a Pi 2 take" answer then comes from
measurement, shown live in `/admin/data/` as a bar: *"12 sources, 9%
of 20% budget"*.

## 8. Client scripts in one place (item 7)

```
clients/
  windows-sender/     client.json, rackdash-sender.ps1, install.ps1, README.md
  linux-sender/       client.json, rackdash-sender.sh (bash + curl), install.sh
  device-agent/       (moved from agent/: Docker stats) client.json, ...
```

`client.json`:

```json
{ "name": "rackdash-win", "version": "1.2.0", "protocol": 1,
  "platform": "windows", "min_os": "Windows 10 1709",
  "min_server_api": 1, "addon": "webhook",
  "files": ["rackdash-sender.ps1", "install.ps1"] }
```

- **Download:** in `/admin/data/` a webhook source offers the clients
  that fit it. The download is the script with `{{SERVER_URL}}`,
  `{{SOURCE_SLUG}}`, `{{TOKEN}}`, `{{INTERVAL}}` filled in (a fresh
  token is issued at download time, since tokens are stored hashed).
- **Compatibility:** each push carries `client.name/version/protocol`.
  The server compares with `clients/*/client.json` and shows per
  source: *up to date* / *update available* / *unsupported protocol*
  (data still accepted if the protocol is known).
- **Windows sender** (PowerShell 5.1, no installs): hostname, IPv4
  addresses, CPU % (`Get-Counter '\Processor(_Total)\% Processor Time'`),
  memory, GPU % (`\GPU Engine(*)\Utilization Percentage`, Windows 10
  1709+; absent → skipped), fixed disks (size/used). Installed as a
  Scheduled Task running every N seconds as the user or SYSTEM
  (§14 Q8).

## 9. Designer uses data points (item 2)

- The metric picker becomes a **data point picker**: search, grouped by
  source, shows current value, type and age; only numeric points are
  offered for graph/gauge/sparkline.
- New **Value** widget for any data point, including text (IP address,
  hostname, status), with prefix/suffix, format and "stale" styling
  when `updated_at` is older than the source's `stale_after_s`.
- Live values reach the runtime through the existing
  `/api/metrics/live` stream, generalised to all data points.

## 10. Widget gallery and styles (item 9)

- `/admin/widgets/` renders every widget type in the real runtime
  (preview mode) fed by a built-in **demo** source (`demo.*`, moving
  values), so every widget can be seen without configuring anything.
- **Style presets:** named sets of CSS variables per widget type
  (colours, font, radius, background, border, padding), stored as
  JSON; a widget picks one (`style: "neon"`) and can override single
  variables. A screen can set a default preset.
- **Style add-ons:** a folder `styles/<id>/` with `style.json` and
  optional `style.css` (scoped to `.style-<id>`), installable like data
  add-ons. Custom CSS is allowed because only a logged-in admin can
  install it.

## 11. Touch and gesture hooks (item 8) - decided 2026-09-30

**What the Wisecoco's touch panel can do** (measured 2026-09-30 with a
raw recorder on the Pi; controller "U2HTS USB to HID Touchscreen",
QinHeng 1a86:8572, `hid-multitouch`, 0-4096 on both axes, 5 contacts):
calibration correct edge to edge and in all four corners (no mirroring);
tap 190-410 ms; long press = one unbroken contact (1.7 s measured) with
zero movement; swipes report continuous movement; two simultaneous
fingers work. So all events below are real, not hoped-for. Cog delivers
them to the page as `pointer*` events with `pointerType: "touch"`.

**Two levels (the owner's model):**

- **Screen-level (global) actions** - for the view as a whole:
  `view.next`, `view.prev`, `view.goto:<screen>`, `rotation.toggle`
  (pause/resume), `dim.toggle` (quick dim to a set level and back),
  `screen.off` (black screen; the panel ignores backlight commands, so
  the backlight stays on - it's visual, not a power saving).
- **Widget-level (private) actions** - unique per widget type, e.g. graph
  `range.next`/`range.prev`, media `media.next` (cycle images in the
  card's playlist) / `video.toggle`, clock `tz.next` (cycle time zones),
  number `spark.next` (cycle sparkline range). A widget can also be given
  any screen-level action.

**Events:** `tap`, `long_press` (fires while still held, after
`long_press_ms`, default 600), `swipe_left/right/up/down` (≥ 8% of the
width, mostly in one direction), `two_finger_tap`.

**Where a gesture goes, first match wins:**
1. Screen is off → any touch wakes it and does nothing else [decided].
2. **Hot zones** - always screen-level, even over widgets. Default
   [decided]: 4 corners (12% × 30% of the screen): top-left tap =
   `view.prev`, top-right tap = `view.next`, bottom-left long press =
   `dim.toggle`, bottom-right long press = `screen.off`.
3. Interactive parts of a widget (e.g. a graph's range buttons) keep
   working as buttons.
4. The **widget** under the finger, if it maps that event.
5. **Screen-level gestures** anywhere. Default [decided]: swipe left /
   right = `view.next` / `view.prev`; two-finger tap = `rotation.toggle`.
   A widget that maps a swipe claims it (step 4).
The old "tap left/middle/right third" behaviour is removed - it made
every widget tap switch screens, and it's replaced by hot zones.

**Configuration:** screen-level gestures, hot zones and `long_press_ms`
in settings (System → Touch); per-widget maps in `layout.json`
(`"touch": {"tap": "range.next", "long_press": "view.goto:clock"}`),
edited in the widget's properties.

**Later (not in this step):** actions that reach outside the Pi
(webhooks, Home Assistant, GPIO) run server-side via
`POST /api/actions/run`, so the kiosk never holds URLs or secrets.

## 11a. Hardware profiles - decided 2026-10-03

Everything we learned about a *model* of screen or board lives in a
profile file, not in code and not in one install's settings - so the
project works for other people's hardware and other people can add theirs.

```
profiles/
  displays/  generic.json, wisecoco-7.84-1280x400.json, zeromod-8.8-480x1920.json
  boards/    generic.json, raspberry-pi-1-zero.json, raspberry-pi-2.json, raspberry-pi-3.json,
             raspberry-pi-4.json, raspberry-pi-5.json
```

**Built 2026-10-04:** `api/profiles.py`, `GET /api/display/profiles`,
System page → Hardware card, `profiles` block + boot-notice warning in
`/api/health`, `scripts/rackdash-bootcfg`. Only the Wisecoco, ZeroMOD
and Pi 2 profiles are verified on hardware; the others say so
(`verified: null` + `unverified_note`) and the UI marks them "not tested".
The boot-write path was tested against a copy of cmdline.txt (the real
panels both send EDID, so it has never needed to fire for real).

**Display profile:** native size + refresh, default rotation, whether the
panel accepts hardware brightness (skip probing if not), touch
capabilities (events it really supports, contacts), power needs, an
optional boot video mode for when it doesn't report itself, notes shown
to the user. **Board profile:** CPU budget cap for data sources (§7, was
hard-coded), USB current limit, hardware video decode, notes.

**Layering:** per-install settings (rotation, size override, touch
zones, budget cap) > the matched profile > what's detected live > the
`generic` profile. A setting left unset follows the profile.

**Matching:**
- Display: by the panel's EDID name (and native size). **Not by the touch
  controller's USB ID:** the Wisecoco's "U2HTS" controller is a generic
  open-source touch firmware (github.com/U2HTS/U2HTS) used across many
  panels - its ID says nothing about the screen model. A panel with no
  EDID can't be identified automatically: the System page lists the
  profiles and the user pins one.
- Board: by `/proc/device-tree/model` (else `generic`).
- Either can be pinned in settings (`display_profile`, `board_profile`;
  `auto` = match).

**Boot fixes - applied automatically, with notice [decided]:** when the
active display profile has a `boot_video` mode and the panel isn't
reporting its size (no EDID), the hub writes `video=...` into
`/boot/firmware/cmdline.txt` through a small root helper
(`/usr/local/sbin/rackdash-bootcfg`, the only thing the API may run for
this; it validates the value and keeps a backup), then tells the user:
a System-page banner and a `/api/health` warning saying what changed and
that a restart applies it, with a Restart button. Nothing is written
when the panel reports itself correctly. The notice clears itself once
the running kernel has the value, or if the value has since been
replaced/removed. Checked at API start and whenever the display profile
is changed.

**Custom profiles from the UI: not planned [discussed].** Per-install
settings already cover tuning one's own setup; a UI profile editor is a
lot of surface for a once-per-model task. Planned instead: an "Export as
a profile" button that writes a profile JSON from what the hub detected
plus the current settings - for sharing / contributing a new screen.

## 12. External widget systems and Home Assistant (items 10, 11)

| System | Verdict | Why |
|---|---|---|
| Windows Sidebar gadgets (Vista/7) | **Import as skins - second** (see §12a) | Their *code* can't run (ActiveX/WMI/DLLs/VBScript), but their look can be reused with our data |
| Rainmeter skins | **Import as skins - first** (see §12a) | Declarative `.ini` meters bound to measures map almost 1:1 onto skin elements |
| KDE Plasmoids | No | QML, needs the Plasma shell |
| Grafana panels / any web dashboard | **Yes, by embedding** | The existing `html` widget becomes an **Embed** widget (any URL in an iframe, with refresh interval). Works today for anything that allows framing |
| Home Assistant **as data** | **Yes - add-on (built, §6.3)** | REST API (`/api/states`, long-lived access token): entity picker, `ha.<entity_id>` data points, units from `unit_of_measurement`. Later the WebSocket API for push updates (cheaper than polling) |
| Home Assistant **as actions** | **Yes** | `ha.service` action: tap a widget → toggle a light |
| Home Assistant **Lovelace cards** as native widgets | **Later / maybe** | Cards are web components that expect HA's frontend `hass` object; a shim for simple cards is possible but large. Short-term: embed an HA dashboard view via the Embed widget |

## 12a. Widget import = skins driven by our data - decided 2026-10-04

**What "import" means [owner]:** take a ready-made widget's *look* (its
images, fonts, layout) and drive it with *our* data points. The imported
widget's own code never runs. Not instead of the built-in widgets - an
addition.

**Order [owner]:** Rainmeter skins first (e.g. visualskins.com - "far
better looking widget elements"), Vista/7 gadgets second.

**Why the code never runs:** a survey of 42 real gadgets (GadgetPack set,
2026-10-04) found almost all logic tied to Windows: ActiveX
(WScript.Shell, FileSystemObject, WMI) in 30, VBScript in 5, own DLLs in
~20, dead web services. Their looks, by contrast, are image files. For
Rainmeter, plugins (DLLs) and Lua scripts are skipped the same way. Side
effect: imports need no sandbox - nothing third-party executes; text is
always set as text, never HTML.

**Licensing:** skins/gadgets are third-party (Microsoft ©, freeware,
often CC BY-NC-SA). None are shipped in this repo; users import files
they have. A skin keeps its author/license metadata and shows it.

**Model:**
- Library `skins/<package>/` (one imported `.rmskin`/zip = one package,
  a suite of skins - one per `.ini`): `package.json` + the assets
  (images, fonts only - everything else is dropped on import).
- Widget `type: "skin"`: `{package, skin, inputs: {<measure>: <data point>}, fit}`.
  Inputs are pre-filled from the skin's measures (Rainmeter `CPU` ->
  `local.cpu`, `PhysicalMemory` -> `local.mem_used`, ...); the user can
  re-point any of them.
- Shared library (not per screen like media) because a suite is reused
  across screens; a screen's export zip carries the packages it uses, so
  "a screen folder is the screen" still holds for export/import.
- The importer (Python) parses: unpacks, reads the `.ini` files with
  `@Include`, `[Variables]`, `MeterStyle`, maps measures to inputs and
  writes a compatibility report (unsupported meters/measures/plugins).
  The runtime (JS, `runtime/skin.js`) does the layout - formulas,
  `r`/`R` relative positions, auto sizes need real image and text sizes -
  plus Calc/Time measures and drawing.
- Supported first: meters `String`, `Image`, `Bar`, `Bitmap`, `Rotator`,
  `Roundline`, `Line`, `Histogram`, `Shape` (rectangle/ellipse/line);
  measures `CPU`, `PhysicalMemory`/`Memory`/`SwapMemory`, `FreeDiskSpace`,
  `NetIn`/`NetOut`/`NetTotal`, `Uptime`, `Time`, `Calc`, `String`.
  Anything else is listed in the report and left blank.

**Built 2026-10-04 (Rainmeter):** `api/rainmeter.py`,
`api/routers/skins.py`, `runtime/skin.js`, widget `skin`, Widgets →
Imported skins, screen export/import bundling (`_skins/` in the zip).
2026-10-05, after 20 real packages: themes (`Layouts/`) as one widget,
settings panels flagged, images chosen by a value, PerfMon/CoreTemp/
SysInfo stand-ins, Chameleon -> fixed palette, per-skin subset endpoint.
Then, from a survey of all 4,254 meters: `TransformationMatrix`,
`InlineSetting` (Color/Size/Weight/Face/Italic/Case/CharacterSpacing),
`ScaleMargins`, Shape `Arc` and `Extend`.

**Checked against real Rainmeter (2026-10-05):** portable Rainmeter 4.5.26
on the dev PC (official, signed; skins copied in without their DLLs),
21 skins captured with `tools/rainmeter-reference.ps1` and compared side
by side with runtime/skin.js at 1:1. Fixed from that - Rainmeter
behaviour that wasn't obvious from the manual:
- `Y=50%` is **50 px** (the `%` is ignored), not a percentage.
- `ValueRemainder` is a *meter* option, and `ValueReminder` (sic) is
  accepted too - every Time-driven analog clock was frozen at 12.
- `ImageTint` multiplies the image's colours (shading stays).
- A Roundline/Bar with no or an unknown measure is drawn **full**.
- A repeated key in one file: the **first** value wins.
- `MeterStyle` names can contain variables.
- A Bar without W/H takes its size from `BarImage`.
Matching now: clocks (analog, radar, neon, Dashboard, EqClock face), Hot
Rod, TronMCP date, Mnml, NetTraffic, CPU Dock, System HDD, Morphed,
CoreLoads, Battery layout. Known gaps: anything a skin's **Lua scripts**
or mouse/condition actions do (Up In Lights' lit ring, JSNetwork's status
icon) and variables they set (shown empty); Rack Modules couldn't be
compared (Rainmeter itself needs the Chameleon DLL to colour it).
Not yet: Vista/7 gadget importer; Shape `Path`/`Curve` and gradients. A re-pointed input gets max
100 for `%` data points and `*_total` for `*_used`/`*_free` ones,
otherwise the highest value seen.

## 12b. Editor + widget customizing - decided 2026-10-05

Owner's list, with the decisions taken:

1. **Grid snapping on/off.** On (default) = whole cells, as now. Off =
   **quarter-cell steps** [owner: finer grid, not free pixels] - layouts
   stay resolution-independent. Positions/sizes become multiples of 0.25.
2. **Optimal default size.** A new widget gets the size that suits it:
   an imported skin the cells that hold it at 1:1 (crisp), capped to the
   screen and shrunk keeping its shape; "Fit to content" re-applies it.
3. **Conditions.** Every widget gets *rules*: `if <formula> then set
   colour / text / background / hidden / image`. Text fields take
   placeholders: `{value}`, `{local.cpu}`, `{local.cpu:1}` (decimals),
   `{accent}` (global).
4. **"Small script" = formulas + rules only** [owner]. The same safe
   evaluator the skins use (numbers, strings, comparisons, `?:`, `min/max/
   round/clamp/if`): it can read values, nothing else - no network, no
   page, no API. The panel is trusted (no login), so general JavaScript
   per widget was declined; sandboxed JS can be reconsidered later.
5. **Global values** [owner: both]. *Constants* (`accent = #4cc9f0`,
   `cpu_hot = 85`) usable in any field and formula; *computed values*
   (`disk_pct = local.disk_used / local.disk_total * 100`) evaluated on the
   hub every few seconds and stored as data points `g.<name>` - so they
   graph and feed widgets like any other value. Edited on the Data page.
6. **Customizing** [owner: shared + extras]. One style block for every
   native widget (background + opacity, border, corner radius, padding,
   font, text colour, value size, label show/hide/position) plus
   type-specific extras - first of all the HTML widget's **external URL**
   (with refresh and zoom; shown sealed off in a sandboxed frame).

7. **Screens page tidied like System/Widgets** (owner, same day): tabs
   instead of one crowded page.

**Built 2026-10-05:** 7, 6, 5, 3/4, 2 (Data page also got tabs: Sources /
Data points / Global values). Rule fields: `if` (formula), `color`, `bg`,
`accent`, `text` (may hold placeholders), `hide`; later rules win.

Build order: 7 (editor structure, everything else lands in it) -> 6
(style + URL) -> 5 constants + 3/4 rules and placeholders -> 5 computed
values -> 2 auto size -> 1 quarter-cell grid.

## 13. Security notes

- Localhost is trusted (kiosk). Anything else running on the Pi could
  call the API unauthenticated.
- Secrets (API keys, HA token) are stored in SQLite **unencrypted** (as
  built in phase 2; the proposal said encrypted). Python's standard library
  has no symmetric cipher, and adding the `cryptography` package for this
  wasn't worth it: encryption with a key stored on the same SD card only
  protects a copied database file. Instead the DB is `chmod 600` and
  secrets are never returned by the API (shown as `********`; sending
  that back means "unchanged").
- Webhook tokens are stored hashed; shown once when created or
  downloaded.
- `http_json` fetches arbitrary URLs from the Pi, and so could probe the
  LAN (SSRF). Acceptable because only the admin can configure sources.
  Responses are size- and time-limited.
- The existing broad `NOPASSWD: ALL` sudoers rule from setup should be
  removed once deploys no longer need it (they use the narrow rules).

## 14. Open questions

Questions marked *(per install)* are no longer decided once: per §0 they
become settings or add-on choices each user makes; the answer needed now
is only the **default**. The owner's own answers so far: OK with GIPHY
and Glances for their install.

1. **Users:** one admin account enough, or several (e.g. read-only
   viewer)?
2. **HTTPS:** add optional self-signed HTTPS so the password doesn't
   cross the LAN in clear text? (Browsers will warn about the
   certificate once.)
3. **First-run account:** setup code from the journal/panel (proposed),
   or set the password only from the command line on the Pi?
4. **Retention for new sources:** same as today (5 s/1 h + 1 min/7 d),
   or per source (e.g. keep gold prices longer, a year at 1 h)?
5. **Stale data:** when a source stops updating, should widgets grey
   out, show "--", or keep the last value with its age?
6. **Touch precedence:** should a widget's gesture override the screen
   tap zones everywhere, or should swipes stay reserved for screen
   navigation?
7. **Price data:** which markets matter (currencies vs ILS? gold/silver
   in USD? which stock exchange)? Some good APIs need a free key you'd
   register - acceptable?
8. **PC stats:** *(per install - owner: Glances is fine; both paths are
   first-class per §0.4.)* Default suggestion for new users: Glances
   (pull) or our own sender (push)? If you
   still want our sender on Windows: run as your user (sees your
   session's GPU) or as SYSTEM (runs without login), and how often
   (default 10 s)?
10. **GIFs:** OK to use GIPHY (you register a free key; 100 calls/hour;
    "Powered by GIPHY" shown on those cards)? Tenor is no longer
    available. *(per install - owner: yes. Default: not installed; an
    optional add-on.)*
11. ~~Project license~~ **[decided 2026-09-28] GPL-3.0-or-later**
    (`LICENSE`, credits in the README). Consequence for reuse (§1a):
    GPL-3.0-compatible code only - MIT, BSD, Apache-2.0, LGPL, GPL-3.0
    are fine; GPL-2.0-*only* and proprietary code are not. Separate
    programs we merely call (Glances, Home Assistant, GIPHY's API) aren't
    affected.
12. **Distribution:** GitHub repo + install script (today's model), a
    ready-made SD card image, or both? It decides how much first-run
    setup (§3) has to happen on the device vs in the installer.
9. **Home Assistant:** do you run it already (version, URL)? It sets the
   priority of §12.

## 15. Phases and how each is checked

Each phase ends with: tested in headless Edge through the real UI flow
(`tools/edge-cdp.ps1`), deployed with `tools/deploy.ps1`, checked on the
Pi (logs, `/api/health`, kiosk JS errors), and `CLAUDE.md` updated.

| Phase | Scope | Done when |
|---|---|---|
| 1 | Login + four admin sections (§3, §4) - **done 2026-09-28** (defaults used: one admin account, HTTP only, setup code on the panel + in the log) | Login/logout/lockout work; LAN writes without a session get 401; kiosk unaffected; all existing editor tests pass on `/admin/screens/` |
| 2 | Add-on framework, `sources`/`data_points`, `http_json`, `webhook`, budget meter (§5-§7) - **done 2026-09-28**: 42 API checks + browser pass; persistence and scheduling checked after a restart. **Not tested yet:** the over-cap-for-5-minutes throttling and the 5-errors back-off (need a long-running over-budget scenario) | A URL source and a webhook source each produce data points visible in `/admin/data/`; budget refuses an over-cap source; existing `local.*`/`dev.*` unchanged |
| 3 | Reuse add-ons: `glances` (pull) and `giphy` (media data points, MP4 preferred, cached); then our own senders as fallback (§1a, §8) | Glances on this PC shows up as a source with CPU/mem/GPU/disks; a GIPHY source changes a media card on the panel within its refresh; fallback sender reports with a version check |
| 4 | Data point picker + Value widget (§9) | A text point (IP) and a numeric point (gold) show on the panel |
| 5 | Widget gallery + style presets/add-ons (§10) | Every widget renders from the demo source; a style preset changes looks live |
| 6 | Touch hooks + actions (§11) | Verified on the real touch panel (needs the Wisecoco connected) |
| 7 | Home Assistant add-on + Embed widget (§12) | Depends on §14 Q9 |

## 16. Sources checked for §1a (2026-09-28)

- GIPHY API limits and keys: [GIPHY developer docs](https://developers.giphy.com/docs/api/),
  [GIPHY support: API fees](https://support.giphy.com/hc/en-us/articles/10389869671322-Is-there-a-fee-for-using-GIPHY-s-API)
- Tenor API shutdown (2026-06-30): [9to5Google](https://9to5google.com/2026/06/30/google-tenor-api-gif-updates/),
  [Shacknews](https://www.shacknews.com/article/149852/google-tenor-api-service-discontinued-twitter-discord-whatsapp-bluesky)
- Glances REST API: [Glances RESTful API docs](https://glances.readthedocs.io/en/develop/api/restful.html),
  [Glances on GitHub](https://github.com/nicolargo/glances)
- Not yet checked: the weather/currency/metals/stock candidates in §1a.
- U2HTS (the Wisecoco's touch controller firmware) is generic and open
  source, so its USB ID can't identify a screen (§11a):
  [U2HTS on GitHub](https://github.com/U2HTS/U2HTS)
