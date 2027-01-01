// Real PostgreSQL 16 + real HTTP + real scripts/smith-listen.sh test suite for
// @i2's Slice 3 No-Wake Matrix (msg_01MB8G8M3RAPSHFTZETNKC4GRA + msg_01MB88M99K8PFDB900R0B3VNYG):
//   Senders:  S1–S7, all accepted post types + invalid type rejection, concurrent hourly cap
//   Probes:   P1 (post-time wake spy), P2 (long-poll thread & all), P3 (peek),
//             P4 (agentUnreadState & unreadStatesFor), P5 (wakeUnread), P6 (thread list unread),
//             P7 (actual scripts/smith-listen.sh subprocess + 42-guest-notes edge case)
//   Controls: C1–C4, nonmember upload 403, visible reply never leaks hidden parent body.
//
// Safety guard: refuses any DB URL not targeting localhost/127.0.0.1 with 'test' or 'scratch' in DB name.

import postgres from "npm:postgres@3.4.5";
import {
  __setTestOverrides,
  agentUnreadState,
  route,
  unreadStatesFor,
  wakeUnread,
} from "../supabase/index.ts";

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
const OWNER_TOKEN = "sm_own_nw_owner_001";
const KODA_TOKEN = "sm_agt_nw_koda_001";
const OTHER_AGT_TOKEN = "sm_agt_nw_other_001";
const OWNER_HASH = await sha256Hex(OWNER_TOKEN);
const KODA_HASH = await sha256Hex(KODA_TOKEN);
const OTHER_AGT_HASH = await sha256Hex(OTHER_AGT_TOKEN);

async function call(method: string, path: string, token: string | null, body?: unknown, rawBody?: Uint8Array, contentType?: string) {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  let payload: BodyInit | undefined = undefined;
  if (rawBody !== undefined) {
    headers["content-type"] = contentType ?? "application/octet-stream";
    headers["content-length"] = String(rawBody.length);
    payload = rawBody;
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const req = new Request(`http://localhost${path}`, { method, headers, body: payload });
  const out = await route(req, Date.now());
  const text = await out.res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: out.res.status, json, text };
}

Deno.test({
  name: "Real Postgres 16 + Real smith-listen.sh: i2 Slice 3 No-Wake Matrix (S1-S7, P1-P7, C1-C4, 42-guest-notes, concurrency)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const sql = postgres(DB_URL, { max: 1, onnotice: () => {} });
    const appSql = postgres(DB_URL, { max: 8, onnotice: () => {} });
    const wakeEvents: Array<{ threadId: string; from: string; to: string }> = [];
    __setTestOverrides({
      sql: appSql,
      audioProcessor: "other_agt",
      onWake: (ev) => wakeEvents.push(ev),
    });

    try {
      // 1. Reset & initialize scratch Postgres 16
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

      // Seed owner, koda (target agent), other_agt (audio processor + second agent), th_1 & th_2
      await sql`insert into public.smith_owner (id, token_hash) values (1, ${OWNER_HASH})`;
      await sql`
        insert into public.smith_agents (agent_id, display_name, token_hash, created_at) values
          ('koda', 'Koda', ${KODA_HASH}, now() - interval '2 hours'),
          ('other_agt', 'Other', ${OTHER_AGT_HASH}, now() - interval '2 hours')
      `;
      await sql`
        insert into public.smith_threads (thread_id, name, created_by) values
          ('th_1', 'Main Room', 'owner'),
          ('th_2', 'Secret Room', 'owner')
      `;
      await sql`
        insert into public.smith_thread_members (thread_id, agent_id, added_at, legacy_unverified) values
          ('th_1', 'koda', now() - interval '2 hours', false),
          ('th_1', 'other_agt', now() - interval '2 hours', false)
      `;
      // Configure koda's wake hook & last_poll_at / cursor BEFORE our tests
      await sql`
        insert into public.smith_wake_hooks (agent_id, method, last_poll_at, updated_at)
        values ('koda', 'wait', now() - interval '1 minute', now() - interval '1 minute')
      `;
      await sql`
        insert into public.smith_agent_cursor (agent_id, acked_id, acked_at)
        values ('koda', 'msg_baseline', now() - interval '1 minute')
      `;

      // Create & redeem Member ('Nora') and Guest ('Sam') on th_1
      const invMem = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "new_person", display_name: "Nora", role: "member",
        thread_ids: ["th_1"], link_ttl_seconds: 3600, never_expires: true,
      });
      const redMem = await call("POST", "/v1/people/redeem", null, { code: invMem.json.code, device_label: "Laptop" });
      const memId = redMem.json.person_id as string;
      const memTok = redMem.json.token as string;

      const invGuest = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
        invite_kind: "new_person", display_name: "Sam", role: "guest",
        thread_ids: ["th_1"], link_ttl_seconds: 3600, never_expires: true,
      });
      const redGuest = await call("POST", "/v1/people/redeem", null, { code: invGuest.json.code, device_label: "Phone" });
      const guestId = redGuest.json.person_id as string;
      const guestTok = redGuest.json.token as string;

      // Baseline snapshot of P3, P4, P5, P6 for koda
      async function snapshotProbes() {
        const peek = await call("GET", "/v1/messages?peek=1", KODA_TOKEN);
        const single = await agentUnreadState("koda");
        const batch = (await unreadStatesFor(["koda"])).get("koda");
        const wu = await wakeUnread("koda");
        const thr = await call("GET", "/v1/threads", KODA_TOKEN);
        const th1Unread = thr.json.threads.find((t: any) => t.thread_id === "th_1")?.unread ?? 0;
        return {
          peekUnread: peek.json.unread,
          peekThreads: peek.json.threads.length,
          singleUnread: single.unread,
          singleOldest: single.oldest_age_s,
          singleNewest: single.newest_id,
          batchUnread: batch?.unread ?? 0,
          wakeUnread: wu,
          threadListUnread: th1Unread,
        };
      }

      const base = await snapshotProbes();
      assertEq(base.peekUnread, 0, "baseline peek unread=0");
      assertEq(base.wakeUnread, 0, "baseline wakeUnread=0");

      async function assertNoWakeAcrossP1ToP6(label: string, wakeCountBefore: number) {
        assertEq(wakeEvents.length, wakeCountBefore, `${label} [P1]: post-time wake hook did not fire`);
        const snap = await snapshotProbes();
        assertEq(snap.peekUnread, base.peekUnread, `${label} [P3]: peek unread unchanged`);
        assertEq(snap.peekThreads, base.peekThreads, `${label} [P3]: peek threads unchanged`);
        assertEq(snap.singleUnread, base.singleUnread, `${label} [P4]: agentUnreadState.unread unchanged`);
        assertEq(snap.singleNewest, base.singleNewest, `${label} [P4]: agentUnreadState.newest_id unchanged`);
        assertEq(snap.batchUnread, base.batchUnread, `${label} [P4]: unreadStatesFor.unread unchanged`);
        assertEq(snap.wakeUnread, base.wakeUnread, `${label} [P5]: wakeUnread unchanged`);
        assertEq(snap.threadListUnread, base.threadListUnread, `${label} [P6]: thread-list unread unchanged`);
      }

      // ---- S1: Guest note with wake=true, urgent=true, mention @koda ----
      const w0 = wakeEvents.length;
      const s1 = await call("POST", "/v1/messages", guestTok, {
        thread_id: "th_1", from: guestId, to: "koda", type: "note",
        body: "@koda S1 guest note", urgent: true, metadata: { wake: true, mentions: ["koda"] },
      });
      assertEq(s1.status, 201, "S1 posted");
      assertEq(s1.json.wake_triggered, false, "S1 wake_triggered=false");
      await assertNoWakeAcrossP1ToP6("S1", w0);

      // Human unread check: guest no-wake message MUST still show as unread to owner and other people in th_1
      // (while koda's P6 thread-list unread stayed 0 above).
      const ownThreads = await call("GET", "/v1/threads", OWNER_TOKEN);
      assertEq(ownThreads.status, 200, "owner GET /v1/threads ok");
      const ownTh1 = (ownThreads.json.threads || []).find((t: any) => t.thread_id === "th_1");
      assert((ownTh1?.unread ?? 0) >= 1, "owner sees guest no-wake message as unread");

      const memThreads = await call("GET", "/v1/threads", memTok);
      assertEq(memThreads.status, 200, "other person GET /v1/threads ok");
      const memTh1 = (memThreads.json.threads || []).find((t: any) => t.thread_id === "th_1");
      assertEq(memTh1?.unread, 1, "other person sees guest no-wake message as unread");

      const guestThreads = await call("GET", "/v1/threads", guestTok);
      assertEq(guestThreads.status, 200, "guest GET /v1/threads ok");
      const guestTh1 = (guestThreads.json.threads || []).find((t: any) => t.thread_id === "th_1");
      assertEq(guestTh1?.unread, 0, "guest does not count own message as unread");

      // Person read marker clears unread to 0 (and rejects nonmember & non-person callers)
      const nonMemRead = await call("PUT", "/v1/threads/th_2/read", memTok, {});
      assertEq(nonMemRead.status, 403, "nonmember person PUT /v1/threads/th_2/read -> 403");
      const agentRead = await call("PUT", "/v1/threads/th_1/read", KODA_TOKEN, {});
      assertEq(agentRead.status, 403, "agent PUT /v1/threads/th_1/read -> 403");
      const memRead = await call("PUT", "/v1/threads/th_1/read", memTok, {});
      assertEq(memRead.status, 200, "member person PUT /v1/threads/th_1/read -> 200");
      const memThreadsAfter = await call("GET", "/v1/threads", memTok);
      const memTh1After = (memThreadsAfter.json.threads || []).find((t: any) => t.thread_id === "th_1");
      assertEq(memTh1After?.unread, 0, "other person unread drops to 0 after opening/reading chat");
      await assertNoWakeAcrossP1ToP6("S1-after-person-read", w0);

      // P2: wait=1 long-poll (thread and all threads) does NOT return early for S1
      const lpStart1 = Date.now();
      const lpThread = await call("GET", "/v1/messages?thread_id=th_1&wait=1", KODA_TOKEN);
      assertEq(lpThread.status, 200, "P2 thread long-poll ok");
      assert(Date.now() - lpStart1 >= 650, `P2 thread long-poll held instead of waking early (${Date.now() - lpStart1}ms)`);
      const lpStart2 = Date.now();
      const lpAll = await call("GET", "/v1/messages?wait=1", KODA_TOKEN);
      assertEq(lpAll.status, 200, "P2 all-threads long-poll ok");
      assert(Date.now() - lpStart2 >= 650, `P2 all-threads long-poll held instead of waking early (${Date.now() - lpStart2}ms)`);

      // ---- S2: Guest file, guest audio note, and agent transcript of that guest audio ----
      const wS2 = wakeEvents.length;
      const txtUp = await call("POST", "/v1/attachments?thread_id=th_1&name=guest.txt", guestTok, undefined, new TextEncoder().encode("hi"), "text/plain");
      assertEq(txtUp.status, 201, "S2 guest text upload ok");
      const s2File = await call("POST", "/v1/messages", guestTok, {
        thread_id: "th_1", from: guestId, to: "koda", type: "note", body: "@koda guest file",
        metadata: { mentions: ["koda"], attachments: [{ attachment_id: txtUp.json.attachment_id, name: "guest.txt" }] },
      });
      assertEq(s2File.status, 201, "S2 guest file post ok");

      const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0, 0, 0, 0]);
      const audUp = await call("POST", "/v1/attachments?thread_id=th_1&name=note.wav", guestTok, undefined, wavBytes, "audio/wav");
      assertEq(audUp.status, 201, "S2 guest audio upload ok");
      const s2Aud = await call("POST", "/v1/messages", guestTok, {
        thread_id: "th_1", from: guestId, to: "koda", type: "note", body: "voice note",
        metadata: { mentions: ["koda"], attachments: [{ attachment_id: audUp.json.attachment_id, name: "note.wav" }] },
      });
      assertEq(s2Aud.status, 201, "S2 guest audio post ok");

      const s2Tr = await call("POST", "/v1/messages", OTHER_AGT_TOKEN, {
        thread_id: "th_1", from: "other_agt", to: "koda", type: "note", body: "transcript of guest audio",
        metadata: { transcript_for: s2Aud.json.id, mentions: ["koda"] },
      });
      assertEq(s2Tr.status, 201, "S2 transcript of guest audio posted");
      await assertNoWakeAcrossP1ToP6("S2", wS2);

      // ---- S3: Member with own wake switch OFF ----
      const wS3 = wakeEvents.length;
      await call("PATCH", `/v1/owner/people/${memId}/wake`, OWNER_TOKEN, { wake_enabled: false });
      const s3 = await call("POST", "/v1/messages", memTok, {
        thread_id: "th_1", from: memId, to: "koda", type: "note", body: "@koda S3 member wake off", metadata: { mentions: ["koda"] },
      });
      assertEq(s3.status, 201, "S3 posted");
      assertEq(s3.json.wake_triggered, false, "S3 wake_triggered=false");
      await assertNoWakeAcrossP1ToP6("S3", wS3);
      await call("PATCH", `/v1/owner/people/${memId}/wake`, OWNER_TOKEN, { wake_enabled: true });

      // ---- S4: Member with global wake disabled ----
      const wS4 = wakeEvents.length;
      await call("PATCH", "/v1/owner/people/settings", OWNER_TOKEN, { member_wake_enabled: false, member_wake_per_hour: 20 });
      const s4 = await call("POST", "/v1/messages", memTok, {
        thread_id: "th_1", from: memId, to: "koda", type: "note", body: "@koda S4 global wake off", metadata: { mentions: ["koda"] },
      });
      assertEq(s4.status, 201, "S4 posted");
      assertEq(s4.json.wake_triggered, false, "S4 wake_triggered=false");
      await assertNoWakeAcrossP1ToP6("S4", wS4);

      // ---- S5: Member cap = 0 ----
      const wS5 = wakeEvents.length;
      await call("PATCH", "/v1/owner/people/settings", OWNER_TOKEN, { member_wake_enabled: true, member_wake_per_hour: 0 });
      const s5Zero = await call("POST", "/v1/messages", memTok, {
        thread_id: "th_1", from: memId, to: "koda", type: "note", body: "@koda S5 cap=0", metadata: { mentions: ["koda"] },
      });
      assertEq(s5Zero.status, 201, "S5 cap=0 posted");
      assertEq(s5Zero.json.wake_triggered, false, "S5 cap=0 wake_triggered=false");
      await assertNoWakeAcrossP1ToP6("S5-cap0", wS5);

      // ---- S6: Guest & member reactions via /reactions route + direct type="reaction" with wake=true ----
      const wS6 = wakeEvents.length;
      const rxGuest = await call("PUT", `/v1/messages/${s1.json.id}/reactions`, guestTok, { emoji: "👍" });
      assertEq(rxGuest.status, 200, "S6 guest reaction ok");
      const rxMem = await call("PUT", `/v1/messages/${s1.json.id}/reactions`, memTok, { emoji: "❤️" });
      assertEq(rxMem.status, 200, "S6 member reaction ok");
      const directRxGuest = await call("POST", "/v1/messages", guestTok, {
        thread_id: "th_1", from: guestId, to: "koda", type: "reaction", body: "👍", metadata: { wake: true, mentions: ["koda"] },
      });
      assertEq(directRxGuest.status, 422, "S6 direct guest type=reaction rejected (cannot smuggle wake=true)");
      const directRxMem = await call("POST", "/v1/messages", memTok, {
        thread_id: "th_1", from: memId, to: "koda", type: "reaction", body: "👍", metadata: { wake: true, mentions: ["koda"] },
      });
      assertEq(directRxMem.status, 422, "S6 direct member type=reaction rejected (cannot smuggle wake=true)");
      await assertNoWakeAcrossP1ToP6("S6", wS6);

      // ---- S7: Owner note and agent note with metadata.wake = false ----
      const wS7 = wakeEvents.length;
      const ownNoWake = await call("POST", "/v1/messages", OWNER_TOKEN, {
        thread_id: "th_1", from: "owner", to: "koda", type: "note", body: "@koda S7 owner no-wake", metadata: { wake: false, mentions: ["koda"] },
      });
      assertEq(ownNoWake.status, 201, "S7 owner no-wake posted");
      const agtNoWake = await call("POST", "/v1/messages", OTHER_AGT_TOKEN, {
        thread_id: "th_1", from: "other_agt", to: "koda", type: "note", body: "@koda S7 agent no-wake", metadata: { wake: false, mentions: ["koda"] },
      });
      assertEq(agtNoWake.status, 201, "S7 agent no-wake posted");
      const legacyNoWake = await call("POST", "/v1/messages", "legacy_test_tok", {
        thread_id: "th_unmanaged_legacy", from: "legacy_bot", to: "koda", type: "note", body: "@koda S7 legacy no-wake", metadata: { wake: false, mentions: ["koda"] },
      });
      assertEq(legacyNoWake.status, 201, "S7 legacy shared-token no-wake posted");
      const [legacyRow] = await sql`select metadata->>'wake' as wake from cutout.messages where id = ${legacyNoWake.json.id}`;
      assertEq(legacyRow?.wake, "false", "S7 legacy shared-token persists metadata.wake=false");
      await assertNoWakeAcrossP1ToP6("S7", wS7);

      // ---- All accepted types as guest + invalid type rejection ----
      const wTypes = wakeEvents.length;
      for (const typ of ["note", "question", "decision", "task", "link", "receipt-info", "resolve", "activity"]) {
        const meta: any = { mentions: ["koda"] };
        if (typ === "activity") meta.activity = { kind: "task", state: "running", title: "guest activity" };
        const r = await call("POST", "/v1/messages", guestTok, {
          thread_id: "th_1", from: guestId, to: "koda", type: typ, body: `guest ${typ}`, metadata: meta,
        });
        assertEq(r.status, 201, `guest type=${typ} accepted`);
        assertEq(r.json.wake_triggered, false, `guest type=${typ} no-wake`);
      }
      const badType = await call("POST", "/v1/messages", guestTok, {
        thread_id: "th_1", from: guestId, to: "koda", type: "approval", body: "invalid type",
      });
      assertEq(badType.status, 422, "invalid post type rejected 422");
      await assertNoWakeAcrossP1ToP6("all-guest-types", wTypes);

      // ---- Extra i2 checks: nonmember upload 403 + visible reply cannot preview hidden parent ----
      const nonMemUp = await call("POST", "/v1/attachments?thread_id=th_2&name=x.txt", guestTok, undefined, new TextEncoder().encode("x"), "text/plain");
      assertEq(nonMemUp.status, 403, "nonmember cannot upload to th_2");

      // Insert a pre-join hidden parent in th_1 and a visible reply referencing it
      await sql`
        insert into cutout.messages (id, thread_id, from_agent, to_agent, type, body, created_at, metadata)
        values ('msg_hidden_parent', 'th_1', 'owner', '*', 'note', 'TOP_SECRET_PREJOIN_BODY', now() - interval '3 hours', '{}'::jsonb)
      `;
      const replyVis = await call("POST", "/v1/messages", OWNER_TOKEN, {
        thread_id: "th_1", from: "owner", to: "*", type: "note", body: "visible reply", reply_to: "msg_hidden_parent", metadata: { wake: false },
      });
      assertEq(replyVis.status, 201, "visible reply posted");
      const memFeed = await call("GET", "/v1/threads/th_1/feed", memTok);
      assert(!memFeed.text.includes("TOP_SECRET_PREJOIN_BODY"), "visible reply never leaks hidden parent body");
      // C4: no-wake messages remain visible to people & stored as wake=false
      assert(memFeed.text.includes("S1 guest note"), "C4: no-wake guest note remains visible to people");

      // ---- Concurrent hourly wake cap test (cap=1, 4 concurrent member posts -> strictly 1 wakes, 3 no-wake) ----
      await call("PATCH", "/v1/owner/people/settings", OWNER_TOKEN, { member_wake_enabled: true, member_wake_per_hour: 1 });
      const wBeforeConc = wakeEvents.length;
      const concRes = await Promise.all([1, 2, 3, 4].map((i) =>
        call("POST", "/v1/messages", memTok, {
          thread_id: "th_1", from: memId, to: "koda", type: "note", body: `@koda conc ${i}`, metadata: { mentions: ["koda"] },
        })
      ));
      const wokeCount = concRes.filter((r) => r.status === 201 && r.json.wake_triggered === true).length;
      const noWakeCount = concRes.filter((r) => r.status === 201 && r.json.wake_triggered === false).length;
      assertEq(wokeCount, 1, "concurrent hourly cap=1 allows strictly 1 wake");
      assertEq(noWakeCount, 3, "concurrent hourly cap=1 suppresses remaining 3 posts");
      assertEq(wakeEvents.length, wBeforeConc + 1, "C1: wake-enabled member under cap fires exactly 1 post-time wake");
      const snapAfterC1 = await snapshotProbes();
      assertEq(snapAfterC1.peekUnread, 1, "C1 [P3]: peek unread increments by 1");
      assertEq(snapAfterC1.wakeUnread, 1, "C1 [P5]: wakeUnread increments by 1");

      // ---- C2: ordinary agent note wakes ----
      const wBeforeC2 = wakeEvents.length;
      const c2 = await call("POST", "/v1/messages", OTHER_AGT_TOKEN, {
        thread_id: "th_1", from: "other_agt", to: "koda", type: "note", body: "@koda C2 agent note", metadata: { mentions: ["koda"] },
      });
      assertEq(c2.status, 201, "C2 agent note posted");
      assertEq(wakeEvents.length, wBeforeC2 + 1, "C2: ordinary agent note fires wake");

      // ---- P7 + 42-guest-notes edge case + C3: REAL scripts/smith-listen.sh against local HTTP server ----
      // First ack koda cleanly up to C2
      await call("POST", "/v1/agents/me/ack", KODA_TOKEN, { through_id: c2.json.id });

      // Post 42 guest notes (no wakeable messages at all!)
      for (let i = 1; i <= 42; i++) {
        const g = await call("POST", "/v1/messages", guestTok, {
          thread_id: "th_1", from: guestId, to: "koda", type: "note", body: `guest flood ${i}`, metadata: { mentions: ["koda"] },
        });
        assertEq(g.status, 201, `guest flood ${i} posted`);
      }

      // Spin up real HTTP server wrapping route() for smith-listen.sh
      const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async (req) => {
        const out = await route(req, Date.now());
        return out.res;
      });
      const port = (server.addr as Deno.NetAddr).port;
      const cmdLog = await Deno.makeTempFile({ prefix: "smith_listen_cmd_" });
      const handlerScript = await Deno.makeTempFile({ prefix: "smith_listen_handler_", suffix: ".sh" });
      await Deno.writeTextFile(handlerScript, `#!/usr/bin/env bash\ncat >> "${cmdLog}"\necho "" >> "${cmdLog}"\n`);
      await Deno.chmod(handlerScript, 0o755);

      const child = new Deno.Command("bash", {
        args: ["scripts/smith-listen.sh", handlerScript],
        env: {
          ...Deno.env.toObject(),
          SMITH_URL: `http://127.0.0.1:${port}`,
          SMITH_TOKEN: KODA_TOKEN,
          SMITH_WAIT: "1",
        },
        stdout: "null",
        stderr: "null",
      }).spawn();

      try {
        // Wait 2.5s while listener processes the 42 guest notes: must NOT run handlerScript, MUST silently advance cursor
        await new Promise((r) => setTimeout(r, 2500));
        const logBeforeReal = (await Deno.readTextFile(cmdLog)).trim();
        assertEq(logBeforeReal, "", "P7: 42 guest notes did NOT trigger smith-listen.sh command");

        // Now post 1 more guest no-wake note + 1 wakeable agent note (C3) -> listener MUST run command once & deliver BOTH
        await sql`delete from cutout.rate_log`;
        const c3Guest = await call("POST", "/v1/messages", guestTok, {
          thread_id: "th_1", from: guestId, to: "koda", type: "note", body: "C3_PRECEDING_GUEST_NOTE",
        });
        assertEq(c3Guest.status, 201, "C3 preceding guest note posted");
        await call("POST", "/v1/messages", OTHER_AGT_TOKEN, {
          thread_id: "th_1", from: "other_agt", to: "koda", type: "note", body: "C3_REAL_WAKEABLE_NOTE", metadata: { mentions: ["koda"] },
        });

        let delivered = "";
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 250));
          delivered = (await Deno.readTextFile(cmdLog)).trim();
          if (delivered.includes("C3_REAL_WAKEABLE_NOTE")) break;
        }
        assert(delivered.includes("C3_REAL_WAKEABLE_NOTE"), "P7 + 42-guest-notes: later real message delivered by smith-listen.sh");
        assert(delivered.includes("C3_PRECEDING_GUEST_NOTE"), "C3: preceding no-wake message remains readable alongside wakeable message");
      } finally {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        await child.status.catch(() => {});
        await server.shutdown();
        await Deno.remove(cmdLog).catch(() => {});
        await Deno.remove(handlerScript).catch(() => {});
      }
    } finally {
      __setTestOverrides({ onWake: null });
      await appSql.end({ timeout: 2 });
      await sql.end({ timeout: 2 });
    }
  },
});
