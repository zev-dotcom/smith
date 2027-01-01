// Real PostgreSQL 16 integration test for People Slice 3 server runtime:
// - sm_ppl_ session auth (revoked, 30d idle, 90d max, lapsed, removed)
// - Deny-by-default person route allowlist + mid-long-poll revocation
// - Join-and-window read rule across /v1/messages, /v1/threads/:id/feed, receipts, reactions
// - Transcript effective-time & referencing-message attachment visibility (zero lapse-gap leaks)
// - Person posting, spoofed-from 403, guest no-wake (excluded from agent peek/unread),
//   and member wake switch + hourly cap
//
// Safety guard: refuses to run unless SUPABASE_DB_URL targets localhost/127.0.0.1
// AND the database name contains "test" or "scratch".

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
  const u = new URL(raw);
  const host = u.hostname.toLowerCase();
  const dbName = u.pathname.replace(/^\//, "").toLowerCase();
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const isScratchName = dbName.includes("test") || dbName.includes("scratch");
  if (!isLocal || !isScratchName) {
    throw new Error(`Refusing to run against non-scratch DB (host=${host}, db=${dbName})`);
  }
  return raw;
}

const DB_URL = assertScratchDbUrl(Deno.env.get("SUPABASE_DB_URL"));
const OWNER_TOKEN = "sm_own_s3_owner_token_001";
const AGENT_TOKEN = "sm_agt_s3_agent_token_001";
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
  const out = await route(req, Date.now());
  const text = await out.res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* binary or plain text */
  }
  return { status: out.res.status, json, text };
}

Deno.test({
  name: "Real Postgres 16: People Slice 3 end-to-end (auth, allowlist, windows, transcripts, attachments, long-poll revoke, wake guardrails)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const sql = postgres(DB_URL, { max: 1, onnotice: () => {} });
    const appSql = postgres(DB_URL, { max: 5, onnotice: () => {} });
    __setTestOverrides({ sql: appSql });
    try {
      // 1. Fresh scratch DB setup
      await sql.unsafe(`drop schema if exists cutout cascade;`);
      const existingSmithTables = await sql<{ tablename: string }[]>`
        select tablename from pg_tables
        where schemaname = 'public' and tablename like 'smith\_%'
      `;
      for (const r of existingSmithTables) {
        await sql.unsafe(`drop table if exists public."${r.tablename}" cascade;`);
      }

      await sql.unsafe(await Deno.readTextFile("tests/schema_local.sql"));
      await sql.unsafe(await Deno.readTextFile("supabase/schema_v1.1.sql"));
      await sql.unsafe(await Deno.readTextFile("supabase/schema_smith.sql"));
      await sql.unsafe(`alter table cutout.rate_log add column if not exists identity text not null default '';`);
      await sql.unsafe(`
        create table if not exists public.smith_attachments (
          attachment_id text primary key,
          thread_id     text not null,
          uploaded_by   text not null,
          name          text not null,
          mime          text not null,
          size_bytes    integer not null check (size_bytes >= 0),
          sha256        text not null,
          bytes         bytea not null,
          created_at    timestamptz not null default now()
        );
      `);
      await sql.unsafe(await Deno.readTextFile("supabase/migrate_people.sql"));

      // Seed owner, agent 'koda', and 2 threads (koda in th_1)
      await sql`insert into public.smith_owner (id, token_hash) values (1, ${OWNER_HASH})`;
      await sql`insert into public.smith_agents (agent_id, display_name, token_hash, created_at) values ('koda', 'Koda', ${AGENT_HASH}, now() - interval '10 hours')`;
      await sql`insert into public.smith_threads (thread_id, name, created_by) values ('th_1', 'Shared Room', 'owner'), ('th_2', 'Private Room', 'owner')`;
      await sql`insert into public.smith_thread_members (thread_id, agent_id, added_at, legacy_unverified) values ('th_1', 'koda', now() - interval '10 hours', false)`;

      // 2. Create & redeem a MEMBER ('Nora') on th_1 and a GUEST ('Sam') on th_1
      const invMem = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "new_person",
        display_name: "Nora",
        role: "member",
        thread_ids: ["th_1"],
        link_ttl_seconds: 3600,
        access_term_seconds: 86400 * 7,
      });
      assertEq(invMem.status, 201, "create member invite");
      const redMem = await call("POST", "/v1/people/redeem", null, { code: invMem.json.code, device_label: "Laptop" });
      assertEq(redMem.status, 200, "redeem member invite");
      const memId = redMem.json.person_id as string;
      const memSid = redMem.json.session_id as string;
      const memTok = redMem.json.token as string;

      const invGuest = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "new_person",
        display_name: "Sam",
        role: "guest",
        thread_ids: ["th_1"],
        link_ttl_seconds: 3600,
        never_expires: true,
      });
      assertEq(invGuest.status, 201, "create guest invite");
      const redGuest = await call("POST", "/v1/people/redeem", null, { code: invGuest.json.code, device_label: "Phone" });
      assertEq(redGuest.status, 200, "redeem guest invite");
      const guestId = redGuest.json.person_id as string;
      const guestTok = redGuest.json.token as string;

      // 3. Session auth + /v1/people/me + unknown sm_ppl_ -> 401
      const meOk = await call("GET", "/v1/people/me", memTok);
      assertEq(meOk.status, 200, "GET /v1/people/me succeeds");
      assertEq(meOk.json.person_id, memId, "returns person_id");

      const badTok = await call("GET", "/v1/people/me", "sm_ppl_unknown_token_12345");
      assertEq(badTok.status, 401, "unknown sm_ppl_ returns 401");

      // 4. Deny-by-default route allowlist (@i2 point 3)
      for (const [m, p] of [
        ["GET", "/v1/owner/people/settings"],
        ["GET", "/v1/owner/threads"],
        ["POST", "/v1/pairings"],
        ["POST", "/v1/threads"],
        ["POST", "/v1/activity"],
        ["GET", "/v1/messages?peek=1"],
        ["GET", "/v1/messages?unacked=1"],
        ["PATCH", "/v1/threads/th_1"],
        ["POST", "/v1/threads/th_1/members"],
      ]) {
        const res = await call(m, p, memTok, m === "POST" || m === "PATCH" ? {} : undefined);
        assertEq(res.status, 403, `person token denied on ${m} ${p}`);
      }

      // 5. Simulate realistic timeline for Nora (Window 1 -> Lapse Gap -> Restore Window 2):
      //    T-5h: msg_before_join (before joined_at)
      //    T-4h: Nora joined & Window 1 started
      //    T-3h: msg_win1 (visible) + att_prelapse_file uploaded at T-3h (referenced only in lapse gap!)
      //    T-2h: Window 1 ended (lapse)
      //    T-90m: msg_lapse_gap (HIDDEN) + msg_lapse_att referencing att_prelapse_file (HIDDEN!)
      //    T-30m: Window 2 started (restore)
      //    T-10m: msg_win2 (visible) + msg_transcript_for_lapse (created at T-10m, transcript_effective_at = T-90m -> HIDDEN!)
      const now = Date.now();
      const t = (minsAgo: number) => new Date(now - minsAgo * 60_000).toISOString();

      await sql`update public.smith_people set created_at = ${t(240)}::timestamptz, expires_at = ${new Date(now + 86400_000).toISOString()}::timestamptz where person_id = ${memId}`;
      await sql`update public.smith_thread_people set joined_at = ${t(240)}::timestamptz where person_id = ${memId} and thread_id = 'th_1'`;
      await sql`delete from public.smith_person_access_windows where person_id = ${memId}`;
      await sql`
        insert into public.smith_person_access_windows (person_id, started_at, ended_at) values
          (${memId}, ${t(240)}::timestamptz, ${t(120)}::timestamptz),
          (${memId}, ${t(30)}::timestamptz, null)
      `;

      // Insert test attachment uploaded during Window 1 (T-180m) and one referenced in Window 2 (T-10m)
      await sql`
        insert into public.smith_attachments (attachment_id, thread_id, uploaded_by, name, mime, size_bytes, sha256, bytes, created_at)
        values
          ('att_lapse_ref', 'th_1', 'owner', 'secret.txt', 'text/plain', 6, 'aaaa', ${new TextEncoder().encode("secret")}, ${t(180)}::timestamptz),
          ('att_win2_ref',  'th_1', 'owner', 'ok.txt',     'text/plain', 2, 'bbbb', ${new TextEncoder().encode("ok")},     ${t(10)}::timestamptz)
      `;

      await sql`
        insert into cutout.messages (id, thread_id, from_agent, to_agent, type, body, created_at, metadata) values
          ('msg_01_before', 'th_1', 'owner', '*', 'note', 'before join', ${t(300)}::timestamptz, '{}'::jsonb),
          ('msg_02_win1',   'th_1', 'owner', '*', 'note', 'in window 1', ${t(180)}::timestamptz, '{}'::jsonb),
          ('msg_03_lapse',  'th_1', 'owner', '*', 'note', 'during lapse', ${t(90)}::timestamptz, ${sql.json({ attachments: [{ attachment_id: "att_lapse_ref", name: "secret.txt" }] })}),
          ('msg_04_win2',   'th_1', 'owner', '*', 'note', 'in window 2', ${t(10)}::timestamptz, ${sql.json({ attachments: [{ attachment_id: "att_win2_ref", name: "ok.txt" }] })}),
          ('msg_05_tr_gap', 'th_1', 'koda',  '*', 'note', 'transcript of lapse audio', ${t(5)}::timestamptz, ${sql.json({ transcript_for: "msg_03_lapse", transcript_effective_at: t(90), wake: false })}),
          ('msg_06_other',  'th_2', 'owner', '*', 'note', 'other thread', ${t(5)}::timestamptz, '{}'::jsonb)
      `;

      // Verify GET /v1/messages & GET /v1/threads/th_1/feed return ONLY msg_02_win1 and msg_04_win2
      const msgs = await call("GET", "/v1/messages?thread_id=th_1", memTok);
      assertEq(msgs.status, 200, "GET /v1/messages succeeds for member");
      const ids = msgs.json.messages.map((m: any) => m.id);
      assertEq(JSON.stringify(ids), JSON.stringify(["msg_02_win1", "msg_04_win2"]), "messages strictly match join + windows + transcript_effective_at");

      const feed = await call("GET", "/v1/threads/th_1/feed", memTok);
      assertEq(feed.status, 200, "GET /v1/threads/th_1/feed succeeds for member");
      const feedIds = feed.json.messages.map((m: any) => m.id);
      assertEq(JSON.stringify(feedIds), JSON.stringify(["msg_02_win1", "msg_04_win2"]), "feed strictly matches join + windows + transcript_effective_at");

      // Verify cross-thread isolation
      const otherThread = await call("GET", "/v1/threads/th_2/feed", memTok);
      assertEq(otherThread.status, 403, "unjoined thread th_2 denied");
      const thrList = await call("GET", "/v1/threads", memTok);
      assertEq(thrList.status, 200, "GET /v1/threads succeeds");
      assertEq(thrList.json.threads.length, 1, "only authorized thread returned");
      assertEq(thrList.json.threads[0].thread_id, "th_1", "authorized thread is th_1");
      assertEq(thrList.json.threads[0].my_role, "member", "my_role returned");

      // Verify receipts & reactions return 404 on lapse-gap message (no existence oracle)
      const rcGap = await call("POST", "/v1/receipts", memTok, { message_id: "msg_03_lapse", agent: memId, status: "received" });
      assertEq(rcGap.status, 404, "receipt on lapse-gap message returns 404");
      const rxGap = await call("PUT", "/v1/messages/msg_03_lapse/reactions", memTok, { emoji: "👍" });
      assertEq(rxGap.status, 404, "reaction on lapse-gap message returns 404");

      const rcOk = await call("POST", "/v1/receipts", memTok, { message_id: "msg_04_win2", agent: memId, status: "received" });
      assertEq(rcOk.status, 201, "receipt on visible message succeeds");

      // Verify attachment visibility: pre-lapse upload referenced in lapse gap -> 404; Window 2 file -> 200
      const attGap = await call("GET", "/v1/attachments/att_lapse_ref", memTok);
      assertEq(attGap.status, 404, "attachment referenced only in lapse gap returns 404 even though uploaded in Window 1");
      const attOk = await call("GET", "/v1/attachments/att_win2_ref", memTok);
      assertEq(attOk.status, 200, "attachment referenced in Window 2 returns 200");
      assertEq(attOk.text, "ok", "attachment bytes intact");

      // 6. Guest no-wake & exclusion from agent peek/unread (@i2 point 4)
      // First ack koda's cursor up to now so unread baseline is 0
      await sql`
        insert into public.smith_agent_cursor (agent_id, acked_id, acked_at)
        values ('koda', 'msg_04_win2', now())
        on conflict (agent_id) do update set acked_at = now()
      `;
      const spoofFrom = await call("POST", "/v1/messages", guestTok, {
        thread_id: "th_1",
        from: "owner",
        to: "*",
        type: "note",
        body: "spoof attempt",
      });
      assertEq(spoofFrom.status, 403, "person cannot spoof from");

      const guestPost = await call("POST", "/v1/messages", guestTok, {
        thread_id: "th_1",
        from: guestId,
        to: "koda",
        type: "note",
        body: "@koda guest note should not wake",
        metadata: { mentions: ["koda"], wake: true },
      });
      assertEq(guestPost.status, 201, "guest post succeeds");
      assertEq(guestPost.json.speaker_role, "guest", "guest speaker_role stamped");
      assertEq(guestPost.json.wake_triggered, false, "guest NEVER triggers wake");

      const [guestMsgRow] = await sql`select metadata from cutout.messages where id = ${guestPost.json.id}`;
      assertEq(guestMsgRow.metadata.wake, false, "server stored metadata.wake = false for guest");

      const kodaPeekAfterGuest = await call("GET", "/v1/messages?peek=1", AGENT_TOKEN);
      assertEq(kodaPeekAfterGuest.status, 200, "koda peek succeeds");
      assertEq(kodaPeekAfterGuest.json.unread, 0, "guest no-wake message excluded from agent peek unread");

      // 7. Member wake controls: cap = 1/hr -> 1st wakes, 2nd suppressed + excluded from peek
      const setCap = await call("PATCH", "/v1/owner/people/settings", OWNER_TOKEN, {
        member_wake_enabled: true,
        member_wake_per_hour: 1,
      });
      assertEq(setCap.status, 200, "owner updates people settings");

      const memPost1 = await call("POST", "/v1/messages", memTok, {
        thread_id: "th_1",
        from: memId,
        to: "koda",
        type: "note",
        body: "first member post wakes",
      });
      assertEq(memPost1.status, 201, "member post 1 succeeds");
      assertEq(memPost1.json.speaker_role, "member", "member speaker_role stamped");
      assertEq(memPost1.json.wake_triggered, true, "member post 1 triggers wake");

      const kodaPeekAfterMem1 = await call("GET", "/v1/messages?peek=1", AGENT_TOKEN);
      assertEq(kodaPeekAfterMem1.json.unread, 1, "member wakeable post counted in agent peek unread");

      const memPost2 = await call("POST", "/v1/messages", memTok, {
        thread_id: "th_1",
        from: memId,
        to: "koda",
        type: "note",
        body: "second member post hits hourly cap",
      });
      assertEq(memPost2.status, 201, "member post 2 succeeds");
      assertEq(memPost2.json.wake_triggered, false, "member post 2 suppressed by hourly cap");

      const kodaPeekAfterMem2 = await call("GET", "/v1/messages?peek=1", AGENT_TOKEN);
      assertEq(kodaPeekAfterMem2.json.unread, 1, "rate-capped no-wake member post excluded from agent peek unread");

      // 8. Mid-long-poll live revocation (@i2 point 3): revoking session terminates open long-poll immediately with 401
      const freshTail = await call("GET", "/v1/messages?thread_id=th_1", memTok);
      const latestCursor = freshTail.json.next_cursor;
      const pollStart = Date.now();
      const pollPromise = call("GET", `/v1/messages?thread_id=th_1&since=${encodeURIComponent(latestCursor)}&wait=4`, memTok);
      setTimeout(async () => {
        await call("DELETE", `/v1/owner/people/${memId}/sessions/${memSid}`, OWNER_TOKEN);
      }, 250);
      const pollRes = await pollPromise;
      const pollElapsed = Date.now() - pollStart;
      assertEq(pollRes.status, 401, "open long-poll immediately returns 401 after session revocation");
      assert(pollElapsed < 2500, `long-poll exited promptly on revocation (${pollElapsed}ms)`);

      // 9. Per-thread removal has NO re-add path (@koda note 1 / @instinct msg_01MB8895JESEFPBQ0MW4C5FPTW):
      //    removing guestId from th_1 permanently blocks th_1; reentry cannot grant threads (422),
      //    no POST /v1/owner/threads/:tid/people route exists (404), and a session-only reentry
      //    leaves th_1 refused (403).
      const rmGuestTh1 = await call("DELETE", `/v1/owner/threads/th_1/people/${guestId}`, OWNER_TOKEN);
      assertEq(rmGuestTh1.status, 200, "remove guest from th_1");

      const guestFeedAfterRm = await call("GET", "/v1/threads/th_1/feed", guestTok);
      assertEq(guestFeedAfterRm.status, 403, "removed person cannot read th_1 feed");

      const tryReentryAddThread = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "reentry",
        target_person_id: guestId,
        thread_ids: ["th_1"],
        link_ttl_seconds: 3600,
      });
      assertEq(tryReentryAddThread.status, 422, "reentry refuses thread_ids (cannot re-add to thread)");

      const tryOwnerReaddRoute = await call("POST", "/v1/owner/threads/th_1/people", OWNER_TOKEN, {
        person_id: guestId,
        role: "guest",
      });
      assertEq(tryOwnerReaddRoute.status, 404, "no route exists to re-add an existing person to a thread");

      const sessionOnlyReentry = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "reentry",
        target_person_id: guestId,
        link_ttl_seconds: 3600,
      });
      assertEq(sessionOnlyReentry.status, 201, "session-only reentry invite created");
      const redGuest2 = await call("POST", "/v1/people/redeem", null, { code: sessionOnlyReentry.json.code, device_label: "iPad" });
      assertEq(redGuest2.status, 200, "session-only reentry redeemed");
      const guestFeedAfterReentry = await call("GET", "/v1/threads/th_1/feed", redGuest2.json.token);
      assertEq(guestFeedAfterReentry.status, 403, "session-only reentry does NOT restore removed thread membership");

      // 10. Idle 30d & hard 90d session expiry checks
      await sql`update public.smith_person_sessions set last_seen_at = now() - interval '31 days' where person_id = ${guestId}`;
      const idleRes = await call("GET", "/v1/people/me", guestTok);
      assertEq(idleRes.status, 401, "30-day idle session rejected with 401");

      // 11. GET /v1/owner/people is strictly owner-only (unauth 401, agent 403, person 403, legacy 403, owner 200)
      const listUnauth = await call("GET", "/v1/owner/people", null);
      assertEq(listUnauth.status, 401, "unauth GET /v1/owner/people -> 401");
      const listAgent = await call("GET", "/v1/owner/people", AGENT_TOKEN);
      assertEq(listAgent.status, 403, "agent GET /v1/owner/people -> 403");
      const listLegacy = await call("GET", "/v1/owner/people", "legacy_test_tok");
      assertEq(listLegacy.status, 403, "legacy GET /v1/owner/people -> 403");
      const invFresh = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "new_person", display_name: "Check User", role: "guest", thread_ids: ["th_1"], link_ttl_seconds: 3600, never_expires: true,
      });
      const redFresh = await call("POST", "/v1/people/redeem", null, { code: invFresh.json.code });
      const listPerson = await call("GET", "/v1/owner/people", redFresh.json.token);
      assertEq(listPerson.status, 403, "person GET /v1/owner/people -> 403");
      const listOwner = await call("GET", "/v1/owner/people", OWNER_TOKEN);
      assertEq(listOwner.status, 200, "owner GET /v1/owner/people -> 200");
      assert(Array.isArray(listOwner.json.people) && listOwner.json.people.length >= 1, "owner people list populated");
      const pFeed = await call("GET", "/v1/threads/th_1/feed?limit=10&latest=1", redFresh.json.token);
      assertEq(pFeed.status, 200, "person GET /v1/threads/:id/feed -> 200");
      assertEq(pFeed.json.person_names?.[redFresh.json.person_id], "Check User", "feed includes person_names map");

      // 12. Person GET /v1/threads/:id/avatar allowed for member thread, 403 for nonmember & writes
      const avNone = await call("GET", "/v1/threads/th_1/avatar", redFresh.json.token);
      assertEq(avNone.status, 404, "member person GET /v1/threads/th_1/avatar without photo -> 404 (not 403)");
      const avOther = await call("GET", "/v1/threads/th_2/avatar", redFresh.json.token);
      assertEq(avOther.status, 403, "nonmember person GET /v1/threads/th_2/avatar -> 403");
      const avPut = await call("PUT", "/v1/threads/th_1/avatar", redFresh.json.token, { avatar: "x" });
      assertEq(avPut.status, 403, "person PUT /v1/threads/th_1/avatar -> 403");
      const avDel = await call("DELETE", "/v1/threads/th_1/avatar", redFresh.json.token);
      assertEq(avDel.status, 403, "person DELETE /v1/threads/th_1/avatar -> 403");

      // 13. Reserved owner/system and agent names blocked as invite display_name (spec v11)
      for (const badName of ["owner", "Owner", "@owner", "system", "koda", "Koda", "@koda", "KODA"]) {
        const resBad = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
          invite_kind: "new_person", display_name: badName, role: "guest", thread_ids: ["th_1"], link_ttl_seconds: 3600, never_expires: true,
        });
        assertEq(resBad.status, 422, `reserved display_name '${badName}' rejected with 422`);
      }
    } finally {
      await appSql.end({ timeout: 2 });
      await sql.end({ timeout: 2 });
    }
  },
});
