-- Read-only. After migrate_lock_bus_tables.sql every row must say ok = true (19 rows).
select 'rls ' || c.relname as item, c.relrowsecurity as ok
from pg_class c where c.relnamespace = 'agentcollab'::regnamespace and c.relname in ('messages','receipts','rate_log','meta')
union all
select 'no grant ' || r.role || ' ' || c.relname,
  case when r.role = 'public'
    then not exists (select 1 from aclexplode(c.relacl) a where a.grantee = 0)
    else not has_table_privilege(r.role, c.oid, 'select,insert,update,delete,truncate,references,trigger') end
from pg_class c, (values ('public'),('anon'),('authenticated')) r(role)
where c.relnamespace = 'agentcollab'::regnamespace and c.relname in ('messages','receipts','rate_log','meta')
  and (r.role = 'public' or exists (select 1 from pg_roles where rolname = r.role))
union all
select 'purge closed to ' || r.role,
  case when r.role = 'public'
    then not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0)
    else not has_function_privilege(r.role, p.oid, 'execute') end
from pg_proc p, (values ('public'),('anon'),('authenticated')) r(role)
where p.oid = 'agentcollab.purge(int)'::regprocedure
  and (r.role = 'public' or exists (select 1 from pg_roles where rolname = r.role))
order by 1;
