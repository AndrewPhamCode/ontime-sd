"""Build the small tables the API reads for bias, early tail and replay. ADR-0065.

The work is the SQL function refresh_serving_tables() from migration 010, so the
pipeline, ship-model.sh and the weekly job can all call it, from Python or psql.
"""

from __future__ import annotations

import asyncpg

from ontime_sd.evaluate import TIGHT_LABEL_SECONDS


async def refresh_serving_tables(conn: asyncpg.Connection | asyncpg.Pool) -> None:
    """Rebuild all of them in one transaction. Minutes on the host: batch only."""
    await conn.execute("select refresh_serving_tables($1)", TIGHT_LABEL_SECONDS)


def main() -> None:
    """Entry point for `make serving-tables`: rebuild by hand, e.g. after a deploy."""
    import asyncio

    from ontime_sd.config import Settings
    from ontime_sd.db import BATCH_COMMAND_TIMEOUT, create_pool
    from ontime_sd.logging_setup import configure_logging

    settings = Settings.from_env()
    configure_logging(settings.log_level)

    async def run() -> None:
        pool = await create_pool(settings, command_timeout=BATCH_COMMAND_TIMEOUT)
        try:
            await refresh_serving_tables(pool)
            for row in await pool.fetch(
                "select name, rows, refreshed_at from serving_tables_refreshed order by name"
            ):
                print(f"{row['name']}: {row['rows']:,} rows")
        finally:
            await pool.close()

    asyncio.run(run())
