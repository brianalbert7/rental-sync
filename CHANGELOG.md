# Changelog

Versions follow [Semantic Versioning](https://semver.org). [RELEASING.md](RELEASING.md) says what counts as a breaking change here.

## 0.1.0 (not released)

First version.

- Read iCalendar feeds into unavailable nights, with a list of every problem found.
- Reject a whole feed when its structure is damaged, including events nested in or run together with others.
- Plan changes so that new nights are blocked at once and nights open only when that exact release is approved.
- Download feeds safely: HTTPS only, no private addresses, limits on size, time and redirects.
- Retries, history and stale feed detection, driven by the host's own scheduler. Stale counts from the last complete read.
- Say which dates a problem is about, when they could be read.
- Stores in memory and in SQLite.
- Write one calendar for each other site, with dates only.
- Recognise our own events when they come back, and mark likely copies.
- Report conflicts.
