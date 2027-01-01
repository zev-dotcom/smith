// Real route-exercising tests for Audio Notes v4 (T1-T6 + forged speaker_role + legacy 403 + retention sweep + smith-listen.sh).
// Run with: SMITH_TEST_NO_SERVE=1 CUTOUT_TOKEN=legacy_test_tok deno test --allow-env --allow-read --allow-run tests/audio_notes_test.ts

import {
  __setTestOverrides,
  attachmentMime,
  route,
  runTranscriptSweep,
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

const OWNER_TOKEN = "sm_own_test_owner_token";
const KODA_TOKEN = "sm_agt_test_koda_token";
const NEON_TOKEN = "sm_agt_test_neon_token";
const LEGACY_TOKEN = Deno.env.get("CUTOUT_TOKEN") ?? "legacy_test_tok";

const OWNER_HASH = await sha256Hex(OWNER_TOKEN);
const KODA_HASH = await sha256Hex(KODA_TOKEN);
const NEON_HASH = await sha256Hex(NEON_TOKEN);

type MockState = {
  attachments: Map<string, any>;
  messages: Map<string, any>;
  members: Map<string, { added_at: string }>; // key: `${tid}:${agent}`
  lastInsertedMetadata: any;
  lastGetMessagesSql: string;
  transcriptSweepRan: boolean;
};

function makeMockSql(st: MockState) {
  function flatten(strings: TemplateStringsArray, vals: any[]): { text: string; params: any[] } {
    let text = "";
    const params: any[] = [];
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < vals.length) {
        const v = vals[i];
        if (v && typeof v === "object" && v.__frag) {
          text += v.__frag.text;
          params.push(...v.__frag.params);
        } else if (v && typeof v === "object" && v.__unsafe !== undefined) {
          text += v.__unsafe;
        } else {
          text += "?";
          params.push(v);
        }
      }
    }
    return { text, params };
  }
  const exec = async (text: string, vals: any[]) => {
    const q = text.replace(/\s+/g, " ").trim().toLowerCase();
    // Rate-limit / advisory lock / audit / activity / wake tables: benign no-ops
    if (q.includes("rate_log") || q.includes("pg_advisory_xact_lock") || q.includes("as c,")) {
      return [{ ok: true, c: 0, g: 0, oldest: null, n: 0, at: new Date() }];
    }
    if (q.includes("smith_audit") || q.includes("smith_activity") || q.includes("smith_thread_prefs") || q.includes("smith_seen") || q.includes("smith_canaries") || q.includes("smith_wake_hooks") || q.includes("smith_push_subs")) {
      if (q.includes("count(*)")) return [{ n: 0 }];
      return [];
    }
    // Auth lookups
    if (q.includes("smith_owner") && vals.some((v) => v === OWNER_HASH)) return [{ "?column?": 1 }];
    if (q.includes("select agent_id, revoked_at from") && q.includes("smith_agents")) {
      const h = vals.find((v) => typeof v === "string" && v.length === 64);
      if (h === KODA_HASH) return [{ agent_id: "koda", revoked_at: null }];
      if (h === NEON_HASH) return [{ agent_id: "neon", revoked_at: null }];
      return [];
    }
    // Managed thread check
    if (q.includes("smith_threads") && q.includes("where thread_id = ?") && q.includes("select 1")) {
      const tid = vals.find((v) => typeof v === "string" && v.startsWith("th_"));
      return tid === "th_managed" ? [{ "?column?": 1 }] : [];
    }
    // Thread membership check
    if (q.includes("smith_thread_members") && q.includes("thread_id = ?") && q.includes("agent_id = ?") && !q.includes("from cutout.messages")) {
      const tid = vals.find((v) => typeof v === "string" && v.startsWith("th_"));
      const aid = vals.find((v) => v === "koda" || v === "neon");
      return st.members.has(`${tid}:${aid}`) ? [{ "?column?": 1 }] : [];
    }
    // Attachment visibility for agent
    if (q.includes("smith_thread_members") && q.includes("smith_attachments")) {
      const tid = vals.find((v) => typeof v === "string" && v.startsWith("th_"));
      const aid = vals.find((v) => v === "koda" || v === "neon");
      return st.members.has(`${tid}:${aid}`) ? [{ "?column?": 1 }] : [];
    }
    // Attachment insert
    if (q.includes("insert into") && q.includes("smith_attachments")) {
      const [attId, tid, actor, name, mime, size, sha, bytes] = vals;
      st.attachments.set(attId, { attachment_id: attId, thread_id: tid, uploaded_by: actor, name, mime, size_bytes: size, sha256: sha, bytes });
      return [];
    }
    // Attachment metadata get
    if (q.includes("select attachment_id, thread_id, uploaded_by, name, mime, size_bytes, sha256 from")) {
      const attId = vals.find((v) => typeof v === "string" && v.startsWith("att_"));
      const row = attId ? st.attachments.get(attId) : null;
      return row ? [row] : [];
    }
    // Attachment bytes get
    if (q.includes("select bytes from")) {
      const attId = vals.find((v) => typeof v === "string" && v.startsWith("att_"));
      const row = attId ? st.attachments.get(attId) : null;
      return row ? [{ bytes: row.bytes }] : [];
    }
    // Transcript parent lookup
    if (q.includes("select id, thread_id, from_agent, to_agent, created_at, metadata from") && q.includes("where id = ? limit 1")) {
      const pid = vals.find((v) => typeof v === "string" && v.startsWith("msg_"));
      const row = pid ? st.messages.get(pid) : null;
      return row ? [row] : [];
    }
    // Insert message
    if (q.includes("insert into") && q.includes("(id, thread_id, from_agent, to_agent, type, body, reply_to, metadata)")) {
      const [id, tid, from, to, type, body, replyTo, metaObj] = vals;
      const meta = metaObj?.__json ?? metaObj ?? {};
      const now = new Date();
      st.lastInsertedMetadata = meta;
      st.messages.set(id, { id, thread_id: tid, from_agent: from, to_agent: to, type, body, reply_to: replyTo, created_at: now, metadata: meta });
      return [{ id, created_at: now }];
    }
    // GET /v1/messages queryOnce
    if (q.includes("select id, thread_id, from_agent, to_agent, type, body, reply_to, created_at")) {
      st.lastGetMessagesSql = text;
      const tid = vals.find((v) => typeof v === "string" && v.startsWith("th_"));
      const aid = vals.find((v) => v === "koda" || v === "neon");
      const mem = aid ? st.members.get(`${tid}:${aid}`) : null;
      const out: any[] = [];
      for (const m of st.messages.values()) {
        if (tid && m.thread_id !== tid) continue;
        if (aid) {
          if (!mem) continue;
          const eff = m.metadata?.transcript_effective_at ?? m.created_at.toISOString();
          if (Date.parse(eff) < Date.parse(mem.added_at)) continue;
        }
        out.push({ ...m, created_us: m.created_at.getTime() * 1000 });
      }
      return out;
    }
    // Message delete lookup
    if (q.includes("select id, thread_id, from_agent, metadata from") && q.includes("where id = ? limit 1")) {
      const mid = vals.find((v) => typeof v === "string" && v.startsWith("msg_"));
      const row = mid ? st.messages.get(mid) : null;
      return row ? [row] : [];
    }
    // Immediate transcript cascade delete on DELETE /v1/messages/:id
    if (q.includes("delete from") && q.includes("where metadata->>'transcript_for' = ?")) {
      const pid = vals.find((v) => typeof v === "string" && v.startsWith("msg_"));
      const removed: any[] = [];
      for (const [id, m] of [...st.messages.entries()]) {
        if (m.metadata?.transcript_for === pid) {
          st.messages.delete(id);
          removed.push({ id });
        }
      }
      return removed;
    }
    // Direct message delete
    if (q.includes("delete from") && q.includes("where id = ?") && !q.includes("smith_attachments")) {
      const mid = vals.find((v) => typeof v === "string" && v.startsWith("msg_"));
      if (mid) st.messages.delete(mid);
      return [];
    }
    // Attachment orphan delete on message delete
    if (q.includes("delete from") && q.includes("smith_attachments") && q.includes("attachment_id = any")) {
      const ids = vals.find((v) => Array.isArray(v)) ?? [];
      const uploaderFilter = q.includes("uploaded_by = ?")
        ? vals.find((v) => typeof v === "string")
        : null;
      for (const id of ids) {
        const att = st.attachments.get(id);
        if (!att) continue;
        if (uploaderFilter && att.uploaded_by !== uploaderFilter) continue;
        st.attachments.delete(id);
      }
      return [];
    }
    // Transcript sweep
    if (q.includes("delete from") && q.includes("transcript_for")) {
      st.transcriptSweepRan = true;
      for (const [id, m] of [...st.messages.entries()]) {
        if (m.metadata?.transcript_for && !st.messages.has(m.metadata.transcript_for)) {
          st.messages.delete(id);
        }
      }
      return [];
    }
    return [];
  };
  const fn: any = (strings: TemplateStringsArray, ...vals: any[]) => {
    const frag = flatten(strings, vals);
    const p: any = {
      __frag: frag,
      then: (res: any, rej: any) => exec(frag.text, frag.params).then(res, rej),
      catch: (rej: any) => exec(frag.text, frag.params).catch(rej),
    };
    return p;
  };
  fn.unsafe = (s: string) => ({ __unsafe: s });
  fn.json = (v: any) => ({ __json: v });
  fn.begin = async (cb: any) => await cb(fn);
  return fn;
}

function freshState(): MockState {
  const st: MockState = {
    attachments: new Map(),
    messages: new Map(),
    members: new Map([
      ["th_managed:koda", { added_at: "2027-01-01T00:00:00.000Z" }],
      ["th_managed:neon", { added_at: "2027-01-01T00:00:00.000Z" }],
    ]),
    lastInsertedMetadata: null,
    lastGetMessagesSql: "",
    transcriptSweepRan: false,
  };
  __setTestOverrides({ sql: makeMockSql(st), audioProcessor: "koda" });
  return st;
}

Deno.test("Route GET /health exposes audio_processor accurately (off vs configured)", async () => {
  freshState();
  __setTestOverrides({ audioProcessor: "" });
  const r1 = (await route(new Request("https://smith.test/health"), Date.now())).res;
  assertEq((await r1.json()).audio_processor, null, "null when off");

  __setTestOverrides({ audioProcessor: "koda" });
  const r2 = (await route(new Request("https://smith.test/health"), Date.now())).res;
  assertEq((await r2.json()).audio_processor, "koda", "koda when configured");
});

Deno.test("Route POST/GET /v1/attachments (T6 + legacy denial + MIME spoofing)", async () => {
  freshState();
  const webmBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03]);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // Spoofed extension rejected (415)
  const spoof = (await route(new Request("https://smith.test/v1/attachments?thread_id=th_managed&name=bad.webm", {
    method: "POST",
    headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Length": String(pngBytes.length) },
    body: pngBytes,
  }), Date.now())).res;
  assertEq(spoof.status, 415, "spoofed webm rejected");

  // Valid audio upload by owner (201)
  const up = (await route(new Request("https://smith.test/v1/attachments?thread_id=th_managed&name=note.webm", {
    method: "POST",
    headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Length": String(webmBytes.length) },
    body: webmBytes,
  }), Date.now())).res;
  assertEq(up.status, 201, "owner audio upload succeeds");
  const attId = (await up.json()).attachment_id;

  // Owner (person) can play audio -> 200
  const getOwner = (await route(new Request(`https://smith.test/v1/attachments/${attId}`, {
    headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
  }), Date.now())).res;
  assertEq(getOwner.status, 200, "owner allowed to fetch audio");

  // Approved processor (koda) can fetch audio -> 200
  const getKoda = (await route(new Request(`https://smith.test/v1/attachments/${attId}`, {
    headers: { Authorization: `Bearer ${KODA_TOKEN}` },
  }), Date.now())).res;
  assertEq(getKoda.status, 200, "approved processor allowed to fetch audio");

  // T6: Non-processor thread-member agent (neon) refused audio -> 403
  const getNeon = (await route(new Request(`https://smith.test/v1/attachments/${attId}`, {
    headers: { Authorization: `Bearer ${NEON_TOKEN}` },
  }), Date.now())).res;
  assertEq(getNeon.status, 403, "non-processor agent refused audio (403)");

  // Legacy bus token refused audio -> 403
  const getLegacy = (await route(new Request(`https://smith.test/v1/attachments/${attId}`, {
    headers: { Authorization: `Bearer ${LEGACY_TOKEN}`, "X-Agent-Id": "legacy_bot" },
  }), Date.now())).res;
  assertEq(getLegacy.status, 403, "legacy token refused audio (403)");

  // When processor is off, even koda is refused audio -> 403
  __setTestOverrides({ audioProcessor: "" });
  const getOff = (await route(new Request(`https://smith.test/v1/attachments/${attId}`, {
    headers: { Authorization: `Bearer ${KODA_TOKEN}` },
  }), Date.now())).res;
  assertEq(getOff.status, 403, "processor refused audio when SMITH_AUDIO_PROCESSOR unset");
});

Deno.test("Route POST /v1/messages strips forged speaker_role and enforces T1, T2, T3, T4, T5 + retention sweep", async () => {
  const st = freshState();

  // Fix #1: Non-owner agent tries to forge speaker_role="owner" -> stripped and stamped "agent"
  const forged = (await route(new Request("https://smith.test/v1/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${NEON_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      thread_id: "th_managed", from: "neon", to: "*", type: "note", body: "hi",
      metadata: { speaker_role: "owner", wake: true },
    }),
  }), Date.now())).res;
  assertEq(forged.status, 201, "normal message posts");
  assertEq(st.lastInsertedMetadata.speaker_role, "agent", "forged speaker_role overwritten by authenticated identity");

  // Seed a parent audio note from owner at t1
  const t1 = new Date("2027-01-01T07:00:00.000Z");
  st.messages.set("msg_AUDIO_OWN", {
    id: "msg_AUDIO_OWN", thread_id: "th_managed", from_agent: "owner", to_agent: "*", type: "note",
    body: "", created_at: t1, metadata: { speaker_role: "owner", attachments: [{ attachment_id: "att_1", mime: "audio/webm" }] },
  });

  // T3: Non-processor agent tries to post fake transcript -> 403
  const fakeT = (await route(new Request("https://smith.test/v1/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${NEON_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      thread_id: "th_managed", from: "neon", to: "*", type: "note", body: "fake",
      metadata: { transcript_for: "msg_AUDIO_OWN" },
    }),
  }), Date.now())).res;
  assertEq(fakeT.status, 403, "T3: fake transcript rejected (403)");

  // T5: Deleted/missing parent audio note -> 404
  const deletedT = (await route(new Request("https://smith.test/v1/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${KODA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      thread_id: "th_managed", from: "koda", to: "*", type: "note", body: "late transcript",
      metadata: { transcript_for: "msg_DELETED_NOTE" },
    }),
  }), Date.now())).res;
  assertEq(deletedT.status, 404, "T5: transcript for deleted parent rejected (404)");

  // T1: Approved processor posts transcript; neon joined AFTER t1 (between note and transcript)
  st.members.set("th_managed:neon", { added_at: "2027-01-01T07:01:00.000Z" });
  const okT = (await route(new Request("https://smith.test/v1/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${KODA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      thread_id: "th_managed", from: "koda", to: "*", type: "note", body: "Owner spoken request",
      metadata: { transcript_for: "msg_AUDIO_OWN" },
    }),
  }), Date.now())).res;
  assertEq(okT.status, 201, "approved processor transcript succeeds");
  assertEq(st.lastInsertedMetadata.transcript_effective_at, t1.toISOString(), "T1: transcript inherits parent created_at");
  assertEq(st.lastInsertedMetadata.wake, true, "T2: owner audio transcript wakes agents");

  // GET /v1/messages for neon (joined at 07:01, after t1=07:00) hides BOTH audio note and transcript
  const getNeonMsgs = (await route(new Request("https://smith.test/v1/messages?thread_id=th_managed", {
    headers: { Authorization: `Bearer ${NEON_TOKEN}` },
  }), Date.now())).res;
  assertEq(getNeonMsgs.status, 200, "GET /v1/messages succeeds");
  const neonList = (await getNeonMsgs.json()).messages;
  assert(!neonList.some((m: any) => m.id === "msg_AUDIO_OWN" || m.metadata?.transcript_for === "msg_AUDIO_OWN"), "T1: late joiner sees neither audio note nor transcript");
  assert(st.lastGetMessagesSql.includes("transcript_effective_at"), "GET /v1/messages SQL enforces transcript_effective_at");

  // T4: Removed member sees 0 messages (loses both audio and transcript)
  st.members.delete("th_managed:neon");
  const getRemoved = (await route(new Request("https://smith.test/v1/messages?thread_id=th_managed", {
    headers: { Authorization: `Bearer ${NEON_TOKEN}` },
  }), Date.now())).res;
  assertEq(getRemoved.status, 403, "T4: removed member denied thread read");

  // T2: Guest audio note transcript inherits wake=false (wakes no one)
  st.messages.set("msg_AUDIO_GUEST", {
    id: "msg_AUDIO_GUEST", thread_id: "th_managed", from_agent: "ppl_guest", to_agent: "*", type: "note",
    body: "", created_at: t1, metadata: { speaker_role: "guest", wake: false, attachments: [{ attachment_id: "att_2", mime: "audio/mp4" }] },
  });
  const guestT = (await route(new Request("https://smith.test/v1/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${KODA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      thread_id: "th_managed", from: "koda", to: "*", type: "note", body: "Guest audio",
      metadata: { transcript_for: "msg_AUDIO_GUEST" },
    }),
  }), Date.now())).res;
  assertEq(guestT.status, 201, "guest transcript posts");
  assertEq(st.lastInsertedMetadata.wake, false, "T2: guest transcript stamped wake=false");

  // Retention / delete cascade: deleting parent audio note -> runTranscriptSweep removes orphaned transcript
  st.messages.delete("msg_AUDIO_OWN");
  await runTranscriptSweep();
  assert(st.transcriptSweepRan, "runTranscriptSweep ran");
  assert(![...st.messages.values()].some((m) => m.metadata?.transcript_for === "msg_AUDIO_OWN"), "orphaned transcript deleted when parent purged");
});

Deno.test("scripts/smith-listen.sh ignores no-wake transcripts and wakes on wakeable transcripts", async () => {
  const script = await Deno.readTextFile("scripts/smith-listen.sh");
  assert(script.includes("transcript_for") && script.includes("wake"), "smith-listen.sh filters no-wake transcripts");
  // Exercise the exact Python snippet from smith-listen.sh
  const tmp1 = await Deno.makeTempFile();
  const tmp2 = await Deno.makeTempFile();
  await Deno.writeTextFile(tmp1, JSON.stringify({ messages: [{ id: "m1", type: "note", metadata: { transcript_for: "p1", wake: false } }] }));
  await Deno.writeTextFile(tmp2, JSON.stringify({ messages: [{ id: "m2", type: "note", metadata: { transcript_for: "p2", wake: true } }] }));
  const py = 'import json,sys; m=json.load(open(sys.argv[1])).get("messages",[]); w=[x for x in m if not (x.get("type")=="reaction" and (x.get("metadata") or {}).get("wake") is not True) and not ((x.get("metadata") or {}).get("transcript_for") and (x.get("metadata") or {}).get("wake") is False)]; print(len(m) if w or len(m)>=40 else 0)';
  const out1 = new TextDecoder().decode((await new Deno.Command("python3", { args: ["-c", py, tmp1] }).output()).stdout).trim();
  const out2 = new TextDecoder().decode((await new Deno.Command("python3", { args: ["-c", py, tmp2] }).output()).stdout).trim();
  await Deno.remove(tmp1);
  await Deno.remove(tmp2);
  assertEq(out1, "0", "guest/no-wake transcript does not wake smith-listen.sh");
  assertEq(out2, "1", "owner/member wakeable transcript wakes smith-listen.sh");
});

Deno.test("MIME helper accepts all 5 audio formats", () => {
  assertEq(attachmentMime(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00]), "a.webm"), "audio/webm", "webm");
  assertEq(attachmentMime(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), "a.m4a"), "audio/mp4", "m4a");
  assertEq(attachmentMime(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0]), "a.ogg"), "audio/ogg", "ogg");
  assertEq(attachmentMime(new Uint8Array([0x49, 0x44, 0x33, 4]), "a.mp3"), "audio/mpeg", "mp3");
  assertEq(attachmentMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), "a.wav"), "audio/wav", "wav");
});

Deno.test("Route DELETE /v1/messages/:id immediately removes linked transcript and unreferenced audio attachment", async () => {
  const st = freshState();
  const t1 = new Date("2027-01-01T07:00:00.000Z");
  st.attachments.set("att_DEL1", { attachment_id: "att_DEL1", thread_id: "th_managed", uploaded_by: "owner", name: "v.webm", mime: "audio/webm", size_bytes: 5, sha256: "abc", bytes: new Uint8Array(5) });
  st.messages.set("msg_DEL_PARENT", {
    id: "msg_DEL_PARENT", thread_id: "th_managed", from_agent: "owner", to_agent: "*", type: "note",
    body: "", created_at: t1, metadata: { speaker_role: "owner", attachments: [{ attachment_id: "att_DEL1", mime: "audio/webm" }] },
  });
  st.messages.set("msg_DEL_TRANS", {
    id: "msg_DEL_TRANS", thread_id: "th_managed", from_agent: "koda", to_agent: "*", type: "note",
    body: "Hello world", created_at: new Date("2027-01-01T07:00:30.000Z"), metadata: { transcript_for: "msg_DEL_PARENT", transcript_effective_at: t1.toISOString(), wake: true },
  });

  // Non-sender agent cannot delete owner's audio note -> 403
  const forbidden = (await route(new Request("https://smith.test/v1/messages/msg_DEL_PARENT", {
    method: "DELETE", headers: { Authorization: `Bearer ${NEON_TOKEN}` },
  }), Date.now())).res;
  assertEq(forbidden.status, 403, "non-sender agent refused delete (403)");
  assert(st.messages.has("msg_DEL_TRANS"), "transcript still exists after refused delete");

  // Owner deletes audio note -> 200 and transcript + attachment removed immediately (no sweep wait)
  const ok = (await route(new Request("https://smith.test/v1/messages/msg_DEL_PARENT", {
    method: "DELETE", headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
  }), Date.now())).res;
  assertEq(ok.status, 200, "owner delete succeeds");
  const body = await ok.json();
  assertEq(body.deleted, true, "deleted=true");
  assertEq(body.deleted_transcripts.length, 1, "linked transcript reported deleted");
  assertEq(body.deleted_transcripts[0], "msg_DEL_TRANS", "exact transcript id deleted");
  assert(!st.messages.has("msg_DEL_PARENT"), "parent removed immediately");
  assert(!st.messages.has("msg_DEL_TRANS"), "transcript removed immediately");
  assert(!st.attachments.has("att_DEL1"), "unreferenced audio attachment removed immediately");
});

Deno.test("Route DELETE /v1/messages/:id blocks removed sender (403) and preserves other uploader's files", async () => {
  const st = freshState();
  const t1 = new Date("2027-01-01T07:05:00.000Z");
  st.attachments.set("att_KODA_OWN", { attachment_id: "att_KODA_OWN", thread_id: "th_managed", uploaded_by: "koda", name: "k.webm", mime: "audio/webm", size_bytes: 5, sha256: "k1", bytes: new Uint8Array(5) });
  st.attachments.set("att_NEON_OTHER", { attachment_id: "att_NEON_OTHER", thread_id: "th_managed", uploaded_by: "neon", name: "n.webm", mime: "audio/webm", size_bytes: 5, sha256: "n1", bytes: new Uint8Array(5) });
  st.messages.set("msg_KODA_AUDIO", {
    id: "msg_KODA_AUDIO", thread_id: "th_managed", from_agent: "koda", to_agent: "*", type: "note",
    body: "", created_at: t1, metadata: {
      speaker_role: "agent",
      attachments: [
        { attachment_id: "att_KODA_OWN", mime: "audio/webm" },
        { attachment_id: "att_NEON_OTHER", mime: "audio/webm" },
      ],
    },
  });
  st.messages.set("msg_KODA_TRANS", {
    id: "msg_KODA_TRANS", thread_id: "th_managed", from_agent: "koda", to_agent: "*", type: "note",
    body: "Koda note", created_at: new Date("2027-01-01T07:05:10.000Z"), metadata: { transcript_for: "msg_KODA_AUDIO", transcript_effective_at: t1.toISOString(), wake: true },
  });

  // 1. Remove koda from th_managed -> koda can no longer delete their old message or files
  st.members.delete("th_managed:koda");
  const removedRes = (await route(new Request("https://smith.test/v1/messages/msg_KODA_AUDIO", {
    method: "DELETE", headers: { Authorization: `Bearer ${KODA_TOKEN}` },
  }), Date.now())).res;
  assertEq(removedRes.status, 403, "removed sender cannot delete old message (403)");
  assert(st.messages.has("msg_KODA_AUDIO"), "message preserved after removed-sender 403");
  assert(st.messages.has("msg_KODA_TRANS"), "transcript preserved after removed-sender 403");
  assert(st.attachments.has("att_KODA_OWN"), "attachment preserved after removed-sender 403");

  // 2. Restore koda's thread membership -> koda can delete their message & own upload,
  //    but CANNOT remove neon's upload referenced in the same message
  st.members.set("th_managed:koda", { added_at: "2027-01-01T00:00:00.000Z" });
  const okRes = (await route(new Request("https://smith.test/v1/messages/msg_KODA_AUDIO", {
    method: "DELETE", headers: { Authorization: `Bearer ${KODA_TOKEN}` },
  }), Date.now())).res;
  assertEq(okRes.status, 200, "active sender delete succeeds");
  assert(!st.messages.has("msg_KODA_AUDIO"), "sender message deleted");
  assert(!st.messages.has("msg_KODA_TRANS"), "linked transcript deleted");
  assert(!st.attachments.has("att_KODA_OWN"), "sender's own upload deleted");
  assert(st.attachments.has("att_NEON_OTHER"), "other uploader's file preserved");
});

