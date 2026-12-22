# Proposal 0001: let a person say "this is a real booking"

**Status: proposed, not built.** For review before any production integration. Nothing here changes the service until it is approved.

## The limitation

When a source has `copiesImports` on, the library marks a *new* block that holds only nights the service was already sending to that site as a **likely copy** of our own calendar (ARCHITECTURE.md, decision 18). A marked block still closes its nights here, and shows in `/conflicts` with `likelyCopy: true`, but it is **not published** to the other sites. That is what stops two sites from keeping a cancelled stay alive between them.

The mark is a guess from timing, and it can be wrong. A real guest can book on Vrbo, inside nights we were sending to Vrbo, before Vrbo imported them: the overlap the refresh delay allows. That real booking is then marked, and Airbnb is not told about it.

Today a person can see this (`suspectedCopy` on the block, `likelyCopy` on the conflict) but **cannot correct it for that one booking**. What exists:

| Way out | Effect | Cost |
|---|---|---|
| Wait | The mark clears at the first read at least 6 hours (`graceMs`) after the nights stop being sent | See below: the booking is unpublished for those hours |
| Turn `copiesImports` off for the source | Every mark of that source is ignored at once, so the booking is published immediately (since milestone 7's review fix) | Coarse: real copies from that site are published too, and can keep a cancelled stay alive until a second approval |
| Disable the source | Same as above, and the source stops being read | Coarse, and the source goes stale |

The library already has the precise tool: `echoes.verdict(key)` returns `"own"` or `"copy"` for one block. The service does not expose it.

### How bad is it?

- **When it actually hurts:** while the overlapping original block (say the Airbnb stay) is still held, its own nights go to every other site anyway, so nothing is exposed. The exposure starts when that original is released (a cancellation, after approval): from then until the mark clears, at the first read at least 6 hours later, the real Vrbo booking's nights are in no other site's calendar, and another site may sell them.
- **Direction of the error:** a wrong mark makes the service *publish less*, the unsafe direction for double bookings. It never opens a night here: the nights stay held, and the conflict stays listed.
- **How likely:** only for sources an operator flagged `copiesImports`, only for a booking made inside the refresh gap entirely on nights we were sending to that site (a real double booking), and then only after the other stay is cancelled and its release approved.
- **Visibility:** good. The conflict is listed, and marked as a likely copy.
- **Workaround:** exists and is immediate (turn `copiesImports` off), but coarse.

**Verdict:** acceptable for a synthetic reference service. Not acceptable for production with real owners, where a person who sees a conflict must be able to fix it for that booking alone, in one step, without weakening loop protection for everything else.

## Proposal: an "own" verdict, and nothing else

```
POST /v1/properties/{p}/sources/{name}/blocks/{blockId}/verdicts
{ "verdict": "own", "nights": [{ "start": "2027-07-02", "end": "2027-07-04" }] }
→ 202, a queued request, like an approval
```

### Scope, kept narrow on purpose

1. **Only `"own"`** ("this is a real booking"). It makes the service publish *more*, the conservative direction. `"copy"` would hide a booking from the other sites on a person's word. It is left out until there is a case for it and a review of its risks.
2. **Exact, like an approval.** The request names the block *and* the nights the person saw. The worker applies it only if the block is still marked, and still holds exactly those nights from today on (nights that have passed since are ignored, as approvals do). Otherwise it does nothing and records why. A block that changed since is a new question.
3. **Carried out by the worker, under the job's lease,** like an approval: a new job kind `verdict` in `sync_requests`, with the block ID and the nights. The API's `blockId` is a hash (`blk_…`, [ids.ts](../src/api/ids.ts)) because the feed's own event key can name a guest, so the worker first maps it back to the key among the source's stored blocks. It then reads the calendar as usual and passes `echoes.verdict = (key) => key === thatKey ? "own" : undefined` for that one sync. So the planner, the revision check and the lease fence all apply unchanged, and there is still one writer per source.
4. **A failed read applies nothing.** The verdict reaches the block only through `planSync`, and a `rejected` or `unavailable` read plans nothing. The job then retries with the usual policy (`DEFAULT_RETRIES`); if every try fails it ends `failed` with the outcome `read-failed`, and the person asks again once the calendar reads.
5. **Permanent by the library's own rule, and so not undoable.** Once unmarked, a block that was there before is "the original" and is never marked again (decision 18), so the verdict needs no storage of its own. With "copy" out of scope, there is no way back short of removing the source: that is why it must be a deliberate, recorded act.
6. **Audited.** The request row keeps which request asked (its request ID; API tokens carry no personal identity), when, the nights, and the outcome (`applied`, `not-marked`, `changed`, `read-failed`).
7. **Idempotent.** It takes an `Idempotency-Key`. A second verdict for the same block while one is queued joins it, like a second approval (this needs its own unique index, below).

### Also

- **`suspectedCopy` and `likelyCopy` should mean "not published".** Today the block list (`suspectedCopy`) and the conflict list (`likelyCopy`, from the library's `findConflicts`) show the stored mark even when the service ignores it (source disabled, or `copiesImports` off). Report it only when it is honoured, so the API never claims a booking is hidden when it is not.

### What it does not change

- Releases: unaffected. An "own" verdict opens no night: it only stops hiding one.
- Loop protection for every other block of the source: unchanged.
- The library: no change. `verdict` exists and is tested there.

### Risks

| Risk | Mitigation |
|---|---|
| A true copy is declared "own", and is then published back to the site it came from, which can keep a cancelled stay alive | It still needs an approved release to free the nights, as any loop does here, and the conflict view shows both. The verdict is a person's decision, recorded with its time and request ID. It cannot be undone (scope point 5), so the API documentation and any approval screen must say so |
| An old worker, during a rolling release, takes a `verdict` job | Today's worker treats every kind other than `approve` as a plain sync ([worker.ts](../src/jobs/worker.ts)), so it would finish the job as done and the verdict would be lost silently. See the release order below |
| Racing a read that changes the block | The exact-nights check, as for approvals |
| A misdirected verdict (wrong source or property) | The block ID is a hash scoped to the source, so 404 |

### Tests it would need

- A wrongly marked booking (the milestone 7 scenario): the verdict publishes it at the next job, and it stays published after later reads, the grace period, and a restart.
- A stale verdict (the block's nights changed) does nothing, and records `changed`.
- A verdict for an unmarked block does nothing, and records `not-marked`.
- Twenty verdicts at once: one job, applied once.
- A calendar that fails to read: the verdict is retried, then ends `read-failed`; nothing is applied from a failed read.
- Forged, misdirected and replayed verdicts do nothing. Add them to milestone 6's random search, whose ledger already checks every night.
- `suspectedCopy` is false whenever the mark is ignored.
- Nothing in the request or its log lines names a guest or a link.

### Schema change

A new migration (`0006`), all additive:

- `sync_requests`: allow `'verdict'` in the `kind` check, and add `block_key_hash text` and `nights jsonb`. The existing check `(kind = 'approve') = (release_id is not null)` stays; add `(kind = 'verdict') = (block_key_hash is not null and nights is not null)`.
- A partial unique index, like `sync_requests_one_queued_approval`: `(source_id, block_key_hash) where status = 'queued' and kind = 'verdict'`, so concurrent verdicts for one block join one job.

### Release order

1. Make workers refuse job kinds they do not know (end the job `failed` with `unknown-kind`, never run it as a sync), and release that first.
2. Release the migration and the new workers.
3. Only then expose the route.

This is also the first concrete case of the rolling-release gap already recorded in [DEPLOYMENT.md](../DEPLOYMENT.md).

### Size

One route, one schema, one migration, the job kind in the queue and in the worker's `#run` (next to approvals), the worker change in step 1 of the release order, and the tests above: about two days' work.

## Decision needed

Approve, change or reject the scope above, in particular:

1. **"own" only**, with "copy" left out.
2. **Through the job queue**, rather than writing the block directly from the API.
