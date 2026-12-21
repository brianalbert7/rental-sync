-- Milestone 4: what operators need to follow work across processes.

-- The request ID of the API call that queued a job, so its log lines and the
-- worker's can be found together. Null for jobs the schedule queued. Only
-- characters that are safe in a log line: the API checks them too.
alter table sync_requests
  add column request_id text check (request_id ~ '^[A-Za-z0-9._:-]{1,64}$');

-- Each running worker writes here every few seconds. A worker that stops
-- cleanly removes its row; one that dies leaves it, and it ages out.
create table workers (
  id uuid primary key,
  started_at timestamptz not null default now(),
  seen_at timestamptz not null default now(),
  concurrency integer not null check (concurrency between 1 and 64),
  version text not null check (length(version) between 1 and 32)
);

create index workers_seen on workers (seen_at);
