# Status

**16 December 2026. Phase 2 nearly complete. The rest waits for real Airbnb and Vrbo feeds.**

| Feature | State |
|---|---|
| Download and import calendars | Done |
| Normalise to unavailable ranges | Done |
| Sync without duplicates | Done |
| Detect conflicts | Done. Reporting is Phase 3 |
| Changed and removed events | Done. Every release needs approval |
| Scheduled sync | Done. The host supplies the timer |
| Retries and recovery | Done |
| Stale feed detection | Done |
| History | Done |
| Several properties and sources | Done |
| Storage | In-memory and SQLite |
| Provider adapters | Not started: needs real feeds |
| Ready-made approval rule | Not started |
| Outbound feeds, loop prevention | Not started (Phase 3) |

## Known limits

- Never run against a real Airbnb or Vrbo feed. One public Google calendar has been downloaded and read.
- The CI workflow has not run on GitHub: the repository has not been pushed.
- Repeating events are reported, not expanded.
- Past blocks and old attempts are kept until the host deletes them.
- A file that is valid but has lost events in the middle looks complete. The lost events become release proposals, so nothing opens by itself.
- Two sources showing the same booking are reported as a conflict with `sameNights`. Telling copies from real clashes is Phase 3.
- A site that serves an old copy of its own calendar looks current.
- Downloads ignore proxy settings.

Not published, not deployed, and not used by any application.
