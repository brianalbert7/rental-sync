-- What the API needs. Never edit this file once committed: add a new one.

-- Every source belongs to a property, which is what availability and
-- conflicts are about. Existing IDs are "property/name", so the property is
-- the part before the first slash.
alter table sources add column property_id text;
update sources set property_id = split_part(id, '/', 1);
alter table sources
  alter column property_id set not null,
  add constraint sources_property_id_check
    check (property_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  -- A source's ID starts with its property's, so it can never move to another.
  add constraint sources_id_in_property check (split_part(id, '/', 1) = property_id),
  -- Sites refresh their own calendars every 30 minutes to 3 hours, so reading
  -- more often than every 15 minutes gains nothing and looks like abuse.
  add column every_minutes integer not null default 60
    check (every_minutes between 15 and 1440),
  add column enabled boolean not null default true;

create index sources_by_property on sources (property_id, id);

-- Requests to read a source now, or to apply one approved release. The worker
-- (milestone 3) carries them out; the API only records them.
create table sync_requests (
  id uuid primary key default gen_random_uuid(),
  source_id text not null references sources (id) on delete cascade,
  kind text not null check (kind in ('sync', 'approve')),
  -- For 'approve': the API's ID of the release, never the library's, which
  -- holds the event's UID.
  release_id text check ((kind = 'approve') = (release_id is not null)),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'done', 'failed')),
  outcome jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

-- At most one waiting request of each kind for a source, or for a release:
-- asking twice while one waits returns the one already waiting.
create unique index sync_requests_one_queued_sync on sync_requests (source_id)
  where status = 'queued' and kind = 'sync';
create unique index sync_requests_one_queued_approval on sync_requests (source_id, release_id)
  where status = 'queued' and kind = 'approve';
create index sync_requests_by_source on sync_requests (source_id, created_at desc);

-- Answers to requests sent with an Idempotency-Key, so a retry gets the same
-- answer instead of doing the work twice. Kept for 24 hours.
create table idempotency_keys (
  -- A hash of the API token, so two clients cannot read each other's answers.
  credential text not null,
  key text not null,
  method text not null,
  path text not null,
  -- The request body's SHA-256: the same key with another body is refused.
  body_sha256 text not null,
  status integer not null,
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (credential, key)
);

create index idempotency_keys_by_age on idempotency_keys (created_at);
