from datetime import date, timedelta

from ontime_sd.weekly import pick_weeks, week_start, window_for

MON = date(2026, 11, 30)  # a Monday


def days(start: date, end: date) -> set[date]:
    return {start + timedelta(days=i) for i in range((end - start).days + 1)}


def test_window_is_fixed_seven_day_train_then_week():
    w = window_for(MON)
    assert (w.train_from, w.train_to) == (date(2026, 11, 23), date(2026, 11, 29))
    assert (w.test_from, w.test_to) == (MON, date(2026, 12, 6))
    assert week_start(date(2026, 12, 3)) == MON


def test_picks_complete_unscored_week_after_the_anchor():
    nxt = MON + timedelta(days=7)  # Dec 7
    scored = days(date(2026, 11, 23), date(2026, 12, 13))
    out = pick_weeks(date(2026, 12, 16), scored, {MON})
    assert [w.test_from for w in out] == [nxt]


def test_waits_for_the_settle_days():
    scored = days(date(2026, 11, 23), date(2026, 12, 13))
    # Dec 13 is Sunday. Monday the 14th is too soon, Tuesday the 15th is ready.
    assert pick_weeks(date(2026, 12, 14), scored, {MON}) == []
    assert len(pick_weeks(date(2026, 12, 15), scored, {MON})) == 1


def test_a_week_with_a_missing_day_is_skipped_not_scored_partially():
    scored = days(date(2026, 11, 23), date(2026, 12, 13)) - {date(2026, 12, 9)}
    assert pick_weeks(date(2026, 12, 20), scored, {MON}) == []


def test_missing_training_day_also_blocks():
    scored = days(date(2026, 11, 23), date(2026, 12, 13)) - {date(2026, 12, 3)}  # a training day
    assert pick_weeks(date(2026, 12, 20), scored, {MON}) == []


def test_already_scored_week_is_not_repeated_and_backfill_is_oldest_first():
    scored = days(date(2026, 11, 23), date(2026, 12, 27))
    got = pick_weeks(date(2026, 12, 30), scored, {MON, MON + timedelta(days=7)})
    assert [w.test_from for w in got] == [date(2026, 12, 14), date(2026, 12, 21)]


def test_no_anchor_means_nothing_is_picked():
    assert pick_weeks(date(2026, 12, 30), days(date(2026, 11, 1), date(2026, 12, 27)), set()) == []


def test_max_weeks_limits_oldest_first():
    scored = days(date(2026, 11, 23), date(2026, 12, 27))
    got = pick_weeks(date(2026, 12, 30), scored, {MON}, max_weeks=1)
    assert [w.test_from for w in got] == [date(2026, 12, 7)]


def test_training_args_carry_the_validated_constants():
    from ontime_sd.weekly import BUDGET_ROWS, HALF_LIFE_DAYS, training_args

    assert training_args() == [
        "--half-life-days",
        str(HALF_LIFE_DAYS),
        "--budget-rows",
        str(BUDGET_ROWS),
    ]
    assert HALF_LIFE_DAYS == 28.0 and BUDGET_ROWS == 10_000_000  # ADR-0061, not for tuning


def test_weeks_start_on_monday_even_when_the_first_run_did_not():
    """The collector's first model run tested Thursday Oct 1. Stepping 7 days from it
    made every window Thursday to Wednesday (the first dry run picked Dec 10 to 16).
    Monday weeks already scored must also be recognised as done."""
    first_run = date(2026, 10, 1)  # a Thursday
    monday_runs = {date(2026, 10, 12) + timedelta(days=7 * i) for i in range(8)}  # to Nov 30
    scored = days(date(2026, 9, 28), date(2026, 12, 22))

    out = pick_weeks(date(2026, 12, 24), scored, {first_run, *monday_runs})

    assert all(w.test_from.weekday() == 0 for w in out)
    assert [w.test_from for w in out] == [date(2026, 10, 5), date(2026, 12, 7), date(2026, 12, 14)]


def test_a_monday_first_run_is_unchanged():
    out = pick_weeks(date(2026, 12, 16), days(date(2026, 11, 23), date(2026, 12, 13)), {MON})
    assert [w.test_from for w in out] == [MON + timedelta(days=7)]
