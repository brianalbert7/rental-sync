# Status

**16 December 2026. Phase 1 complete, waiting for review. Phase 2 not started.**

| Feature | State |
|---|---|
| Import calendar text | Done. Downloading is Phase 2 |
| Normalise to unavailable ranges | Done |
| Sync without duplicates | Done |
| Detect conflicts | Done. Reporting is Phase 3 |
| Changed and removed events | Done. Every release needs approval |
| Several properties and sources | Done: the caller names each source |
| Persistent storage | Interface and an in-memory version only |
| Scheduling, retries, stale feeds, history | Not started (Phase 2) |
| Outbound feeds, loop prevention | Not started (Phase 3) |

## Known limits

- Never run against a real Airbnb, Vrbo or other platform feed.
- The CI workflow has not run on GitHub: the repository has not been pushed.
- Repeating events are reported, not expanded.
- Blocks for past stays are kept. A host that wants them gone must delete them.
- A file that is valid but has lost events in the middle looks complete. The lost events become release proposals, so nothing opens by itself.
- Two sources showing the same booking are reported as a conflict with `sameNights`. Telling copies from real clashes is Phase 3.

Not published, not deployed, and not used by any application.
