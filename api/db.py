"""
SQLite is used for structured config/state - screen ordering, device
registry, settings, and rolling stats history. Screen *content*
(html/css/js/images) lives on disk under SCREENS_DIR as plain files;
this file never stores that content, only metadata about it.

Plain sqlite3 + a small helper is used instead of an ORM: the schema is
small and stable, and it keeps the dependency list short on a Pi.
"""
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

from config import DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS screens (
    id          TEXT PRIMARY KEY,       -- folder name under screens/
    name        TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    background  TEXT,                   -- filename under backgrounds/, or NULL
    duration_seconds INTEGER,           -- time on screen in the rotation; NULL = settings.rotate_seconds
    created_at  REAL NOT NULL,
    updated_at  REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS devices (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    host        TEXT,
    last_seen   REAL,
    last_status TEXT               -- freeform JSON blob of the last report
);

CREATE TABLE IF NOT EXISTS device_stats_history (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id   TEXT NOT NULL,
    ts          REAL NOT NULL,
    payload     TEXT NOT NULL,     -- JSON blob (docker stats / health snapshot)
    FOREIGN KEY (device_id) REFERENCES devices(id)
);

CREATE INDEX IF NOT EXISTS idx_history_device_ts
    ON device_stats_history(device_id, ts);

-- Admin accounts (auth.py). session_gen is bumped on password change /
-- logout-everywhere, which invalidates every existing session cookie.
CREATE TABLE IF NOT EXISTS users (
    username     TEXT PRIMARY KEY,
    pw_hash      TEXT NOT NULL,        -- "scrypt$n$r$p$salt$hash"
    session_gen  INTEGER NOT NULL DEFAULT 0,
    created_at   REAL NOT NULL,
    updated_at   REAL NOT NULL
);

-- Data sources = configured add-on instances (sources.py). config_json
-- can hold secrets (API keys): never returned by the API, and the DB file
-- is chmod 600. token_hash is sha256 of a push source's bearer token.
CREATE TABLE IF NOT EXISTS sources (
    slug         TEXT PRIMARY KEY,
    addon        TEXT NOT NULL,
    name         TEXT NOT NULL,
    config_json  TEXT NOT NULL DEFAULT '{}',
    enabled      INTEGER NOT NULL DEFAULT 1,
    interval_s   INTEGER,
    token_hash   TEXT,
    last_run_at  REAL,
    last_ok_at   REAL,
    last_error   TEXT,
    client_json  TEXT,
    created_at   REAL NOT NULL,
    updated_at   REAL NOT NULL
);

-- Latest value of every data point a source produced (numbers also go to
-- metrics_1m via the recorder). Flushed from memory once a minute.
CREATE TABLE IF NOT EXISTS data_points (
    key         TEXT PRIMARY KEY,          -- "<source slug>.<name>"
    source      TEXT NOT NULL,
    type        TEXT NOT NULL,             -- number | text | bool
    label       TEXT,
    unit        TEXT,
    value_num   REAL,
    value_text  TEXT,
    updated_at  REAL NOT NULL
);

-- 1-minute averages for graphs (see timeseries.py). The last hour at 5 s
-- resolution lives only in memory.
CREATE TABLE IF NOT EXISTS metrics_1m (
    series  TEXT NOT NULL,
    ts      INTEGER NOT NULL,          -- bucket start, unix seconds, multiple of 60
    value   REAL NOT NULL,
    PRIMARY KEY (series, ts)
) WITHOUT ROWID;
"""


def init_db() -> None:
    with get_conn() as conn:
        conn.executescript(SCHEMA)
        _migrate(conn)
        conn.commit()
    # Holds password hashes and data-source secrets: owner-only.
    try:
        DB_PATH.chmod(0o600)
    except OSError:
        pass


def _migrate(conn) -> None:
    """Additive column changes for databases created by an older version."""
    screen_cols = {r["name"] for r in conn.execute("PRAGMA table_info(screens)")}
    if "duration_seconds" not in screen_cols:
        # Per-screen display time in the rotation; NULL = the global rotate_seconds.
        conn.execute("ALTER TABLE screens ADD COLUMN duration_seconds INTEGER")


@contextmanager
def get_conn():
    conn = sqlite3.connect(str(DB_PATH))
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


def now() -> float:
    return time.time()


def sync_screens_from_disk() -> None:
    """
    Registers any screen folder (must contain index.html or layout.json) that exists on
    disk but isn't yet in the DB - covers screens shipped with the repo
    (like the example clock) and ones dropped in by hand outside the API.
    Never removes a DB row for a folder that's missing; deletion is only
    ever explicit, via the DELETE /screens endpoint.
    """
    from config import SCREENS_DIR  # local import avoids a circular import

    with get_conn() as conn:
        known = {r["id"] for r in conn.execute("SELECT id FROM screens")}
        max_order = conn.execute(
            "SELECT COALESCE(MAX(sort_order), -1) AS m FROM screens"
        ).fetchone()["m"]

        for folder in sorted(SCREENS_DIR.iterdir()):
            if not folder.is_dir() or folder.name in known:
                continue
            if not ((folder / "index.html").is_file() or (folder / "layout.json").is_file()):
                continue
            max_order += 1
            ts = now()
            # A shipped example (marker file ".example") starts switched off:
            # it's there to read and try, not to appear on someone's panel.
            enabled = 0 if (folder / ".example").exists() else 1
            conn.execute(
                """INSERT INTO screens (id, name, enabled, sort_order, background, created_at, updated_at)
                   VALUES (?, ?, ?, ?, NULL, ?, ?)""",
                (folder.name, folder.name.replace("-", " ").title(), enabled, max_order, ts, ts),
            )
        conn.commit()


def get_setting(key: str, default: str | None = None) -> str | None:
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(key: str, value: str) -> None:
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )
        conn.commit()


def delete_setting(key: str) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM settings WHERE key = ?", (key,))
        conn.commit()


def prune_history(max_rows_per_device: int = 2000) -> None:
    """
    Keeps the history table from growing unbounded on an SD card.
    Call this periodically (e.g. once an hour), not per-write.
    """
    with get_conn() as conn:
        device_ids = [r["id"] for r in conn.execute("SELECT id FROM devices")]
        for device_id in device_ids:
            conn.execute(
                """
                DELETE FROM device_stats_history
                WHERE device_id = ?
                AND id NOT IN (
                    SELECT id FROM device_stats_history
                    WHERE device_id = ?
                    ORDER BY ts DESC
                    LIMIT ?
                )
                """,
                (device_id, device_id, max_rows_per_device),
            )
        conn.commit()
