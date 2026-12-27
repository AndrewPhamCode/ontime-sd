"""Migration 011: the GPS model's sources and the live predictions table (ADR-0079)."""

from __future__ import annotations

import asyncpg


async def test_the_source_check_allows_the_gps_sources(conn: asyncpg.Connection) -> None:
    definition = await conn.fetchval(
        "select pg_get_constraintdef(oid) from pg_constraint "
        "where conname = 'prediction_errors_source_check'"
    )
    for source in ("mts", "persist_delay", "segment_mean", "lgbm", "lgbm_gps", "lgbm_gps_live"):
        assert f"'{source}'" in definition
    # Experiment sources stay local; production only takes what it serves or scores.
    assert "lgbm_gps_exp" not in definition


async def test_live_predictions_is_unlogged_and_keyed_like_prediction_errors(
    conn: asyncpg.Connection,
) -> None:
    persistence = await conn.fetchval(
        "select relpersistence::text from pg_class where relname = 'live_predictions'"
    )
    assert persistence == "u"
    key = await conn.fetch(
        """
        select a.attname from pg_index i
        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
        where i.indrelid = 'live_predictions'::regclass and i.indisprimary
        order by array_position(i.indkey, a.attnum)
        """
    )
    assert [r["attname"] for r in key] == ["start_date", "trip_id", "stop_sequence"]
