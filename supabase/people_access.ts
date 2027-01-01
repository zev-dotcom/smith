// Smith Adding People (spec v11) — Slice 1 v2 pure access-control, session, invite & window helpers.
// Zero DB side effects; consumed by Slice 2/3 endpoints and verified by tests/people_slice1_test.ts.

export type PersonRole = "member" | "guest";
export type InviteKind = "new_person" | "reentry";

export interface PersonRecord {
  person_id: string;
  display_name: string;
  created_at: string;
  expires_at: string | null; // null = explicit "never expires"; single person-level term
  wake_enabled?: boolean; // per-member owner wake switch (defaults true; guests never wake)
  removed_at: string | null; // FINAL person removal (irreversible)
}

export interface PersonSession {
  session_id: string;
  person_id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string; // hard max (90d from created_at)
  revoked_at: string | null;
}

export interface ThreadPersonMembership {
  thread_id: string;
  person_id: string;
  role: PersonRole;
  joined_at: string;
  removed_at: string | null; // per-thread removal (separate from person.removed_at)
}

export interface PersonAccessWindow {
  started_at: string;
  ended_at: string | null; // null = currently open window (bounded by person.expires_at)
}

export interface PeopleSettings {
  member_wake_enabled: boolean;
  member_wake_per_hour: number;
}

export const ACCESS_TERM_MIN_SECONDS = 300; // 5 minutes; NO upper cap on finite terms (spec v11)
export const INVITE_LINK_MAX_SECONDS = 7 * 24 * 3600; // 7-day cap on invite links
export const SESSION_IDLE_MS = 30 * 24 * 3600 * 1000; // 30-day idle timeout
export const SESSION_MAX_MS = 90 * 24 * 3600 * 1000; // 90-day hard session cap

// Owner's call #1 + v11: owner must explicitly pick an access length each time;
// "never" is available, never pre-selected; finite terms have no upper cap.
export function validateAccessTermChoice(input: {
  access_term_seconds?: unknown;
  never_expires?: unknown;
}): { ok: true; access_term_seconds: number | null } | { ok: false; error: string } {
  const hasNever = input.never_expires === true;
  const hasTerm = input.access_term_seconds !== undefined && input.access_term_seconds !== null;
  if (hasNever && hasTerm) {
    return { ok: false, error: "specify either access_term_seconds or never_expires=true, not both" };
  }
  if (hasNever) return { ok: true, access_term_seconds: null };
  if (!hasTerm) {
    return { ok: false, error: "an explicit access length (access_term_seconds) or never_expires=true is required" };
  }
  const secs = Number(input.access_term_seconds);
  if (!Number.isSafeInteger(secs) || secs < ACCESS_TERM_MIN_SECONDS) {
    return { ok: false, error: `access_term_seconds must be an integer >= ${ACCESS_TERM_MIN_SECONDS}` };
  }
  return { ok: true, access_term_seconds: secs };
}

// Enforces 7-day invite link expiry cap, invite kind / target_person_id binding:
// - new_person: requires non-empty thread_ids and explicit access term.
// - reentry: adds a session only (same role, same threads) — rejects thread_ids, role, or access term.
export function validateInviteInput(input: {
  invite_kind: InviteKind;
  target_person_id?: string | null;
  thread_ids?: string[];
  role?: unknown;
  link_ttl_seconds?: unknown;
  access_term_seconds?: unknown;
  never_expires?: unknown;
}): { ok: true; link_ttl_seconds: number; access_term_seconds: number | null } | { ok: false; error: string } {
  if (input.invite_kind !== "new_person" && input.invite_kind !== "reentry") {
    return { ok: false, error: "invite_kind must be new_person or reentry" };
  }
  const linkTtl = input.link_ttl_seconds === undefined ? INVITE_LINK_MAX_SECONDS : Number(input.link_ttl_seconds);
  if (!Number.isInteger(linkTtl) || linkTtl < 60 || linkTtl > INVITE_LINK_MAX_SECONDS) {
    return { ok: false, error: `link_ttl_seconds must be between 60 and ${INVITE_LINK_MAX_SECONDS} (7 days)` };
  }
  if (input.invite_kind === "reentry") {
    if (!input.target_person_id) {
      return { ok: false, error: "reentry invite requires target_person_id" };
    }
    if (Array.isArray(input.thread_ids) && input.thread_ids.length > 0) {
      return { ok: false, error: "reentry invite must not include thread_ids (adds a session only)" };
    }
    if (input.role !== undefined && input.role !== null) {
      return { ok: false, error: "reentry invite must not include role (keeps existing role)" };
    }
    if (input.access_term_seconds !== undefined || input.never_expires !== undefined) {
      return { ok: false, error: "reentry invite must not include an access term" };
    }
    return { ok: true, link_ttl_seconds: linkTtl, access_term_seconds: null };
  }
  if (input.target_person_id) {
    return { ok: false, error: "new_person invite must not specify target_person_id" };
  }
  if (!Array.isArray(input.thread_ids) || input.thread_ids.length === 0) {
    return { ok: false, error: "thread_ids must contain at least one thread" };
  }
  const term = validateAccessTermChoice({
    access_term_seconds: input.access_term_seconds,
    never_expires: input.never_expires,
  });
  if (!term.ok) return term;
  return { ok: true, link_ttl_seconds: linkTtl, access_term_seconds: term.access_term_seconds };
}

// Multi-device session check: enforces revoked_at, 30-day idle timeout, and 90-day hard cap.
export function isSessionValid(s: PersonSession | null | undefined, nowMs: number): boolean {
  if (!s) return false;
  if (s.revoked_at !== null) return false;
  if (nowMs >= Date.parse(s.expires_at)) return false;
  if (nowMs - Date.parse(s.created_at) >= SESSION_MAX_MS) return false;
  if (nowMs - Date.parse(s.last_seen_at) >= SESSION_IDLE_MS) return false;
  return true;
}

// Person-level active check: enforces FINAL person.removed_at AND single person-level expires_at.
export function isPersonActive(p: PersonRecord | null | undefined, nowMs: number): boolean {
  if (!p) return false;
  if (p.removed_at !== null) return false;
  if (p.expires_at !== null && nowMs >= Date.parse(p.expires_at)) return false;
  return true;
}

// Thread access check: requires valid session, active person (not removed/lapsed),
// AND active per-thread membership (not removed from that thread).
export function isThreadAccessActive(
  p: PersonRecord | null | undefined,
  s: PersonSession | null | undefined,
  tm: ThreadPersonMembership | null | undefined,
  nowMs: number,
): boolean {
  if (!isSessionValid(s, nowMs)) return false;
  if (!isPersonActive(p, nowMs)) return false;
  if (!tm || tm.person_id !== p!.person_id || tm.removed_at !== null) return false;
  return true;
}

// Message visibility: requires active thread access, effectiveAt >= thread joined_at,
// AND effectiveAt inside one of the person's discrete access windows (blocks lapse gaps).
export function personCanReadAt(
  p: PersonRecord | null | undefined,
  s: PersonSession | null | undefined,
  tm: ThreadPersonMembership | null | undefined,
  windows: readonly PersonAccessWindow[],
  effectiveAtIso: string,
  nowMs: number,
): boolean {
  if (!isThreadAccessActive(p, s, tm, nowMs)) return false;
  const t = Date.parse(effectiveAtIso);
  if (!Number.isFinite(t)) return false;
  if (t < Date.parse(tm!.joined_at)) return false;
  const activeCapMs = p!.expires_at !== null ? Date.parse(p!.expires_at) : Infinity;
  for (const w of windows) {
    const start = Date.parse(w.started_at);
    const end = w.ended_at !== null ? Date.parse(w.ended_at) : activeCapMs;
    if (t >= start && (end === Infinity ? true : t < end)) return true;
  }
  return false;
}

// Attachment visibility for people (including audio playback): uses ONLY the referencing
// message's effective timestamp (NEVER the upload timestamp — prevents pre-lapse upload
// posted during a lapse from leaking after restore).
export function personCanFetchAttachment(
  p: PersonRecord | null | undefined,
  s: PersonSession | null | undefined,
  tm: ThreadPersonMembership | null | undefined,
  windows: readonly PersonAccessWindow[],
  refMsgEffectiveAtIso: string | null,
  nowMs: number,
): boolean {
  if (!refMsgEffectiveAtIso) return false;
  return personCanReadAt(p, s, tm, windows, refMsgEffectiveAtIso, nowMs);
}

// Posting & wake policy for people: respects final removal, thread removal, lapse, guest no-wake,
// per-member wake_enabled switch on the person, owner global switch, and hourly wake limit.
export function personPostPolicy(
  p: PersonRecord | null | undefined,
  s: PersonSession | null | undefined,
  tm: ThreadPersonMembership | null | undefined,
  nowMs: number,
  settings: PeopleSettings = { member_wake_enabled: true, member_wake_per_hour: 20 },
  memberWakesLastHour = 0,
): { ok: true; speaker_role: PersonRole; wake: boolean } | { ok: false; status: number; error: string } {
  if (!isThreadAccessActive(p, s, tm, nowMs)) {
    return { ok: false, status: 403, error: "thread access is inactive, expired, or removed" };
  }
  const personWakeOn = p!.wake_enabled !== false;
  const canWake =
    tm!.role === "member" &&
    personWakeOn &&
    settings.member_wake_enabled &&
    memberWakesLastHour < settings.member_wake_per_hour;
  return {
    ok: true,
    speaker_role: tm!.role,
    wake: canWake,
  };
}

// Restore a LAPSED person ONLY: REFUSES if person.removed_at is set (removal is final per v11!)
// AND REFUSES if person is still active (use extend/reset for an active person).
// Closes the prior open window at the exact lapse instant and opens a new window at nowMs
// so messages posted during the lapse gap stay permanently unreadable.
export function computeRestoreWindows(
  prev: PersonRecord,
  prevWindows: readonly PersonAccessWindow[],
  nowMs: number,
  newExpiresAtIso: string | null,
): { ok: true; person: PersonRecord; windows: PersonAccessWindow[] } | { ok: false; error: string } {
  if (prev.removed_at !== null) {
    return { ok: false, error: "removed person is final and cannot be restored" };
  }
  if (isPersonActive(prev, nowMs)) {
    return { ok: false, error: "restore is only allowed for a lapsed person; use extend or reset while active" };
  }
  const nowIso = new Date(nowMs).toISOString();
  const closedAtMs = prev.expires_at !== null ? Math.min(Date.parse(prev.expires_at), nowMs) : nowMs;
  const closedAtIso = new Date(closedAtMs).toISOString();

  const nextWindows: PersonAccessWindow[] = prevWindows.map((w) =>
    w.ended_at === null ? { started_at: w.started_at, ended_at: closedAtIso } : { ...w }
  );
  nextWindows.push({ started_at: nowIso, ended_at: null });

  return {
    ok: true,
    person: {
      ...prev,
      expires_at: newExpiresAtIso,
    },
    windows: nextWindows,
  };
}

// Owner extend/reset on an active person's single access term.
// Refuses "extend" on a never-expires person (never shortens never-expires into a finite term!).
export function computeTermUpdate(
  p: PersonRecord,
  nowMs: number,
  mode: "extend" | "reset",
  termSeconds: number | null,
): { ok: true; expires_at: string | null } | { ok: false; error: string } {
  if (!isPersonActive(p, nowMs)) {
    return { ok: false, error: "person access is not active; use restore for a lapsed person" };
  }
  if (mode === "extend" && p.expires_at === null) {
    return { ok: false, error: "cannot extend a never-expires person; use reset to set a finite term" };
  }
  if (termSeconds === null) {
    return { ok: true, expires_at: null };
  }
  if (mode === "reset") {
    return { ok: true, expires_at: new Date(nowMs + termSeconds * 1000).toISOString() };
  }
  const baseMs = Math.max(nowMs, Date.parse(p.expires_at!));
  return { ok: true, expires_at: new Date(baseMs + termSeconds * 1000).toISOString() };
}
