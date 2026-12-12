"""
/api/auth/*: status, first-run setup, login, logout, change password.
The policy of what needs a login lives in main.py's middleware.
"""
import re
import socket

import psutil
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

import auth

router = APIRouter(prefix="/auth", tags=["auth"])

_USERNAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,32}$")


class Credentials(BaseModel):
    username: str = Field(min_length=1, max_length=32)
    password: str = Field(min_length=1, max_length=256)


class Setup(Credentials):
    setup_code: str = Field(min_length=1, max_length=16)


class PasswordChange(BaseModel):
    current_password: str = Field(min_length=1, max_length=256)
    new_password: str = Field(min_length=1, max_length=256)


def _client(request: Request) -> str:
    return request.client.host if request.client else "?"


def _set_cookie(response: Response, request: Request, user: dict) -> None:
    response.set_cookie(
        auth.SESSION_COOKIE, auth.make_session(user),
        max_age=auth.SESSION_SECONDS, httponly=True, samesite="strict",
        secure=request.url.scheme == "https", path="/",
    )


def _lan_urls(request: Request) -> list[str]:
    """Where to open the admin UI from another device - shown next to the setup code."""
    port = request.url.port or 8000
    urls = []
    for name, addrs in psutil.net_if_addrs().items():
        if name == "lo":
            continue
        for a in addrs:
            if a.family == socket.AF_INET and not a.address.startswith("169.254."):
                urls.append(f"http://{a.address}:{port}/login/")
    urls.append(f"http://{socket.gethostname()}.local:{port}/login/")
    return urls


@router.get("/status")
def status(request: Request) -> dict:
    session = getattr(request.state, "session", None)
    local = auth.is_local(_client(request))
    code = auth.setup_code()
    out = {
        "authenticated": bool(session),
        "username": session["username"] if session else None,
        "setup_required": code is not None,
        "local": local,
    }
    # The code itself only goes to the Pi's own screen (the kiosk), never
    # to the LAN - that's the whole point of it.
    if code is not None and local:
        out["setup_code"] = code
        out["urls"] = _lan_urls(request)
    return out


@router.post("/setup")
def setup(body: Setup, request: Request, response: Response) -> dict:
    ip = _client(request)
    if auth.user_count() > 0:
        raise HTTPException(status_code=409, detail="an admin account already exists - log in instead")
    if wait := auth.wait_seconds(ip):
        raise HTTPException(status_code=429, detail=f"too many attempts - wait {wait} s")
    if not auth.check_setup_code(body.setup_code):
        auth.record_failure(ip, "<setup>")
        raise HTTPException(status_code=403, detail="wrong setup code - it's shown on the panel and in the API log")
    if not _USERNAME_RE.match(body.username):
        raise HTTPException(status_code=400, detail="username: letters, digits, . _ - only (max 32)")
    if problem := auth.password_problem(body.password):
        raise HTTPException(status_code=400, detail=problem)
    user = auth.create_user(body.username, body.password)
    auth.setup_code()  # clears the code now that an account exists
    auth.record_success(ip)
    _set_cookie(response, request, user)
    return {"ok": True, "username": user["username"]}


@router.post("/login")
def login(body: Credentials, request: Request, response: Response) -> dict:
    ip = _client(request)
    if wait := auth.wait_seconds(ip):
        raise HTTPException(status_code=429, detail=f"too many failed logins - wait {wait} s")
    user = auth.authenticate(body.username, body.password)
    if not user:
        auth.record_failure(ip, body.username)
        raise HTTPException(status_code=401, detail="wrong username or password")
    auth.record_success(ip)
    _set_cookie(response, request, user)
    return {"ok": True, "username": user["username"]}


@router.post("/logout")
def logout(response: Response) -> dict:
    response.delete_cookie(auth.SESSION_COOKIE, path="/")
    return {"ok": True}


@router.post("/password")
def change_password(body: PasswordChange, request: Request, response: Response) -> dict:
    session = getattr(request.state, "session", None)
    if not session:
        raise HTTPException(status_code=401, detail="login required")
    if not auth.authenticate(session["username"], body.current_password):
        auth.record_failure(_client(request), session["username"])
        raise HTTPException(status_code=403, detail="current password is wrong")
    if problem := auth.password_problem(body.new_password):
        raise HTTPException(status_code=400, detail=problem)
    user = auth.set_password(session["username"], body.new_password)
    _set_cookie(response, request, user)  # this session stays; all others are logged out
    return {"ok": True, "note": "other sessions of this account were logged out"}
