// Real PostgreSQL 16 integration test for People Slice 2 against the actual
// route() handlers in supabase/index.ts + supabase/migrate_people.sql + rollback_people.sql.
//
// Safety guard: refuses to run unless SUPABASE_DB_URL targets localhost/127.0.0.1
// AND the database name contains "test" or "scratch".
//
// Run with:
//   SMITH_TEST_NO_SERVE=1 CUTOUT_TOKEN=legacy_test_tok \
//   SUPABASE_DB_URL=postgresql://postgres:testpass@127.0.0.1:55432/smith_test \
//   deno test --no-check --allow-env --allow-read --allow-net tests/people_slice2_realdb_test.ts

import postgres from "npm:postgres@3.4.5";
import { __setTestOverrides, route } from "../supabase/index.ts";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error("Assertion failed: " + msg);
}
function assertEq<T>(actual: T, expected: T, msg: string): void {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function assertScratchDbUrl(raw: string | undefined): string {
  if (!raw) throw new Error("Refusing to run: SUPABASE_DB_URL is not set");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Refusing to run: SUPABASE_DB_URL is not a valid URL");
  }
  const host = u.hostname.toLowerCase();
  const dbName = u.pathname.replace(/^\//, "").toLowerCase();
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const isScratchName = dbName.includes("test") || dbName.includes("scratch");
  if (!isLocal || !isScratchName) {
    throw new Error(
      `Refusing to run destructive real-DB test against non-scratch target (host=${host}, db=${dbName}). ` +
        `Target must be localhost/127.0.0.1 with 'test' or 'scratch' in database name.`,
    );
  }
  return raw;
}

const DB_URL = assertScratchDbUrl(Deno.env.get("SUPABASE_DB_URL"));
const OWNER_TOKEN = "sm_own_realdb_owner_token_001";
const AGENT_TOKEN = "sm_agt_realdb_agent_token_001";
const OWNER_HASH = await sha256Hex(OWNER_TOKEN);
const AGENT_HASH = await sha256Hex(AGENT_TOKEN);

async function call(method: string, path: string, token: string | null, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new Request(`http://localhost${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const out = await route(req, "127.0.0.1");
  const text = await out.res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: out.res.status, json, text };
}

Deno.test({
  name: "Real Postgres 16: People Slice 2 end-to-end (migration, SQL constraints, handlers, tx restore, rollback)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const sql = postgres(DB_URL, { max: 1, onnotice: () => {} });
    const appSql = postgres(DB_URL, { max: 5, onnotice: () => {} });
    __setTestOverrides({ sql: appSql });
    try {
      // 1. Reset scratch database cleanly
      await sql.unsafe(`drop schema if exists cutout cascade;`);
      const existingSmithTables = await sql<{ tablename: string }[]>`
        select tablename from pg_tables
        where schemaname = 'public' and tablename like 'smith\_%'
      `;
      for (const r of existingSmithTables) {
        await sql.unsafe(`drop table if exists public."${r.tablename}" cascade;`);
      }

      // 2. Apply base schemas + Slice 1 migration (twice to verify idempotency)
      const schemaLocal = await Deno.readTextFile("tests/schema_local.sql");
      const schemaV11 = await Deno.readTextFile("supabase/schema_v1.1.sql");
      const schemaSmith = await Deno.readTextFile("supabase/schema_smith.sql");
      const migratePeople = await Deno.readTextFile("supabase/migrate_people.sql");
      const rollbackPeople = await Deno.readTextFile("supabase/rollback_people.sql");

      await sql.unsafe(schemaLocal);
      await sql.unsafe(schemaV11);
      await sql.unsafe(schemaSmith);
      await sql.unsafe(`alter table cutout.rate_log add column if not exists identity text not null default '';`);
      await sql.unsafe(migratePeople);
      // Idempotency check: second run must succeed cleanly
      await sql.unsafe(migratePeople);

      // 3. Seed owner, agent, and 2 threads in Postgres
      await sql`
        insert into public.smith_owner (id, token_hash)
        values (1, ${OWNER_HASH})
        on conflict (id) do update set token_hash = excluded.token_hash
      `;
      await sql`
        insert into public.smith_agents (agent_id, display_name, token_hash)
        values ('koda', 'Koda', ${AGENT_HASH})
      `;
      await sql`
        insert into public.smith_threads (thread_id, name, created_by)
        values ('th_1', 'Thread One', 'owner'), ('th_2', 'Thread Two', 'owner')
      `;

      // 4. Owner-only gate: agent rejected
      const agtRes = await call("POST", "/v1/owner/people/invites", AGENT_TOKEN, {
        invite_kind: "new_person",
        display_name: "Maya",
        role: "member",
        thread_ids: ["th_1"],
        link_ttl_seconds: 3600,
        never_expires: true,
      });
      assertEq(agtRes.status, 403, "agent cannot create person invite");

      // 5. SQL CHECK constraint verification directly in Postgres:
      //    (a) reentry with thread_ids or role MUST be rejected by DB constraint
      //    (b) invite_expires_at > created_at + 7 days MUST be rejected by DB constraint
      let checkFailedReentry = false;
      try {
        await sql`
          insert into public.smith_person_invites
            (invite_id, code_hash, invite_kind, target_person_id, thread_ids, display_name, role, access_term_seconds, invite_expires_at)
          values
            ('inv_bad_check', 'hash_bad_1', 'reentry', null, array['th_1'], 'Bad', 'member', null, now() + interval '1 hour')
        `;
      } catch {
        checkFailedReentry = true;
      }
      assert(checkFailedReentry, "DB CHECK constraint blocks malformed reentry invite");

      let checkFailedTtl = false;
      try {
        await sql`
          insert into public.smith_person_invites
            (invite_id, code_hash, invite_kind, target_person_id, thread_ids, display_name, role, access_term_seconds, invite_expires_at)
          values
            ('inv_bad_ttl', 'hash_bad_2', 'new_person', null, array['th_1'], 'BadTTL', 'member', null, now() + interval '8 days')
        `;
      } catch {
        checkFailedTtl = true;
      }
      assert(checkFailedTtl, "DB CHECK constraint blocks invite_expires_at > 7 days");

      // 6. Invite create + revoke -> redeem returns 410
      const invRevoke = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "new_person",
        display_name: "RevokedUser",
        role: "member",
        thread_ids: ["th_1"],
        link_ttl_seconds: 3600,
        never_expires: true,
      });
      assertEq(invRevoke.status, 201, "create invite to revoke");
      const revRes = await call("DELETE", `/v1/owner/people/invites/${invRevoke.json.invite_id}`, OWNER_TOKEN);
      assertEq(revRes.status, 200, "revoke invite");
      const redRev = await call("POST", "/v1/people/redeem", null, { code: invRevoke.json.code });
      assertEq(redRev.status, 410, "revoked invite cannot be redeemed");

      // 7. Create & redeem finite-term new_person across 2 threads; verify single-use 410
      const inv1 = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "new_person",
        display_name: "Nora",
        role: "member",
        thread_ids: ["th_1", "th_2"],
        link_ttl_seconds: 3600,
        access_term_seconds: 86400 * 7,
      });
      assertEq(inv1.status, 201, "create finite new_person invite");

      const red1 = await call("POST", "/v1/people/redeem", null, { code: inv1.json.code, device_label: "Laptop" });
      assertEq(red1.status, 200, "redeem finite invite");
      assert(String(red1.json.token).startsWith("sm_ppl_"), "token has sm_ppl_ prefix");
      const pid = red1.json.person_id as string;
      const sid1 = red1.json.session_id as string;
      const origExpires = red1.json.expires_at as string;

      const redDup = await call("POST", "/v1/people/redeem", null, { code: inv1.json.code });
      assertEq(redDup.status, 410, "single-use invite refuses second redeem");

      const tpRows = await sql`select thread_id, role, removed_at from public.smith_thread_people where person_id = ${pid} order by thread_id`;
      assertEq(tpRows.length, 2, "persisted 2 thread memberships");
      const winRows1 = await sql`select started_at, ended_at from public.smith_person_access_windows where person_id = ${pid}`;
      assertEq(winRows1.length, 1, "persisted 1 open access window");
      assertEq(winRows1[0].ended_at, null, "initial access window is open");

      // 8. Session-only reentry: rejects thread_ids/role/term (422), valid reentry binds to same person without touching term/windows/threads
      const badRe = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "reentry",
        target_person_id: pid,
        thread_ids: ["th_1"],
        link_ttl_seconds: 3600,
      });
      assertEq(badRe.status, 422, "reentry rejects thread_ids");

      const okRe = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "reentry",
        target_person_id: pid,
        link_ttl_seconds: 3600,
      });
      assertEq(okRe.status, 201, "create session-only reentry invite");
      const redRe = await call("POST", "/v1/people/redeem", null, { code: okRe.json.code, device_label: "iPad" });
      assertEq(redRe.status, 200, "redeem session-only reentry");
      assertEq(redRe.json.person_id, pid, "reentry binds to same person");
      assertEq(Date.parse(redRe.json.expires_at), Date.parse(origExpires), "reentry leaves expires_at unchanged");
      const sid2 = redRe.json.session_id as string;
      assert(sid2 !== sid1, "reentry creates distinct session");

      const winRows2 = await sql`select * from public.smith_person_access_windows where person_id = ${pid}`;
      assertEq(winRows2.length, 1, "reentry leaves windows unchanged");

      // 9. Restore refused on ACTIVE person (422)
      const badRestoreActive = await call("POST", `/v1/owner/people/${pid}/restore`, OWNER_TOKEN, { access_term_seconds: 86400 });
      assertEq(badRestoreActive.status, 422, "restore refused while active");

      // 10. Create a pending reentry invite while active, then lapse person in Postgres
      const pendingBeforeLapse = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "reentry",
        target_person_id: pid,
        link_ttl_seconds: 3600,
      });
      assertEq(pendingBeforeLapse.status, 201, "pending reentry invite created before lapse");

      const joinedDate = new Date(Date.now() - 7200_000);
      const lapseDate = new Date(Date.now() - 3600_000);
      await sql`update public.smith_people set created_at = ${joinedDate}, expires_at = ${lapseDate} where person_id = ${pid}`;
      await sql`update public.smith_person_access_windows set started_at = ${joinedDate} where person_id = ${pid}`;

      // Reentry create & redeem both refused (403) while lapsed
      const reWhileLapsed = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "reentry",
        target_person_id: pid,
        link_ttl_seconds: 3600,
      });
      assertEq(reWhileLapsed.status, 403, "reentry create refused while lapsed");

      const redeemWhileLapsed = await call("POST", "/v1/people/redeem", null, { code: pendingBeforeLapse.json.code });
      assertEq(redeemWhileLapsed.status, 403, "reentry redeem refused while lapsed");

      // 11. Restore lapsed person in real sql.begin() transaction:
      //     closes old window at exact lapse instant, opens new window, revokes ALL prior sessions & pending reentry invites
      const restore = await call("POST", `/v1/owner/people/${pid}/restore`, OWNER_TOKEN, { access_term_seconds: 86400 * 7 });
      assertEq(restore.status, 200, "restore lapsed person succeeds");
      assertEq(restore.json.sessions_revoked, true, "restore reports sessions_revoked=true");

      const sessAfterRestore = await sql`select session_id, revoked_at from public.smith_person_sessions where person_id = ${pid}`;
      assertEq(sessAfterRestore.length, 2, "2 prior sessions exist");
      assert(sessAfterRestore.every((s) => s.revoked_at !== null), "all prior sessions revoked in restore tx");

      const [pendingInvRow] = await sql`
        select revoked_at from public.smith_person_invites where invite_id = ${pendingBeforeLapse.json.invite_id}
      `;
      assert(pendingInvRow.revoked_at !== null, "pending reentry invite revoked in restore tx");

      const winRows3 = await sql`
        select started_at, ended_at from public.smith_person_access_windows
        where person_id = ${pid} order by id asc
      `;
      assertEq(winRows3.length, 2, "restore creates 2 discrete access windows");
      assert(Math.abs(new Date(winRows3[0].ended_at).getTime() - lapseDate.getTime()) < 5, "window 1 closed at exact lapse instant");
      assertEq(winRows3[1].ended_at, null, "window 2 open");

      // 12. Per-thread removal vs FINAL person removal (cancels pending reentry invites)
      const rmThr = await call("DELETE", `/v1/owner/threads/th_2/people/${pid}`, OWNER_TOKEN);
      assertEq(rmThr.status, 200, "per-thread removal succeeds");
      const [th2Row] = await sql`select removed_at from public.smith_thread_people where thread_id = 'th_2' and person_id = ${pid}`;
      assert(th2Row.removed_at !== null, "th_2 membership marked removed");

      const pendingBeforeRemove = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "reentry",
        target_person_id: pid,
        link_ttl_seconds: 3600,
      });
      assertEq(pendingBeforeRemove.status, 201, "pending reentry invite created before final removal");

      const rmPpl = await call("DELETE", `/v1/owner/people/${pid}`, OWNER_TOKEN);
      assertEq(rmPpl.status, 200, "final person removal succeeds");
      const [invCancelled] = await sql`
        select revoked_at from public.smith_person_invites where invite_id = ${pendingBeforeRemove.json.invite_id}
      `;
      assert(invCancelled.revoked_at !== null, "final removal cancels pending reentry invites");

      const restoreRemoved = await call("POST", `/v1/owner/people/${pid}/restore`, OWNER_TOKEN, { never_expires: true });
      assertEq(restoreRemoved.status, 403, "removed person cannot be restored");

      // 13. Rollback check: rollback_people.sql drops all 6 people tables and leaves existing Smith tables intact
      await sql.unsafe(rollbackPeople);
      const remainingPeople = await sql<{ tablename: string }[]>`
        select tablename from pg_tables
        where schemaname = 'public'
          and tablename in ('smith_people','smith_person_sessions','smith_person_invites','smith_thread_people','smith_person_access_windows','smith_people_settings')
      `;
      assertEq(remainingPeople.length, 0, "rollback_people.sql dropped all 6 people tables");
      const survivingThreads = await sql`select thread_id from public.smith_threads order by thread_id`;
      assertEq(survivingThreads.length, 2, "existing smith_threads untouched by rollback");
    } finally {
      await appSql.end({ timeout: 2 });
      await sql.end({ timeout: 2 });
    }
  },
});
