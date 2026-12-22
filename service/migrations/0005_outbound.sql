-- Milestone 7: calendars the service publishes for other sites to import.
-- Never edit this file once committed: add a new one.

-- One calendar per site that imports it. The link's secret is stored only as
-- its SHA-256: a stolen database does not give anyone the feeds.
create table outbound_calendars (
  id uuid primary key default gen_random_uuid(),
  property_id text not null check (property_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  -- The source that reads this calendar's site, so that site is never sent its
  -- own nights. Null for a calendar app or a site the service does not read.
  -- The API refuses to remove a source while a working calendar is for it; a
  -- stopped calendar outlives its source, so its ID is still recognised.
  destination text references sources (id) on delete set null,
  -- Public: it is inside every event ID, so the service can recognise its own
  -- events when a site sends them back. Kept when the secret is replaced, so
  -- the events keep their IDs. Never the secret, never a property's name.
  calendar_id text not null unique check (calendar_id ~ '^[a-z0-9-]{8,36}$'),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  token_changed_at timestamptz not null default now(),
  -- Stopped calendars are kept, so their events are still recognised if a
  -- site keeps sending them back for a while.
  revoked_at timestamptz,
  -- When a site last fetched it, at most once a minute, so an operator can
  -- see a site that stopped refreshing.
  last_served_at timestamptz,
  constraint outbound_destination_in_property
    check (destination is null or split_part(destination, '/', 1) = property_id)
);

-- At most one working calendar for each site: two would only differ in their
-- secret, and the old one is replaced instead.
create unique index outbound_one_per_destination on outbound_calendars (destination)
  where revoked_at is null and destination is not null;
create index outbound_by_property on outbound_calendars (property_id, created_at);

-- A site that puts what it imports into its own calendar under new IDs. The
-- library then marks such copies and leaves them out of every calendar it
-- publishes, so two sites cannot keep a cancelled stay alive between them.
-- Off unless an operator knows the site does this: see ARCHITECTURE.md, 18.
alter table sources add column copies_imports boolean not null default false;
