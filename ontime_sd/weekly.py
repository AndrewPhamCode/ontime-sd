"""Pick the weeks that are ready to be scored, and score them. `make weekly`.

The walk-forward evaluation was a manual loop: someone noticed a new week had
finished and typed the dates into `make model`. This module removes the typing.
It decides which Monday to Sunday weeks are complete and not yet scored, then
runs the same `run_phase5` the manual loop used. It trains on all history up to the
day before the test week, thinned by age (ADR-0061). Nothing here chooses a window by looking at
results, so the schedule cannot be used to tune against a test week.

Selection is a pure function (`pick_weeks`) so the rules can be tested without a
database. The database only supplies three facts: which days have MTS scored
rows, which weeks already have a model run, and today's date.

This runs on a training host, never the collection host (ADR-0049).
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, timedelta

# A week is "complete" only once the service day after its last day has also
# finished. Arrival inference for Sunday runs after Sunday ends, so on Monday
# morning Sunday's arrivals may still be incomplete. Two clear days after Sunday
# means Tuesday at the earliest, which also leaves time for the evaluate step.
SETTLE_DAYS = 2

# Eligibility only: a week is scored once the 7 days before it are also scored.
# TRAINING uses all collected history since ADR-0061, thinned by age; these are
# the parameters that rule was validated with and they are not to be tuned on a
# test week. The 7 day rule is the README baseline.
TRAIN_DAYS = 7
HALF_LIFE_DAYS = 28.0
BUDGET_ROWS = 10_000_000


def training_args() -> list[str]:
    """The expanding window flags for ontime-model, from the validated constants."""
    return ["--half-life-days", str(HALF_LIFE_DAYS), "--budget-rows", str(BUDGET_ROWS)]


@dataclass(frozen=True)
class Window:
    train_from: date
    train_to: date
    test_from: date
    test_to: date


def week_start(d: date) -> date:
    """The Monday of the week containing `d`."""
    return d - timedelta(days=d.weekday())


def window_for(monday: date) -> Window:
    return Window(
        train_from=monday - timedelta(days=TRAIN_DAYS),
        train_to=monday - timedelta(days=1),
        test_from=monday,
        test_to=monday + timedelta(days=6),
    )


def _days(start: date, end: date) -> Iterable[date]:
    d = start
    while d <= end:
        yield d
        d += timedelta(days=1)


def pick_weeks(
    today: date,
    scored_days: set[date],
    scored_mondays: set[date],
    max_weeks: int | None = None,
) -> list[Window]:
    """Return windows ready to run, oldest first.

    `scored_days`: service dates that have MTS rows in prediction_errors, i.e.
    arrivals were inferred and evaluated for that day.
    `scored_mondays`: test_from of every existing model run.

    A week is ready when all of these hold:
      * it ends at least SETTLE_DAYS before today,
      * every day of the test week and of the 7 training days has scored rows
        (a partly collected day would quietly change the population),
      * it has no model run yet,
      * it is after the earliest week that already has a model run. Weeks before
        that were chosen by hand and live partly in the S3 archive, so they are
        not this job's to backfill.

    With no model run at all there is no anchor and nothing is picked: the first
    window is a human decision.
    """
    if not scored_mondays:
        return []
    # Snapped to its Monday. The earliest run on the collector is the original
    # hand-picked test, which started on Thursday 2026-10-01; stepping 7 days from
    # that date made every window Thursday to Wednesday, out of line with every
    # Monday week already scored and with ADR-0060. Found by the first dry run.
    earliest = week_start(min(scored_mondays))
    out: list[Window] = []
    monday = earliest + timedelta(days=7)
    while True:
        w = window_for(monday)
        if w.test_to + timedelta(days=SETTLE_DAYS) > today:
            break
        have_all = all(d in scored_days for d in _days(w.train_from, w.test_to))
        if monday not in scored_mondays and have_all:
            out.append(w)
        monday += timedelta(days=7)
    if max_weeks is not None:
        out = out[:max_weeks]
    return out


def main() -> None:
    """Entry point for `make weekly`."""
    import argparse
    import asyncio

    from ontime_sd.config import SERVICE_TZ, Settings
    from ontime_sd.db import BATCH_COMMAND_TIMEOUT, create_pool
    from ontime_sd.logging_setup import configure_logging
    from ontime_sd.model import run_phase5

    parser = argparse.ArgumentParser(description="Score every complete, unscored week")
    parser.add_argument("--dry-run", action="store_true", help="print the windows, run nothing")
    parser.add_argument("--max-weeks", type=int, default=None)
    # Offline mode, for a training host that does not hold the whole database. It
    # is handed the two facts the selection needs, read from the collector, and
    # prints one window per line: train_from train_to test_from test_to.
    parser.add_argument("--print-windows", action="store_true")
    parser.add_argument("--scored-days-file")
    parser.add_argument("--scored-mondays-file")
    parser.add_argument("--print-training-args", action="store_true")
    args = parser.parse_args()

    if args.print_training_args:
        print(" ".join(training_args()))
        return

    if args.print_windows:
        from datetime import datetime

        def read_dates(path: str) -> set[date]:
            with open(path) as f:
                return {date.fromisoformat(line.strip()) for line in f if line.strip()}

        if not args.scored_days_file or not args.scored_mondays_file:
            parser.error("--print-windows needs --scored-days-file and --scored-mondays-file")
        from ontime_sd.config import SERVICE_TZ

        for w in pick_weeks(
            datetime.now(SERVICE_TZ).date(),
            read_dates(args.scored_days_file),
            read_dates(args.scored_mondays_file),
            args.max_weeks,
        ):
            print(w.train_from, w.train_to, w.test_from, w.test_to)
        return

    settings = Settings.from_env()
    configure_logging(settings.log_level)

    async def run() -> int:
        from datetime import datetime

        pool = await create_pool(settings, command_timeout=BATCH_COMMAND_TIMEOUT)
        try:
            async with pool.acquire() as conn:
                days = await conn.fetch(
                    "select distinct start_date from prediction_errors where source = 'mts'"
                )
                runs = await conn.fetch("select distinct test_from from model_runs")
            today = datetime.now(SERVICE_TZ).date()
            windows = pick_weeks(
                today,
                {r["start_date"] for r in days},
                {r["test_from"] for r in runs},
                args.max_weeks,
            )
            if not windows:
                print("weekly: nothing to do, every complete week is scored")
                return 0
            for w in windows:
                print(f"weekly: train {w.train_from}..{w.train_to} test {w.test_from}..{w.test_to}")
                if args.dry_run:
                    continue
                # A failure stops the run: a later week must not be scored on top
                # of a missing earlier one, and nothing partial is recorded.
                async with pool.acquire() as conn:
                    first_day = await conn.fetchval("select min(start_date) from arrivals")
                written = await run_phase5(
                    pool,
                    min(first_day, w.train_from),
                    w.train_to,
                    w.test_from,
                    w.test_to,
                    half_life_days=HALF_LIFE_DAYS,
                    budget_rows=BUDGET_ROWS,
                )
                for key, value in written.items():
                    print(f"  {key:<16} {value:>10,}")
            return len(windows)
        finally:
            await pool.close()

    asyncio.run(run())
