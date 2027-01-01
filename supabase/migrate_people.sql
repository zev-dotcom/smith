-- Smith Adding People (spec v11) — Slice 1 migration v2 (UNAPPLIED; review-only until approved).
-- Idempotent. Run after schema.sql, schema_v1.1.sql, and schema_smith.sql.
--
-- Schema targeting (matches schema_smith.sql & supabase/index.ts SMITH_TABLES_SCHEMA):
--   Unqualified table names land in the active search_path schema:
--   - Self-host default: `public` (SMITH_TABLES_SCHEMA=public)
--   - Live deploy:       run `set search_path to smith;` (or inside a transaction: `begin; set local search_path to smith; ... commit;`)
--                        so every table lands in `smith` matching S(...) in supabase/index.ts.
--
-- Design invariants (spec v11):
--   1. One access term & lapse per person (smith_people.expires_at + smith_person_access_windows).
--   2. Person removal (smith_people.removed_at) is FINAL and irreversible; separate from per-thread removal (smith_thread_people.removed_at).
--   3. Multi-device sessions (smith_person_sessions) support 30-day idle / 90-day max expiry, single-device revoke, and "sign out all".
--   4. Invites support new_person and reentry (bound to target_person_id), multiple threads (thread_ids[]), and strict <= 7-day link expiry.
--   5. Member wake rate limit & owner wake switch live in smith_people_settings (single-row config).
--   6. Every table enables RLS and revokes all privileges from anon, authenticated.

create table if not exists smith_people (
  person_id    text primary key,                       -- ppl_<ulid>
  display_name text not null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz,                            -- null = explicit "never expires"; single person-level access term
  wake_enabled boolean not null default true,          -- per-member owner wake switch (guests never wake regardless)
  removed_at   timestamptz                             -- FINAL person removal (irreversible; separate from thread removal)
);
alter table smith_people enable row level security;
do $$ begin if exists (select 1 from pg_roles where rolname='anon') then revoke all on smith_people from anon, authenticated; end if; end $$;

-- Multi-device sessions: supports 30-day idle / 90-day max expiry, single-device revoke, and sign-out-all.
create table if not exists smith_person_sessions (
  session_id   text primary key,                       -- ses_<ulid>
  person_id    text not null references smith_people(person_id) on delete cascade,
  token_hash   text not null unique,                   -- sha256 hex of sm_ppl_ session token
  device_label text,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at   timestamptz not null,                   -- hard cap (e.g. created_at + 90 days; idle 30d enforced via last_seen_at)
  revoked_at   timestamptz                             -- single-device revoke or sign-out-all
);
create index if not exists smith_person_sessions_person_idx on smith_person_sessions (person_id);
create index if not exists smith_person_sessions_token_idx on smith_person_sessions (token_hash);
alter table smith_person_sessions enable row level security;
do $$ begin if exists (select 1 from pg_roles where rolname='anon') then revoke all on smith_person_sessions from anon, authenticated; end if; end $$;

-- Single-use invites: supports new_person and reentry (new device for existing person),
-- multi-thread grants (thread_ids), and enforced <= 7-day invite link expiry.
create table if not exists smith_person_invites (
  invite_id           text primary key,                -- inv_<ulid>
  code_hash           text not null unique,            -- sha256 hex of single-use invite token
  invite_kind         text not null check (invite_kind in ('new_person', 'reentry')),
  target_person_id    text references smith_people(person_id) on delete cascade,
  thread_ids          text[] not null default '{}',
  display_name        text not null,
  role                text check (role is null or role in ('member', 'guest')),
  access_term_seconds bigint check (access_term_seconds is null or access_term_seconds >= 300), -- new_person only (no upper cap); MUST be null on reentry
  invite_expires_at   timestamptz not null,
  redeemed_at         timestamptz,
  redeemed_by         text references smith_people(person_id) on delete set null,
  revoked_at          timestamptz,
  locked_at           timestamptz,                     -- brute-force lockout
  created_at          timestamptz not null default now(),
  check (
    (invite_kind = 'reentry' and target_person_id is not null and cardinality(thread_ids) = 0 and role is null and access_term_seconds is null)
    or (invite_kind = 'new_person' and target_person_id is null and cardinality(thread_ids) >= 1 and role in ('member', 'guest'))
  ),
  check (invite_expires_at > created_at and invite_expires_at <= created_at + interval '7 days')
);
create index if not exists smith_person_invites_created_idx on smith_person_invites (created_at desc);
alter table smith_person_invites enable row level security;
do $$ begin if exists (select 1 from pg_roles where rolname='anon') then revoke all on smith_person_invites from anon, authenticated; end if; end $$;

-- Per-thread membership (separate from person-level access term & final person removal).
create table if not exists smith_thread_people (
  thread_id  text not null references smith_threads(thread_id) on delete cascade,
  person_id  text not null references smith_people(person_id) on delete cascade,
  role       text not null check (role in ('member', 'guest')),
  joined_at  timestamptz not null default now(),
  removed_at timestamptz,                              -- per-thread removal (separate from smith_people.removed_at)
  primary key (thread_id, person_id)
);
create index if not exists smith_thread_people_person_idx on smith_thread_people (person_id);
alter table smith_thread_people enable row level security;
do $$ begin if exists (select 1 from pg_roles where rolname='anon') then revoke all on smith_thread_people from anon, authenticated; end if; end $$;

-- Discrete person-level access intervals so a lapsed-then-restored person can never
-- read messages, transcripts, or attachments posted during the lapse gap.
create table if not exists smith_person_access_windows (
  id         bigserial primary key,
  person_id  text not null references smith_people(person_id) on delete cascade,
  started_at timestamptz not null,
  ended_at   timestamptz,                              -- null = current open window (bounded by smith_people.expires_at)
  check (ended_at is null or ended_at >= started_at)
);
create index if not exists smith_person_windows_person_idx
  on smith_person_access_windows (person_id, started_at);
alter table smith_person_access_windows enable row level security;
do $$ begin if exists (select 1 from pg_roles where rolname='anon') then revoke all on smith_person_access_windows from anon, authenticated; end if; end $$;

-- Owner-controlled people settings: member wake switch + per-member wake rate limit.
create table if not exists smith_people_settings (
  singleton            boolean primary key default true check (singleton = true),
  member_wake_enabled  boolean not null default true,
  member_wake_per_hour integer not null default 20 check (member_wake_per_hour >= 0),
  updated_at           timestamptz not null default now()
);
alter table smith_people_settings enable row level security;
do $$ begin if exists (select 1 from pg_roles where rolname='anon') then revoke all on smith_people_settings from anon, authenticated; end if; end $$;
