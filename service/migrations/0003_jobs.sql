-- Milestone 3: sync requests become the job queue that workers take from.
--
-- A job is claimed with a lease: a random token and a time it runs out. A
-- worker renews the lease while it works. If the worker dies, the lease runs
-- out and another worker takes the job again. Every write a worker makes
-- checks its token first (a fencing token), so a worker that lost its lease,
-- because it was paused or cut off, can no longer change anything.

alter table sync_requests
  -- Who asked: a person through the API, or the schedule.
  add column origin text not null default 'api' check (origin in ('api', 'schedule')),
  -- Not before this time: retries wait here, with backoff.
  add column run_after timestamptz not null default now(),
  add column tries integer not null default 0 check (tries >= 0),
  add column lease_token uuid,
  add column lease_until timestamptz,
  -- Each failed try: when, which try and a code. Never a message, which can
  -- hold a calendar link.
  add column failures jsonb not null default '[]'::jsonb check (jsonb_typeof(failures) = 'array'),
  add constraint sync_requests_lease check ((status = 'running') = (lease_token is not null and lease_until is not null));

-- One job per source at a time: two workers never read the same calendar at
-- once, and a sync never races an approval of the same source.
create unique index sync_requests_one_running on sync_requests (source_id) where status = 'running';

-- What workers look for: waiting jobs whose time has come, oldest first.
create index sync_requests_ready on sync_requests (run_after, created_at) where status = 'queued';

-- Leases that may have run out.
create index sync_requests_leased on sync_requests (lease_until) where status = 'running';
