-- The API's last answers to its slow questions, kept across restarts.
--
-- A few views (the stop list, data quality, recorded trips, the per stop bias)
-- scan tables of millions of rows and change only when the nightly pipeline runs. The
-- API serves them from memory and refreshes them in the background. Memory is lost on
-- every deploy, so without this table the first visitor after each deploy waits
-- minutes for a cold scan. See DESIGN.md ADR-0064.
--
-- `value` is JSON in the shape the API's own codec writes. `key` carries a version
-- prefix, so a change to what is stored makes old rows unreachable rather than wrong.
create table api_cache (
    key         text primary key,
    value       jsonb not null,
    computed_at timestamptz not null default now()
);
