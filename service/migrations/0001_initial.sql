-- The first tables. Never edit this file once committed: add a new one.
-- migrations.lock holds each file's SHA-256, and a test compares them.

-- What the library's BlockStore and HistoryStore keep, one row per source ID.
-- Kept apart from `sources` on purpose: the library knows only source IDs, and
-- its stores accept any ID, as the shared store tests expect.
create table sync_sources (
  source_id text primary key,
  -- Moves with every commit. Optimistic concurrency: a commit names the
  -- revision it loaded, and does nothing if another commit came first.
  revision bigint not null default 0,
  -- The library's SourceState, as JSON. Null until the first attempt.
  state jsonb
);

create table blocks (
  source_id text not null references sync_sources (source_id),
  key text not null,
  -- The library's values, stored as they are. A datemultirange would join
  -- ranges that touch, and the library keeps them apart.
  ranges jsonb not null check (jsonb_typeof(ranges) = 'array'),
  pending_release jsonb,
  echo jsonb,
  primary key (source_id, key)
);

create table attempts (
  id bigint generated always as identity primary key,
  source_id text not null references sync_sources (source_id),
  attempt jsonb not null
);

-- "The latest attempts of a source", newest first.
create index attempts_by_source on attempts (source_id, id desc);

-- The calendars the service reads. The link is a credential: only its
-- encrypted form is stored, with the version of the key that encrypted it.
create table sources (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9._/-]{0,127}$'),
  time_zone text not null check (length(time_zone) between 1 and 64),
  -- 12 bytes of IV, 16 of authentication tag, then the encrypted link.
  link_ciphertext bytea not null check (octet_length(link_ciphertext) > 28),
  link_key_version integer not null check (link_key_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
