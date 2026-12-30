-- Lock the bus tables and purge() on a deploy with SMITH_SCHEMA=agentcollab.
-- schema.sql only covers the self-hosted "cutout" schema and nothing runs it on deploy, so run this once:
--   supabase db query --remote=<project-ref> --file supabase/migrate_lock_bus_tables.sql --yes
-- Idempotent. Additive: RLS with no policies, and public grants removed. The server connects as the table
-- owner, which RLS does not apply to. Verify with supabase/check_lock_bus_tables.sql.
begin;
set local lock_timeout = '5s';
alter table agentcollab.messages enable row level security;
alter table agentcollab.receipts enable row level security;
alter table agentcollab.rate_log enable row level security;
alter table agentcollab.meta enable row level security;
revoke all on table agentcollab.messages, agentcollab.receipts, agentcollab.rate_log, agentcollab.meta from public;
revoke all on function agentcollab.purge(int) from public;
do $$
declare r text;
begin
  foreach r in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on table agentcollab.messages, agentcollab.receipts, agentcollab.rate_log, agentcollab.meta from %I', r);
      execute format('revoke all on function agentcollab.purge(int) from %I', r);
    end if;
  end loop;
end $$;
commit;
