# OnTime SD

Real-time San Diego MTS arrival predictions that beat the official ETAs. Andrew's portfolio project: he has to defend every design decision in interviews.

**The one metric:** mean absolute error (MAE) of arrival predictions, ours vs. MTS's official predictions, by horizon (1, 5, 10, 20 minutes out). Current numbers are in README.md. Session status and next steps are in the Obsidian vault note `OnTime SD/OnTime SD.md` (see its "Start here next session" block).

## Working rules

- **Plan before code.** For any non-trivial change, propose the approach and tradeoffs and wait for approval.
- **Explain design choices** in plain terms as you go: why this data structure, why this query, what breaks at scale.
- **Claude may write the model (Phase 5)**, including features, training and tuning (Andrew asked on 2026-10-04). Explain every modelling choice. Arrival inference (Phase 3) and the evaluation metric (Phase 4) stay Andrew's: explain, write tests and scaffolding, review his code, but don't write the core algorithm unless he explicitly asks.
- **Never buy a win.** No feature derived from MTS's own prediction, no loosening the label-quality filter to flatter a number, no tuning against the test window, no cherry-picked headline. A result that cannot survive ADR-0038's standard is worth less than no result.
- Small, focused commits. One concern per PR.
- Never commit secrets. The API key lives only in `.env` (gitignored). Never use API keys found in other people's repos.
- Don't use em dashes in docs or comments.

## Decisions (ADRs)

- They live in `DESIGN.md`, which is over 100 KB. **Never read it whole.** List them with `grep -nE '^## ADR-' DESIGN.md`, then read only the section you need.
- ADRs are being written on many branches at once, so numbers collide. Before taking a number, find the highest one on any branch:
  `for b in $(git branch --format='%(refname:short)'); do git show $b:DESIGN.md 2>/dev/null | grep -oE '^## ADR-[0-9]+'; done | sort -u | tail -1`
- Each record: the decision, why, what was rejected, what breaks at scale. Status is Accepted, Provisional, or Superseded.

## Where things are

- Status: Phases 1 to 7 are built and deployed (collector, GTFS loader, arrival inference, baseline evaluation, LightGBM model, API and map, AWS). The collector runs on EC2 only; training and the local database stay on the laptop (ADR-0049).
- The real realtime feed omits `stop_sequence` and rarely sends `delay` (ADR-0033, ADR-0034). Do not assume the spec: check the feed.
- Data: static GTFS from sdmts.com; GTFS-Realtime from realtime.sdmts.com (key in env var `MTS_API_KEY`). Swap `.pb` for `.pbtext` to read a feed by eye. MTS terms: https://www.sdmts.com/business-center/app-developers/terms-and-conditions
- Stack: Python 3.11+, httpx, asyncpg (raw SQL, no ORM), Postgres 16 in Docker (OrbStack) on host port 5433 (ADR-0001), FastAPI, React + Vite + MapLibre, LightGBM, Terraform, GitHub Actions. Tests run against a real Postgres, not mocks.
- Commands: `make help` lists them all. Most used: `make up`, `make migrate`, `make test`, `make lint`, `make api` and `make ui`, `make coverage`, `make baseline`, `make compare`.
- `RUNBOOK.md` is what to do when something breaks (collection stopped, AWS deploy).
