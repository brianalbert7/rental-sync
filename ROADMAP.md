# Roadmap

Each phase ends with a review before the next one starts.

## Phase 1: Core (done)

Parsing, validation, nights, identity, sync planning, conflict detection, and the interfaces for input and storage.

## Phase 2: Fetching and state (nearly done)

Done: secure download, sync state and history, retries, stale feed detection, scheduling, previews, and a SQLite store.

Left, because each needs real feeds used with their owners' permission:

- Provider adapters: which hosts each platform's links use, and anything odd about its events
- Whether repeating events must be expanded
- A ready-made approval rule, such as "missing for 48 hours and not the whole feed"

## Phase 3: Outbound and loops (done)

- Outbound calendar with dates only, and no guest details
- Conflict reports
- Loop prevention: recognise our own events when another site sends them back
- Interactive demonstration with made-up data

Still to confirm with real feeds: whether any platform exports the nights it imported, and under which IDs.

## Phase 4: Release (prepared)

Done: versioning policy, changelog, release workflow, public API check, private data check, schema version for SQLite.

Left, because each needs the owner's decision: the public repository, the first run of CI on GitHub, and the first version on npm.

## Phase 5: First host application

- Private adapter in Own Your Rental, tested in isolated staging first

## Not planned

Scraping, unofficial APIs, prices, messages, payments, or turning calendar events into reservations.
