# Roadmap

Each phase ends with a review before the next one starts.

## Phase 1: Core (done)

Parsing, validation, nights, identity, sync planning, conflict detection, and the interfaces for input and storage.

## Phase 2: Fetching and state

- Secure download: HTTPS only; every address checked, at every redirect, against private networks; limits on time, size and redirects; a short response treated as a failure; links never logged
- Provider adapters for link formats, checked against real feeds used with their owners' permission
- Sync state: last success, last attempt, history
- Retries with growing, randomised delays; respect for `Retry-After`
- Stale feed detection and reconciliation
- Ready-made approval rules, such as "missing for 48 hours and not the whole feed"
- Decide from real feeds whether repeating events must be expanded

## Phase 3: Outbound and loops

- Outbound calendar with dates only, and no guest details
- Conflict reports
- Loop prevention: recognise our own events when another site sends them back
- Interactive demonstration with made-up data

## Phase 4: Release

- Versioning policy, changelog, release workflow, published package

## Phase 5: First host application

- Private adapter in Own Your Rental, tested in isolated staging first

## Not planned

Scraping, unofficial APIs, prices, messages, payments, or turning calendar events into reservations.
