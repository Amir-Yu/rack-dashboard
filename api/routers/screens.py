"""
Screen content (html/css/js/assets) lives on disk as one folder per
screen under SCREENS_DIR - this is what makes "import a screen" simple:
a zip of a folder IS the format, no custom packaging.

Two kinds of screen, told apart by what's in the folder:
- "layout": has layout.json - a grid of widgets rendered by /runtime/,
  edited in the /admin/ editor (or by hand - it's plain JSON).
- "html":   has index.html - freeform, rendered as-is. Anything
  renderable in the kiosk browser.

This file manages metadata (name/enabled/order/background), the
import/export/delete lifecycle, and reading/writing layout.json. It
never interprets html screens.
"""
import json
import logging
import os
import re
import shutil
import time
import uuid
import zipfile
from pathlib import Path

from fastapi import APIRouter, HTTPException, UploadFile, File
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from config import DEFAULT_PRESET, PRESETS_DIR, SCREENS_DIR, SKINS_DIR
from db import get_conn, get_setting, now, set_setting
from routers.effective_display import effective_display

log = logging.getLogger("screens")

router = APIRouter(prefix="/screens", tags=["screens"])

_SLUG_RE = re.compile(r"[^a-z0-9-]+")


def _slugify(name: str) -> str:
    base = _SLUG_RE.sub("-", name.lower()).strip("-") or "screen"
    return f"{base}-{uuid.uuid4().hex[:6]}"


class ScreenOut(BaseModel):
    id: str
    name: str
    kind: str  # "layout" | "html"
    enabled: bool
    sort_order: int
    background: str | None
    duration_seconds: int | None  # None = use the global rotate_seconds
    created_at: float
    updated_at: float


class CreateScreen(BaseModel):
    name: str
    # Omitted -> a blank html screen (the original behaviour). Set -> a
    # layout screen seeded from runtime/presets/<preset>.json.
    preset: str | None = None


class Grid(BaseModel):
    model_config = ConfigDict(extra="allow")
    cols: int = Field(ge=1, le=24)
    rows: int = Field(ge=1, le=12)
    gap: int = Field(default=8, ge=0, le=32)


class Widget(BaseModel):
    # Widget-specific options (metric, range, label, ...) ride along as
    # extra keys - the runtime owns their meaning, the API only checks
    # that the widget fits on the grid.
    model_config = ConfigDict(extra="allow")
    type: str = Field(min_length=1)
    x: int = Field(ge=0)
    y: int = Field(ge=0)
    w: int = Field(ge=1)
    h: int = Field(ge=1)


class Size(BaseModel):
    width: int = Field(ge=100, le=8192)
    height: int = Field(ge=100, le=8192)


class Layout(BaseModel):
    model_config = ConfigDict(extra="allow")
    grid: Grid
    widgets: list[Widget]
    # The display size (after rotation) this layout was designed for.
    # Widgets are grid-relative so any size renders, but a layout made
    # for a wide bar looks wrong on a tall panel - the editor and
    # /api/health flag the mismatch. Missing = made before this existed.
    size: Size | None = None

    @model_validator(mode="after")
    def _fits(self):
        for i, wd in enumerate(self.widgets):
            if wd.x + wd.w > self.grid.cols or wd.y + wd.h > self.grid.rows:
                raise ValueError(f"widget {i} ({wd.type}) extends past the {self.grid.cols}x{self.grid.rows} grid")
        return self


class UpdateScreen(BaseModel):
    name: str | None = None
    enabled: bool | None = None
    sort_order: int | None = None
    background: str | None = None
    # Seconds this screen stays up before the player moves on; send null
    # to go back to the global default.
    duration_seconds: int | None = Field(default=None, ge=3, le=86400)


class ReorderRequest(BaseModel):
    ids: list[str]  # full desired order


_BLANK_INDEX = """<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; width: 100vw; height: 100vh;
         display: flex; align-items: center; justify-content: center;
         background: #111; color: #eee; font-family: sans-serif; }
</style>
</head>
<body>
  <div>New screen - edit index.html</div>
</body>
</html>
"""


def _kind(screen_id: str) -> str:
    return "layout" if (SCREENS_DIR / screen_id / "layout.json").is_file() else "html"


def _row_to_out(row) -> ScreenOut:
    return ScreenOut(
        id=row["id"],
        name=row["name"],
        kind=_kind(row["id"]),
        enabled=bool(row["enabled"]),
        sort_order=row["sort_order"],
        background=row["background"],
        duration_seconds=row["duration_seconds"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


@router.get("", response_model=list[ScreenOut])
def list_screens() -> list[ScreenOut]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM screens ORDER BY sort_order").fetchall()
    return [_row_to_out(r) for r in rows]


@router.get("/active", response_model=list[ScreenOut])
def active_screens() -> list[ScreenOut]:
    """What the kiosk player actually rotates through."""
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM screens WHERE enabled = 1 ORDER BY sort_order"
        ).fetchall()
    return [_row_to_out(r) for r in rows]


def _insert_screen(screen_id: str, name: str) -> ScreenOut:
    """Registers a screen folder that already exists on disk, at the end of the rotation."""
    ts = now()
    with get_conn() as conn:
        max_order = conn.execute("SELECT COALESCE(MAX(sort_order), -1) AS m FROM screens").fetchone()["m"]
        conn.execute(
            """INSERT INTO screens (id, name, enabled, sort_order, background, created_at, updated_at)
               VALUES (?, ?, 1, ?, NULL, ?, ?)""",
            (screen_id, name, max_order + 1, ts, ts),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM screens WHERE id = ?", (screen_id,)).fetchone()
    return _row_to_out(row)


def _load_preset(preset: str) -> dict:
    path = PRESETS_DIR / f"{preset}.json"
    # Preset names come from the client; only accept plain names that
    # resolve inside PRESETS_DIR.
    if not re.fullmatch(r"[a-z0-9-]+", preset) or not path.is_file():
        raise HTTPException(status_code=404, detail=f"unknown preset {preset!r}")
    return json.loads(path.read_text(encoding="utf-8"))


def _write_layout(folder: Path, layout: dict) -> None:
    # Write-then-rename so the kiosk never reads a half-written file.
    tmp = folder / "layout.json.tmp"
    tmp.write_text(json.dumps(layout, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, folder / "layout.json")


def _sized_for_display(layout: dict) -> dict:
    """Stamps a preset's layout with the current display size - a new screen is made for this display."""
    d = effective_display()
    return {**layout, "size": {"width": d["width"], "height": d["height"]}}


@router.get("/presets")
def list_presets() -> list[dict]:
    out = []
    for path in sorted(PRESETS_DIR.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        out.append({"id": path.stem, "title": data.get("title", path.stem),
                    "description": data.get("description", ""),
                    "orientation": data.get("orientation", "landscape"),
                    "layout": data["layout"]})
    return out


@router.post("", response_model=ScreenOut)
def create_screen(body: CreateScreen) -> ScreenOut:
    layout = _sized_for_display(_load_preset(body.preset)["layout"]) if body.preset else None
    screen_id = _slugify(body.name)
    folder = SCREENS_DIR / screen_id
    folder.mkdir(parents=True, exist_ok=False)
    if layout is not None:
        _write_layout(folder, layout)
    else:
        (folder / "index.html").write_text(_BLANK_INDEX)
    return _insert_screen(screen_id, body.name)


def ensure_default_screen() -> None:
    """
    First boot only: creates "Main Stats" as a copy of the default preset.
    From then on that screen belongs to the user - it's never reset or
    recreated (a settings flag remembers it was done, so deleting it
    sticks), and its layout.json lives under screens/ as user data, not
    as a repo file an update could overwrite.
    """
    if get_setting("default_screen_created"):
        return
    # On a tall display start from the tall variant of the preset.
    preset = DEFAULT_PRESET
    if effective_display()["orientation"] == "portrait" and (PRESETS_DIR / f"{DEFAULT_PRESET}-tall.json").is_file():
        preset = f"{DEFAULT_PRESET}-tall"
    try:
        layout = _sized_for_display(_load_preset(preset)["layout"])
    except HTTPException:
        log.warning("default preset %r missing - not creating Main Stats", preset)
        return
    screen_id = _slugify("main-stats")
    folder = SCREENS_DIR / screen_id
    folder.mkdir(parents=True, exist_ok=False)
    _write_layout(folder, layout)
    _insert_screen(screen_id, "Main Stats")
    set_setting("default_screen_created", "1")


def _twin_preset(preset_id: str, orientation: str) -> str | None:
    """main-stats <-> main-stats-tall: the same preset for the other shape, if one exists."""
    twin = f"{preset_id}-tall" if orientation == "portrait" else preset_id.removesuffix("-tall")
    return twin if twin != preset_id and (PRESETS_DIR / f"{twin}.json").is_file() else None


def adapt_unedited_layouts() -> list[str]:
    """
    Keeps untouched preset copies matching the display's shape.

    A layout screen whose layout is still exactly a preset (ignoring
    `size`) was never edited, so swapping it for that preset's wide/tall
    twin loses nothing - and leaving it means e.g. a wide 12x4 grid
    squeezed onto a 480px-wide tall panel. Anything edited, even one
    widget moved, is never touched. Runs at startup and when display
    settings change. Returns the ids of screens it changed.
    """
    display = effective_display()
    presets = {p.stem: json.loads(p.read_text(encoding="utf-8")) for p in PRESETS_DIR.glob("*.json")}
    changed = []
    for folder in sorted(SCREENS_DIR.iterdir()) if SCREENS_DIR.is_dir() else []:
        path = folder / "layout.json"
        if not path.is_file():
            continue
        try:
            layout = json.loads(path.read_text(encoding="utf-8"))
        except ValueError:
            continue
        body = {k: v for k, v in layout.items() if k != "size"}
        match = next((pid for pid, p in presets.items() if p["layout"] == body), None)
        if match is None or presets[match].get("orientation", "landscape") == display["orientation"]:
            continue
        twin = _twin_preset(match, display["orientation"])
        if twin is None:
            continue
        _write_layout(folder, _sized_for_display(presets[twin]["layout"]))
        with get_conn() as conn:
            conn.execute("UPDATE screens SET updated_at = ? WHERE id = ?", (time.time(), folder.name))
            conn.commit()
        log.info("screen %s: unedited %s swapped for %s to fit a %s display", folder.name, match, twin, display["orientation"])
        changed.append(folder.name)
    return changed


@router.get("/{screen_id}/layout")
def get_layout(screen_id: str) -> dict:
    path = SCREENS_DIR / screen_id / "layout.json"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="not a layout screen")
    return json.loads(path.read_text(encoding="utf-8"))


@router.put("/{screen_id}/layout")
def put_layout(screen_id: str, layout: Layout) -> dict:
    folder = SCREENS_DIR / screen_id
    with get_conn() as conn:
        row = conn.execute("SELECT id FROM screens WHERE id = ?", (screen_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="unknown screen")
    # Refuse to silently turn an html screen into a layout screen - its
    # index.html would stop being shown.
    if _kind(screen_id) != "layout":
        raise HTTPException(status_code=409, detail="this is an html screen, not a layout screen")
    data = layout.model_dump(exclude_none=True)
    _write_layout(folder, data)
    with get_conn() as conn:
        conn.execute("UPDATE screens SET updated_at = ? WHERE id = ?", (time.time(), screen_id))
        conn.commit()
    return data


# --- media files for "media" cards ------------------------------------
# Stored per screen in screens/<id>/media/, served by the /screens static
# mount, so a screen's export zip carries its own images/videos along.

MEDIA_TYPES = {
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image", ".gif": "image",
    ".mp4": "video", ".m4v": "video", ".webm": "video",
}
# SVG deliberately excluded: it can carry script, and it's served same-origin.
MAX_MEDIA_BYTES = 50 * 1024 * 1024  # a short clip; the SD card and a Pi 2 set the limit
_MEDIA_NAME_RE = re.compile(r"[^a-z0-9._-]+")


def _media_dir(screen_id: str) -> Path:
    with get_conn() as conn:
        if conn.execute("SELECT 1 FROM screens WHERE id = ?", (screen_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="unknown screen")
    return SCREENS_DIR / screen_id / "media"


def _media_entry(path: Path, screen_id: str) -> dict:
    return {
        "name": path.name,
        "src": f"media/{path.name}",  # what a media card's `src` holds
        "url": f"/screens/{screen_id}/media/{path.name}",
        "kind": MEDIA_TYPES.get(path.suffix.lower(), "file"),
        "bytes": path.stat().st_size,
    }


@router.get("/{screen_id}/media")
def list_media(screen_id: str) -> list[dict]:
    folder = _media_dir(screen_id)
    if not folder.is_dir():
        return []
    return [_media_entry(p, screen_id) for p in sorted(folder.iterdir()) if p.is_file()]


@router.post("/{screen_id}/media")
async def upload_media(screen_id: str, file: UploadFile = File(...)) -> dict:
    folder = _media_dir(screen_id)
    stem, ext = os.path.splitext(file.filename or "")
    ext = ext.lower()
    if ext not in MEDIA_TYPES:
        raise HTTPException(status_code=400, detail=f"unsupported file type {ext or '(none)'}; use "
                            + ", ".join(sorted(MEDIA_TYPES)))
    stem = _MEDIA_NAME_RE.sub("-", stem.lower()).strip("-.") or "media"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"{stem}{ext}"
    n = 1
    while target.exists():  # never overwrite a file a card may already use
        n += 1
        target = folder / f"{stem}-{n}{ext}"

    # Stream to disk in chunks - a 50 MB video shouldn't sit in a Pi 2's RAM.
    tmp = target.with_name(target.name + ".part")
    written = 0
    try:
        with tmp.open("wb") as out:
            while chunk := await file.read(1024 * 1024):
                written += len(chunk)
                if written > MAX_MEDIA_BYTES:
                    raise HTTPException(status_code=413, detail=f"file is over {MAX_MEDIA_BYTES // 2**20} MB")
                out.write(chunk)
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)
    return _media_entry(target, screen_id)


@router.delete("/{screen_id}/media/{name}")
def delete_media(screen_id: str, name: str, confirm: bool = False) -> dict:
    if not confirm:
        raise HTTPException(status_code=400, detail="pass ?confirm=true to actually delete this file")
    folder = _media_dir(screen_id)
    target = folder / name
    # name comes from the URL: only plain file names inside media/.
    if "/" in name or "\\" in name or name.startswith(".") or not target.is_file():
        raise HTTPException(status_code=404, detail="unknown media file")
    target.unlink()
    return {"ok": True, "deleted": name}


SKIN_BUNDLE_DIR = "_skins"
_SKIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def _skin_packages(folder: Path) -> set[str]:
    try:
        widgets = json.loads((folder / "layout.json").read_text(encoding="utf-8")).get("widgets", [])
    except (OSError, ValueError):
        return set()
    return {w["package"] for w in widgets
            if w.get("type") == "skin" and isinstance(w.get("package"), str)
            and _SKIN_ID_RE.match(w["package"]) and (SKINS_DIR / w["package"]).is_dir()}


# ------------------------------------------------------------------ code files
# A custom-HTML screen's own files, edited in the browser (Screens → Editor →
# Code). Text files only, in the screen's top folder; the admin is already
# trusted with what the panel shows, so this is the same trust as import.
CODE_TYPES = {".html", ".htm", ".css", ".js", ".json", ".svg", ".txt"}
MAX_CODE_BYTES = 512 * 1024
_CODE_NAME_RE = re.compile(r"^[A-Za-z0-9][\w.-]{0,80}$")


def _code_path(screen_id: str, name: str) -> Path:
    folder = SCREENS_DIR / screen_id
    if not (folder / "index.html").is_file():
        raise HTTPException(status_code=400, detail="only custom-HTML screens have code files")
    if not _CODE_NAME_RE.match(name) or Path(name).suffix.lower() not in CODE_TYPES:
        raise HTTPException(status_code=400, detail="file name: letters, digits, - _ . and one of " + ", ".join(sorted(CODE_TYPES)))
    return folder / name


@router.get("/{screen_id}/files")
def list_code_files(screen_id: str) -> list[dict]:
    folder = SCREENS_DIR / screen_id
    if not folder.is_dir():
        raise HTTPException(status_code=404, detail="unknown screen")
    return [{"name": p.name, "bytes": p.stat().st_size}
            for p in sorted(folder.iterdir()) if p.is_file() and p.suffix.lower() in CODE_TYPES]


@router.get("/{screen_id}/files/{name}")
def read_code_file(screen_id: str, name: str) -> dict:
    path = _code_path(screen_id, name)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="no such file")
    return {"name": name, "text": path.read_text(encoding="utf-8", errors="replace")}


class CodeFile(BaseModel):
    text: str


@router.put("/{screen_id}/files/{name}")
def write_code_file(screen_id: str, name: str, body: CodeFile) -> dict:
    path = _code_path(screen_id, name)
    data = body.text.encode("utf-8")
    if len(data) > MAX_CODE_BYTES:
        raise HTTPException(status_code=413, detail=f"file is over {MAX_CODE_BYTES // 1024} KB")
    tmp = path.with_name(path.name + ".part")
    tmp.write_bytes(data)
    os.replace(tmp, path)  # atomic: the panel never loads half a file
    return {"name": name, "bytes": len(data)}


MAX_IMPORT_BYTES = 200 * 1024 * 1024
MAX_IMPORT_UPLOAD = 100 * 1024 * 1024


def _safe_extract(zf: zipfile.ZipFile, dest: Path) -> None:
    """Guards against zip-slip (entries that escape dest via ../)."""
    dest = dest.resolve()
    total = 0
    for info in zf.infolist():
        target = (dest / info.filename).resolve()
        if not target.is_relative_to(dest):
            raise HTTPException(status_code=400, detail=f"unsafe path in zip: {info.filename}")
        total += info.file_size
        if total > MAX_IMPORT_BYTES:  # zip-bomb guard (declared sizes; extractall enforces them)
            raise HTTPException(status_code=413, detail=f"zip unpacks to more than {MAX_IMPORT_BYTES // 2**20} MB")
    zf.extractall(dest)


@router.post("/import", response_model=ScreenOut)
async def import_screen(name: str, file: UploadFile = File(...)) -> ScreenOut:
    if not file.filename.endswith(".zip"):
        raise HTTPException(status_code=400, detail="expected a .zip of the screen folder")

    screen_id = _slugify(name)
    folder = SCREENS_DIR / screen_id
    folder.mkdir(parents=True, exist_ok=False)

    tmp_zip = folder / "_import.zip"
    data = await file.read(MAX_IMPORT_UPLOAD + 1)
    if len(data) > MAX_IMPORT_UPLOAD:
        shutil.rmtree(folder)
        raise HTTPException(status_code=413, detail=f"zip is over {MAX_IMPORT_UPLOAD // 2**20} MB")
    tmp_zip.write_bytes(data)
    try:
        with zipfile.ZipFile(tmp_zip) as zf:
            _safe_extract(zf, folder)
    except zipfile.BadZipFile:
        shutil.rmtree(folder)
        raise HTTPException(status_code=400, detail="not a valid zip file")
    except HTTPException:  # unsafe path / too big: leave nothing behind
        shutil.rmtree(folder, ignore_errors=True)
        raise
    finally:
        tmp_zip.unlink(missing_ok=True)

    # Validate: must have an index.html or layout.json at the top level
    # (allow it one level deep in case the zip wraps a single folder).
    candidates = sorted(
        (p for marker in ("layout.json", "index.html")
         for p in list(folder.glob(marker)) + list(folder.glob(f"*/{marker}"))),
        key=lambda p: len(p.relative_to(folder).parts),  # top-level wins
    )
    if not candidates:
        shutil.rmtree(folder)
        raise HTTPException(status_code=400, detail="zip does not contain an index.html or layout.json")

    if candidates[0].parent != folder:
        # zip wrapped everything in one subfolder - flatten it
        inner = candidates[0].parent
        for item in inner.iterdir():
            shutil.move(str(item), str(folder / item.name))
        inner.rmdir()

    layout_path = folder / "layout.json"
    if layout_path.is_file():
        try:
            Layout.model_validate_json(layout_path.read_text(encoding="utf-8"))
        except ValueError as exc:  # pydantic ValidationError subclasses ValueError
            shutil.rmtree(folder)
            raise HTTPException(status_code=400, detail=f"invalid layout.json: {exc}")

    # Skin packages that came with the screen go to the library (an
    # existing package with the same id is the same file - kept as is).
    bundle = folder / SKIN_BUNDLE_DIR
    if bundle.is_dir():
        for pkg in bundle.iterdir():
            if _SKIN_ID_RE.match(pkg.name) and (pkg / "package.json").is_file() and not (SKINS_DIR / pkg.name).exists():
                shutil.move(str(pkg), str(SKINS_DIR / pkg.name))
        shutil.rmtree(bundle)

    return _insert_screen(screen_id, name)


@router.get("/{screen_id}/export")
def export_screen(screen_id: str):
    folder = SCREENS_DIR / screen_id
    if not folder.is_dir():
        raise HTTPException(status_code=404, detail="unknown screen")

    zip_path = folder.parent / f"{screen_id}-export.zip"
    if zip_path.exists():
        zip_path.unlink()
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in folder.rglob("*"):
            if path.is_file():
                zf.write(path, path.relative_to(folder))
        # Imported skins live in a shared library, not the screen folder;
        # carry the ones this screen uses so the zip is still the whole screen.
        for package_id in _skin_packages(folder):
            pkg = SKINS_DIR / package_id
            for path in pkg.rglob("*"):
                if path.is_file():
                    zf.write(path, Path(SKIN_BUNDLE_DIR) / package_id / path.relative_to(pkg))
    return FileResponse(zip_path, filename=f"{screen_id}.zip", media_type="application/zip")


@router.patch("/{screen_id}", response_model=ScreenOut)
def update_screen(screen_id: str, body: UpdateScreen) -> ScreenOut:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM screens WHERE id = ?", (screen_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="unknown screen")

        fields = body.model_dump(exclude_unset=True)
        if fields:
            sets = ", ".join(f"{k} = ?" for k in fields)
            values = list(fields.values()) + [time.time(), screen_id]
            conn.execute(f"UPDATE screens SET {sets}, updated_at = ? WHERE id = ?", values)
            conn.commit()
        row = conn.execute("SELECT * FROM screens WHERE id = ?", (screen_id,)).fetchone()
    return _row_to_out(row)


@router.post("/reorder")
def reorder_screens(body: ReorderRequest) -> dict:
    with get_conn() as conn:
        for index, screen_id in enumerate(body.ids):
            conn.execute(
                "UPDATE screens SET sort_order = ?, updated_at = ? WHERE id = ?",
                (index, time.time(), screen_id),
            )
        conn.commit()
    return {"ok": True}


@router.delete("/{screen_id}")
def delete_screen(screen_id: str, confirm: bool = False) -> dict:
    """
    Destructive - requires confirm=true explicitly in the query string.
    The API will not guess that a DELETE call means "yes, really".
    """
    if not confirm:
        raise HTTPException(
            status_code=400,
            detail="pass ?confirm=true to actually delete this screen",
        )
    folder = SCREENS_DIR / screen_id
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM screens WHERE id = ?", (screen_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="unknown screen")
        conn.execute("DELETE FROM screens WHERE id = ?", (screen_id,))
        conn.commit()
    if folder.is_dir():
        shutil.rmtree(folder)
    return {"ok": True, "deleted": screen_id}
