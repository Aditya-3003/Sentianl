"""Schema guard tests.

These exist to make one promise mechanically checkable: the additive migration
creates the new tables, and never touches the project's existing objects.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from sqlalchemy.dialects import mssql
from sqlalchemy.schema import CreateTable

from app import models

BACKEND = Path(__file__).resolve().parents[1]
MIGRATION_010 = (BACKEND / "migrations" / "010_additive_schema.sql").read_text(encoding="utf-8")
MIGRATION_011 = (BACKEND / "migrations" / "011_instruments_placeholder.sql").read_text(encoding="utf-8")


def _created_tables(sql: str) -> set[str]:
    return set(re.findall(r"CREATE TABLE\s+dbo\.(\w+)", sql, flags=re.IGNORECASE))


def _code_only(sql: str) -> str:
    """Strip /* block */ and -- line comments so prose cannot trip the guards."""
    without_blocks = re.sub(r"/\*.*?\*/", " ", sql, flags=re.DOTALL)
    return re.sub(r"--[^\n]*", " ", without_blocks)


def test_migration_creates_exactly_the_new_tables():
    assert _created_tables(MIGRATION_010) == set(models.NEW_TABLES)


def test_migration_never_drops_or_alters_anything():
    lowered = _code_only(MIGRATION_010).lower()
    for forbidden in ("drop table", "drop database", "truncate", "alter table", "delete from"):
        assert forbidden not in lowered, f"additive migration must not contain {forbidden!r}"


def test_migration_never_recreates_existing_tables():
    created = {t.lower() for t in _created_tables(MIGRATION_010)}
    for existing in models.EXISTING_TABLES:
        assert existing.lower() not in created


def test_migration_is_idempotent_guarded_per_table():
    guards = re.findall(r"IF OBJECT_ID\(N'dbo\.(\w+)', N'U'\) IS NULL", MIGRATION_010)
    assert set(guards) == set(models.NEW_TABLES)


def test_migration_does_not_create_the_existing_view():
    code = _code_only(MIGRATION_010)
    assert "vw_StrategyRegimeFit" not in code
    assert "sp_EvaluateSubscriptionRisk" not in code


def test_new_tables_reference_existing_entities_by_foreign_key():
    code = _code_only(MIGRATION_010)
    for target in ("Users", "Strategies", "UserSubscriptions"):
        assert re.search(rf"REFERENCES dbo\.{target}", code), f"missing FK to {target}"


def test_placeholder_instruments_are_flagged_as_placeholder():
    code = _code_only(MIGRATION_011)
    assert "IsPlaceholder" in MIGRATION_011
    assert MIGRATION_011.count("PLACEHOLDER") >= 2
    assert "UPDATE" not in code.upper()


@pytest.mark.parametrize("table_name", sorted(models.NEW_TABLES))
def test_new_table_models_compile_to_tsql(table_name):
    table = models.Base.metadata.tables[f"dbo.{table_name}"]
    ddl = str(CreateTable(table).compile(dialect=mssql.dialect()))
    assert "CREATE TABLE dbo." in ddl or "CREATE TABLE [dbo]" in ddl


def test_identity_columns_compile_with_identity_in_tsql():
    table = models.Base.metadata.tables["dbo.BotFills"]
    ddl = str(CreateTable(table).compile(dialect=mssql.dialect()))
    assert "IDENTITY" in ddl.upper()


def test_metadata_contains_both_groups():
    names = {t.split(".", 1)[-1] for t in models.Base.metadata.tables}
    assert set(models.EXISTING_TABLES) <= names
    assert set(models.NEW_TABLES) <= names
    assert "vw_StrategyRegimeFit" in names
