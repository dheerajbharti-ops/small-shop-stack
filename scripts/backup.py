#!/usr/bin/env python3
"""Encrypted nightly backup of the shop's data, with a tamper-evident ledger.

    BACKUP_ENV_FILE=/path/to/backup.env python3 scripts/backup.py --dir backups
    python3 scripts/backup.py --dir backups --verify

backup.env (mode 600, outside any git folder) holds two lines:
    DATABASE_URL=postgresql://...        (Supabase "session pooler" connection string)
    BACKUP_PASSPHRASE=...                 (keep a copy in your password manager)

Each run writes:
    backups/shop-<date>_<time>.sql.gz.gpg   data from the public schema (pg_dump --data-only),
                                            gzipped, then AES-256 encrypted with gpg
    backups/ledger.jsonl                    one line per backup: file, size, SHA-256, and the
                                            hash of the line before it. Editing or removing a
                                            line, or changing or losing a kept file, shows up
                                            in --verify.

The schema and permissions are not in the backup on purpose: they come from the
migration, so a restore can never reopen what the migration locked down.
Needs pg_dump (same major version as the database, or newer) and gpg.
Python 3.9+, standard library only.
"""
import argparse
import datetime as dt
import gzip
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

LEDGER = "ledger.jsonl"


def digest(path: Path) -> str:
    """SHA-256 of a file, read in 64 KiB blocks."""
    h = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(65536):
            h.update(block)
    return h.hexdigest()


def text_hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def ledger_lines(folder: Path) -> list:
    p = folder / LEDGER
    return p.read_text().splitlines() if p.exists() else []


def load_env_file(path: str) -> None:
    for raw in Path(path).read_text().splitlines():
        if "=" in raw and not raw.lstrip().startswith("#"):
            k, v = raw.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip())


def libpq_env(url: str) -> dict:
    """Pass the connection to pg_dump through PG* variables, so the password
    never appears on a command line where other users could see it."""
    u = urlparse(url)
    query = parse_qs(u.query)
    env = dict(os.environ)
    env.update({
        "PGHOST": u.hostname or "", "PGPORT": str(u.port or 5432),
        "PGUSER": unquote(u.username or ""), "PGPASSWORD": unquote(u.password or ""),
        "PGDATABASE": (u.path or "/postgres").lstrip("/") or "postgres",
        # "require" encrypts; set PGSSLMODE=verify-full and PGSSLROOTCERT to the
        # provider's CA file to also check the server certificate.
        "PGSSLMODE": (query.get("sslmode") or [os.environ.get("PGSSLMODE", "require")])[0],
    })
    return env


def run_dump(cmd: list, env: dict) -> bytes:
    out = subprocess.run(cmd, capture_output=True, env=env, check=False)
    if out.returncode != 0:
        sys.exit(f"pg_dump failed: {out.stderr.decode()[-500:]}")
    return out.stdout


def encrypt(data: bytes, passphrase: str, target: Path) -> None:
    r, w = os.pipe()
    os.write(w, passphrase.encode())
    os.close(w)
    try:
        out = subprocess.run(
            ["gpg", "--batch", "--yes", "--quiet", "--symmetric", "--cipher-algo", "AES256",
             "--pinentry-mode", "loopback", "--passphrase-fd", str(r), "--output", str(target)],
            input=data, pass_fds=(r,), capture_output=True, check=False)
    finally:
        os.close(r)
    if out.returncode != 0:
        sys.exit(f"gpg failed: {out.stderr.decode()[-500:]}")


def backup(folder: Path, dump_cmd: list, env: dict, passphrase: str, keep: int) -> dict:
    os.umask(0o077)  # backups and ledger readable by this user only
    folder.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d_%H%M%S")
    target = folder / f"shop-{stamp}.sql.gz.gpg"
    n = 1
    while target.exists():  # two runs in the same second
        n += 1
        target = folder / f"shop-{stamp}-{n}.sql.gz.gpg"
    encrypt(gzip.compress(run_dump(dump_cmd, env)), passphrase, target)
    lines = ledger_lines(folder)
    entry = {
        "at": stamp,
        "file": target.name,
        "bytes": target.stat().st_size,
        "sha256": digest(target),
        "prev": text_hash(lines[-1]) if lines else None,
    }
    with open(folder / LEDGER, "a") as f:
        f.write(json.dumps(entry, sort_keys=True) + "\n")
    prune(folder, keep)
    return entry


def prune(folder: Path, keep: int) -> None:
    """Delete all but the newest `keep` backup files, going by ledger order."""
    if keep <= 0:
        return
    names = [json.loads(line)["file"] for line in ledger_lines(folder)]
    for old in names[:-keep]:
        (folder / old).unlink(missing_ok=True)


def verify(folder: Path, keep: int = 30) -> list:
    """Return a list of problems; an empty list means everything checks out."""
    problems = []
    lines = ledger_lines(folder)
    prev = None
    for n, line in enumerate(lines, 1):
        entry = json.loads(line)
        if entry.get("prev") != prev:
            problems.append(f"line {n} does not follow the line before it (a line was edited or removed)")
        prev = text_hash(line)
        f = folder / entry["file"]
        should_exist = n > len(lines) - keep if keep > 0 else True
        if not f.exists():
            if should_exist:
                problems.append(f"line {n}: {entry['file']} is missing")
        elif digest(f) != entry["sha256"]:
            problems.append(f"line {n}: {entry['file']} has changed since it was written")
    return problems


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dir", default="backups", type=Path)
    ap.add_argument("--keep", default=30, type=int, help="how many backup files to keep (default 30)")
    ap.add_argument("--verify", action="store_true")
    a = ap.parse_args()
    if a.verify:
        problems = verify(a.dir, a.keep)
        print("\n".join(problems) if problems else "OK: ledger and kept files check out")
        sys.exit(1 if problems else 0)
    if os.environ.get("BACKUP_ENV_FILE"):
        load_env_file(os.environ["BACKUP_ENV_FILE"])
    url = os.environ.get("DATABASE_URL")
    passphrase = os.environ.get("BACKUP_PASSPHRASE")
    if not url or not passphrase:
        sys.exit("set BACKUP_ENV_FILE (or DATABASE_URL and BACKUP_PASSPHRASE)")
    cmd = os.environ.get("PG_DUMP_CMD")  # tests swap in a fake dump
    dump_cmd = cmd.split() if cmd else ["pg_dump", "--data-only", "--schema=public", "--no-owner"]
    entry = backup(a.dir, dump_cmd, libpq_env(url), passphrase, a.keep)
    print(f"backup written: {entry['file']} ({entry['bytes']} bytes)")


if __name__ == "__main__":
    main()
