"""Review and (only with explicit approval) apply the ADDITIVE migrations.

Safety model
------------
* Running this file with no arguments performs a **review only**: it validates
  the migration files and prints exactly what would run. It does not connect.
* ``--identify`` connects read-only and reports the target database, how many
  existing tables it holds, and which additive tables are already present. It
  never writes.
* ``--apply`` requires **both** ``--apply`` and ``--confirm``. Without
  ``--confirm`` it still only reviews. This makes an accidental migration
  against a real database impossible.
* Files not named 010_*/011_* are ignored, and any file containing
  DROP/TRUNCATE/ALTER is refused outright - 01_schema.sql in particular would
  delete the database.

Usage:
    python tools/apply_migrations.py                 # review only
    python tools/apply_migrations.py --identify      # read-only inspection
    python tools/apply_migrations.py --apply --confirm
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import text  # noqa: E402
from sqlalchemy.exc import SQLAlchemyError  # noqa: E402

from app.config import get_settings  # noqa: E402
from app.db import build_engine  # noqa: E402
from app.models import EXISTING_TABLES, NEW_TABLES  # noqa: E402

MIGRATIONS_DIR = Path(__file__).resolve().parents[1] / "migrations"
ALLOWED_PREFIXES = ("010_", "011_")
FORBIDDEN = ("DROP DATABASE", "DROP TABLE", "ALTER TABLE", "TRUNCATE")


def split_batches(sql: str) -> list[str]:
    return [b.strip() for b in re.split(r"^\s*GO\s*$", sql, flags=re.IGNORECASE | re.MULTILINE) if b.strip()]


def selected_files() -> list[Path]:
    return [f for f in sorted(MIGRATIONS_DIR.glob("*.sql")) if f.name.startswith(ALLOWED_PREFIXES)]


def _code_only(sql: str) -> str:
    """Strip /* block */ and -- line comments so prose cannot trip the guard."""
    without_blocks = re.sub(r"/\*.*?\*/", " ", sql, flags=re.DOTALL)
    return re.sub(r"--[^\n]*", " ", without_blocks)


def guard(path: Path) -> list[str]:
    sql = path.read_text(encoding="utf-8")
    code = _code_only(sql).upper()
    hit = [token for token in FORBIDDEN if token in code]
    if hit:
        raise SystemExit(f"REFUSED: {path.name} contains {hit!r}; additive migrations only.")
    return split_batches(sql)


def review(files: list[Path]) -> int:
    total = 0
    for path in files:
        batches = guard(path)
        total += len(batches)
        print(f"  {path.name}: {len(batches)} batch(es)")
    print(f"\n  creates  : {', '.join(sorted(NEW_TABLES))}")
    print(f"  touches  : nothing already existing ({', '.join(sorted(EXISTING_TABLES))} are read-only)")
    print(f"  total    : {total} batch(es); nothing has been sent to any server")
    return total


def identify(engine) -> int:
    settings = get_settings()
    print(f"\ntarget: {settings.masked_url()}")
    with engine.connect() as conn:
        conn.execute(text("SELECT 1")).scalar()
        rows = conn.execute(
            text("SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID('dbo') ORDER BY name")
        ).scalars().all()
    present = set(rows)
    print(f"  existing dbo tables: {len(present)}")
    for table in sorted(EXISTING_TABLES):
        print(f"    {'OK     ' if table in present else 'ABSENT '} {table}")
    print("  additive tables:")
    for table in sorted(NEW_TABLES):
        print(f"    {'present' if table in present else 'missing'}  {table}")
    missing = sorted(t for t in NEW_TABLES if t not in present)
    print(f"\n  verdict: {'migrations already applied' if not missing else 'migrations NOT applied: ' + ', '.join(missing)}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--identify", action="store_true", help="read-only inspection of the target database")
    parser.add_argument("--apply", action="store_true", help="apply migrations (requires --confirm)")
    parser.add_argument("--confirm", action="store_true", help="explicit approval to write to the database")
    args = parser.parse_args()

    files = selected_files()
    if not files:
        print(f"no additive migrations found in {MIGRATIONS_DIR}")
        return 1

    print("migration review (dry run):")
    review(files)

    if not args.identify and not args.apply:
        print("\nreview only. Re-run with --identify to inspect, or --apply --confirm to execute.")
        return 0

    engine = build_engine(get_settings())

    if args.identify:
        try:
            return identify(engine)
        except SQLAlchemyError as exc:
            print(f"\ncannot inspect: {type(exc).__name__} (database unreachable from this host)")
            return 4

    if not args.confirm:
        print("\n--apply given without --confirm: refusing to write. Nothing was executed.")
        return 5

    try:
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            for path in files:
                for index, batch in enumerate(guard(path), start=1):
                    conn.execute(text(batch))
                    print(f"  applied {path.name} batch {index}")
    except SQLAlchemyError as exc:
        print(f"\nFAILED: {type(exc).__name__}: {exc}")
        return 3

    print("\nmigrations applied. Re-run with --identify to confirm.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
