"""
Entrypoint. Run with:
    uvicorn main:app --host 0.0.0.0 --port 8000

One process owns: the HTTP API, the SQLite connection, and the fan/GPIO
hardware. See systemd/api-server.service for how this runs on the Pi,
and systemd/dashboard-kiosk.service for the Cog process that points at
/player/ once this is up.
"""
import asyncio
import json
import logging
import os
import re
from http.cookies import SimpleCookie
from urllib.parse import quote

from fastapi import FastAPI
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles

import auth
import profiles
from config import SCREENS_DIR, BACKGROUNDS_DIR, BASE_DIR, SKINS_DIR
from db import init_db, prune_history, sync_screens_from_disk
from gpio_fan import run_fan_loop
from timeseries import prune_metrics
from routers import screens, stats, devices, gpio, backgrounds, metrics, settings, health, effective_display, system, login, skins
from routers import sources as sources_router
from routers import globals as globals_router
import globals_store
from sources import engine as source_engine

logging.basicConfig(level=logging.INFO)


class _QuietAccessLog(logging.Filter):
    """
    Drops uvicorn's access lines for successful requests. The kiosk and
    the admin poll every few seconds, so they were ~1000 lines/hour and
    filled the Pi's 50 MB journal in ~1.5 days - pushing out the logs
    needed to debug kiosk crashes (2026-10-28). Errors (status >= 400)
    are still logged. RACKDASH_ACCESS_LOG=1 brings everything back.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            return int(record.args[4]) >= 400
        except (TypeError, IndexError, ValueError):
            return True


if os.environ.get("RACKDASH_ACCESS_LOG") != "1":
    logging.getLogger("uvicorn.access").addFilter(_QuietAccessLog())


class AuthGate:
    """
    Who may do what (docs/DESIGN-platform.md §3):
      - localhost (the kiosk)        -> everything, no login
      - /admin/ pages                -> login (else redirect to /login/);
                                        their .css/.js assets are public (the
                                        login page uses them; it's open source)
      - GET/HEAD on /api/            -> open (read-only status, graphs),
                                        except /api/sources* (configs can
                                        hold private URLs) -> login
      - POST /api/devices/<id>/report-> open here; the agent token is checked
        POST /api/ingest/<slug>         in the route (per-source token)
      - /api/auth/* writes           -> no login, but the CSRF header
      - any other API write          -> login + CSRF header
    CSRF: writes must carry `X-Requested-With: rackdash` (admin JS sends
    it); a form on another site can't, and the cookie is SameSite=Strict.

    Plain ASGI (not @app.middleware) so it doesn't wrap/buffer the SSE
    streams. Also slides the session cookie's expiry forward.
    """

    _PUBLIC_ASSET = re.compile(r"\.(css|js|png|svg|ico|woff2?)$")
    _AGENT_PUSH = re.compile(r"^/api/(devices/[^/]+/report|ingest/[^/]+)$")
    _PRIVATE_READ = re.compile(r"^/api/sources(/|$)")

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path, method = scope["path"], scope["method"]
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope["headers"]}
        cookie = SimpleCookie()
        try:
            cookie.load(headers.get("cookie", ""))
        except Exception:
            pass
        token = cookie[auth.SESSION_COOKIE].value if auth.SESSION_COOKIE in cookie else None
        session = await asyncio.to_thread(auth.read_session, token) if token else None
        scope.setdefault("state", {})["session"] = session
        client = scope.get("client")
        local = auth.is_local(client[0] if client else None)

        need = None if local else self._requirement(path, method)
        if need == "read" and not session:
            return await self._json(send, 401, "login required")
        if need in ("csrf", "login") and headers.get("x-requested-with") != "rackdash":
            return await self._json(send, 403, "missing X-Requested-With: rackdash header")
        if need == "login" and not session:
            return await self._json(send, 401, "login required")
        if need == "page" and not session:
            target = "/login/?next=" + quote(path + ("?" + scope["query_string"].decode() if scope["query_string"] else ""))
            return await self._redirect(send, target)

        if session and auth.needs_refresh(session):
            send = self._with_refreshed_cookie(send, session)
        return await self.app(scope, receive, send)

    def _requirement(self, path: str, method: str) -> str | None:
        if path == "/admin" or path.startswith("/admin/"):
            return None if self._PUBLIC_ASSET.search(path) else "page"
        if not path.startswith("/api/"):
            return None
        if method in ("GET", "HEAD", "OPTIONS"):
            return "read" if self._PRIVATE_READ.match(path) else None
        if self._AGENT_PUSH.match(path):
            return None
        if path.startswith("/api/auth/"):
            return "csrf"
        return "login"

    @staticmethod
    async def _json(send, status: int, detail: str):
        body = json.dumps({"detail": detail}).encode()
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})

    @staticmethod
    async def _redirect(send, location: str):
        await send({"type": "http.response.start", "status": 302,
                    "headers": [(b"location", location.encode()), (b"content-length", b"0")]})
        await send({"type": "http.response.body", "body": b""})

    @staticmethod
    def _with_refreshed_cookie(send, session: dict):
        async def wrapped(message):
            if message["type"] == "http.response.start":
                user = await asyncio.to_thread(auth.get_user, session["username"])
                if user:
                    value = (f"{auth.SESSION_COOKIE}={auth.make_session(user)}; Max-Age={auth.SESSION_SECONDS}; "
                             "Path=/; HttpOnly; SameSite=Strict")
                    message = {**message, "headers": list(message.get("headers", [])) + [(b"set-cookie", value.encode())]}
            await send(message)
        return wrapped


class RevalidatingStaticFiles(StaticFiles):
    """
    Cache policy for everything the kiosk and editor load.

    Code/pages (html/css/js/json): `no-store` - never written to the
    browser cache. History: with no Cache-Control WebKit ran stale JS for
    a whole session; with `no-cache` it kept a *truncated* runtime.js
    (23168 of 23171 bytes, from an interrupted download) and revalidation
    kept answering 304 because the ETag matched, so layout screens died
    with "Unexpected end of script" until the cache was cleared. These
    files are small and come from localhost, so never caching costs
    nothing.

    Media (images/video, possibly 50 MB): `no-cache` - cached, but
    revalidated on each use.
    """

    _CODE_SUFFIXES = (".html", ".htm", ".css", ".js", ".mjs", ".json", "/")

    async def get_response(self, path, scope):
        is_code = path in ("", ".") or path.lower().endswith(self._CODE_SUFFIXES)
        if is_code:
            # Starlette answers 304 inside get_response when If-None-Match /
            # If-Modified-Since match - which is exactly how the truncated
            # cache entry survived. Drop those headers so code is always 200.
            scope = {**scope, "headers": [
                (k, v) for k, v in scope["headers"]
                if k.lower() not in (b"if-none-match", b"if-modified-since")
            ]}
        response = await super().get_response(path, scope)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "SAMEORIGIN"
        if is_code:
            response.headers["Cache-Control"] = "no-store"
            # No validators: nothing a browser could revalidate a stored copy against.
            for header in ("etag", "last-modified"):
                if header in response.headers:
                    del response.headers[header]
        else:
            response.headers["Cache-Control"] = "no-cache"
        return response


app = FastAPI(title="Rack Dashboard API")
app.add_middleware(AuthGate)
app.include_router(login.router, prefix="/api")

app.include_router(screens.router, prefix="/api")
app.include_router(stats.router, prefix="/api")
app.include_router(devices.router, prefix="/api")
app.include_router(gpio.router, prefix="/api")
app.include_router(backgrounds.router, prefix="/api")
app.include_router(metrics.router, prefix="/api")
app.include_router(settings.router, prefix="/api")
app.include_router(health.router, prefix="/api")
app.include_router(effective_display.router, prefix="/api")
app.include_router(system.router, prefix="/api")
app.include_router(sources_router.router, prefix="/api")
app.include_router(skins.router, prefix="/api")
app.include_router(globals_router.router, prefix="/api")

# Serve screen content and background images directly as static files -
# the player page below loads a screen by fetching /screens/<id>/index.html.
app.mount("/screens", RevalidatingStaticFiles(directory=str(SCREENS_DIR)), name="screens")
app.mount("/backgrounds", RevalidatingStaticFiles(directory=str(BACKGROUNDS_DIR)), name="backgrounds")
# Imported widget skins: /skins/<package>/files/... (images + fonts only).
app.mount("/skins", RevalidatingStaticFiles(directory=str(SKINS_DIR)), name="skins")

# The kiosk-facing page: Cog points at http://localhost:8000/player/
app.mount("/player", RevalidatingStaticFiles(directory=str(BASE_DIR / "player"), html=True), name="player")
# Renders layout screens (layout.json -> widgets); the player iframes it.
app.mount("/runtime", RevalidatingStaticFiles(directory=str(BASE_DIR / "runtime"), html=True), name="runtime")
# Admin UI (login required, see AuthGate): /admin/screens/, /admin/data/,
# /admin/widgets/, /admin/system/ - opened from a PC/phone browser.
app.mount("/admin", RevalidatingStaticFiles(directory=str(BASE_DIR / "admin"), html=True), name="admin")
# The screen API reference, linked from the editor's Code tab. Plain text:
# browsers download text/markdown instead of showing it.
@app.get("/docs/SCREEN-API.md", include_in_schema=False)
def screen_api_doc():
    from fastapi.responses import PlainTextResponse
    return PlainTextResponse((BASE_DIR / "docs" / "SCREEN-API.md").read_text(encoding="utf-8"),
                             headers={"Cache-Control": "no-store"})


# Login / first-run account setup - public.
app.mount("/login", RevalidatingStaticFiles(directory=str(BASE_DIR / "login"), html=True), name="login")


async def run_prune_loop() -> None:
    """Hourly trim of stats history so it can't grow unbounded on the SD card."""
    while True:
        try:
            await asyncio.to_thread(prune_history)
            await asyncio.to_thread(prune_metrics)
        except Exception:
            logging.getLogger("db").exception("history prune failed")
        await asyncio.sleep(3600)


@app.on_event("startup")
async def startup():
    init_db()
    auth.setup_code()  # logs the first-run setup code if no admin account exists yet
    sync_screens_from_disk()
    screens.ensure_default_screen()
    screens.adapt_unedited_layouts()  # panel may have been swapped since last boot
    try:
        profiles.ensure_boot_video()  # panel without EDID: write its mode to cmdline.txt + notify
    except Exception:
        logging.getLogger("profiles").exception("boot video check failed")
    asyncio.create_task(run_fan_loop())
    asyncio.create_task(stats.run_local_sampler())
    asyncio.create_task(run_prune_loop())
    asyncio.create_task(globals_store.run_loop())
    source_engine.load()
    asyncio.create_task(source_engine.scheduler())


@app.on_event("shutdown")
async def shutdown():
    # Latest data-source values are flushed once a minute; don't lose the last one.
    await asyncio.to_thread(source_engine.flush)


@app.get("/", include_in_schema=False)
def root():
    return RedirectResponse("/admin/screens/")

