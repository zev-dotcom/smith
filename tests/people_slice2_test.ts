// Real route-exercising tests for People Slice 2 (invites, single-use redeem,
// reentry, extend/reset/restore, final vs thread removal, per-member wake,
// per-session revoke, signout-all, and exact-lapse-instant window boundary).
// Run with:
//   SMITH_TEST_NO_SERVE=1 CUTOUT_TOKEN=legacy_test_tok deno test --no-check --allow-env --allow-read --allow-write --allow-run tests/people_slice2_test.ts

import { __setTestOverrides, route } from "../supabase/index.ts";
import { personCanReadAt } from "../supabase/people_access.ts";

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

const OWNER_TOKEN = "sm_own_slice2_owner_token";
const AGENT_TOKEN = "sm_agt_slice2_agent_token";
const OWNER_HASH = await sha256Hex(OWNER_TOKEN);
const AGENT_HASH = await sha256Hex(AGENT_TOKEN);

type MockDb = {
  people: Map<string, any>;
  invites: Map<string, any>; // key: invite_id
  sessions: Map<string, any>; // key: session_id
  threadPeople: Map<string, any>; // key: `${tid}:${pid}`
  windows: Array<{ person_id: string; started_at: string; ended_at: string | null }>;
  audits: Array<{ actor: string; action: string; detail: any }>;
};

function makeMockSql(db: MockDb) {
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

    // Auth-attempt / rate-limit / lock no-ops
    if (q.includes("rate_log") || q.includes("pg_advisory_xact_lock") || q.includes("as c,")) {
      return [{ ok: true, c: 0, g: 0, oldest: null, n: 0, at: new Date() }];
    }
    if (q.includes("smith_auth_attempts")) {
      if (q.includes("insert into")) return [{ id: 1 }];
      if (q.includes("count(*)")) return [{ n: 0 }];
      return [];
    }
    if (q.includes("insert into") && q.includes("smith_audit")) {
      db.audits.push({ actor: vals[0], action: vals[1] ?? "audit", detail: vals[2]?.__json ?? vals[2] });
      return [];
    }
    // Auth lookups
    if (q.includes("smith_owner") && vals.some((v) => v === OWNER_HASH)) return [{ "?column?": 1 }];
    if (q.includes("select agent_id, revoked_at from") && q.includes("smith_agents")) {
      const h = vals.find((v) => typeof v === "string" && v.length === 64);
      if (h === AGENT_HASH) return [{ agent_id: "koda", revoked_at: null }];
      return [];
    }

    // ---- smith_person_invites ----
    if (q.includes("insert into") && q.includes("smith_person_invites")) {
      const [invite_id, code_hash, invite_kind, target_person_id, thread_ids, display_name, role, access_term_seconds, invite_expires_at] = vals;
      db.invites.set(invite_id, {
        invite_id,
        code_hash,
        invite_kind,
        target_person_id,
        thread_ids,
        display_name,
        role,
        access_term_seconds,
        invite_expires_at,
        redeemed_at: null,
        redeemed_by: null,
        revoked_at: null,
        locked_at: null,
      });
      return [];
    }
    if (q.includes("from") && q.includes("smith_person_invites") && q.includes("where code_hash = ?")) {
      const ch = vals[0];
      for (const inv of db.invites.values()) {
        if (inv.code_hash === ch) return [{ ...inv }];
      }
      return [];
    }
    if (q.includes("update") && q.includes("smith_person_invites") && q.includes("where target_person_id = ?")) {
      const [revoked_at, pid] = vals;
      for (const inv of db.invites.values()) {
        if (inv.target_person_id === pid && inv.invite_kind === "reentry" && !inv.revoked_at && !inv.redeemed_at) {
          inv.revoked_at = revoked_at;
        }
      }
      return [];
    }
    if (q.includes("update") && q.includes("smith_person_invites") && q.includes("set revoked_at = now()")) {
      const inv = db.invites.get(vals[0]);
      if (!inv || inv.revoked_at || inv.redeemed_at) return [];
      inv.revoked_at = new Date().toISOString();
      return [{ invite_id: inv.invite_id }];
    }
    if (q.includes("update") && q.includes("smith_person_invites") && q.includes("set redeemed_at =")) {
      const [redeemed_at, redeemed_by, invite_id] = vals;
      const inv = db.invites.get(invite_id);
      if (!inv || inv.redeemed_at || inv.revoked_at) return [];
      inv.redeemed_at = redeemed_at;
      inv.redeemed_by = redeemed_by;
      return [{ invite_id: inv.invite_id }];
    }

    // ---- smith_people ----
    if (q.includes("insert into") && q.includes("smith_people")) {
      const [person_id, display_name, created_at, expires_at] = vals;
      db.people.set(person_id, {
        person_id,
        display_name,
        created_at,
        expires_at,
        wake_enabled: true,
        removed_at: null,
      });
      return [];
    }
    if (q.includes("from") && q.includes("smith_people") && q.includes("where person_id = ?")) {
      const p = db.people.get(vals[0]);
      return p ? [{ ...p }] : [];
    }
    if (q.includes("update") && q.includes("smith_people") && q.includes("set expires_at = ?")) {
      const [expires_at, pid] = vals;
      const p = db.people.get(pid);
      if (p) p.expires_at = expires_at;
      return [];
    }
    if (q.includes("update") && q.includes("smith_people") && q.includes("set removed_at =")) {
      const [removed_at, pid] = vals;
      const p = db.people.get(pid);
      if (!p || p.removed_at !== null) return [];
      p.removed_at = removed_at;
      return [{ person_id: pid }];
    }
    if (q.includes("update") && q.includes("smith_people") && q.includes("set wake_enabled =")) {
      const [wake_enabled, pid] = vals;
      const p = db.people.get(pid);
      if (!p || p.removed_at !== null) return [];
      p.wake_enabled = wake_enabled;
      return [{ person_id: pid }];
    }

    // ---- smith_person_access_windows ----
    if (q.includes("insert into") && q.includes("smith_person_access_windows")) {
      const [person_id, started_at] = vals;
      db.windows.push({ person_id, started_at, ended_at: null });
      return [];
    }
    if (q.includes("from") && q.includes("smith_person_access_windows") && q.includes("where person_id = ?")) {
      return db.windows.filter((w) => w.person_id === vals[0]).map((w) => ({ ...w }));
    }
    if (q.includes("update") && q.includes("smith_person_access_windows") && q.includes("set ended_at =")) {
      const [ended_at, pid] = vals;
      for (const w of db.windows) {
        if (w.person_id === pid && w.ended_at === null) w.ended_at = ended_at;
      }
      return [];
    }

    // ---- smith_person_sessions ----
    if (q.includes("insert into") && q.includes("smith_person_sessions")) {
      const [session_id, person_id, token_hash, device_label, created_at, last_seen_at, expires_at] = vals;
      db.sessions.set(session_id, {
        session_id,
        person_id,
        token_hash,
        device_label,
        created_at,
        last_seen_at,
        expires_at,
        revoked_at: null,
      });
      return [];
    }
    if (q.includes("update") && q.includes("smith_person_sessions") && q.includes("where person_id = ? and session_id = ?")) {
      const [pid, sid] = vals;
      const s = db.sessions.get(sid);
      if (!s || s.person_id !== pid || s.revoked_at !== null) return [];
      s.revoked_at = new Date().toISOString();
      return [{ session_id: sid }];
    }
    if (q.includes("update") && q.includes("smith_person_sessions") && q.includes("where person_id = ? and revoked_at is null")) {
      const pid = vals.length === 2 ? vals[1] : vals[0];
      const revokedAt = vals.length === 2 ? vals[0] : new Date().toISOString();
      const out: any[] = [];
      for (const s of db.sessions.values()) {
        if (s.person_id === pid && s.revoked_at === null) {
          s.revoked_at = revokedAt;
          out.push({ session_id: s.session_id });
        }
      }
      return out;
    }

    // ---- smith_thread_people ----
    if (q.includes("insert into") && q.includes("smith_thread_people")) {
      const [thread_id, person_id, role, joined_at] = vals;
      const key = `${thread_id}:${person_id}`;
      if (!db.threadPeople.has(key)) {
        db.threadPeople.set(key, { thread_id, person_id, role, joined_at, removed_at: null });
      }
      return [];
    }
    if (q.includes("update") && q.includes("smith_thread_people") && q.includes("set removed_at = now()")) {
      const [thread_id, person_id] = vals;
      const row = db.threadPeople.get(`${thread_id}:${person_id}`);
      if (!row || row.removed_at !== null) return [];
      row.removed_at = new Date().toISOString();
      return [{ person_id }];
    }

    return [];
  };

  const tag: any = (strings: TemplateStringsArray, ...vals: any[]) => {
    const f = flatten(strings, vals);
    const p: any = exec(f.text, f.params);
    p.__frag = f;
    return p;
  };
  tag.unsafe = (s: string) => ({ __unsafe: s });
  tag.json = (v: any) => ({ __json: v });
  tag.begin = async (fn: (tx: any) => Promise<any>) => await fn(tag);
  return tag;
}

function makeFreshDb(): MockDb {
  return {
    people: new Map(),
    invites: new Map(),
    sessions: new Map(),
    threadPeople: new Map(),
    windows: [],
    audits: [],
  };
}

async function call(method: string, path: string, token: string | null, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new Request(`https://smith.test${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const out = await route(req, Date.now());
  const text = await out.res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: out.res.status, json, text };
}

Deno.test("Slice 2: invite validation, owner-only gate, and revoke", async () => {
  const db = makeFreshDb();
  __setTestOverrides({ sql: makeMockSql(db) });

  // Non-owner rejected
  const agt = await call("POST", "/v1/owner/people/invites", AGENT_TOKEN, {
    invite_kind: "new_person",
    display_name: "Maya",
    role: "member",
    thread_ids: ["th_1"],
    link_ttl_seconds: 3600,
    never_expires: true,
  });
  assertEq(agt.status, 403, "agent cannot create person invite");

  // Missing explicit expiry choice -> 422
  const noTerm = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "new_person",
    display_name: "Maya",
    role: "member",
    thread_ids: ["th_1"],
    link_ttl_seconds: 3600,
  });
  assertEq(noTerm.status, 422, "new_person requires explicit expiry choice");

  // Link TTL > 7d -> 422
  const longLink = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "new_person",
    display_name: "Maya",
    role: "member",
    thread_ids: ["th_1"],
    link_ttl_seconds: 8 * 86400,
    never_expires: true,
  });
  assertEq(longLink.status, 422, "link TTL capped at 7 days");

  // Valid never_expires invite -> 201, then revoke -> 200, then redeem -> 410
  const ok = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "new_person",
    display_name: "Maya",
    role: "member",
    thread_ids: ["th_1", "th_2"],
    link_ttl_seconds: 3600,
    never_expires: true,
  });
  assertEq(ok.status, 201, "valid never_expires invite");
  assertEq(ok.json.access_term_seconds, null, "never_expires stored as null");
  assert(typeof ok.json.code === "string" && ok.json.code.length >= 6, "code returned");

  const rev = await call("DELETE", `/v1/owner/people/invites/${ok.json.invite_id}`, OWNER_TOKEN);
  assertEq(rev.status, 200, "revoke pending invite");
  const red = await call("POST", "/v1/people/redeem", null, { code: ok.json.code });
  assertEq(red.status, 410, "revoked invite cannot be redeemed");
});

Deno.test("Slice 2: redeem new_person (never + finite), single-use 410, and reentry leaves term/windows unchanged", async () => {
  const db = makeFreshDb();
  __setTestOverrides({ sql: makeMockSql(db) });

  // 1. new_person with never_expires
  const invNever = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "new_person",
    display_name: "Aria",
    role: "member",
    thread_ids: ["th_1", "th_2"],
    link_ttl_seconds: 3600,
    never_expires: true,
  });
  assertEq(invNever.status, 201, "create never_expires invite");

  const red1 = await call("POST", "/v1/people/redeem", null, { code: invNever.json.code, device_label: "iPhone" });
  assertEq(red1.status, 200, "redeem never_expires invite");
  assertEq(red1.json.expires_at, null, "never_expires redeems with expires_at = null");
  assert(String(red1.json.token).startsWith("sm_ppl_"), "issues sm_ppl_ session token");
  assertEq(db.windows.filter((w) => w.person_id === red1.json.person_id).length, 1, "opens 1 initial window");

  // Single-use: second redeem -> 410
  const redDup = await call("POST", "/v1/people/redeem", null, { code: invNever.json.code });
  assertEq(redDup.status, 410, "single-use invite refuses second redeem");

  // 2. new_person with finite term
  const invFin = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "new_person",
    display_name: "Devon",
    role: "guest",
    thread_ids: ["th_1"],
    link_ttl_seconds: 3600,
    access_term_seconds: 86400 * 14,
  });
  assertEq(invFin.status, 201, "create finite invite");
  const redFin = await call("POST", "/v1/people/redeem", null, { code: invFin.json.code, device_label: "MacBook" });
  assertEq(redFin.status, 200, "redeem finite invite");
  assert(typeof redFin.json.expires_at === "string", "finite invite sets expires_at");
  const origExpires = redFin.json.expires_at;
  const origWindows = db.windows.filter((w) => w.person_id === redFin.json.person_id).length;

  // 3. reentry rejects thread_ids, role, AND access_term_seconds (session-only per v11)
  const badReThreads = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: redFin.json.person_id,
    thread_ids: ["th_3"],
    link_ttl_seconds: 3600,
  });
  assertEq(badReThreads.status, 422, "reentry rejects thread_ids");

  const badReRole = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: redFin.json.person_id,
    role: "member",
    link_ttl_seconds: 3600,
  });
  assertEq(badReRole.status, 422, "reentry rejects role");

  const badReTerm = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: redFin.json.person_id,
    link_ttl_seconds: 3600,
    access_term_seconds: 86400,
  });
  assertEq(badReTerm.status, 422, "reentry rejects access_term_seconds");

  // 4. valid session-only reentry binds to same person_id, leaves expires_at, windows & threads unchanged
  const okRe = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: redFin.json.person_id,
    link_ttl_seconds: 3600,
  });
  assertEq(okRe.status, 201, "create session-only reentry invite");
  assertEq(okRe.json.role, null, "reentry stores null role");
  assertEq(okRe.json.thread_ids.length, 0, "reentry stores empty thread_ids");

  const threadCountBefore = db.threadPeople.size;
  const redRe = await call("POST", "/v1/people/redeem", null, { code: okRe.json.code, device_label: "iPad" });
  assertEq(redRe.status, 200, "redeem reentry invite");
  assertEq(redRe.json.person_id, redFin.json.person_id, "reentry binds to existing person_id");
  assertEq(redRe.json.expires_at, origExpires, "reentry leaves expires_at unchanged");
  assertEq(db.windows.filter((w) => w.person_id === redFin.json.person_id).length, origWindows, "reentry leaves windows unchanged");
  assert(redRe.json.session_id !== redFin.json.session_id, "reentry creates a 2nd independent session");
  assertEq(db.threadPeople.size, threadCountBefore, "reentry does NOT add or widen thread memberships");
});

Deno.test("Slice 2: extend/reset/restore (lapsed-only + session revoke), lapsed reentry refusal, removal cancels pending reentry", async () => {
  const db = makeFreshDb();
  __setTestOverrides({ sql: makeMockSql(db) });

  // Create & redeem a never_expires person
  const inv = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "new_person",
    display_name: "Nora",
    role: "member",
    thread_ids: ["th_1", "th_2"],
    link_ttl_seconds: 3600,
    never_expires: true,
  });
  const red = await call("POST", "/v1/people/redeem", null, { code: inv.json.code, device_label: "Laptop" });
  const pid = red.json.person_id;
  const sid1 = red.json.session_id;

  // Refuse restore on an ACTIVE (non-lapsed) person
  const badRestoreActive = await call("POST", `/v1/owner/people/${pid}/restore`, OWNER_TOKEN, { access_term_seconds: 86400 });
  assertEq(badRestoreActive.status, 422, "restore refused while person is still active");

  // Refuse extend on never_expires
  const badExt = await call("POST", `/v1/owner/people/${pid}/extend`, OWNER_TOKEN, { access_term_seconds: 86400 });
  assertEq(badExt.status, 422, "extend refused on never_expires person");

  // Reset never_expires -> finite term
  const rst = await call("POST", `/v1/owner/people/${pid}/reset`, OWNER_TOKEN, { access_term_seconds: 86400 });
  assertEq(rst.status, 200, "reset to finite term");
  assert(typeof rst.json.expires_at === "string", "reset sets finite expires_at");
  const afterResetMs = Date.parse(rst.json.expires_at);

  // Extend finite term -> advances expires_at
  const ext = await call("POST", `/v1/owner/people/${pid}/extend`, OWNER_TOKEN, { access_term_seconds: 86400 });
  assertEq(ext.status, 200, "extend finite term");
  assert(Date.parse(ext.json.expires_at) > afterResetMs, "extend moves expires_at forward");

  // Create a pending reentry invite while still active, then simulate lapse:
  const pendingBeforeLapse = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: pid,
    link_ttl_seconds: 3600,
  });
  assertEq(pendingBeforeLapse.status, 201, "reentry invite created while active");

  const lapseIso = new Date(Date.now() - 3600_000).toISOString();
  db.people.get(pid).expires_at = lapseIso;

  // Blocker 2: refuse reentry create AND redeem while lapsed
  const reWhileLapsed = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: pid,
    link_ttl_seconds: 3600,
  });
  assertEq(reWhileLapsed.status, 403, "reentry invite creation refused while lapsed");

  const redeemWhileLapsed = await call("POST", "/v1/people/redeem", null, { code: pendingBeforeLapse.json.code });
  assertEq(redeemWhileLapsed.status, 403, "reentry redeem refused while lapsed");

  // Restore lapsed person: closes old window at exact lapse instant, opens new window,
  // AND revokes all prior sessions + pending reentry invites in the same transaction
  const restore = await call("POST", `/v1/owner/people/${pid}/restore`, OWNER_TOKEN, { access_term_seconds: 86400 * 7 });
  assertEq(restore.status, 200, "restore lapsed person");
  assertEq(restore.json.sessions_revoked, true, "restore reports sessions_revoked=true");
  assert(db.sessions.get(sid1).revoked_at !== null, "old session sid1 revoked in restore transaction");
  assert(db.invites.get(pendingBeforeLapse.json.invite_id).revoked_at !== null, "pending reentry invite revoked on restore");
  const pWins = db.windows.filter((w) => w.person_id === pid);
  assertEq(pWins.length, 2, "restore creates 2 discrete access windows");
  assertEq(pWins[0].ended_at, lapseIso, "first window closed at exact lapse instant");
  assertEq(pWins[1].ended_at, null, "second window open");

  // Per-thread removal leaves person active
  const rmThr = await call("DELETE", `/v1/owner/threads/th_2/people/${pid}`, OWNER_TOKEN);
  assertEq(rmThr.status, 200, "per-thread removal succeeds");
  assertEq(db.people.get(pid).removed_at, null, "per-thread removal does not remove person");
  assert(db.threadPeople.get(`th_2:${pid}`).removed_at !== null, "thread membership marked removed");
  assertEq(db.threadPeople.get(`th_1:${pid}`).removed_at, null, "other thread membership still active");

  // Per-member wake toggle
  const wakeOff = await call("PATCH", `/v1/owner/people/${pid}/wake`, OWNER_TOKEN, { wake_enabled: false });
  assertEq(wakeOff.status, 200, "wake toggle off");
  assertEq(db.people.get(pid).wake_enabled, false, "wake_enabled persisted as false");

  // Issue two new sessions via fresh reentry invites after restore, revoke one, signout-all the other
  const re1 = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: pid,
    link_ttl_seconds: 3600,
  });
  const red2 = await call("POST", "/v1/people/redeem", null, { code: re1.json.code, device_label: "Phone" });
  const sid2 = red2.json.session_id;

  const re2 = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: pid,
    link_ttl_seconds: 3600,
  });
  const red3 = await call("POST", "/v1/people/redeem", null, { code: re2.json.code, device_label: "Tablet" });
  const sid3 = red3.json.session_id;

  const rev2 = await call("DELETE", `/v1/owner/people/${pid}/sessions/${sid2}`, OWNER_TOKEN);
  assertEq(rev2.status, 200, "revoke single session");
  assert(db.sessions.get(sid2).revoked_at !== null, "session 2 revoked");
  assertEq(db.sessions.get(sid3).revoked_at, null, "session 3 still active");

  const signout = await call("POST", `/v1/owner/people/${pid}/signout-all`, OWNER_TOKEN);
  assertEq(signout.status, 200, "signout-all succeeds");
  assertEq(signout.json.revoked_count, 1, "signout-all revoked remaining active session");
  assert(db.sessions.get(sid3).revoked_at !== null, "session 3 revoked by signout-all");

  // Create a pending reentry invite, then permanently remove person -> cancels pending reentry invite!
  const pendingBeforeRemove = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: pid,
    link_ttl_seconds: 3600,
  });
  assertEq(pendingBeforeRemove.status, 201, "pending reentry invite created before removal");

  const rmPpl = await call("DELETE", `/v1/owner/people/${pid}`, OWNER_TOKEN);
  assertEq(rmPpl.status, 200, "final person removal succeeds");
  assert(db.people.get(pid).removed_at !== null, "removed_at set");
  assert(db.invites.get(pendingBeforeRemove.json.invite_id).revoked_at !== null, "removal cancels pending reentry invites");

  const restoreRemoved = await call("POST", `/v1/owner/people/${pid}/restore`, OWNER_TOKEN, { never_expires: true });
  assertEq(restoreRemoved.status, 403, "removed person cannot be restored");

  const reRemoved = await call("POST", "/v1/owner/people/invites", OWNER_TOKEN, {
    invite_kind: "reentry",
    target_person_id: pid,
    link_ttl_seconds: 3600,
  });
  assertEq(reRemoved.status, 403, "removed person cannot receive reentry invite");
});

Deno.test("Slice 2: exact-lapse-instant window boundary excludes t === expires_at", () => {
  const start = "2027-01-01T00:00:00.000Z";
  const lapse = "2027-01-02T00:00:00.000Z";
  const restoredAt = "2027-01-03T00:00:00.000Z";
  const nowMs = Date.parse("2027-01-03T01:00:00.000Z");

  const person = {
    person_id: "ppl_bound",
    display_name: "Boundary",
    created_at: start,
    expires_at: "2027-01-10T00:00:00.000Z",
    wake_enabled: true,
    removed_at: null,
  };
  const session = {
    session_id: "ses_1",
    person_id: "ppl_bound",
    created_at: start,
    expires_at: "2027-02-01T00:00:00.000Z",
    revoked_at: null,
  };
  const tm = {
    thread_id: "th_1",
    person_id: "ppl_bound",
    role: "member" as const,
    joined_at: start,
    removed_at: null,
  };
  const windows = [
    { started_at: start, ended_at: lapse },
    { started_at: restoredAt, ended_at: null },
  ];

  // 1ms before lapse: readable
  assertEq(personCanReadAt(person, session, tm, windows, "2027-01-01T23:59:59.999Z", nowMs), true, "1ms before lapse is readable");
  // Exact lapse instant: excluded (person is lapsed at t === expires_at)
  assertEq(personCanReadAt(person, session, tm, windows, lapse, nowMs), false, "exact lapse instant is excluded");
  // During lapse gap: excluded
  assertEq(personCanReadAt(person, session, tm, windows, "2027-01-02T12:00:00.000Z", nowMs), false, "lapse gap is excluded");
  // At restore instant: readable
  assertEq(personCanReadAt(person, session, tm, windows, restoredAt, nowMs), true, "at restore instant is readable");
});
