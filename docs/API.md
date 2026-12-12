# HTTP API reference

Interactive docs are also served by the running hub at `/docs` (FastAPI). Writes need an admin session and the `X-Requested-With: rackdash` header unless they come from the device itself - see [SECURITY.md](../SECURITY.md).

- `GET  /api/screens` — list all screens
- `GET  /api/screens/active` — enabled screens in rotation order (what the player reads)
- `POST /api/screens` — create a screen `{"name": "...", "preset": "main-stats"}` (omit preset for a blank html screen)
- `GET  /api/screens/presets` — starter layouts
- `GET/PUT /api/screens/{id}/layout` — read / replace a layout screen's layout.json (validated)
- `POST /api/screens/import?name=...` — multipart zip upload of a screen folder
- `GET  /api/screens/{id}/export` — download a screen as a zip
- `PATCH /api/screens/{id}` — update name/enabled/sort_order/background/duration_seconds (null = default time)
- `GET/POST /api/screens/{id}/media` — list / upload images, GIFs, videos for media cards (stored in the screen's `media/` folder)
- `DELETE /api/screens/{id}/media/{name}?confirm=true` — delete one
- `POST /api/screens/reorder` — `{"ids": [...]}` full new order
- `DELETE /api/screens/{id}?confirm=true` — delete (confirm is mandatory)
- `GET/POST /api/backgrounds` — list / upload background images
- `GET  /api/stats/local` — CPU%, temp, net throughput, fan duty (one call)
- `GET  /api/stats/local/stream` — same, as Server-Sent Events
- `POST /api/stats/fan-override` — `{"duty": 0.0-1.0}` or `{"duty": null}` for auto
- `POST /api/devices/{id}/report` — agent push endpoint (bearer token required)
- `GET  /api/devices` / `GET /api/devices/{id}` / `GET /api/devices/{id}/history`
- `GET/POST/DELETE /api/gpio/{pin}` — generic GPIO, blocked on reserved pins
- `GET  /api/metrics` — every graphable series with label, unit, current value
- `GET  /api/metrics/query?series=a&series=b&range=1h` — history, uPlot column format (ranges 1s–7d)
- `GET  /api/metrics/live?series=...` — current values as Server-Sent Events
- `GET/PATCH /api/settings` — `{"rotate_seconds": 15, "display_rotation": 0|90|180|270, "display_width": null, "display_height": null}` (null size = auto-detect)
- `GET  /api/display` — effective dashboard size after override + rotation, the detected panel, and brightness state (hardware DDC/CI or software dimming)
- `POST /api/display/brightness/probe` — re-check whether the connected panel supports hardware brightness
- Brightness is set with `PATCH /api/settings` `{"display_brightness": 0-100, "display_brightness_mode": "auto|hardware|software"}`
- `GET  /api/health` — full hub report: status + problems/warnings, host, temp/memory/disk,
  power throttling, connected display (resolution, refresh, EDID, rotation hint), kiosk
  service state, sampler, fan, DB. 200 = ok/degraded, 503 = error
- `GET  /api/health/live` — cheap liveness ping
- `GET  /api/system/services` — kiosk + API service state; `POST /api/system/services/{kiosk|api}/restart` restarts one (System page)
- `GET  /api/system/power`, `POST /api/system/power/{shutdown|reboot}?confirm=true` — the whole device
- `GET  /api/auth/status`, `POST /api/auth/{setup,login,logout,password}` — admin login (writes need the `X-Requested-With: rackdash` header)
- `GET  /api/addons` — installed data-source add-ons; `GET/POST /api/sources`, `GET/PATCH/DELETE /api/sources/{id}` (login), `POST /api/sources/{id}/run` (test now), `POST /api/sources/{id}/token` (new webhook token)
- `POST /api/ingest/{id}` — webhook sources receive data here (`Authorization: Bearer <token>`)
- `GET  /api/datapoints` — every value widgets can show (built-in + sources); `GET/PATCH /api/budget` — CPU budget

