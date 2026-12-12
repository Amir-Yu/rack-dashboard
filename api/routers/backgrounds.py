"""
Backgrounds are just image files under BACKGROUNDS_DIR. A screen refers
to one by filename (screens.background column) - this router only
manages the pool of available files, not which screen uses which.
"""
import uuid
from pathlib import Path

from fastapi import APIRouter, HTTPException, UploadFile, File

from config import BACKGROUNDS_DIR

router = APIRouter(prefix="/backgrounds", tags=["backgrounds"])

_ALLOWED_EXT = {".png", ".jpg", ".jpeg", ".webp"}
MAX_BACKGROUND_BYTES = 20 * 1024 * 1024


@router.get("")
def list_backgrounds() -> list[str]:
    return sorted(p.name for p in BACKGROUNDS_DIR.iterdir() if p.is_file())


@router.post("")
async def upload_background(file: UploadFile = File(...)) -> dict:
    ext = Path(file.filename or "").suffix.lower()
    if ext not in _ALLOWED_EXT:
        raise HTTPException(status_code=400, detail=f"unsupported image type: {ext}")

    filename = f"{uuid.uuid4().hex[:8]}{ext}"
    dest = BACKGROUNDS_DIR / filename
    data = await file.read(MAX_BACKGROUND_BYTES + 1)
    if len(data) > MAX_BACKGROUND_BYTES:
        raise HTTPException(status_code=413, detail=f"image is over {MAX_BACKGROUND_BYTES // 2**20} MB")
    dest.write_bytes(data)
    return {"filename": filename}


@router.delete("/{filename}")
def delete_background(filename: str, confirm: bool = False) -> dict:
    if not confirm:
        raise HTTPException(status_code=400, detail="pass ?confirm=true to actually delete this file")
    target = BACKGROUNDS_DIR / filename
    if not target.is_file():
        raise HTTPException(status_code=404, detail="unknown background")
    target.unlink()
    return {"ok": True, "deleted": filename}
