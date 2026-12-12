"""
Add-on loader. An add-on is a folder here with:

    manifest.json   id, name, version, api, kind ("poll" | "push"),
                    description, config_schema, intervals, cost_hint,
                    external (does it contact a third party?), requires,
                    category (catalog group: internet | network | generic)
    addon.py        plain functions, run in a worker thread by sources.py:
                        validate(config) -> list[str]           (optional)
                        poll(ctx) -> None                        (kind "poll")
                        on_push(ctx, payload: dict) -> None      (kind "push")

`ctx` is a sources.SourceContext: ctx.config, ctx.emit(name, value, unit=,
label=), ctx.http(url, method=, headers=, body=, verify_tls=, auth=),
ctx.http_get_json(...), ctx.http_get_text(...), ctx.log.

Bundled presets: http_json, webhook (generic); weather, news, traffic
(internet services); glances, home_assistant, unifi, uptime_kuma (devices on your LAN).

Add-ons written for a different `api` version are refused at load time
with a clear log line instead of failing later. See
docs/DESIGN-platform.md §5 for the model and §0 for the rules (external
services must be opt-in and say what they send).
"""
import importlib.util
import json
import logging
import re
from pathlib import Path

ADDON_API = 1
ADDONS_DIR = Path(__file__).resolve().parent
log = logging.getLogger("addons")

_REQUIRED = ("id", "name", "version", "api", "kind", "description", "config_schema")
_ID_RE = re.compile(r"^[a-z][a-z0-9_]{1,31}$")


class Addon:
    def __init__(self, manifest: dict, module):
        self.manifest = manifest
        self.module = module
        self.id = manifest["id"]
        self.kind = manifest["kind"]
        self.min_interval = int(manifest.get("min_interval_s", 10))
        self.default_interval = int(manifest.get("default_interval_s", 60))
        self.cost_hint_ms = float(manifest.get("cost_hint", {}).get("cpu_ms_per_run", 20))

    def public(self) -> dict:
        """What the admin UI's add-on catalog shows."""
        m = self.manifest
        return {k: m.get(k) for k in ("id", "name", "version", "kind", "description", "config_schema",
                                      "min_interval_s", "default_interval_s", "external", "requires", "help",
                                      "category")}


def load_all() -> dict[str, Addon]:
    found: dict[str, Addon] = {}
    for folder in sorted(p for p in ADDONS_DIR.iterdir() if p.is_dir() and not p.name.startswith(("_", "."))):
        try:
            manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
            missing = [k for k in _REQUIRED if k not in manifest]
            if missing:
                raise ValueError(f"manifest missing {missing}")
            if manifest["api"] != ADDON_API:
                raise ValueError(f"written for add-on API {manifest['api']}, this hub supports {ADDON_API}")
            if not _ID_RE.match(manifest["id"]) or manifest["id"] != folder.name:
                raise ValueError("id must match the folder name ([a-z][a-z0-9_]*)")
            if manifest["kind"] not in ("poll", "push"):
                raise ValueError("kind must be 'poll' or 'push'")
            spec = importlib.util.spec_from_file_location(f"addons.{folder.name}.addon", folder / "addon.py")
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            needed = "poll" if manifest["kind"] == "poll" else "on_push"
            if not callable(getattr(module, needed, None)):
                raise ValueError(f"addon.py must define {needed}(...)")
            found[manifest["id"]] = Addon(manifest, module)
            log.info("add-on loaded: %s %s", manifest["id"], manifest["version"])
        except Exception as exc:
            log.error("add-on %s NOT loaded: %s", folder.name, exc)
    return found
