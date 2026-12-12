"""
Imported widget skins (docs/DESIGN-platform.md §12a): the library under
SKINS_DIR, one folder per package:

    skins/<package-id>/package.json   parsed skins (rainmeter.py)
    skins/<package-id>/files/...      images + fonts, as laid out in the original

    GET    /api/skins                      packages, short form
    GET    /api/skins/{id}                 one package (everything the runtime needs)
    POST   /api/skins/import               upload a .rmskin / .zip
    DELETE /api/skins/{id}?confirm=true    refused while a screen uses it

Files are served from /skins/<id>/files/... (api/main.py).
"""
import asyncio
import json
import re
import shutil
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Query, UploadFile

import rainmeter
from config import SCREENS_DIR, SKINS_DIR

router = APIRouter(prefix="/skins", tags=["skins"])

MAX_UPLOAD_BYTES = 60 * 2**20
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def _folder(package_id: str) -> Path:
    if not _ID_RE.match(package_id):
        raise HTTPException(status_code=404, detail="unknown skin package")
    return SKINS_DIR / package_id


def load(package_id: str) -> dict | None:
    path = _folder(package_id) / "package.json"
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _summary(p: dict) -> dict:
    return {
        "id": p["id"], "name": p["name"], "author": p.get("author"), "version": p.get("version"),
        "license": p.get("license"), "source": p.get("source"), "skipped": p.get("skipped", []),
        "skins": [{"id": s["id"], "name": s["name"], "config": s.get("config"), "error": s.get("error"),
                   "settings": s.get("settings", False),
                   "report": s.get("report", []), "inputs": len(s.get("inputs", []))} for s in p["skins"]],
        "layouts": [{"name": lay["name"], "skins": len(lay["items"])} for lay in p.get("layouts", [])],
    }


def used_by(package_id: str) -> list[str]:
    """Screens whose layout has a skin widget from this package."""
    out = []
    for layout in SCREENS_DIR.glob("*/layout.json"):
        try:
            widgets = json.loads(layout.read_text(encoding="utf-8")).get("widgets", [])
        except (OSError, ValueError):
            continue
        if any(w.get("type") == "skin" and w.get("package") == package_id for w in widgets):
            out.append(layout.parent.name)
    return out


def store(package: dict, files: dict[str, bytes]) -> None:
    """Writes a package atomically (temp folder, then rename)."""
    final = _folder(package["id"])
    tmp = SKINS_DIR / (".import-" + package["id"])
    shutil.rmtree(tmp, ignore_errors=True)
    (tmp / "files").mkdir(parents=True)
    for rel, blob in files.items():
        target = (tmp / "files" / rel).resolve()
        if not target.is_relative_to((tmp / "files").resolve()):
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(blob)
    (tmp / "package.json").write_text(rainmeter.package_json(package), encoding="utf-8")
    if final.exists():
        shutil.rmtree(final)
    tmp.rename(final)


@router.get("")
def list_packages() -> list[dict]:
    out = []
    for path in sorted(SKINS_DIR.glob("*/package.json")):
        if path.parent.name.startswith("."):
            continue  # an import in progress
        try:
            out.append(_summary(json.loads(path.read_text(encoding="utf-8"))))
        except (OSError, ValueError, KeyError):
            continue
    return out


@router.get("/{package_id}")
def get_package(package_id: str) -> dict:
    p = load(package_id)
    if p is None:
        raise HTTPException(status_code=404, detail="unknown skin package")
    return p


@router.get("/{package_id}/subset")
def get_subset(package_id: str, skin: list[str] = Query(default=[]), layout: str | None = None) -> dict:
    """
    What the runtime needs to draw one skin or one theme layout - not the
    whole suite (a 98-skin suite is 1.4 MB of JSON; one skin is ~15 KB).
    """
    p = load(package_id)
    if p is None:
        raise HTTPException(status_code=404, detail="unknown skin package")
    layouts = [lay for lay in p.get("layouts", []) if lay["name"] == layout] if layout else []
    wanted = set(skin) | {i["skin"] for lay in layouts for i in lay["items"]}
    skins = [s for s in p["skins"] if s["id"] in wanted]
    # The image list is only needed for images picked by a value (and can be long).
    dynamic = any(k.endswith("_pattern") for s in skins for m in s.get("meters", []) for k in m)
    return {"id": p["id"], "name": p["name"], "fonts": p.get("fonts", []), "images": p.get("images", []) if dynamic else [],
            "layouts": layouts, "skins": skins}


@router.post("/import")
async def import_package(file: UploadFile = File(...)) -> dict:
    name = file.filename or "skin.rmskin"
    if not name.lower().endswith((".rmskin", ".zip")):
        raise HTTPException(status_code=400, detail="expected a Rainmeter .rmskin (or a .zip of a skin folder)")
    data = bytearray()
    while chunk := await file.read(1024 * 1024):
        data += chunk
        if len(data) > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail=f"file is over {MAX_UPLOAD_BYTES // 2**20} MB")
    # Parsing + writing a big suite takes seconds on a Pi 2: do it in a
    # worker thread, or the whole API (the panel's live data included)
    # stalls meanwhile - seen as kiosk fetch errors during imports.
    try:
        package, files = await asyncio.to_thread(rainmeter.import_package, bytes(data), name)
    except rainmeter.ImportError_ as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    await asyncio.to_thread(store, package, files)
    return _summary(package)


@router.delete("/{package_id}")
def delete_package(package_id: str, confirm: bool = False) -> dict:
    folder = _folder(package_id)
    if not (folder / "package.json").is_file():
        raise HTTPException(status_code=404, detail="unknown skin package")
    if not confirm:
        raise HTTPException(status_code=400, detail="pass ?confirm=true to actually delete this skin package")
    users = used_by(package_id)
    if users:
        raise HTTPException(status_code=409, detail="still used on screens: " + ", ".join(users) + " - remove those widgets first")
    shutil.rmtree(folder)
    return {"ok": True, "deleted": package_id}
