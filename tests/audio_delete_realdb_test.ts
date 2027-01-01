// Real PostgreSQL integration test for DELETE /v1/messages/:id with replies,
// linked transcripts, receipts (FK cascade), removed-sender denial, and
// cross-uploader attachment preservation.
// Run against a real Postgres instance with:
//   SMITH_TEST_NO_SERVE=1 SMITH_REAL_DB_URL=postgres://postgres:testpass@127.0.0.1:55432/smith_test \
//     CUTOUT_TOKEN=legacy_test_tok deno test --no-check --allow-env --allow-read --allow-net tests/audio_delete_realdb_test.ts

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

const REAL_DB_URL = Deno.env.get("SMITH_REAL_DB_URL");

Deno.test({
  name: "Real Postgres: DELETE /v1/messages/:id with replies, transcript, receipt, removed sender, and cross-uploader file",
  ignore: !REAL_DB_URL,
  async fn() {
    const db = postgres(REAL_DB_URL!, { max: 4, prepare: false });
    try {
      // Load real schema (everything before Supabase-only pg_cron extension/jobs) + Smith tables
      const rawSchema = await Deno.readTextFile("supabase/schema.sql");
      const schemaSql = rawSchema.split(/create\s+extension/i)[0];
      await db.unsafe(schemaSql);
      // Create Smith tables in public schema (matching default SMITH_TABLES_SCHEMA="public")
      await db.unsafe(`
        alter table cutout.rate_log add column if not exists identity text not null default '';
        create table if not exists public.smith_owner (
          id int primary key default 1 check (id = 1),
          token_hash text not null,
          claimed_at timestamptz not null default now()
        );
        create table if not exists public.smith_agents (
          agent_id text primary key,
          token_hash text not null,
          revoked_at timestamptz
        );
        create table if not exists public.smith_threads (
          thread_id text primary key,
          name text not null,
          created_at timestamptz not null default now()
        );
        create table if not exists public.smith_thread_members (
          thread_id text not null references public.smith_threads(thread_id) on delete cascade,
          agent_id text not null references public.smith_agents(agent_id),
          added_at timestamptz not null default now(),
          legacy_unverified boolean not null default false,
          primary key (thread_id, agent_id)
        );
        create table if not exists public.smith_attachments (
          attachment_id text primary key,
          thread_id text not null,
          uploaded_by text not null,
          name text not null,
          mime text not null,
          size_bytes int not null,
          sha256 text not null,
          bytes bytea not null,
          created_at timestamptz not null default now()
        );
        create table if not exists public.smith_audit (
          id bigserial primary key,
          at timestamptz not null default now(),
          actor text not null,
          action text not null,
          detail jsonb
        );
      `);

      const ownerTok = "sm_own_realdb_tok";
      const kodaTok = "sm_agt_realdb_koda";
      const neonTok = "sm_agt_realdb_neon";
      await db`truncate cutout.messages, cutout.receipts, cutout.rate_log, public.smith_attachments, public.smith_thread_members, public.smith_threads, public.smith_agents, public.smith_owner, public.smith_audit cascade`;
      await db`insert into public.smith_owner (id, token_hash) values (1, ${await sha256Hex(ownerTok)})`;
      await db`insert into public.smith_agents (agent_id, token_hash) values ('koda', ${await sha256Hex(kodaTok)}), ('neon', ${await sha256Hex(neonTok)})`;
      await db`insert into public.smith_threads (thread_id, name) values ('th_real', 'Real Test Thread')`;
      await db`insert into public.smith_thread_members (thread_id, agent_id) values ('th_real', 'koda'), ('th_real', 'neon')`;

      // Seed attachments: one uploaded by koda, one uploaded by neon
      const dummyBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01]);
      await db`insert into public.smith_attachments (attachment_id, thread_id, uploaded_by, name, mime, size_bytes, sha256, bytes)
        values
          ('att_koda_1', 'th_real', 'koda', 'koda.webm', 'audio/webm', 5, 'aaa', ${dummyBytes}),
          ('att_neon_1', 'th_real', 'neon', 'neon.webm', 'audio/webm', 5, 'bbb', ${dummyBytes})`;

      // Seed audio message by koda referencing BOTH att_koda_1 and att_neon_1,
      // plus a linked transcript, a reply (reply_to = msg_audio_1), and a receipt (FK on messages.id).
      const audioMeta = {
        speaker_role: "agent",
        attachments: [
          { attachment_id: "att_koda_1", mime: "audio/webm" },
          { attachment_id: "att_neon_1", mime: "audio/webm" },
        ],
      };
      await db`insert into cutout.messages (id, thread_id, from_agent, to_agent, type, body, metadata)
        values ('msg_audio_1', 'th_real', 'koda', '*', 'note', '', ${db.json(audioMeta)})`;
      await db`insert into cutout.messages (id, thread_id, from_agent, to_agent, type, body, metadata)
        values ('msg_trans_1', 'th_real', 'koda', '*', 'note', 'Real DB transcript', ${db.json({ transcript_for: "msg_audio_1", wake: true })})`;
      await db`insert into cutout.messages (id, thread_id, from_agent, to_agent, type, body, reply_to, metadata)
        values ('msg_reply_1', 'th_real', 'neon', '*', 'note', 'Replying to audio note', 'msg_audio_1', ${db.json({})})`;
      await db`insert into cutout.receipts (message_id, agent, status)
        values ('msg_audio_1', 'neon', 'received')`;

      __setTestOverrides({ sql: db, audioProcessor: "koda" });

      // 1. Removed sender CANNOT delete their old message
      await db`delete from public.smith_thread_members where thread_id = 'th_real' and agent_id = 'koda'`;
      const removedRes = (await route(new Request("https://smith.test/v1/messages/msg_audio_1", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${kodaTok}` },
      }), Date.now())).res;
      assertEq(removedRes.status, 403, "removed sender gets 403 on real DB");

      // Re-add koda so koda can delete their own message
      await db`insert into public.smith_thread_members (thread_id, agent_id) values ('th_real', 'koda')`;

      // 2. Active sender deletes audio message that has a reply + transcript + receipt + own & other uploads
      const delRes = (await route(new Request("https://smith.test/v1/messages/msg_audio_1", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${kodaTok}` },
      }), Date.now())).res;
      assertEq(delRes.status, 200, "delete message with replies succeeds on real Postgres");
      const delJson = await delRes.json();
      assertEq(delJson.deleted, true, "deleted=true");
      assertEq(delJson.deleted_transcripts.length, 1, "1 transcript deleted");
      assertEq(delJson.deleted_transcripts[0], "msg_trans_1", "exact transcript deleted");

      // Verify DB state:
      const msgsLeft = await db`select id, reply_to from cutout.messages order by id`;
      assertEq(msgsLeft.length, 1, "only reply message remains");
      assertEq(msgsLeft[0].id, "msg_reply_1", "reply row intact (no FK failure)");

      const receiptsLeft = await db`select * from cutout.receipts where message_id = 'msg_audio_1'`;
      assertEq(receiptsLeft.length, 0, "receipt cascaded on message delete");

      const attsLeft = await db`select attachment_id, uploaded_by from public.smith_attachments order by attachment_id`;
      assertEq(attsLeft.length, 1, "only neon's attachment remains");
      assertEq(attsLeft[0].attachment_id, "att_neon_1", "koda could NOT delete neon's upload");

      // 3. Owner deletes a message referencing neon's upload -> owner CAN remove unreferenced upload
      await db`insert into cutout.messages (id, thread_id, from_agent, to_agent, type, body, metadata)
        values ('msg_audio_2', 'th_real', 'neon', '*', 'note', '', ${db.json({ attachments: [{ attachment_id: "att_neon_1", mime: "audio/webm" }] })})`;
      const ownDel = (await route(new Request("https://smith.test/v1/messages/msg_audio_2", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ownerTok}` },
      }), Date.now())).res;
      assertEq(ownDel.status, 200, "owner delete succeeds on real Postgres");
      const attsAfterOwner = await db`select attachment_id from public.smith_attachments`;
      assertEq(attsAfterOwner.length, 0, "owner delete removes unreferenced upload regardless of uploader");
    } finally {
      await db.end();
    }
  },
});
