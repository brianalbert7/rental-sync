# Status

**16 December 2026. Phase 4 prepared; nothing published. Two Phase 2 items and all provider behaviour wait for real Airbnb and Vrbo feeds.**

| Feature | State |
|---|---|
| Download and import calendars | Done |
| Normalise to unavailable ranges | Done |
| Sync without duplicates | Done |
| Detect and report conflicts | Done |
| Changed and removed events | Done. Every release needs approval |
| Scheduled sync | Done. The host supplies the timer |
| Retries and recovery | Done |
| Stale feed detection | Done |
| History | Done |
| Several properties and sources | Done |
| Storage | In-memory and SQLite |
| Provider adapters | Not started: needs real feeds |
| Ready-made approval rule | Not started |
| Outbound calendars | Done. The host serves them |
| Loop prevention | Done, and tested with simulated sites only |
| Release workflow, API and privacy checks | Written and rehearsed locally. Never run on GitHub |
| Interactive demo | Done: `npm run demo` |

## Known limits

- Never run against a real Airbnb or Vrbo feed. One public Google calendar has been downloaded and read.
- The CI and release workflows have not run on GitHub: the repository has not been pushed.
- Repeating events are reported, not expanded.
- Past blocks and old attempts are kept until the host deletes them.
- A file that is valid but has lost events in the middle looks complete. The lost events become release proposals, so nothing opens by itself.
- Telling a copy from a real clash is a guess based on timing. Both are always reported. See decision 18 in [ARCHITECTURE.md](ARCHITECTURE.md).
- A site that serves an old copy of its own calendar looks current.
- Downloads ignore proxy settings.

Not published, not deployed, and not used by any application.
