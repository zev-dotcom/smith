// Smith Adding People (spec v11) — Slice 1 v2 tests covering all 7 @i2 review items + SQL verification.
// Run with: deno test --allow-read tests/people_slice1_test.ts

import {
  computeRestoreWindows,
  computeTermUpdate,
  INVITE_LINK_MAX_SECONDS,
  isPersonActive,
  isSessionValid,
  isThreadAccessActive,
  personCanFetchAttachment,
  personCanReadAt,
  personPostPolicy,
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
  validateAccessTermChoice,
  validateInviteInput,
  type PersonAccessWindow,
  type PersonRecord,
  type PersonSession,
  type ThreadPersonMembership,
} from "../supabase/people_access.ts";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error("Assertion failed: " + msg);
}
function assertEq<T>(actual: T, expected: T, msg: string): void {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const mkSession = (personId: string, created = "2027-01-01T00:00:00.000Z"): PersonSession => ({
  session_id: "ses_1",
  person_id: personId,
  created_at: created,
  last_seen_at: created,
  expires_at: new Date(Date.parse(created) + SESSION_MAX_MS).toISOString(),
  revoked_at: null,
});

Deno.test("Item 1: final person removal is irreversible and separate from per-thread removal", () => {
  const now = Date.parse("2027-01-02T00:00:00.000Z");
  const p: PersonRecord = {
    person_id: "ppl_1", display_name: "Alice", created_at: "2027-01-01T00:00:00.000Z",
    expires_at: null, removed_at: null,
  };
  const s = mkSession("ppl_1");
  const tm1: ThreadPersonMembership = { thread_id: "th_1", person_id: "ppl_1", role: "member", joined_at: "2027-01-01T00:00:00.000Z", removed_at: "2027-01-01T12:00:00.000Z" };
  const tm2: ThreadPersonMembership = { thread_id: "th_2", person_id: "ppl_1", role: "member", joined_at: "2027-01-01T00:00:00.000Z", removed_at: null };
  const wins: PersonAccessWindow[] = [{ started_at: "2027-01-01T00:00:00.000Z", ended_at: null }];

  // Thread removal blocks th_1 only; th_2 remains active!
  assertEq(isThreadAccessActive(p, s, tm1, now), false, "removed from th_1 denied");
  assertEq(isThreadAccessActive(p, s, tm2, now), true, "still active in th_2");

  // Final person removal blocks ALL threads and REFUSES restore!
  const removedPerson: PersonRecord = { ...p, removed_at: "2027-01-01T18:00:00.000Z" };
  assertEq(isPersonActive(removedPerson, now), false, "removed person inactive");
  assertEq(isThreadAccessActive(removedPerson, s, tm2, now), false, "removed person denied on th_2 too");
  assertEq(personCanReadAt(removedPerson, s, tm2, wins, "2027-01-01T06:00:00.000Z", now), false, "removed person cannot read");
  const restoreAttempt = computeRestoreWindows(removedPerson, wins, now, null);
  assertEq(restoreAttempt.ok, false, "removed person is FINAL — restore refused");
});

Deno.test("Item 2: single person-level access term & lapse gap apply across all threads", () => {
  const t0 = "2027-01-01T10:00:00.000Z";
  const t1 = "2027-01-02T10:00:00.000Z"; // lapse
  const tGap = "2027-01-03T10:00:00.000Z";
  const t2 = "2027-01-04T10:00:00.000Z"; // restore
  const t3 = "2027-01-11T10:00:00.000Z";

  const p: PersonRecord = { person_id: "ppl_1", display_name: "Alice", created_at: t0, expires_at: t1, removed_at: null };
  const s = mkSession("ppl_1", t0);
  const tm1: ThreadPersonMembership = { thread_id: "th_1", person_id: "ppl_1", role: "member", joined_at: t0, removed_at: null };
  const tm2: ThreadPersonMembership = { thread_id: "th_2", person_id: "ppl_1", role: "member", joined_at: "2027-01-01T15:00:00.000Z", removed_at: null };
  const wins: PersonAccessWindow[] = [{ started_at: t0, ended_at: null }];

  // While lapsed: denied on both threads
  assertEq(personCanReadAt(p, s, tm1, wins, "2027-01-01T12:00:00.000Z", Date.parse(tGap)), false, "lapsed denied on th_1");
  assertEq(personCanReadAt(p, s, tm2, wins, "2027-01-01T18:00:00.000Z", Date.parse(tGap)), false, "lapsed denied on th_2");

  // Restored: gap permanently hidden on both threads, pre-join hidden on th_2
  const res = computeRestoreWindows(p, wins, Date.parse(t2), t3);
  assert(res.ok, "lapsed person can be restored");
  if (!res.ok) return;
  const now = Date.parse("2027-01-05T00:00:00.000Z");
  assertEq(personCanReadAt(res.person, s, tm1, res.windows, tGap, now), false, "gap message hidden on th_1");
  assertEq(personCanReadAt(res.person, s, tm2, res.windows, tGap, now), false, "gap message hidden on th_2");
  assertEq(personCanReadAt(res.person, s, tm2, res.windows, "2027-01-01T12:00:00.000Z", now), false, "pre-join message hidden on th_2");
  assertEq(personCanReadAt(res.person, s, tm1, res.windows, "2027-01-04T12:00:00.000Z", now), true, "post-restore message visible");
});

Deno.test("Item 3: multi-device sessions enforce 30d idle, 90d max, and single-device revoke", () => {
  const s1 = mkSession("ppl_1", "2027-01-01T00:00:00.000Z");
  const s2: PersonSession = { ...s1, session_id: "ses_2", revoked_at: "2027-01-02T00:00:00.000Z" };
  assertEq(isSessionValid(s1, Date.parse("2027-01-10T00:00:00.000Z")), true, "device 1 active");
  assertEq(isSessionValid(s2, Date.parse("2027-01-10T00:00:00.000Z")), false, "device 2 revoked independently");
  assertEq(isSessionValid(s1, Date.parse("2027-01-01T00:00:00.000Z") + SESSION_IDLE_MS), false, "30-day idle expires session");
  const activeIdle: PersonSession = { ...s1, last_seen_at: new Date(Date.parse("2027-01-01T00:00:00.000Z") + SESSION_MAX_MS - 1000).toISOString() };
  assertEq(isSessionValid(activeIdle, Date.parse("2027-01-01T00:00:00.000Z") + SESSION_MAX_MS), false, "90-day hard cap expires session");
});

Deno.test("Item 4 & 5: invites support reentry, multi-thread, 7-day link cap, and uncapped finite terms", () => {
  assertEq(validateInviteInput({ invite_kind: "reentry", thread_ids: ["th_1"], never_expires: true }).ok, false, "reentry requires target_person_id");
  assertEq(validateInviteInput({ invite_kind: "new_person", target_person_id: "ppl_1", thread_ids: ["th_1"], never_expires: true }).ok, false, "new_person forbids target_person_id");
  assertEq(validateInviteInput({ invite_kind: "new_person", thread_ids: ["th_1"], link_ttl_seconds: INVITE_LINK_MAX_SECONDS + 1, never_expires: true }).ok, false, "link > 7 days rejected");
  assertEq(validateInviteInput({ invite_kind: "new_person", thread_ids: [], never_expires: true }).ok, false, "empty thread_ids rejected");

  // Re-entry invites are session-only: must carry NO thread_ids, NO role, and NO access term
  assertEq(validateInviteInput({ invite_kind: "reentry", target_person_id: "ppl_1", thread_ids: ["th_1"] }).ok, false, "reentry with thread_ids rejected");
  assertEq(validateInviteInput({ invite_kind: "reentry", target_person_id: "ppl_1", role: "member" }).ok, false, "reentry with role rejected");
  assertEq(validateInviteInput({ invite_kind: "reentry", target_person_id: "ppl_1", access_term_seconds: 3600 }).ok, false, "reentry with finite term rejected");
  assertEq(validateInviteInput({ invite_kind: "reentry", target_person_id: "ppl_1", never_expires: true }).ok, false, "reentry with never_expires rejected");
  const okReentry = validateInviteInput({ invite_kind: "reentry", target_person_id: "ppl_1", link_ttl_seconds: INVITE_LINK_MAX_SECONDS });
  assert(okReentry.ok && okReentry.access_term_seconds === null, "session-only reentry accepted");

  // New-person multi-thread invite with 5-year finite term (no 1-year cap!)
  const fiveYears = 5 * 365 * 86400;
  const okNew = validateInviteInput({
    invite_kind: "new_person", thread_ids: ["th_1", "th_2"],
    link_ttl_seconds: INVITE_LINK_MAX_SECONDS, access_term_seconds: fiveYears,
  });
  assert(okNew.ok && okNew.access_term_seconds === fiveYears, "5-year finite term accepted for new_person");
  assertEq(validateAccessTermChoice({}).ok, false, "omitted term still rejected (never not pre-selected)");
});

Deno.test("Item 6: attachments use ONLY message effective time (pre-lapse upload posted during lapse stays hidden)", () => {
  const t0 = "2027-01-01T00:00:00.000Z";
  const t1 = "2027-01-02T00:00:00.000Z"; // lapse
  const tGap = "2027-01-03T00:00:00.000Z"; // message posted during lapse (even if file uploaded at t0!)
  const t2 = "2027-01-04T00:00:00.000Z"; // restored
  const p: PersonRecord = { person_id: "ppl_1", display_name: "Alice", created_at: t0, expires_at: t1, removed_at: null };
  const s = mkSession("ppl_1", t0);
  const tm: ThreadPersonMembership = { thread_id: "th_1", person_id: "ppl_1", role: "member", joined_at: t0, removed_at: null };
  const res = computeRestoreWindows(p, [{ started_at: t0, ended_at: null }], Date.parse(t2), null);
  assert(res.ok, "restored");
  if (!res.ok) return;
  const now = Date.parse("2027-01-05T00:00:00.000Z");
  assertEq(personCanFetchAttachment(res.person, s, tm, res.windows, tGap, now), false, "file posted during lapse hidden after restore");
  assertEq(personCanFetchAttachment(res.person, s, tm, res.windows, "2027-01-04T12:00:00.000Z", now), true, "file posted in active window visible");
});

Deno.test("Item 7 & per-member wake switch: extend refused on never-expires; two-member independent wake switch", () => {
  const now = Date.parse("2027-01-02T00:00:00.000Z");
  const memberA: PersonRecord = { person_id: "ppl_a", display_name: "Alice", created_at: "2027-01-01T00:00:00.000Z", expires_at: null, wake_enabled: false, removed_at: null };
  const memberB: PersonRecord = { person_id: "ppl_b", display_name: "Bob", created_at: "2027-01-01T00:00:00.000Z", expires_at: null, wake_enabled: true, removed_at: null };
  assertEq(computeTermUpdate(memberA, now, "extend", 86400).ok, false, "extend on never-expires refused");
  assertEq(computeTermUpdate(memberA, now, "reset", 86400).ok, true, "reset on never-expires allowed");

  const tmA: ThreadPersonMembership = { thread_id: "th_1", person_id: "ppl_a", role: "member", joined_at: "2027-01-01T00:00:00.000Z", removed_at: null };
  const tmB: ThreadPersonMembership = { thread_id: "th_1", person_id: "ppl_b", role: "member", joined_at: "2027-01-01T00:00:00.000Z", removed_at: null };
  const polA = personPostPolicy(memberA, mkSession("ppl_a"), tmA, now);
  const polB = personPostPolicy(memberB, mkSession("ppl_b"), tmB, now);
  assert(polA.ok && polA.wake === false, "Member A wake_enabled=false does not wake agents");
  assert(polB.ok && polB.wake === true, "Member B wake_enabled=true wakes agents independently");

  const capped = personPostPolicy(memberB, mkSession("ppl_b"), tmB, now, { member_wake_enabled: true, member_wake_per_hour: 5 }, 5);
  assert(capped.ok && capped.wake === false, "member wake hourly limit enforced");
});

Deno.test("SQL migration & rollback cover all 6 tables with RLS, anon/auth revoke, and search_path note", async () => {
  const mig = await Deno.readTextFile("supabase/migrate_people.sql");
  const rb = await Deno.readTextFile("supabase/rollback_people.sql");
  assert(mig.includes("SMITH_TABLES_SCHEMA") && mig.includes("search_path"), "schema targeting documented");
  for (const tbl of [
    "smith_people", "smith_person_sessions", "smith_person_invites",
    "smith_thread_people", "smith_person_access_windows", "smith_people_settings",
  ]) {
    assert(mig.includes(`create table if not exists ${tbl}`), `migration creates ${tbl}`);
    assert(mig.includes(`alter table ${tbl} enable row level security`), `RLS enabled on ${tbl}`);
    assert(mig.includes(`revoke all on ${tbl} from anon, authenticated`), `anon/auth revoked on ${tbl}`);
    assert(rb.includes(`drop table if exists ${tbl}`), `rollback drops ${tbl}`);
  }
});
