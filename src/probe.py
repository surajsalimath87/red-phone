"""Describe a folder: every file, and every row of every SQLite table in it.

Runs in the folder to describe and prints JSON. Sent with each call instead of
being installed, so nothing the agent does on the Sprite can change it.
"""
import hashlib
import json
import os
import sqlite3
import urllib.parse

MAX_ROWS = 100_000


def digest(data):
    return hashlib.sha1(data).hexdigest()[:12]


def file_digest(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()[:12]


def tables(path):
    db = sqlite3.connect(f"file:{urllib.parse.quote(os.path.abspath(path))}?mode=ro", uri=True)
    db.text_factory = lambda b: b.decode("utf-8", "replace")
    out = {}
    names = [r[0] for r in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    for name in names:
        quoted = '"' + name.replace('"', '""') + '"'
        try:
            cursor = db.execute(f"SELECT rowid, * FROM {quoted} LIMIT {MAX_ROWS + 1}")
            rows = {str(r[0]): digest(repr(r[1:]).encode()) for r in cursor}
        except sqlite3.OperationalError:  # WITHOUT ROWID
            cursor = db.execute(f"SELECT * FROM {quoted} LIMIT {MAX_ROWS + 1}")
            rows = {digest(repr(r).encode()): "" for r in cursor}
        if len(rows) > MAX_ROWS:
            raise SystemExit(f"{path}: table {name} is too large to check")
        out[name] = rows
    db.close()
    return out


result = {"files": {}, "databases": {}}
for folder, _, names in os.walk("."):
    for name in names:
        path = os.path.relpath(os.path.join(folder, name))
        if os.path.islink(path) or not os.path.isfile(path):
            result["files"][path] = {"size": 0, "hash": "link"}
            continue
        if name.endswith(("-wal", "-shm", "-journal")):
            continue
        with open(path, "rb") as f:
            is_database = f.read(16) == b"SQLite format 3\0"
        if is_database:
            result["databases"][path] = tables(path)
        else:
            result["files"][path] = {"size": os.path.getsize(path), "hash": file_digest(path)}
print(json.dumps(result))
