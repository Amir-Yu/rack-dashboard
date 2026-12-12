"""
Command-line admin tasks, run on the device itself (as the service user,
from the api/ folder):

    cd ~/rack-dashboard/api
    .venv/bin/python manage.py list-users
    .venv/bin/python manage.py reset-admin      # forgot the password

reset-admin deletes the admin account(s). After `sudo systemctl restart
api-server` a new setup code appears on the panel and in the log, and
the account is created again at /login/.
"""
import sys

from db import get_conn, init_db


def list_users() -> None:
    with get_conn() as conn:
        rows = conn.execute("SELECT username, created_at, updated_at FROM users ORDER BY username").fetchall()
    if not rows:
        print("no admin accounts - the setup code is shown on the panel / in the API log")
    for r in rows:
        print(r["username"])


def reset_admin() -> None:
    with get_conn() as conn:
        n = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        conn.execute("DELETE FROM users")
        conn.commit()
    print(f"removed {n} admin account(s). Now run: sudo systemctl restart api-server")
    print("then create a new account at http://<this device>:8000/login/ with the setup code from the panel.")


COMMANDS = {"list-users": list_users, "reset-admin": reset_admin}

if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in COMMANDS:
        print(__doc__)
        sys.exit(2)
    init_db()
    COMMANDS[sys.argv[1]]()
