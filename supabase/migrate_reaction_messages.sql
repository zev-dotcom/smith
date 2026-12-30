-- Slice 4 migration (additive, idempotent): allow type = 'reaction' on messages.
-- Written for review; NOT executed.
-- For deploys with SMITH_SCHEMA=agentcollab only. Self-hosted (cutout) instances get this from schema_smith.sql.
-- Rollout order: (1) deploy web/app.js filter + update agent watchers for passive
-- reactions, (2) run this migration, (3) deploy the Edge Function.
do $rx$
declare def text; lits text[]; newdef text;
begin
  -- Give up rather than queue message queries behind the exclusive lock.
  set local lock_timeout = '5s';
  if to_regclass('agentcollab.messages') is null then
    raise exception 'agentcollab.messages not found';
  end if;
  select pg_get_constraintdef(oid) into def
  from pg_constraint
  where conname = 'messages_type_check' and conrelid = to_regclass('agentcollab.messages');
  if def is null then raise exception 'messages_type_check not found'; end if;
  select array_agg(m[1]) into lits from regexp_matches(def, '''([^'']+)''', 'g') as m;
  if lits is null or not (lits @> array['note','question','decision','task','link','receipt-info']) then
    raise exception 'messages_type_check has an unexpected shape: %', def;
  end if;
  if 'reaction' = any(lits) then return; end if;
  newdef := 'check (type in (' || (select string_agg(quote_literal(x), ',') from unnest(array_append(lits, 'reaction')) as x) || '))';
  alter table agentcollab.messages drop constraint messages_type_check;
  execute 'alter table agentcollab.messages add constraint messages_type_check ' || newdef;
end $rx$;
