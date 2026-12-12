"""
Rainmeter skin importer (docs/DESIGN-platform.md §12a).

Turns a `.rmskin` (or a zip of a skin folder) into a skin package for the
library: the images and fonts, plus package.json describing every skin
(one per .ini) - its measures, meters and the data points we suggest for
each measure. Nothing from the archive is ever executed: plugins (DLLs),
Lua scripts and every other file type are dropped, and the compatibility
report says what that means for each skin.

Division of work: this module parses (encodings, @Include, [Variables],
MeterStyle, paths, fonts); runtime/skin.js lays out and draws, because
Rainmeter positions (`X=10R`, formulas, auto sizes) depend on real image
and text sizes that only the browser knows.

Format reference: https://docs.rainmeter.net/manual/ (behaviour is
re-implemented from the documentation; no Rainmeter code is used).
"""
import hashlib
import io
import json
import re
import struct
import time
import zipfile
from pathlib import PurePosixPath

MAX_FILES = 4000
MAX_TOTAL_BYTES = 80 * 2**20     # uncompressed
MAX_FILE_BYTES = 20 * 2**20
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp"}
FONT_EXT = {".ttf", ".otf"}
TEXT_EXT = {".ini", ".inc", ".txt", ".nek"}  # read for parsing, never stored

# Measures the runtime computes itself.
RUNTIME_MEASURES = {"time", "calc", "string", "loop"}
METERS_SUPPORTED = {"string", "image", "bar", "bitmap", "rotator", "roundline", "line", "histogram", "shape", "button"}

# What an import can't carry over, said once per skin.
_ACTION_KEY = re.compile(r"(action|^leftmouse|^rightmouse|^middlemouse|^mouse|^x[12]mouse)", re.I)

BUILTIN_VARS = {
    "crlf": "\n",
    "screenareawidth": "1920", "screenareaheight": "1080",
    "workareawidth": "1920", "workareaheight": "1040",
    "screenareax": "0", "screenareay": "0", "workareax": "0", "workareay": "0",
    "vscreenareawidth": "1920", "vscreenareaheight": "1080",
    "pixelwidth": "1920",
}


class ImportError_(ValueError):
    """Something the user can fix (wrong file, too big, no skins inside)."""


# ------------------------------------------------------------------ zip

def _norm(path: str) -> str:
    return path.replace("\\", "/").lstrip("/")


def _safe(path: str) -> bool:
    parts = PurePosixPath(path).parts
    return bool(parts) and ".." not in parts and not any(p.startswith("/") for p in parts) and "\x00" not in path


def _open_zip(data: bytes) -> zipfile.ZipFile:
    try:
        # .rmskin = a zip with a small footer after it; zipfile finds the
        # central directory regardless.
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise ImportError_("not a .rmskin or .zip file")
    infos = [i for i in zf.infolist() if not i.is_dir()]
    if len(infos) > MAX_FILES:
        raise ImportError_(f"too many files ({len(infos)}, limit {MAX_FILES})")
    if sum(i.file_size for i in infos) > MAX_TOTAL_BYTES:
        raise ImportError_(f"unpacks to more than {MAX_TOTAL_BYTES // 2**20} MB")
    return zf


def _decode(raw: bytes) -> str:
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        return raw.decode("utf-16")
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", "replace")
    # UTF-16 without BOM: every other byte zero in ASCII text.
    if len(raw) > 4 and raw[1:20:2].count(0) > 7:
        return raw.decode("utf-16-le", "replace")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("cp1252", "replace")


# ------------------------------------------------------------------ ini

class Ini:
    """Rainmeter-flavoured ini: case-insensitive, later keys win, @Include."""

    def __init__(self):
        self.sections: dict[str, dict] = {}   # lower name -> {"_name": Name, key: value}
        self.order: list[str] = []            # lower names in reading order

    def section(self, name: str) -> dict:
        low = name.lower()
        if low not in self.sections:
            self.sections[low] = {"_name": name}
            self.order.append(low)
        return self.sections[low]

    def get(self, sec: str, key: str, default=None):
        return self.sections.get(sec.lower(), {}).get(key.lower(), default)


def _parse_ini(text: str, ini: Ini, include, depth: int = 0, current: str | None = None) -> None:
    # Within one file the FIRST value of a repeated key wins, as in
    # Rainmeter (Windows ini rules) - skins often comment out a section
    # header (";[MeterCore3Text]") and leave its keys behind, which then
    # repeat the previous section's keys. An @Include'd file still overrides.
    seen: set[tuple[str, str]] = set()
    sec = None
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith(";"):
            continue
        if line.startswith("[") and line.endswith("]"):
            sec = ini.section(line[1:-1].strip())
            continue
        if "=" not in line or sec is None:
            continue
        key, value = line.split("=", 1)
        key = key.strip().lower()
        value = value.strip()
        if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
            value = value[1:-1]
        if key.startswith("@include"):
            if depth < 8:
                included = include(value)
                if included is not None:
                    _parse_ini(included, ini, include, depth + 1)
            continue
        where = (sec["_name"].lower(), key)
        if where in seen:
            continue
        seen.add(where)
        sec[key] = value


# Variable names may contain dots and dashes (#color.Text#, #h-Other#).
_VAR = re.compile(r"#([\w@.\-]+)#")


def _substitute(value: str, variables: dict) -> str:
    if "#" not in value:
        return value
    escaped = {}

    def keep(m):  # #*Name*# -> literal #Name#
        token = f"\x01{len(escaped)}\x01"
        escaped[token] = "#" + m.group(1) + "#"
        return token

    value = re.sub(r"#\*([\w@.\-]+)\*#", keep, value)
    for _ in range(10):
        new = _VAR.sub(lambda m: variables.get(m.group(1).lower(), m.group(0)), value)
        if new == value:
            break
        value = new
    for token, literal in escaped.items():
        value = value.replace(token, literal)
    return value


# ------------------------------------------------------------------ fonts

def font_families(data: bytes) -> list[dict]:
    """Family names from a TTF/OTF 'name' table: what Rainmeter's FontFace refers to."""
    try:
        if data[:4] not in (b"\x00\x01\x00\x00", b"OTTO", b"true"):
            return []
        num = struct.unpack(">H", data[4:6])[0]
        name_off = None
        for i in range(num):
            tag, _, off, _ = struct.unpack(">4sIII", data[12 + 16 * i: 28 + 16 * i])
            if tag == b"name":
                name_off = off
        if name_off is None:
            return []
        _, count, str_off = struct.unpack(">HHH", data[name_off:name_off + 6])
        names: dict[int, str] = {}
        for i in range(count):
            pid, eid, lang, nid, length, off = struct.unpack(">HHHHHH", data[name_off + 6 + 12 * i: name_off + 18 + 12 * i])
            if nid not in (1, 2, 4, 16, 17):
                continue
            raw = data[name_off + str_off + off: name_off + str_off + off + length]
            if pid == 3:
                text = raw.decode("utf-16-be", "replace")
                if lang == 0x409 or nid not in names:
                    names[nid] = text
            elif pid == 1 and nid not in names:
                names[nid] = raw.decode("mac_roman", "replace")
        sub = (names.get(2) or "").lower()
        out = {"family": names.get(1), "full": names.get(4), "typographic": names.get(16),
               "weight": 700 if "bold" in sub else 400, "italic": "italic" in sub or "oblique" in sub}
        return [out] if out["family"] else []
    except (struct.error, IndexError):
        return []


# ------------------------------------------------------------------ measures -> data points

def _suggest(measure: str, opts: dict) -> dict:
    """Which of our data points feed a Rainmeter measure."""
    t = (opts.get("measure") or "").lower()
    inv = opts.get("invertmeasure") == "1"
    total = opts.get("total") == "1"
    if t == "cpu":
        n = opts.get("processor", "0")
        series = "local.cpu" if n in ("", "0") or not n.isdigit() else f"local.cpu{int(n) - 1}"
        return {"series": [series], "max": 100, "unit": "%"}
    if t in ("physicalmemory", "memory"):
        if total:
            return {"series": ["local.mem_total"], "unit": "B"}
        return {"series": ["local.mem_free" if inv else "local.mem_used"], "max_series": "local.mem_total", "unit": "B",
                "note": "commit charge shown as RAM in use" if t == "memory" else None}
    if t == "swapmemory":
        return {"series": ["local.swap"], "max": 100, "unit": "%", "note": "swap is shown as % (no byte values)"}
    if t == "freediskspace":
        if total:
            return {"series": ["local.disk_total"], "unit": "B"}
        if opts.get("type") == "1" or opts.get("label") == "1":
            return {"series": [], "note": "drive type/label isn't available"}
        return {"series": ["local.disk_used" if inv else "local.disk_free"], "max_series": "local.disk_total", "unit": "B",
                "note": "the hub's root disk (" + (opts.get("drive") or "C:") + " on Windows)"}
    if t in ("netin", "netout", "nettotal"):
        series = {"netin": ["local.net_down"], "netout": ["local.net_up"], "nettotal": ["local.net_down", "local.net_up"]}[t]
        # Rainmeter counts bytes/s, our series are bits/s.
        return {"series": series, "scale": 0.125, "unit": "B/s"}
    if t == "uptime":
        return {"series": ["local.uptime"], "unit": "s"}
    if t == "plugin":
        plugin = re.sub(r"^.*[\\/]", "", (opts.get("plugin") or "").lower()).replace(".dll", "")
        found = _plugin(plugin, opts)
        if found:
            return found
        return {"series": [], "unsupported": f"plugin {opts.get('plugin') or '?'}"}
    return {"series": [], "unsupported": f"measure type {opts.get('measure') or '?'}"}


def _core(text: str | None) -> str:
    """'_Total' / '' / '0' -> local.cpu, 'N' -> local.cpu<N> (0-based)."""
    t = (text or "").strip().lower()
    return f"local.cpu{int(t)}" if t.isdigit() else "local.cpu"


def _plugin(plugin: str, opts: dict) -> dict | None:
    """Plugins whose data we have under another name."""
    low = {k: (v or "").lower() for k, v in opts.items()}
    if plugin == "usagemonitor":
        alias = low.get("alias", "")
        cat = low.get("category", "")
        if alias == "cpu" or "processor" in cat:
            return {"series": [_core(opts.get("index") if "processor" in cat else None)], "max": 100, "unit": "%"}
        if alias in ("ram", "memory"):
            return {"series": ["local.mem_used"], "max_series": "local.mem_total", "unit": "B"}
        if alias in ("netin", "netdown", "network_in"):
            return {"series": ["local.net_down"], "scale": 0.125, "unit": "B/s"}
        if alias in ("netout", "netup", "network_out"):
            return {"series": ["local.net_up"], "scale": 0.125, "unit": "B/s"}
        return None
    if plugin == "perfmon":
        if "processor" in low.get("perfmonobject", "") and "processor time" in low.get("perfmoncounter", ""):
            return {"series": [_core(opts.get("perfmoninstance"))], "max": 100, "unit": "%"}
        return None
    if plugin == "coretemp":
        kind = low.get("coretemptype", "temperature")
        if kind in ("temperature", "maxtemperature", "tjmax"):
            return {"series": ["local.temp"], "max": 100, "unit": "°C"}
        if kind == "load":
            return {"series": [_core(opts.get("coretempindex"))], "max": 100, "unit": "%"}
        return None
    if plugin == "sysinfo":
        kind = low.get("sysinfotype", "")
        series = {"computer_name": "local.hostname", "host_name": "local.hostname", "user_name": "local.user",
                  "os_version": "local.os", "ip_address": "local.ip", "domain_name": None}.get(kind)
        return {"series": [series], "unit": "text"} if series else None
    return None


# ------------------------------------------------------------------ import

SETTINGS_PANEL = re.compile(r"(^|/)(config|configs|configurator|settings?|setup|options|info|about)(/|$)|(^|/)(set_|settings)[^/]*\.ini$", re.I)


def _slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return s[:40] or "skin"


def import_package(data: bytes, filename: str) -> tuple[dict, dict[str, bytes]]:
    """
    Returns (package, files): package.json content and {relative path: bytes}
    of the assets to store. Raises ImportError_ with a user-facing message.
    """
    zf = _open_zip(data)
    names = {}
    for info in zf.infolist():
        if info.is_dir():
            continue
        path = _norm(info.filename)
        if not _safe(path):
            continue
        names[path.lower()] = (path, info)

    # Where the skins live: .rmskin = Skins/<Root>/..., a plain zip = <Root>/... or flat.
    inis = [p for low, (p, _) in names.items()
            if low.endswith(".ini") and not low.endswith("rmskin.ini") and "/@resources/" not in "/" + low
            and not low.startswith("layouts/")]
    if not inis:
        raise ImportError_("no Rainmeter skins (.ini files) inside")
    base = ""
    if all(p.lower().startswith("skins/") for p in inis):
        base = "skins/"
    rels = [p[len(base):] for p in inis]
    roots = {r.split("/")[0] for r in rels if "/" in r}
    root = roots.pop() + "/" if len(roots) == 1 and all("/" in r for r in rels) else ""
    prefix = base + root.lower()       # lowercase archive prefix of the package root
    root_name = root.rstrip("/") or PurePosixPath(filename).stem

    def lookup(rel: str):
        """Package-relative path -> (archive path, info), case-insensitive like Windows."""
        return names.get((prefix + _norm(rel)).lower())

    def read_text(rel: str) -> str | None:
        hit = lookup(rel)
        if not hit or hit[1].file_size > MAX_FILE_BYTES:
            return None
        return _decode(zf.read(hit[1]))

    # Package metadata (RMSKIN.ini of a .rmskin)
    meta = {}
    rm = names.get("rmskin.ini")
    if rm:
        ini = Ini()
        _parse_ini(_decode(zf.read(rm[1])), ini, lambda _: None)
        meta = {k: v for k, v in ini.sections.get("rmskin", {}).items() if k != "_name"}

    # Assets: every image/font below the package root.
    files: dict[str, bytes] = {}
    skipped: dict[str, int] = {}
    for low, (path, info) in names.items():
        if not low.startswith(prefix):
            ext = PurePosixPath(low).suffix
            if ext in (".dll", ".exe"):
                skipped["plugins (.dll) - never run"] = skipped.get("plugins (.dll) - never run", 0) + 1
            continue
        rel = path[len(prefix):]
        ext = PurePosixPath(low).suffix
        if ext in IMAGE_EXT | FONT_EXT and info.file_size <= MAX_FILE_BYTES:
            files[rel] = zf.read(info)
        elif ext == ".lua":
            skipped["Lua scripts - never run"] = skipped.get("Lua scripts - never run", 0) + 1
        elif ext == ".svg":
            skipped["SVG images - refused"] = skipped.get("SVG images - refused", 0) + 1
        elif ext in (".dll", ".exe", ".bat", ".cmd", ".ps1", ".vbs", ".js"):
            skipped["programs/scripts - never run"] = skipped.get("programs/scripts - never run", 0) + 1
    rel_lower = {r.lower(): r for r in files}

    fonts = []
    for rel, blob in files.items():
        if PurePosixPath(rel.lower()).suffix in FONT_EXT:
            for fam in font_families(blob):
                fonts.append({"file": rel, **fam})

    def asset(path: str, cur_dir: str) -> str | None:
        """A path as written in a skin -> package-relative asset path (or None)."""
        if not path:
            return None
        p = _norm(path)
        if p.startswith("\x00skins/"):            # #SKINSPATH#Root/...
            p = p[len("\x00skins/"):]
            if p.lower().startswith(root.lower()):
                p = p[len(root):]
        elif re.match(r"^[a-z]:/", p, re.I):      # absolute Windows path - nothing to find
            return None
        elif not p.startswith("@resources/") and not p.lower().startswith("@resources/"):
            p = str(PurePosixPath(cur_dir) / p) if cur_dir else p
        parts = []
        for part in PurePosixPath(p).parts:       # collapse a/../b
            if part == "..":
                if parts:
                    parts.pop()
            elif part != ".":
                parts.append(part)
        p = "/".join(parts)
        for cand in (p, p + ".png"):
            if cand.lower() in rel_lower:
                return rel_lower[cand.lower()]
        return None

    skins = []
    for ini_path in sorted(inis, key=str.lower):
        # A single-widget package keeps its .ini right in the root folder
        # (Skins/CoreLoads/CoreLoads.ini); a theme has one folder per skin.
        # Settings-only .ini files are dropped below (no meters).
        rel = ini_path[len(base) + len(root):]
        try:
            skins.append(_import_skin(rel, read_text, asset, root_name, fonts))
        except Exception as exc:  # one broken skin shouldn't sink the suite
            skins.append({"id": rel, "name": rel, "error": f"couldn't read: {exc}", "meters": [], "measures": {}, "inputs": [], "report": []})
    skins = [s for s in skins if s.get("meters") or s.get("error")]
    if not skins:
        raise ImportError_("found .ini files but no skins with meters in them")

    layouts = _layouts(names, zf, skins, root_name)

    name = meta.get("name") or root_name
    digest = hashlib.sha1(data).hexdigest()[:8]
    package = {
        "id": f"{_slug(name)}-{digest}",
        "name": name,
        "author": meta.get("author") or next((s.get("author") for s in skins if s.get("author")), None),
        "version": meta.get("version"),
        "license": next((s.get("license") for s in skins if s.get("license")), None),
        "source": {"format": "rainmeter", "file": filename, "imported_at": time.time(), "root": root_name},
        "fonts": fonts,
        "images": sorted(r for r in files if PurePosixPath(r.lower()).suffix in IMAGE_EXT),
        "skipped": [f"{n} × {what}" for what, n in sorted(skipped.items())],
        "skins": skins,
        "layouts": layouts,
    }
    return package, files


def _layouts(names: dict, zf, skins: list, root_name: str) -> list[dict]:
    """
    A theme's saved arrangements (Layouts/<name>/Rainmeter.ini): which
    skin of each folder is on (Active=N = the Nth .ini of the folder, by
    name) and where (WindowX/WindowY, desktop pixels).
    """
    by_dir: dict[str, list[str]] = {}
    for s in skins:
        if not s.get("error"):
            d = str(PurePosixPath(s["id"]).parent)
            by_dir.setdefault("" if d == "." else d.lower(), []).append(s["id"])
    for ids in by_dir.values():
        ids.sort(key=lambda i: PurePosixPath(i).name.lower())
    out = []
    for low, (path, info) in sorted(names.items()):
        m = re.match(r"^layouts/([^/]+)/rainmeter\.ini$", low)
        if not m:
            continue
        ini = Ini()
        _parse_ini(_decode(zf.read(info)), ini, lambda _: None)
        items = []
        for sec in ini.order:
            opts = ini.sections[sec]
            config = opts["_name"].replace("\\", "/")
            if not config.lower().startswith(root_name.lower()):
                continue
            folder = config[len(root_name):].strip("/").lower()
            active = opts.get("active", "0")
            if not active.isdigit() or int(active) < 1 or folder not in by_dir:
                continue
            ids = by_dir[folder]
            skin_id = ids[min(int(active), len(ids)) - 1]
            try:
                x, y = int(float(opts.get("windowx", "0"))), int(float(opts.get("windowy", "0")))
            except ValueError:
                x = y = 0  # relative/percent positions - put it at the origin
            items.append({"skin": skin_id, "x": x, "y": y})
        if items:
            out.append({"name": path.split("/")[1], "items": items})
    return out


def _import_skin(rel: str, read_text, asset, root_name: str, fonts: list) -> dict:
    cur_dir = str(PurePosixPath(rel).parent)
    cur_dir = "" if cur_dir == "." else cur_dir
    ini = Ini()

    def include(path: str):
        p = _norm(path)
        # Includes are resolved with the variables known so far.
        p = _substitute(p, _vars_of(ini, cur_dir, rel, root_name))
        target = asset_text_path(p, cur_dir)
        return read_text(target) if target else None

    text = read_text(rel)
    if text is None:
        raise ValueError("file missing or too large")
    _parse_ini(text, ini, include)
    variables = _vars_of(ini, cur_dir, rel, root_name)

    report: list[str] = []
    ignored_actions = 0
    measures: dict[str, dict] = {}
    meters: list[dict] = []

    def resolved(section: dict, count: bool = True) -> dict:
        nonlocal ignored_actions
        out = {}
        for k, v in section.items():
            if k == "_name":
                continue
            if _ACTION_KEY.search(k):
                ignored_actions += 1 if count else 0
                continue
            out[k] = _substitute(v, variables)
        return out

    rain = resolved(ini.sections.get("rainmeter", {}), count=False)
    metadata = resolved(ini.sections.get("metadata", {}), count=False)
    styles = {low: resolved(sec, count=False) for low, sec in ini.sections.items()}

    for low in ini.order:
        sec = ini.sections[low]
        name = sec["_name"]
        if "measure" in sec:
            opts = resolved(sec)
            if opts.get("disabled") == "1":
                continue
            measures[name] = opts
        elif "meter" in sec:
            opts = {}
            # Style names may hold variables (MeterStyle=StyleText#Color#1).
            styles_used = _substitute(sec.get("meterstyle", ""), variables)
            for style in [s.strip().lower() for s in styles_used.split("|") if s.strip()]:
                if style in styles:
                    opts.update({k: v for k, v in styles[style].items() if k != "meter"})
            opts.update(resolved(sec))
            opts["_name"] = name
            kind = opts.get("meter", "").lower()
            if kind not in METERS_SUPPORTED:
                report.append(f"meter {name}: type {opts.get('meter')} isn't supported - skipped")
                continue
            # Image references -> package asset paths.
            for key in ("imagename", "barimage", "bitmapimage", "primaryimage", "secondaryimage", "bothimage", "buttonimage"):
                if key in opts:
                    img = opts[key]
                    if opts.get("imagepath") and key == "imagename":
                        img = opts["imagepath"].rstrip("/\\") + "/" + img
                    found = asset(img, cur_dir)
                    if found:
                        opts[key] = found
                    elif "[" in img or "%" in img:
                        # Picked by a value at run time (ImageName=#@#digits\%1.png,
                        # [MeasureIcon].png): keep the path as a pattern; the runtime
                        # fills it in and looks it up in the package's images.
                        opts[key + "_pattern"] = asset_text_path(img, cur_dir) or img
                        opts.pop(key)
                    else:
                        report.append(f"meter {name}: image {img} not in the package")
                        opts.pop(key)
            if kind == "shape":
                shapes = [v.split(" ", 1)[0].lower() for k, v in opts.items() if re.fullmatch(r"shape\d*", k)]
                odd = sorted({s for s in shapes if s not in ("rectangle", "ellipse", "line", "arc")})
                if odd:
                    report.append(f"meter {name}: shape types {', '.join(odd)} aren't supported yet")
            meters.append(opts)

    bg = rain.get("background")
    if bg:
        rain["background"] = asset(bg, cur_dir)

    inputs = []
    missing: dict[str, int] = {}
    palette = 0
    for mname, opts in measures.items():
        kind = (opts.get("measure") or "").lower()
        if kind in RUNTIME_MEASURES:
            continue
        if kind == "plugin" and "chameleon" in (opts.get("plugin") or "").lower():
            palette += 1  # colours from the Windows wallpaper -> fixed palette in skin.js
            continue
        sug = _suggest(mname, opts)
        if sug.get("unsupported"):
            what = re.sub(r"^plugin (?:.*[\\/])?(.+?)(?:plugin)?(?:\.dll)?$", r"\1 plugin", sug["unsupported"], flags=re.I)
            what = re.sub(r"^measure type ", "", what)
            missing[what] = missing.get(what, 0) + 1
        inputs.append({"measure": mname, "type": opts.get("measure"), **{k: v for k, v in sug.items() if v is not None}})
    if palette:
        report.append("colours that follow the Windows wallpaper (Chameleon) use a fixed dark palette")
    if missing:
        # One line per skin: suites have dozens of plugin measures.
        report.insert(0, "no data for: " + ", ".join(f"{k} ×{n}" if n > 1 else k for k, n in sorted(missing.items(), key=lambda kv: -kv[1]))
                      + " - empty unless you pick a data point in the widget")

    if ignored_actions:
        report.append(f"{ignored_actions} mouse/update actions ignored (clicks open Windows programs or change other skins)")
    fams = {(f.get("family") or "").lower() for f in fonts} | {(f.get("typographic") or "").lower() for f in fonts}
    missing = sorted({m.get("fontface") for m in meters if m.get("fontface") and m["fontface"].lower() not in fams})
    if missing:
        report.append("fonts not in the package, shown with DejaVu Sans: " + ", ".join(missing))

    # Variables still unresolved here are set at run time by the skin's
    # Lua scripts / !SetVariable actions - which never run here.
    scripted = set()
    for meter in meters:
        for v in meter.values():
            if isinstance(v, str):
                scripted.update(_VAR.findall(v))
    scripted = sorted(scripted)
    if scripted:
        report.append("values normally set by the skin's scripts are left empty: " + ", ".join(scripted[:8]))

    return {
        "id": rel,
        "settings": bool(SETTINGS_PANEL.search(rel)),
        "name": metadata.get("name") or PurePosixPath(rel).stem,
        "config": (root_name + "/" + cur_dir).rstrip("/"),
        "author": metadata.get("author"),
        "license": metadata.get("license"),
        "information": metadata.get("information"),
        "rainmeter": rain,
        "measures": measures,
        "meters": meters,
        "inputs": inputs,
        "report": report,
    }


def asset_text_path(path: str, cur_dir: str) -> str | None:
    p = _norm(path)
    if p.startswith("\x00skins/"):
        return None
    if re.match(r"^[a-z]:/", p, re.I):
        return None
    if not p.lower().startswith("@resources/"):
        p = str(PurePosixPath(cur_dir) / p) if cur_dir else p
    parts = []
    for part in PurePosixPath(p).parts:
        if part == "..":
            if parts:
                parts.pop()
        elif part != ".":
            parts.append(part)
    return "/".join(parts)


def _vars_of(ini: Ini, cur_dir: str, rel: str, root_name: str) -> dict:
    v = dict(BUILTIN_VARS)
    v.update({
        "@": "@Resources/",
        "currentpath": (cur_dir + "/") if cur_dir else "",
        "rootconfigpath": "",
        "skinspath": "\x00skins/",
        "currentconfig": (root_name + "\\" + cur_dir.replace("/", "\\")).rstrip("\\"),
        "rootconfig": root_name,
        "currentfile": PurePosixPath(rel).name,
        "programpath": "", "settingspath": "", "addonspath": "", "pluginspath": "",
    })
    for k, val in ini.sections.get("variables", {}).items():
        if k != "_name":
            v[k] = val
    return v


def package_json(package: dict) -> str:
    return json.dumps(package, ensure_ascii=False, indent=1)
