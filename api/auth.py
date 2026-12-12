"""
Admin login: password hashing, signed session cookies, first-run setup
code, and brute-force slowdown. Standard library only (hashlib.scrypt,
hmac) - no new dependencies.

What is protected is decided in main.py's middleware (see
docs/DESIGN-platform.md §3): admin pages and every API call that changes
something need a session; the kiosk on localhost and token-based pushes
don't.
"""
import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import threading
import time

from config import SECRET_PATH
from db import get_conn

log = logging.getLogger("auth")

SESSION_COOKIE = "rd_session"
SESSION_SECONDS = 7 * 24 * 3600
# ~16 MB and a few hundred ms per hash on a Pi 2: slow enough to make
# guessing expensive, fast enough that logging in doesn't feel stuck.
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2**14, 8, 1
MIN_PASSWORD_LENGTH = 8
LOCKOUT_AFTER = 5            # failed logins per IP before slowing down
LOCKOUT_SECONDS = 30         # then one attempt per this many seconds

LOCAL_HOSTS = {"127.0.0.1", "::1"}


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# --- secret ---------------------------------------------------------------

_secret: bytes | None = None


def _secret_key() -> bytes:
    global _secret
    if _secret is None:
        if not SECRET_PATH.exists():
            fd = os.open(SECRET_PATH, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(secrets.token_bytes(32))
        _secret = SECRET_PATH.read_bytes()
    return _secret


# --- passwords --------------------------------------------------------------

def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P,
                            maxmem=64 * 1024 * 1024, dklen=32)
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${_b64(salt)}${_b64(digest)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, n, r, p, salt, digest = stored.split("$")
        if scheme != "scrypt":
            return False
        expected = _unb64(digest)
        actual = hashlib.scrypt(password.encode(), salt=_unb64(salt), n=int(n), r=int(r), p=int(p),
                                maxmem=64 * 1024 * 1024, dklen=len(expected))
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


# Used when the username doesn't exist, so a login attempt takes the same
# time either way and doesn't reveal which usernames are real.
_DUMMY_HASH = None


def _dummy_hash() -> str:
    global _DUMMY_HASH
    if _DUMMY_HASH is None:
        _DUMMY_HASH = hash_password(secrets.token_hex(8))
    return _DUMMY_HASH


def password_problem(password: str) -> str | None:
    if len(password) < MIN_PASSWORD_LENGTH:
        return f"password must be at least {MIN_PASSWORD_LENGTH} characters"
    return None


# --- users ------------------------------------------------------------------

def user_count() -> int:
    with get_conn() as conn:
        return conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]


def get_user(username: str) -> dict | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
    return dict(row) if row else None


def create_user(username: str, password: str) -> dict:
    now = time.time()
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO users (username, pw_hash, session_gen, created_at, updated_at) VALUES (?, ?, 0, ?, ?)",
            (username, hash_password(password), now, now),
        )
        conn.commit()
    return get_user(username)


def set_password(username: str, password: str) -> dict:
    """Also bumps session_gen, which logs out every other session of this user."""
    with get_conn() as conn:
        conn.execute(
            "UPDATE users SET pw_hash = ?, session_gen = session_gen + 1, updated_at = ? WHERE username = ?",
            (hash_password(password), time.time(), username),
        )
        conn.commit()
    return get_user(username)


def authenticate(username: str, password: str) -> dict | None:
    user = get_user(username)
    ok = verify_password(password, user["pw_hash"] if user else _dummy_hash())
    return user if (user and ok) else None


# --- sessions ---------------------------------------------------------------

def make_session(user: dict) -> str:
    payload = {"u": user["username"], "g": user["session_gen"], "exp": int(time.time()) + SESSION_SECONDS}
    body = _b64(json.dumps(payload, separators=(",", ":")).encode())
    sig = _b64(hmac.new(_secret_key(), body.encode(), hashlib.sha256).digest())
    return f"{body}.{sig}"


def read_session(token: str | None) -> dict | None:
    """The logged-in user for a cookie value, or None if missing/forged/expired/revoked."""
    if not token or "." not in token:
        return None
    body, sig = token.rsplit(".", 1)
    expected = _b64(hmac.new(_secret_key(), body.encode(), hashlib.sha256).digest())
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        payload = json.loads(_unb64(body))
    except ValueError:
        return None
    if payload.get("exp", 0) < time.time():
        return None
    user = get_user(payload.get("u", ""))
    if not user or user["session_gen"] != payload.get("g"):
        return None
    return {"username": user["username"], "exp": payload["exp"]}


def needs_refresh(session: dict) -> bool:
    """Sliding expiry: re-issue the cookie once half its lifetime has passed."""
    return session["exp"] - time.time() < SESSION_SECONDS / 2


# --- first-run setup code ---------------------------------------------------

_setup_code: str | None = None


def setup_code() -> str | None:
    """
    While no admin account exists, a 6-digit code is required to create
    the first one - so a random device on the LAN can't claim the hub
    before its owner does. Shown on the panel and in the journal. A new
    code is made at every API start until the account exists.
    """
    global _setup_code
    if user_count() > 0:
        _setup_code = None
        return None
    if _setup_code is None:
        _setup_code = f"{secrets.randbelow(10**6):06d}"
        log.warning("No admin account yet. Setup code: %s - open http://<this device>:8000/login/ "
                    "(the code is also shown on the panel)", _setup_code)
    return _setup_code


def check_setup_code(code: str) -> bool:
    current = setup_code()
    return bool(current) and hmac.compare_digest(current, (code or "").replace(" ", ""))


# --- brute-force slowdown ---------------------------------------------------

_failures: dict[str, tuple[int, float]] = {}
_fail_lock = threading.Lock()


def wait_seconds(ip: str) -> int:
    """Seconds this IP must wait before its next login attempt (0 = go ahead)."""
    with _fail_lock:
        count, last = _failures.get(ip, (0, 0.0))
    if count < LOCKOUT_AFTER:
        return 0
    return max(0, int(last + LOCKOUT_SECONDS - time.time()) + 1)


def record_failure(ip: str, username: str) -> None:
    with _fail_lock:
        count, _ = _failures.get(ip, (0, 0.0))
        _failures[ip] = (count + 1, time.time())
    log.warning("failed login for %r from %s (%d in a row)", username, ip, count + 1)


def record_success(ip: str) -> None:
    with _fail_lock:
        _failures.pop(ip, None)


def is_local(host: str | None) -> bool:
    """Requests from the Pi itself (the kiosk) are trusted - see DESIGN-platform.md §3/§13."""
    return host in LOCAL_HOSTS
