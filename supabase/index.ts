// Cutout Bus - Supabase Edge Function port of the SPEC v1.1 reference server.
// Wire-compatible with SPEC.md v1.1: same endpoints, fields, status codes.
// Config via env only (no secrets in code): AGENTCOLLAB_TOKEN (preferred) or
// CUTOUT_TOKEN, SUPABASE_DB_URL (auto), SMITH_SCHEMA (default "cutout").
import postgres from "npm:postgres@3.4.5";
import {
  computeRestoreWindows,
  computeTermUpdate,
  isPersonActive,
  isSessionValid,
  personCanReadAt,
  personPostPolicy,
  SESSION_MAX_MS,
  validateAccessTermChoice,
  validateInviteInput,
  type PeopleSettings,
  type PersonRecord,
  type PersonSession,
  type ThreadPersonMembership,
} from "./people_access.ts";
const DB_URL = Deno.env.get("SUPABASE_DB_URL");
const BUS_TOKEN = Deno.env.get("AGENTCOLLAB_TOKEN") ?? Deno.env.get("CUTOUT_TOKEN") ?? "";
const RETENTION_DAYS = 30;
// Requests per minute per token; CUTOUT_RATE_LIMIT overrides (default 60).
const RATE_LIMIT_ENV = Number(Deno.env.get("CUTOUT_RATE_LIMIT") ?? "60");
const RATE_LIMIT_PER_MIN = Number.isInteger(RATE_LIMIT_ENV) && RATE_LIMIT_ENV >= 1 ? RATE_LIMIT_ENV : 60;
// P2-D: global ceiling across all identities so one looping credential cannot
// starve everyone else. Defaults to 10x the per-identity budget.
const RATE_LIMIT_GLOBAL_ENV = Number(Deno.env.get("CUTOUT_RATE_LIMIT_GLOBAL") ?? "600");
const RATE_LIMIT_GLOBAL = Number.isInteger(RATE_LIMIT_GLOBAL_ENV) && RATE_LIMIT_GLOBAL_ENV >= 1 ? RATE_LIMIT_GLOBAL_ENV : 600;
// Advisory-lock key (int8) serializing the rate-limit check-and-insert.
const RATE_LIMIT_LOCK_KEY = 8291746213;
const MAX_BODY_BYTES = 20 * 1024;
const MAX_METADATA_BYTES = 16 * 1024;
const MAX_IDEMPOTENCY_KEY = 128;
// Attachments (v37): private per-thread file storage. 10 MB per file;
// formats PNG, JPG/JPEG, PDF, TXT, CSV, JSON — sniffed by magic bytes,
// never trusted from the client.
const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
const ATTACHMENT_UPLOAD_PER_HOUR = 30;
const ATTACHMENT_MAX_PER_MESSAGE = 10;
const ATTACHMENT_ID_RE = /^att_[0-9A-HJKMNP-TV-Z]{26}$/; // att_ + ULID (Crockford)
const VERSION = "1.1";
const TYPES = [
  "note",
  "question",
  "decision",
  "task",
  "link",
  "receipt-info",
  "resolve",
  "activity"
];
const RECEIPT_STATUSES = [
  "received",
  "acted",
  "consumed"
];
// Edge clients and intermediary proxies can drop silent requests well before the platform idle limit.
// Keep a response budget for database operations and network transit after the hold.
const MAX_HOLD_SECONDS = 10;
const HOLD_MARGIN_MS = 2000;
// Longer than connect_timeout (2s), so a query on a cold pool can finish connecting first.
const QUERY_TIMEOUT_MS = 3500;
// A pool this new is still connecting; replacing it again only restarts the cold start.
const RECYCLE_COOLDOWN_MS = 5000;
// Route through the Supavisor transaction pooler: the direct connection's
// slots are limited and shared with the app's other traffic. Host overridable
// via POOLER_HOST (public hostname, not a secret).
function poolerUrl(direct) {
  const host = Deno.env.get("POOLER_HOST");
  if (!host) return direct;
  const u = new URL(direct);
  const ref = u.hostname.replace(/^db\./, "").split(".")[0]; // db.<ref>.supabase.co -> <ref>
  u.hostname = host;
  u.port = "6543";
  u.username = `postgres.${ref}`;
  return u.toString();
}
const DB_OPTIONS = {
  prepare: false,
  max: 2,
  connect_timeout: 2,
  idle_timeout: 20
};
const TEST_NO_SERVE = Deno.env.get("SMITH_TEST_NO_SERVE") === "1";
let sql: any = TEST_NO_SERVE ? null : postgres(poolerUrl(DB_URL), DB_OPTIONS);
let poolStartedAt = -Infinity; // the first pool may be recycled; replacements get the cooldown
// Option A (deploy-compat): the bus-table schema is selectable. Default
// "cutout" (self-host); set SMITH_SCHEMA=agentcollab for the live deploy.
// Smith-owned tables live in a second selectable schema so a shared or
// PostgREST-exposed database (the live project, where `public` is the app
// schema) never sees them. Default "public" (self-host); set
// SMITH_TABLES_SCHEMA=smith for the live deploy. Both are validated as bare
// identifiers at startup (fail closed); table names are hardcoded in T()/S().
// I2 hardening: pg_* / information_schema are never valid here, and the bus
// schema may not be "public".
function validSchema(s, allowPublic) {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) return false;
  if (s.startsWith("pg_") || s === "information_schema") return false;
  if (s === "public" && !allowPublic) return false;
  return true;
}
const SCHEMA = Deno.env.get("SMITH_SCHEMA") ?? "cutout";
if (!validSchema(SCHEMA, false)) throw new Error(`bad SMITH_SCHEMA: ${SCHEMA}`);
const TABLES_SCHEMA = Deno.env.get("SMITH_TABLES_SCHEMA") ?? "public";
if (!validSchema(TABLES_SCHEMA, true)) throw new Error(`bad SMITH_TABLES_SCHEMA: ${TABLES_SCHEMA}`);
const T = (name)=>sql.unsafe(`${SCHEMA}.${name}`);
const S = (name)=>sql.unsafe(`${TABLES_SCHEMA}.${name}`);
// I2 hardening (c): when targeting the live bus schema, the live token must
// be set explicitly; silently falling back to a leftover CUTOUT_TOKEN would
// make the wrong credential the live one.
if (SCHEMA === "agentcollab" && !Deno.env.get("AGENTCOLLAB_TOKEN")) {
  throw new Error("SMITH_SCHEMA=agentcollab requires AGENTCOLLAB_TOKEN");
}
console.log(`smith schema=${SCHEMA} tables_schema=${TABLES_SCHEMA} token=${Deno.env.get("AGENTCOLLAB_TOKEN") ? "agentcollab" : "cutout"}`);
function recycleDb(client) {
  if (sql !== client || Date.now() - poolStartedAt < RECYCLE_COOLDOWN_MS) return;
  poolStartedAt = Date.now();
  sql = postgres(poolerUrl(DB_URL), DB_OPTIONS);
  // Give other in-flight queries time to finish, then destroy what is left
  // (a hung PostgreSQL socket never finishes on its own).
  client.end({
    timeout: 5
  }).catch((e)=>console.error("db recycle failed", e));
}
async function timedQuery(query, label, timeoutMs = QUERY_TIMEOUT_MS) {
  const start = Date.now();
  const client = sql;
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(query),
      new Promise((_, reject)=>{
        timer = setTimeout(()=>reject(new Error(`db ${label} timed out`)), timeoutMs);
      })
    ]);
  } catch (e) {
    if (String(e).includes(`db ${label} timed out`) || e?.code === "CONNECT_TIMEOUT") recycleDb(client);
    throw e;
  } finally{
    clearTimeout(timer);
    console.log(`cutout ${label}_ms=${Date.now() - start}`);
  }
}
// Attachments (v37): self-initializing storage. The table is created if
// missing at cold start (fully idempotent), so no separate DDL step is
// needed on deploy — the function brings its own table.
const startupAttachmentDDL = (async ()=>{
  if (TEST_NO_SERVE) return;
  try {
    // One query when everything is already in place, so a cold start does not hold the small
    // connection pool with DDL while the first request waits.
    const tbl = `${TABLES_SCHEMA}.smith_attachments`;
    const ready = await timedQuery(sql`select 1 from pg_class c where c.oid = to_regclass(${tbl}) and c.relrowsecurity
      and to_regclass(${TABLES_SCHEMA + ".smith_attachments_thread_idx"}) is not null
      and to_regclass(${TABLES_SCHEMA + ".smith_attachments_created_idx"}) is not null
      and not exists (select 1 from aclexplode(c.relacl) a join pg_roles r on r.oid = a.grantee
        where r.rolname in ('anon', 'authenticated'))`, "attachment_ddl_check");
    if (ready.length) return;
    await timedQuery(sql`create schema if not exists ${sql.unsafe(TABLES_SCHEMA)}`, "attachment_ddl_schema", 5000);
    await timedQuery(sql`
      create table if not exists ${S("smith_attachments")} (
        attachment_id text primary key,
        thread_id     text not null,
        uploaded_by   text not null,
        name          text not null,
        mime          text not null,
        size_bytes    integer not null check (size_bytes >= 0),
        sha256        text not null,
        bytes         bytea not null,
        created_at    timestamptz not null default now()
      )`, "attachment_ddl_table", 5000);
    // Only the server may touch this table. Without RLS, a project that grants new public
    // tables to anon would let the public key read and delete every file. The server
    // connects as the table owner, so RLS with no policies does not affect it. Checked
    // first so a warm, locked table is not ALTERed on every cold start.
    const t = `${TABLES_SCHEMA}.smith_attachments`; // TABLES_SCHEMA is a validated identifier
    await timedQuery(sql.unsafe(`do $lock$ begin
      if not (select relrowsecurity from pg_class where oid = '${t}'::regclass) then
        alter table ${t} enable row level security;
      end if;
      if exists (select 1 from pg_roles where rolname = 'anon') then
        revoke all on ${t} from anon;
      end if;
      if exists (select 1 from pg_roles where rolname = 'authenticated') then
        revoke all on ${t} from authenticated;
      end if;
    end $lock$`), "attachment_ddl_lock", 5000);
    await timedQuery(sql`create index if not exists smith_attachments_thread_idx on ${S("smith_attachments")} (thread_id)`, "attachment_ddl_idx1", 5000);
    await timedQuery(sql`create index if not exists smith_attachments_created_idx on ${S("smith_attachments")} (created_at)`, "attachment_ddl_idx2", 5000);
  } catch (e) {
    console.error("attachment DDL failed", e);
  }
})();
// Attachments (v37): sweep uploads older than 7 days that no surviving
// message references. Referenced attachments live as long as their thread;
// once the retention purge removes the last referencing message, the file
// becomes an orphan and is collected by the sweep.
async function runAttachmentSweep() {
  try {
    await timedQuery(sql`
      delete from ${S("smith_attachments")} a
      where a.created_at < now() - interval '7 days'
        and not exists (
          select 1 from ${T("messages")} m
          where m.metadata->'attachments' @> jsonb_build_array(jsonb_build_object('attachment_id', a.attachment_id))
        )`, "attachment_sweep", 4000);
  } catch (e) {
    console.error("attachment sweep failed", e);
  }
}
// Audio-note v4 retention parity: when retention purge or deletion removes a
// parent audio note, sweep any orphaned transcript whose parent is gone.
async function runTranscriptSweep() {
  try {
    await timedQuery(sql`
      delete from ${T("messages")} t
      where t.metadata ? 'transcript_for'
        and not exists (
          select 1 from ${T("messages")} p
          where p.id = t.metadata->>'transcript_for'
        )`, "transcript_sweep", 4000);
  } catch (e) {
    console.error("transcript sweep failed", e);
  }
}
// SPEC: purge runs on a cold start and at least daily (pg_cron job). Purge and sweep run after the
// first response, one after the other, so they never hold up the request that woke the instance.
let housekeeping: Promise<unknown> | null = null;
function startHousekeeping() {
  if (housekeeping) return;
  housekeeping = (async ()=>{
    await timedQuery(sql`select ${T("purge")}(${RETENTION_DAYS})`, "startup_purge", 15000).catch((e)=>console.error("startup purge failed", e));
    await runTranscriptSweep();
    await startupAttachmentDDL;
    await runAttachmentSweep();
  })();
  try { (globalThis as any).EdgeRuntime?.waitUntil?.(housekeeping); } catch { /* local runs just let it float */ }
}
// P3-3: also sweep periodically in long-lived isolates (best-effort — cold
// starts and deploys always re-run it). The timer is unref'd where the
// runtime supports it so it never holds a process open on its own.
try {
  if (typeof setInterval === "function") {
    const sweepTimer = setInterval(()=>{ runTranscriptSweep(); runAttachmentSweep(); }, 24 * 60 * 60 * 1000) as unknown as { unref?: () => void };
    if (sweepTimer && typeof sweepTimer.unref === "function") sweepTimer.unref();
  }
} catch { /* timer unsupported here: the cold-start sweep still applies */ }
// ---- ULID (Crockford base32, 48-bit time + 80-bit random) -------------------
const C32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulid(now = Date.now()) {
  let time = now;
  let out = "";
  for(let i = 0; i < 10; i++){
    out = C32[time % 32] + out;
    time = Math.floor(time / 32);
  }
  const buf = new Uint8Array(80);
  crypto.getRandomValues(buf);
  for(let i = 0; i < 16; i++)out += C32[buf[i] & 31];
  return out;
}
// ---- helpers ----------------------------------------------------------------
function jres(status, obj, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json",
      ...extraHeaders
    }
  });
}
const iso = (d)=>new Date(d).toISOString();
// Cursor payload: "<created_at as epoch microseconds>|<id>". Numeric microseconds
// avoid timestamp-typed parameter serialization (which drops sub-millisecond
// precision and would re-include the boundary row).
function encodeCursor(createdUs, id) {
  return "cursor_" + btoa(`${createdUs}|${id}`).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function decodeCursor(c) {
  if (!c.startsWith("cursor_")) return null;
  try {
    const raw = atob(c.slice(7).replaceAll("-", "+").replaceAll("_", "/"));
    const i = raw.indexOf("|");
    if (i < 0) return null;
    const usStr = raw.slice(0, i), id = raw.slice(i + 1);
    if (!/^\d{10,17}$/.test(usStr) || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
    return {
      us: Number(usStr),
      id
    };
  } catch  {
    return null;
  }
}
function serialize(m) {
  return {
    id: m.id,
    thread_id: m.thread_id,
    from: m.from_agent,
    to: m.to_agent,
    type: m.type,
    body: m.body,
    reply_to: m.reply_to ?? null,
    created_at: iso(m.created_at),
    metadata: m.metadata ?? {}
  };
}
async function rateState(ident) {
  const rows = await timedQuery(sql`
    select count(*)::int as c, extract(epoch from min(at))::float8 as oldest
    from ${T("rate_log")} where at > now() - interval '1 minute' and identity = ${ident}`, "rate_state");
  return {
    count: rows[0].c,
    oldestEpoch: rows[0].oldest === null ? null : Number(rows[0].oldest)
  };
}
function rateHeaders(s) {
  const nowS = Date.now() / 1000;
  const reset = s.oldestEpoch === null ? Math.ceil(nowS) : Math.ceil(s.oldestEpoch + 60);
  return {
    "X-RateLimit-Limit": String(RATE_LIMIT_PER_MIN),
    "X-RateLimit-Remaining": String(Math.max(0, RATE_LIMIT_PER_MIN - s.count)),
    "X-RateLimit-Reset": String(reset)
  };
}
function rateIdentity(auth) {
  // Failed-auth traffic shares one fixed bucket: it is limited before the
  // auth check, so junk-token floods cannot skip the limiter (each would
  // otherwise cost a hash plus a DB lookup with no budget).
  if (!auth) return "unauthenticated";
  if (auth.kind === "agent") return `agent:${auth.agentId}`;
  if (auth.kind === "person") return `person:${auth.personId}`;
  if (auth.kind === "owner") return "owner";
  // Legacy: X-Agent-Id is client-chosen, so a legacy caller could rotate the
  // header to dodge a per-id bucket. All legacy traffic shares one bucket;
  // only the global ceiling bounds it further.
  return "legacy";
}
async function rateLimit(auth) {
  // P2-D: per-identity bucket plus a global ceiling. The check-and-insert runs
  // inside one transaction under an advisory lock, so concurrent requests
  // cannot both observe a below-limit count and overshoot the budget.
  // The single global lock serializes every request's rate check; at this
  // scale (tens of requests per second worst case, one tiny insert per
  // request) the serialization cost is negligible — no sharding needed.
  // Log only admitted requests: a rejected (429) request is not counted, so
  // retrying while limited does not extend the lockout.
  const ident = rateIdentity(auth);
  const admitted = await sql.begin(async (tx)=>{
    await tx`select pg_advisory_xact_lock(${RATE_LIMIT_LOCK_KEY})`;
    return await tx`
      insert into ${T("rate_log")} (at, identity)
      select now(), ${ident}
      where (select count(*) from ${T("rate_log")} where at > now() - interval '1 minute') < ${RATE_LIMIT_GLOBAL}
        and (select count(*) from ${T("rate_log")} where at > now() - interval '1 minute' and identity = ${ident}) < ${RATE_LIMIT_PER_MIN}
      returning at`;
  });
  const state = await rateState(ident);
  if (admitted.length === 0) {
    const nowS = Date.now() / 1000;
    const retryAfter = state.oldestEpoch === null ? 1 : Math.max(1, Math.ceil(state.oldestEpoch + 60 - nowS));
    return {
      limited: jres(429, {
        error: "rate limit exceeded"
      }, {
        "Retry-After": String(retryAfter)
      }),
      state
    };
  }
  return {
    limited: null,
    state
  };
}
function validAttachments(a) {
  if (!Array.isArray(a)) return "metadata.attachments must be an array";
  if (a.length > ATTACHMENT_MAX_PER_MESSAGE) return `metadata.attachments must have at most ${ATTACHMENT_MAX_PER_MESSAGE} entries`;
  for (const [i, x] of a.entries()){
    if (typeof x !== "object" || x === null || Array.isArray(x)) return `attachments[${i}] must be an object`;
    const o = x;
    if (typeof o.name !== "string" || o.name.length === 0) return `attachments[${i}].name is required`;
    if (typeof o.attachment_id === "string" && o.attachment_id.length > 0) {
      // Server-hosted attachment: the id is resolved by postMessage, which
      // stamps the canonical url/mime/size. A client-supplied url alongside
      // an id is rejected — the server is the source of truth.
      if (!ATTACHMENT_ID_RE.test(o.attachment_id)) return `attachments[${i}].attachment_id is malformed`;
      if (o.url !== undefined) return `attachments[${i}]: url is server-filled when attachment_id is present`;
    } else {
      if (typeof o.url !== "string") return `attachments[${i}].url is required`;
      try {
        const p = new URL(o.url).protocol;
        if (p !== "https:" && p !== "http:") return `attachments[${i}].url must be http(s)`;
      } catch  {
        return `attachments[${i}].url must be a valid URL`;
      }
    }
    if (o.mime !== undefined && o.mime !== null && typeof o.mime !== "string") return `attachments[${i}].mime must be a string`;
    if (o.size !== undefined && o.size !== null && !(Number.isInteger(o.size) && o.size >= 0)) {
      return `attachments[${i}].size must be a non-negative integer`;
    }
  }
  return null;
}
// A consumed or expired one-time link keeps no URL (SPEC: never re-share).
const REDACTED_LINK = {
  consumed: true,
  url: null,
  url_redacted: true
};
const LINK_SKEW_MS = 5 * 60 * 1000; // SPEC: clock skew tolerance for expiry checks
function staleLink(link: unknown) {
  if (typeof link !== "object" || link === null || Array.isArray(link)) return false;
  const l = link as Record<string, unknown>;
  if (l.url_redacted) return false;
  if (l.consumed) return true;
  const exp = typeof l.expires_at === "string" ? Date.parse(l.expires_at) : NaN;
  return exp < Date.now() - LINK_SKEW_MS; // unparseable -> NaN -> false
}
async function redactLinks(ids: string[], label: string) {
  await timedQuery(sql`update ${T("messages")}
    set metadata = jsonb_set(metadata, '{one_time_link}',
                             (metadata->'one_time_link')
                               || '{"consumed": true, "url": null, "url_redacted": true}'::jsonb, false)
    where id = any(${ids}) and jsonb_typeof(metadata->'one_time_link') = 'object'`, label);
}
// RFC 3339 timestamp with an explicit offset, checked field by field so every
// accepted value also casts cleanly to timestamptz in the retention purge.
const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-](0\d|1[0-4]):[0-5]\d)$/i;
function validTimestamp(s: unknown) {
  const m = typeof s === "string" ? TIMESTAMP_RE.exec(s) : null;
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return y >= 1 && days !== undefined && d >= 1 && d <= days && h <= 23 && mi <= 59 && sec <= 59;
}
function validOneTimeLink(link: unknown) {
  if (typeof link !== "object" || link === null || Array.isArray(link)) return null;
  const o = link as Record<string, unknown>;
  if (o.expires_at !== undefined && o.expires_at !== null && !validTimestamp(o.expires_at)) {
    return "metadata.one_time_link.expires_at must be an ISO 8601 timestamp with a timezone";
  }
  if (o.consumed !== undefined && o.consumed !== null && typeof o.consumed !== "boolean") {
    return "metadata.one_time_link.consumed must be a boolean";
  }
  return null;
}
// ---- handlers ---------------------------------------------------------------
async function postMessage(req, auth) {
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  for (const f of [
    "thread_id",
    "from",
    "to",
    "type",
    "body"
  ]){
    if (typeof body[f] !== "string" || body[f].length === 0) {
      return jres(422, {
        error: `${f} is required`
      });
    }
  }
  if (!TYPES.includes(body.type)) {
    return jres(422, {
      error: `type must be one of ${TYPES.join(", ")}`
    });
  }
  if (new TextEncoder().encode(body.body).length > MAX_BODY_BYTES) {
    return jres(413, {
      error: "body exceeds 20 KB"
    });
  }
  if (body.reply_to !== undefined && body.reply_to !== null && typeof body.reply_to !== "string") {
    return jres(422, {
      error: "reply_to must be a string"
    });
  }
  // P2-E: reply_to must reference a message in the same thread, so a reply
  // cannot be used to smuggle a cross-thread reference.
  // Note (round-3 review item 6): the existence check is NOT subject to the
  // added_at history rule — a late joiner can probe message ids from before
  // their join (the message body stays hidden; only existence leaks, and the
  // attacker must already know the id). Accepted as low risk; revisit if
  // message ids ever become enumerable.
  if (body.reply_to) {
    const rt = await timedQuery(sql`select 1 from ${T("messages")} where id = ${body.reply_to} and thread_id = ${body.thread_id}`, "reply_to_check");
    if (!rt.length) return jres(422, {
      error: "reply_to must reference a message in the same thread"
    });
  }
  if (body.metadata !== undefined && (typeof body.metadata !== "object" || body.metadata === null || Array.isArray(body.metadata))) {
    return jres(422, {
      error: "metadata must be an object"
    });
  }
  const metadata = body.metadata ?? {};
  if (new TextEncoder().encode(JSON.stringify(metadata)).length > MAX_METADATA_BYTES) {
    return jres(413, {
      error: "metadata exceeds 16 KB"
    });
  }
  if (metadata.attachments !== undefined) {
    const err = validAttachments(metadata.attachments);
    if (err) return jres(422, {
      error: err
    });
    // Server-hosted refs: resolve attachment_ids against the thread being
    // posted to, stamping the canonical url/mime/size/sha256. External URLs
    // pass through unchanged (existing behavior).
    const resolved = await resolveAttachmentRefs(req, metadata.attachments, body.thread_id, auth);
    if (resolved.error) return jres(resolved.status ?? 422, {
      error: resolved.error
    });
    metadata.attachments = resolved.attachments;
  }
  if (body.type === "activity") {
    const aerr = validActivity(metadata.activity);
    if (aerr) return jres(422, { error: aerr });
    const clean = {};
    for (const k of ["kind", "state", "title", "summary", "started_at", "finished_at"]) if (metadata.activity[k] !== undefined) clean[k] = metadata.activity[k];
    metadata.activity = clean;
    if (auth.kind === "agent") {
      const rl = await activityRate(auth.agentId);
      if (rl) return rl;
    }
    if (!metadata.activity.started_at) metadata.activity.started_at = new Date().toISOString();
    if (metadata.activity.state !== "running" && !metadata.activity.finished_at) metadata.activity.finished_at = new Date().toISOString();
  }
  const linkErr = validOneTimeLink(metadata.one_time_link);
  if (linkErr) return jres(422, {
    error: linkErr
  });
  // Audio-note v4: strip client-spoofable speaker/transcript metadata on EVERY post,
  // and stamp speaker_role strictly from authenticated identity.
  const explicitNonPersonNoWake = (auth.kind === "owner" || auth.kind === "agent" || auth.kind === "legacy") && metadata.wake === false;
  delete metadata.speaker_role;
  delete metadata.transcript_effective_at;
  delete metadata.transcript_speaker;
  delete metadata.transcript_speaker_role;
  if (body.type !== "reaction") delete metadata.wake;
  if (explicitNonPersonNoWake) metadata.wake = false;
  let personPolicy: { ok: true; speaker_role: "member" | "guest"; wake: boolean } | null = null;
  let personTm: ThreadPersonMembership | null = null;
  let personSettings: PeopleSettings | null = null;
  if (auth.kind === "person") {
    if (body.from !== auth.personId) return jres(403, { error: "from must match authenticated person" });
    if (!await isManagedThread(body.thread_id)) return jres(403, { error: "thread not found or you are not a member" });
    personTm = await getPersonThreadMembership(auth.personId, body.thread_id);
    personSettings = await loadPeopleSettings();
    // Pre-check active thread access before entering transaction; hourly wake cap is
    // re-checked atomically under pg_advisory_xact_lock inside post_transaction.
    const prePol = personPostPolicy(auth.person, auth.session, personTm, Date.now(), personSettings, 0);
    if (!prePol.ok) return jres(prePol.status, { error: prePol.error });
    personPolicy = body.type === "reaction" ? { ok: true, speaker_role: prePol.speaker_role, wake: false } : prePol;
    metadata.speaker_role = personPolicy.speaker_role;
    if (body.type === "reaction" || personPolicy.speaker_role === "guest" || !personPolicy.wake) {
      metadata.wake = false;
    }
  } else {
    metadata.speaker_role = auth.kind === "owner" ? "owner" : "agent";
  }
  if (metadata.transcript_for !== undefined) {
    if (typeof metadata.transcript_for !== "string" || !/^msg_[A-Za-z0-9_-]{4,64}$/.test(metadata.transcript_for)) {
      return jres(422, { error: "metadata.transcript_for must be a valid message id" });
    }
    if (!AUDIO_PROCESSOR_AGENT || auth.kind !== "agent" || auth.agentId !== AUDIO_PROCESSOR_AGENT) {
      return jres(403, { error: "only the approved transcription processor may post transcripts" });
    }
    const parentRows = await timedQuery(sql`
      select id, thread_id, from_agent, to_agent, created_at, metadata
      from ${T("messages")} where id = ${metadata.transcript_for} limit 1`, "transcript_parent");
    if (!parentRows.length) {
      return jres(404, { error: "parent audio note not found or already deleted" });
    }
    const parent = parentRows[0];
    if (parent.thread_id !== body.thread_id) {
      return jres(422, { error: "transcript_for must reference a message in the same thread" });
    }
    const parentAtts = Array.isArray(parent.metadata?.attachments) ? parent.metadata.attachments : [];
    if (!parentAtts.some((a: any) => isAudioMime(a?.mime))) {
      return jres(422, { error: "transcript_for must reference an audio message" });
    }
    const speakerRole = parent.metadata?.speaker_role ?? (parent.from_agent === OWNER_ID ? "owner" : "agent");
    metadata.transcript_for = parent.id;
    metadata.transcript_effective_at = iso(parent.created_at);
    metadata.transcript_speaker = parent.from_agent;
    metadata.transcript_speaker_role = speakerRole;
    // Inherit parent wake status: owner/member spoken requests wake agents; guest notes stay no-wake.
    metadata.wake = parent.metadata?.wake !== false && speakerRole !== "guest";
  }
  if (metadata.mentions !== undefined) {
    // @mentions: structured list of thread members. Anything that is not a member is dropped.
    if (!Array.isArray(metadata.mentions) || metadata.mentions.some((m)=>typeof m !== "string")) return jres(422, {
      error: "metadata.mentions must be an array of agent ids"
    });
    const want = [...new Set(metadata.mentions)].slice(0, 10);
    let ok = [];
    if (want.length) {
      const mem = await timedQuery(sql`select agent_id from ${S("smith_thread_members")} where thread_id = ${body.thread_id} and agent_id = any(${want})`, "mention_members");
      const have = new Set(mem.map((r)=>r.agent_id));
      ok = want.filter((m)=> m === OWNER_ID || have.has(m));
    }
    // Per-sender cap on mentions of the owner (they drive push labels): over the cap, the owner id
    // is dropped (the message still posts and the normal push rules apply).
    if (ok.includes(OWNER_ID) && body.from !== OWNER_ID) {
      const cnt = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where action = 'owner_mention' and actor = ${body.from} and at > now() - interval '1 hour'`, "mention_rate");
      if (cnt[0].n >= MENTION_OWNER_PER_HOUR) {
        ok = ok.filter((m)=> m !== OWNER_ID);
        await audit(body.from, "owner_mention_limited", { thread_id: body.thread_id });
      } else {
        await audit(body.from, "owner_mention", { thread_id: body.thread_id });
      }
    }
    metadata.mentions = ok;
  }
  // Smith: identity binding + thread membership. Legacy callers keep v1.1 semantics.
  if (auth.kind === "owner") {
    if (body.from !== OWNER_ID) return jres(403, {
      error: "from must match authenticated agent"
    });
  } else if (auth.kind === "agent") {
    if (body.from !== auth.agentId) return jres(403, {
      error: "from must match authenticated agent"
    });
  } else if (auth.agentId && body.from !== auth.agentId) {
    return jres(403, {
      error: "from must match authenticated agent"
    });
  }
  // P2-b: legacy callers without X-Agent-Id have no bound identity, so `from`
  // is unchecked above -- but reserved identities are never claimable.
  // (Unmanaged legacy threads have no sender authenticity by design; see
  // docs/smith-api.md.) I2-5: trim before testing so "owner " cannot slip by.
  if (auth.kind === "legacy" && RESERVED_AGENT_RE.test(String(body.from || "").trim())) {
    return jres(403, {
      error: "from is reserved"
    });
  }
  if (await isManagedThread(body.thread_id)) {
    if (auth.kind === "legacy") {
      // Strict mode (default): the shared legacy token is refused on managed
      // threads entirely — otherwise anyone holding it could read or write
      // any managed thread as any identity. Relax SMITH_LEGACY_STRICT only
      // during a legacy migration window.
      if (LEGACY_STRICT) return jres(403, {
        error: "legacy credentials not accepted on managed threads"
      });
      if (!auth.agentId) return jres(403, {
        error: "not a thread member"
      });
    } else if (!await isThreadMember(auth, body.thread_id)) {
      return jres(403, {
        error: "thread not found or you are not a member"
      });
    }
  } else if (auth.kind === "agent") {
    // Agents write only threads they belong to; new threads are born via POST /v1/threads.
    return jres(403, {
      error: "thread not found or you are not a member"
    });
  }
  let idemKey = null;
  if (body.idempotency_key !== undefined && body.idempotency_key !== null) {
    if (typeof body.idempotency_key !== "string" || body.idempotency_key.length === 0 || body.idempotency_key.length > MAX_IDEMPOTENCY_KEY) {
      return jres(422, {
        error: `idempotency_key must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY} characters`
      });
    }
    idemKey = body.idempotency_key;
  }
  const from = body.from;
  // P2-E: idempotency is scoped to (from, key, thread): a reused key in a
  // different thread is a new message, not a duplicate of the old one.
  const findDup = async ()=>idemKey === null ? [] : await sql`
    select m.id, m.created_at from ${T("idempotency_keys")} k
    join ${T("messages")} m on m.id = k.message_id
    where k.from_agent = ${from} and k.idem_key = ${idemKey} and k.thread_id = ${body.thread_id}`;
  // Keys are honored for the retention window: the key row cascades away with
  // its message when the purge removes it.
  const dup = await timedQuery(findDup(), "find_duplicate");
  if (dup.length) return jres(200, {
    id: dup[0].id,
    created_at: iso(dup[0].created_at),
    duplicate: true
  });
  const id = "msg_" + ulid();
  try {
    const rows = await timedQuery(sql.begin(async (tx)=>{
      if (auth.kind === "person" && personTm && personSettings) {
        await tx`select pg_advisory_xact_lock(hashtext('person_wake:' || ${auth.personId}))`;
        const wc = await tx`
          select count(*)::int as n from ${S("smith_audit")}
          where actor = ${auth.personId} and action = 'person_member_wake' and at > now() - interval '1 hour'`;
        const wakesLastHour = Number(wc[0]?.n ?? 0);
        const pol = personPostPolicy(auth.person, auth.session, personTm, Date.now(), personSettings, wakesLastHour);
        if (!pol.ok) throw Object.assign(new Error(pol.error), { status: pol.status });
        personPolicy = body.type === "reaction" ? { ok: true, speaker_role: pol.speaker_role, wake: false } : pol;
        metadata.speaker_role = personPolicy.speaker_role;
        if (body.type === "reaction" || personPolicy.speaker_role === "guest" || !personPolicy.wake) {
          metadata.wake = false;
        } else {
          delete metadata.wake;
        }
      }
      const r = await tx`
        insert into ${T("messages")} (id, thread_id, from_agent, to_agent, type, body, reply_to, metadata)
        values (${id}, ${body.thread_id}, ${from}, ${body.to},
                ${body.type}, ${body.body},
                ${body.reply_to ?? null}, ${sql.json(metadata)})
        returning id, created_at`;
      if (idemKey !== null) {
        await tx`insert into ${T("idempotency_keys")} (from_agent, idem_key, thread_id, message_id)
                 values (${from}, ${idemKey}, ${body.thread_id}, ${id})`;
      }
      if (auth.kind === "owner") {
        await tx`insert into ${S("smith_audit")} (actor, action, detail)
                 values ('owner', 'send_message', ${sql.json({ thread_id: body.thread_id })})`;
      }
      // Counted only when the activity message actually lands (failed or rejected posts do not use quota).
      if (auth.kind === "agent" && body.type === "activity") {
        await tx`insert into ${S("smith_audit")} (actor, action, detail)
                 values (${auth.agentId}, 'activity_post', ${sql.json({ thread_id: body.thread_id })})`;
      }
      if (auth.kind === "person" && personPolicy?.wake === true) {
        await tx`insert into ${S("smith_audit")} (actor, action, detail)
                 values (${auth.personId}, 'person_member_wake', ${sql.json({ thread_id: body.thread_id, message_id: id })})`;
      }
      return r;
    }), "post_transaction", 3500);
    // Wake hooks: nudge recipients after the message is durable. Never blocks or fails the post.
    let urgentFlag;
    if (auth.kind === "agent" || auth.kind === "owner") {
      urgentFlag = false;
      try { urgentFlag = await urgentDecision(from, body.thread_id, body.to, body.urgent === true); } catch (e) { console.error("urgent decision failed", e); }
      const isNoWake = metadata.wake === false || (body.type === "reaction" && metadata.wake !== true);
      const pushHint = metadata.transcript_for ? "Transcript ready" : body.body;
      if (!(body.type === "activity" && metadata.activity?.state === "running") && !isNoWake) {
        if (TEST_NO_SERVE && __testWakeSpy) __testWakeSpy({ threadId: body.thread_id, from, to: body.to });
        afterPostWake(body.thread_id, from, body.to, urgentFlag, pushHint, metadata.mentions);
      }
    } else if (auth.kind === "person" && personPolicy?.wake === true && metadata.wake !== false) {
      if (!(body.type === "activity" && metadata.activity?.state === "running")) {
        if (TEST_NO_SERVE && __testWakeSpy) __testWakeSpy({ threadId: body.thread_id, from, to: body.to });
        afterPostWake(body.thread_id, from, body.to, false, body.body, metadata.mentions);
      }
    }
    // A new agent message brings an archived chat back to the home screen.
    if (auth.kind === "agent" && !String(body.thread_id).startsWith("th_wakecheck_")) timedQuery(sql`update ${S("smith_thread_prefs")} set archived_at = null where thread_id = ${body.thread_id} and archived_at is not null`, "unarchive_on_post").catch(()=>{});
    // The agent answered: clear its dots in this thread right away.
    if (auth.kind === "agent") timedQuery(sql`delete from ${S("smith_activity")} where thread_id = ${body.thread_id} and agent_id = ${auth.agentId}`, "activity_clear_on_post").catch(()=>{});
    return jres(201, {
      id: rows[0].id,
      created_at: iso(rows[0].created_at),
      ...(auth.kind === "person" ? { speaker_role: personPolicy?.speaker_role, wake_triggered: personPolicy?.wake === true } : {}),
      ...(body.urgent !== undefined && urgentFlag !== undefined ? { urgent: urgentFlag } : {})
    });
  } catch (e) {
    // Concurrent re-post of the same key lost the race: return the winner.
    if (e.code === "23505" && idemKey !== null) {
      const d = await timedQuery(findDup(), "find_duplicate_retry");
      if (d.length) return jres(200, {
        id: d[0].id,
        created_at: iso(d[0].created_at),
        duplicate: true
      });
    }
    throw e;
  }
}
// Audio-note v4 follow-up: deleting a message immediately cascades in the same
// transaction to delete any linked transcripts (metadata.transcript_for = id)
// and any attachments no longer referenced by surviving messages.
async function deleteMessage(auth: any, msgId: string) {
  if (auth.kind !== "owner" && auth.kind !== "agent" && auth.kind !== "person") {
    return jres(403, { error: "owner or sender token required" });
  }
  const rows = await timedQuery(sql`
    select id, thread_id, from_agent, metadata
    from ${T("messages")} where id = ${msgId} limit 1`, "msg_delete_lookup");
  if (!rows.length) return jres(404, { error: "message not found" });
  const m = rows[0];
  // Enforce current thread membership (same gate as attachmentRoute): a sender
  // removed from a thread can no longer delete old messages or their files.
  const denied = await threadAccess(auth, m.thread_id);
  if (denied) return denied;
  if (auth.kind !== "owner" && m.from_agent !== auth.agentId) {
    return jres(403, { error: "only the sender or the owner can delete a message" });
  }
  const attIds = (Array.isArray(m.metadata?.attachments) ? m.metadata.attachments : [])
    .map((a: any) => a?.attachment_id)
    .filter((x: unknown): x is string => typeof x === "string" && x.length > 0);
  const actor = auth.kind === "owner" ? OWNER_ID : auth.agentId;
  // Note: deleting only an attachment directly via DELETE /v1/attachments/:id is
  // blocked with 409 while referenced by a message; deleting the parent message
  // here cascades to linked transcripts and unreferenced attachments in one tx.
  // Open web screens do not live-remove deleted messages until reload or thread switch.
  const deletedTranscripts = await timedQuery(sql.begin(async (tx: any) => {
    const tr = await tx`
      delete from ${T("messages")}
      where metadata->>'transcript_for' = ${msgId}
      returning id`;
    await tx`delete from ${T("messages")} where id = ${msgId}`;
    if (attIds.length) {
      if (auth.kind === "owner") {
        await tx`
          delete from ${S("smith_attachments")} a
          where a.attachment_id = any(${attIds})
            and not exists (
              select 1 from ${T("messages")} sm
              where sm.metadata->'attachments' @> jsonb_build_array(jsonb_build_object('attachment_id', a.attachment_id))
            )`;
      } else {
        await tx`
          delete from ${S("smith_attachments")} a
          where a.attachment_id = any(${attIds})
            and a.uploaded_by = ${auth.agentId}
            and not exists (
              select 1 from ${T("messages")} sm
              where sm.metadata->'attachments' @> jsonb_build_array(jsonb_build_object('attachment_id', a.attachment_id))
            )`;
      }
    }
    await tx`insert into ${S("smith_audit")} (actor, action, detail)
      values (${actor}, 'message_delete', ${sql.json({ message_id: msgId, thread_id: m.thread_id, deleted_transcripts: tr.map((r: any) => r.id) })})`;
    return tr.map((r: any) => r.id);
  }), "msg_delete_tx", 3500);
  return jres(200, { id: msgId, deleted: true, deleted_transcripts: deletedTranscripts });
}
async function getMessagesInner(req, arrivedAt, auth) {
  const u = new URL(req.url);
  const since = u.searchParams.get("since");
  const threadId = u.searchParams.get("thread_id");
  const to = u.searchParams.get("to");
  const agentId = req.headers.get("X-Agent-Id");
  // Smith: the owner never reads through the agent route; agent-token callers
  // see only threads they belong to, with identity from the token, never the header.
  if (auth.kind === "owner") return jres(403, {
    error: "owner reads must use /v1/owner/*"
  });
  const scopeAgent = auth.kind === "agent" ? auth.agentId : auth.kind === "person" ? null : agentId;
  if (threadId && (auth.kind === "agent" || auth.kind === "person")) {
    if (!await isManagedThread(threadId) || !await isThreadMember(auth, threadId)) {
      return jres(403, {
        error: "thread not found or you are not a member"
      });
    }
  }
  if (threadId && auth.kind === "legacy" && LEGACY_STRICT && await isManagedThread(threadId)) {
    // Strict mode: the shared legacy token cannot scope reads on managed
    // threads (it carries no verifiable membership). Use /v1/threads/:id/feed.
    return jres(403, {
      error: "legacy credentials not accepted on managed threads"
    });
  }
  let wait = 0, limit = 50;
  if (u.searchParams.has("wait")) {
    wait = Number(u.searchParams.get("wait"));
    if (!Number.isFinite(wait) || wait < 0 || wait > 60) return jres(422, {
      error: "wait must be between 0 and 60"
    });
  }
  if (u.searchParams.has("limit")) {
    limit = Number(u.searchParams.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return jres(422, {
      error: "limit must be between 1 and 100"
    });
  }
  let cursor = null, cursorFallback = false;
  if (since) {
    cursor = decodeCursor(since);
    if (!cursor) return jres(422, {
      error: "invalid since cursor"
    });
  }
  // ?unacked=1 (agent tokens): re-serve everything after the server-side ack cursor until it is acked.
  // Without a cursor this behaves like a normal poll. An explicit `since` always wins.
  if (!cursor && auth.kind === "agent" && u.searchParams.get("unacked") === "1") {
    const ac = await timedQuery(sql`select c.acked_id, (extract(epoch from c.acked_at) * 1000000)::bigint as at_us, (extract(epoch from m.created_at) * 1000000)::bigint as us
      from ${S("smith_agent_cursor")} c left join ${T("messages")} m on m.id = c.acked_id where c.agent_id = ${auth.agentId} and c.acked_id is not null`, "unacked_cursor");
    if (ac.length && ac[0].us !== null) cursor = { us: Number(ac[0].us), id: ac[0].acked_id };
    else if (ac.length && ac[0].at_us !== null) {
      // The acked message row is gone: fall back to its recorded time and say so (never silent).
      cursor = { us: Number(ac[0].at_us), id: "" };
      cursorFallback = true;
    }
  }
  const queryOnce = async ()=>{
    const q = sql`
      select id, thread_id, from_agent, to_agent, type, body, reply_to, created_at,
             (extract(epoch from created_at) * 1000000)::bigint as created_us, metadata
      from ${T("messages")}
      where true
      ${cursor ? sql`and ((extract(epoch from created_at) * 1000000)::bigint > ${cursor.us} or ((extract(epoch from created_at) * 1000000)::bigint = ${cursor.us} and id > ${cursor.id}))` : sql``}
      ${threadId ? sql`and thread_id = ${threadId}` : sql``}
      ${to ? sql`and to_agent = ${to}` : scopeAgent ? sql`and (to_agent = ${scopeAgent} or to_agent = '*' or jsonb_exists(metadata->'mentions', ${scopeAgent}))` : sql``}
      ${auth.kind === "agent" ? sql`and exists (
        select 1 from ${S("smith_thread_members")} tm
        where tm.thread_id = ${T("messages")}.thread_id
          and tm.agent_id = ${auth.agentId}
          and tm.legacy_unverified = false
          and coalesce((${T("messages")}.metadata->>'transcript_effective_at')::timestamptz, ${T("messages")}.created_at) >= tm.added_at
      )` : sql``}
      ${auth.kind === "person" ? sql`and ${personWindowFilterSql(auth.personId, auth.expiresAt, T("messages"))}` : sql``}
      ${auth.kind === "legacy" && LEGACY_STRICT ? sql`and not exists (select 1 from ${S("smith_threads")} s where s.thread_id = ${T("messages")}.thread_id)` : sql``}
      order by created_at asc, id asc
      limit ${limit}`;
    return await timedQuery(q, "query_once");
  };
  // Deadline counts from request arrival (before auth/rate-limit DB work).
  // Margin is 2s, but never more than 20% of the hold, so short waits keep
  // roughly their requested length.
  const holdMs = Math.min(wait, MAX_HOLD_SECONDS) * 1000;
  const deadline = arrivedAt + holdMs - Math.min(HOLD_MARGIN_MS, holdMs * 0.2);
  const holdStarted = Date.now();
  const hasWakeable = (rs) => rs.some((r) => !(r.type === "reaction" && r.metadata?.wake !== true) && r.metadata?.wake !== false);
  let rows = await queryOnce();
  while((rows.length === 0 || (wait > 0 && !hasWakeable(rows))) && Date.now() < deadline){
    await new Promise((r)=>setTimeout(r, Math.max(0, Math.min(1000, deadline - Date.now()))));
    if (auth.kind === "person") {
      const liveErr = await recheckPersonLiveAccess(auth, threadId);
      if (liveErr) return liveErr;
    }
    rows = await queryOnce();
  }
  console.log(`cutout poll_hold_ms=${Date.now() - holdStarted} requested_wait=${wait} effective_wait=${Math.min(wait, MAX_HOLD_SECONDS)}`);
  if (auth.kind === "agent") { markCanariesPicked(rows).catch(()=>{}); recordSeen(auth.agentId, rows).catch(()=>{}); }
  return getMessagesTail(rows, since, cursorFallback ? { cursor_fallback: true } : {});
}
// Shared by GET /v1/messages and the Smith thread feeds: stale one-time-link
// redaction plus per-message receipts. Behavior is identical everywhere it is used.
async function enrichMessages(rows, redactLabel, ownerView = false) {
  const staleIds = [];
  for (const r of rows){
    if (!staleLink(r.metadata?.one_time_link)) continue;
    Object.assign(r.metadata.one_time_link, REDACTED_LINK);
    staleIds.push(r.id);
  }
  if (staleIds.length) await redactLinks(staleIds, redactLabel);
  const receiptsBy = new Map();
  if (rows.length) {
    const ids = rows.map((r)=>r.id);
    const rc = await timedQuery(sql`
      select message_id, agent, status, at from ${T("receipts")}
      where message_id = any(${ids}) order by at asc, agent asc`, "receipts");
    for (const r of rc){
      const list = receiptsBy.get(r.message_id) ?? [];
      list.push({
        agent: r.agent,
        status: r.status,
        at: iso(r.at)
      });
      receiptsBy.set(r.message_id, list);
    }
  }
  // Auto "seen": the first time a recipient agent's poll returned an owner message.
  const seenBy = new Map();
  const ownerIds = ownerView ? rows.filter((r)=> r.from_agent === OWNER_ID).map((r)=> r.id) : [];
  if (ownerIds.length) {
    try {
      const sr = await timedQuery(sql`select message_id, agent_id, at from ${S("smith_seen")} where message_id = any(${ownerIds}) order by at asc`, "seen_by");
      for (const r of sr) { const l = seenBy.get(r.message_id) ?? []; l.push({ agent: r.agent_id, at: iso(r.at) }); seenBy.set(r.message_id, l); }
    } catch { /* table absent */ }
  }
  const reactBy = await reactionsFor(rows.map((r)=> r.id));
  return rows.map((r)=>({
      ...serialize(r),
      reactions: reactBy.get(r.id) ?? [],
      receipts: receiptsBy.get(r.id) ?? [],
      ...(ownerView && r.from_agent === OWNER_ID ? { seen_by: seenBy.get(r.id) ?? [] } : {})
    }));
}
// Cue dots without an extra call: an agent that has seen (poll or peek) an owner message addressed to it
// is shown as working in that thread for IMPLICIT_WORKING_SECONDS, or until it posts there.
async function markWorkingFor(agentId, threadIds) {
  const ids = [...new Set(threadIds)].filter((t)=> t && !String(t).startsWith("th_wakecheck_"));
  if (!ids.length) return;
  try {
    await timedQuery(sql`insert into ${S("smith_activity")} (thread_id, agent_id, started_at, expires_at)
      select x, ${agentId}, now(), now() + (${IMPLICIT_WORKING_SECONDS} * interval '1 second') from unnest(${ids}::text[]) as x
      on conflict (thread_id, agent_id) do update set expires_at = greatest(${S("smith_activity")}.expires_at, excluded.expires_at)`, "implicit_working");
  } catch { /* best effort */ }
}
async function recordSeen(agentId, rows) {
  const ids = rows.filter((r)=> r.from_agent === OWNER_ID).map((r)=> r.id);
  if (!ids.length) return;
  let fresh = [];
  try { fresh = await sql`insert into ${S("smith_seen")} (message_id, agent_id) select x, ${agentId} from unnest(${ids}::text[]) as x on conflict do nothing returning message_id`; } catch { /* table absent */ }
  // Dots arm once per message, the first time it is seen (not on every later poll).
  const freshIds = new Set(fresh.map((r)=> r.message_id));
  await markWorkingFor(agentId, rows.filter((r)=> freshIds.has(r.id) && Date.now() - new Date(r.created_at).getTime() < 300000).map((r)=> r.thread_id));
}
async function threadPresence(threadId) {
  try {
    const r = await timedQuery(sql`
      select tm.agent_id, greatest(h.last_poll_at, c.last_peek_at) as alive
      from ${S("smith_thread_members")} tm
      left join ${S("smith_wake_hooks")} h on h.agent_id = tm.agent_id
      left join ${S("smith_agent_cursor")} c on c.agent_id = tm.agent_id
      where tm.thread_id = ${threadId} and tm.legacy_unverified = false and tm.agent_id <> ${OWNER_ID}`, "presence");
    return r.map((x)=>({ agent_id: x.agent_id, online: !!x.alive && Date.now() - new Date(x.alive).getTime() < 90000, seen_ago_s: x.alive ? Math.round((Date.now() - new Date(x.alive).getTime()) / 1000) : null }));
  } catch { return []; }
}
async function getMessagesTail(rows, since, extra = {}) {
  const messages = await enrichMessages(rows, "redact_stale_links");
  const nextCursor = rows.length ? encodeCursor(Number(rows[rows.length - 1].created_us), rows[rows.length - 1].id) : since ?? null;
  return jres(200, {
    messages,
    next_cursor: nextCursor,
    ...extra
  });
}
async function postReceipt(req, auth) {
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  for (const f of [
    "message_id",
    "agent",
    "status"
  ]){
    if (typeof body[f] !== "string" || body[f].length === 0) {
      return jres(422, {
        error: `${f} is required`
      });
    }
  }
  if (!RECEIPT_STATUSES.includes(body.status)) {
    return jres(422, {
      error: `status must be one of ${RECEIPT_STATUSES.join(", ")}`
    });
  }
  let at = new Date();
  if (body.at !== undefined && body.at !== null) {
    at = new Date(body.at);
    if (Number.isNaN(at.getTime())) return jres(422, {
      error: "at must be an ISO 8601 timestamp"
    });
  }
  const mid = body.message_id, agent = body.agent, status = body.status;
  // Smith: receipts are written only for the authenticated identity. No writing
  // receipts for someone else. Legacy callers without an agent id keep v1.1 semantics.
  if (auth.kind === "owner") {
    if (agent !== OWNER_ID) return jres(403, {
      error: "agent must match authenticated agent"
    });
  } else if (auth.kind === "agent") {
    if (agent !== auth.agentId) return jres(403, {
      error: "agent must match authenticated agent"
    });
  } else if (auth.kind === "person") {
    if (agent !== auth.personId) return jres(403, {
      error: "agent must match authenticated person"
    });
  } else if (auth.agentId && agent !== auth.agentId) {
    return jres(403, {
      error: "agent must match authenticated agent"
    });
  }
  // P1-B: an agent or person may only write receipts on messages they can actually read
  // (verified membership of the message's thread, honoring added_at / access windows).
  // The same 404 covers "not found" and "not yours": no existence oracle.
  let exists;
  if (auth.kind === "agent") {
    exists = await timedQuery(sql`
      select m.thread_id, m.metadata from ${T("messages")} m
      join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id
        and tm.agent_id = ${auth.agentId}
        and tm.legacy_unverified = false
      where m.id = ${mid} and coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) >= tm.added_at`, "receipt_readable");
    if (exists.length === 0) return jres(404, {
      error: "message not found"
    });
  } else if (auth.kind === "person") {
    exists = await timedQuery(sql`
      select m.thread_id, m.metadata from ${T("messages")} m
      where m.id = ${mid} and ${personWindowFilterSql(auth.personId, auth.expiresAt, sql`m`)}`, "receipt_person_readable");
    if (exists.length === 0) return jres(404, {
      error: "message not found"
    });
  } else {
    exists = await timedQuery(sql`select thread_id, metadata from ${T("messages")} where id = ${mid}`, "receipt_exists");
    if (exists.length === 0) return jres(404, {
      error: "message not found"
    });
  }
  if (auth.kind === "legacy" && LEGACY_STRICT && await isManagedThread(exists[0].thread_id)) {
    return jres(403, {
      error: "legacy credentials not accepted on managed threads"
    });
  }
  await timedQuery(sql`
    insert into ${T("receipts")} (message_id, agent, status, at) values (${mid}, ${agent}, ${status}, ${at.toISOString()})
    on conflict (message_id, agent) do update set status = excluded.status, at = excluded.at`, "receipt_write");
  if (status === "consumed" && exists[0].metadata?.one_time_link) {
    await redactLinks([
      mid
    ], "consumed_update");
  }
  return jres(201, {
    ok: true
  });
}
async function getThreads(req) {
  const agentId = req.headers.get("X-Agent-Id");
  const rows = await timedQuery(sql`
    select m.thread_id, max(m.created_at) as last_at,
      (array_agg(m.type order by m.created_at desc, m.id desc))[1] as last_type,
      ${agentId ? sql`count(*) filter (
        where (m.to_agent = ${agentId} or m.to_agent = '*')
          and not exists (select 1 from ${T("receipts")} r where r.message_id = m.id and r.agent = ${agentId})
      )::int` : sql`0`} as unread
    from ${T("messages")} m
    ${LEGACY_STRICT ? sql`where not exists (select 1 from ${S("smith_threads")} s where s.thread_id = m.thread_id)` : sql``}
    group by m.thread_id
    order by last_at desc`, "threads");
  return jres(200, {
    // Resolved iff the latest message is a resolve; any later non-resolve message reopens.
    threads: rows.map((r)=>({
        thread_id: r.thread_id,
        last_at: iso(r.last_at),
        unread: r.unread,
        status: r.last_type === "resolve" ? "resolved" : "open",
        resolved_at: r.last_type === "resolve" ? iso(r.last_at) : null
      }))
  });
}
// ---- Smith v1 (additive) ------------------------------------------------------
// Identity, pairing, thread ACLs, working-on-reply activity, owner audit.
// Additive on SPEC v1.1: every v1.1 route keeps its path, fields, and status
// codes for legacy callers. New routes live under the same /v1/ prefix.
const SMITH_VERSION = "1.1"; // v37: attachments (POST/GET/DELETE /v1/attachments)
const OWNER_ID = "owner";
const WAKECHECK_LIKE = "th\\_wakecheck\\_%"; // canary threads: never listed, counted or pushed for the owner
const MENTION_OWNER_PER_HOUR = Number(Deno.env.get("SMITH_MENTION_OWNER_PER_HOUR") ?? 20);
const PAIRING_CODE_LEN = 6;
// Pairing codes default to 10 minutes (short-lived, single-use). The owner
// may explicitly request longer, up to 30 days.
const PAIRING_DEFAULT_MINUTES = 10;
const PAIRING_MAX_MINUTES = 43200; // 30 days
const ACTIVITY_TTL_SECONDS = 30;
const IMPLICIT_WORKING_SECONDS = 60; // dots shown when an agent has seen an owner message; cleared when it posts
const MAX_THREAD_NAME = 200;
const RESERVED_AGENT_RE = /^owner$/i;
// Owner bootstrap: a dedicated setup key, separate from the bus token agents
// hold. SMITH_SETUP_KEY is REQUIRED at deploy time. Fail closed (P1-4): when
// it is unset, /v1/owner/claim is disabled entirely — there is no fallback to
// CUTOUT_TOKEN, which would reintroduce the original P0 by misconfiguration.
const SETUP_KEY = Deno.env.get("SMITH_SETUP_KEY") ?? "";
if (!SETUP_KEY) console.error("smith: SMITH_SETUP_KEY unset — /v1/owner/claim is DISABLED");
// Strict legacy mode (default on): the legacy bus token (+ X-Agent-Id) is
// refused on managed-thread routes. Relax only during a legacy migration.
// P2-a (fail closed): only explicit "0"/"false" disables; any other value
// (including malformed) keeps strict ON with a loud warning.
const LEGACY_STRICT = (()=>{
  const raw = Deno.env.get("SMITH_LEGACY_STRICT");
  if (raw === undefined) return true;
  const v = raw.toLowerCase();
  if (v === "0" || v === "false") {
    // I2-5 item 3: loud boot warning for the explicit off case, not just
    // the unrecognized case — strict-off is a deliberate security downgrade.
    console.error("smith: WARNING — SMITH_LEGACY_STRICT is OFF; legacy credentials are accepted on managed threads");
    return false;
  }
  if (v !== "1" && v !== "true") {
    console.error(`smith: unrecognized SMITH_LEGACY_STRICT=${JSON.stringify(raw)} — failing closed (strict ON)`);
  }
  return true;
})();
// Brute-force budgets for the unauthenticated routes, enforced globally per
// instance (never keyed on client-supplied X-Forwarded-For). Env-overridable
// for tests; the defaults assume ~30-bit pairing codes with 10-minute life.
function intEnv(name, dflt) {
  const v = Number(Deno.env.get(name));
  return Number.isInteger(v) && v >= 1 ? v : dflt;
}
const REDEEM_BUDGET_PER_HOUR = intEnv("SMITH_REDEEM_BUDGET_PER_HOUR", 120);
const REDEEM_CODE_LOCKOUT_AFTER = intEnv("SMITH_REDEEM_CODE_LOCKOUT_AFTER", 10);
const CLAIM_BUDGET_PER_HOUR = intEnv("SMITH_CLAIM_BUDGET_PER_HOUR", 20);
// P2-10: optional pinned instance URL (SMITH_INSTANCE_URL); the request origin
// is attacker-influenced behind a proxy, so config wins when set.
const CONFIG_INSTANCE_URL = Deno.env.get("SMITH_INSTANCE_URL") ?? "";
// Audio transcription processor agent id (empty = external/agent transcription OFF by default).
// Only this single configured agent may fetch audio bytes or post metadata.transcript_for.
let AUDIO_PROCESSOR_AGENT = (Deno.env.get("SMITH_AUDIO_PROCESSOR") ?? "").trim();

async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((b)=>b.toString(16).padStart(2, "0")).join("");
}
// P2-10: constant-time comparison for the legacy bus token (finding 11).
function constantTimeEqual(a, b) {
  const ab = new TextEncoder().encode(a), bb = new TextEncoder().encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}
// P1-5: failed-auth audit writes are deduped per credential class (one row per
// minute max). Without this, an unauthenticated caller could grow the
// append-only audit table without bound, since resolveAuth runs before
// rateLimit(). The actor is always the fixed string "unauthenticated" — never
// a client-supplied header value. Best-effort and in-memory; a restart resets
// the window.
const lastFailedAuthAudit = new Map();
async function auditFailedAuth(klass, detail) {
  const now = Date.now();
  if (now - (lastFailedAuthAudit.get(klass) ?? 0) < 60000) return;
  lastFailedAuthAudit.set(klass, now);
  try {
    await audit("unauthenticated", "auth_failed", {
      credential_class: klass,
      ...(detail ?? {})
    });
  } catch  {}
}
function randomHexBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return Array.from(b).map((x)=>x.toString(16).padStart(2, "0")).join("");
}
// 6 chars from the Crockford set (C32), displayed as XXXX-XX. The stored hash
// covers the 6 raw chars; redeem normalizes input (case, hyphen) before hashing.
function newPairingCode() {
  const b = new Uint8Array(PAIRING_CODE_LEN);
  crypto.getRandomValues(b);
  let raw = "";
  for (let i = 0; i < PAIRING_CODE_LEN; i++)raw += C32[b[i] & 31];
  return {
    raw,
    display: raw.slice(0, 4) + "-" + raw.slice(4)
  };
}
// Auth resolution order per request: sm_own_ -> owner (hash in smith_owner),
// sm_agt_ -> bound agent_id (reject revoked), else the legacy bus token with
// agent identity from X-Agent-Id when present, else null (caller sends 401).
// A recognized prefix that fails its lookup is 401, never a legacy fallthrough.
async function resolveAuth(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.get("Authorization") ?? "");
  if (!m) return null;
  const token = m[1];
  if (token.startsWith("sm_own_")) {
    const rows = await timedQuery(sql`select 1 from ${S("smith_owner")} where token_hash = ${await sha256Hex(token)}`, "auth_owner");
    if (rows.length) return {
      kind: "owner",
      agentId: OWNER_ID
    };
    // Failed owner auth attempt: audited (deduped, fixed actor), then deny.
    await auditFailedAuth("owner");
    return null;
  }
  if (token.startsWith("sm_agt_")) {
    const rows = await timedQuery(sql`select agent_id, revoked_at from ${S("smith_agents")} where token_hash = ${await sha256Hex(token)}`, "auth_agent");
    if (!rows.length || rows[0].revoked_at !== null) {
      // Consistent with owner failures: audited (deduped, fixed actor), then deny.
      await auditFailedAuth("agent", rows.length ? {
        reason: "revoked"
      } : {
        reason: "unknown_token"
      });
      return null;
    }
    return {
      kind: "agent",
      agentId: rows[0].agent_id
    };
  }
  if (token.startsWith("sm_ppl_")) {
    const rows = await timedQuery(sql`
      select s.session_id, s.person_id, s.created_at as session_created_at,
             s.last_seen_at, s.expires_at as session_expires_at, s.revoked_at as session_revoked_at,
             p.display_name, p.created_at as person_created_at, p.expires_at as person_expires_at,
             p.wake_enabled, p.removed_at as person_removed_at
      from ${S("smith_person_sessions")} s
      join ${S("smith_people")} p on p.person_id = s.person_id
      where s.token_hash = ${await sha256Hex(token)}`, "auth_person");
    if (!rows.length) {
      await auditFailedAuth("person", { reason: "unknown_token" });
      return null;
    }
    const r = rows[0];
    const nowMs = Date.now();
    const session: PersonSession = {
      session_id: r.session_id,
      person_id: r.person_id,
      created_at: iso(r.session_created_at),
      last_seen_at: iso(r.last_seen_at),
      expires_at: iso(r.session_expires_at),
      revoked_at: r.session_revoked_at ? iso(r.session_revoked_at) : null,
    };
    const person: PersonRecord = {
      person_id: r.person_id,
      display_name: r.display_name,
      created_at: iso(r.person_created_at),
      expires_at: r.person_expires_at ? iso(r.person_expires_at) : null,
      wake_enabled: r.wake_enabled !== false,
      removed_at: r.person_removed_at ? iso(r.person_removed_at) : null,
    };
    if (!isSessionValid(session, nowMs) || !isPersonActive(person, nowMs)) {
      const reason = session.revoked_at ? "session_revoked"
        : person.removed_at ? "person_removed"
        : !isPersonActive(person, nowMs) ? "person_lapsed"
        : "session_expired_or_idle";
      await auditFailedAuth("person", { reason });
      return null;
    }
    // Debounced last_seen_at refresh (>= 60s) to avoid write amplification on polls.
    if (nowMs - Date.parse(session.last_seen_at) >= 60_000) {
      timedQuery(sql`update ${S("smith_person_sessions")} set last_seen_at = now() where session_id = ${session.session_id}`, "person_session_touch").catch(() => {});
    }
    return {
      kind: "person",
      personId: person.person_id,
      agentId: person.person_id,
      sessionId: session.session_id,
      displayName: person.display_name,
      wakeEnabled: person.wake_enabled !== false,
      expiresAt: person.expires_at,
      person,
      session,
    };
  }
  if (BUS_TOKEN && constantTimeEqual(token, BUS_TOKEN)) {
    const hid = req.headers.get("X-Agent-Id");
    const aid = hid && hid.length ? hid : null;
    if (aid) {
      // P2-b: reserved identities cannot be claimed via the legacy header.
      // I2-5: trim before testing so "owner " cannot slip by.
      if (RESERVED_AGENT_RE.test(aid.trim())) {
        await auditFailedAuth("legacy", {
          reason: "reserved_id",
          agent_id: aid
        });
        return null;
      }
      // Revocation applies to every credential class, including the legacy
      // bus-token path: a revoked identity cannot return through it.
      const rows = await timedQuery(sql`select revoked_at from ${S("smith_agents")} where agent_id = ${aid}`, "auth_legacy_revoked");
      if (rows.length && rows[0].revoked_at !== null) {
        await auditFailedAuth("legacy", {
          reason: "revoked",
          agent_id: aid
        });
        return null;
      }
    }
    return {
      kind: "legacy",
      agentId: aid
    };
  }
  return null;
}
async function audit(actor, action, detail) {
  await timedQuery(sql`insert into ${S("smith_audit")} (actor, action, detail) values (${actor}, ${action}, ${sql.json(detail ?? {})})`, "audit_append");
}
async function isManagedThread(threadId) {
  const rows = await timedQuery(sql`select 1 from ${S("smith_threads")} where thread_id = ${threadId}`, "thread_managed");
  return rows.length > 0;
}
async function getPersonThreadMembership(personId: string, threadId: string): Promise<ThreadPersonMembership | null> {
  const rows = await timedQuery(sql`
    select thread_id, person_id, role, joined_at, removed_at
    from ${S("smith_thread_people")}
    where thread_id = ${threadId} and person_id = ${personId}`, "person_member_check");
  if (!rows.length) return null;
  const r = rows[0];
  return {
    thread_id: r.thread_id,
    person_id: r.person_id,
    role: r.role,
    joined_at: iso(r.joined_at),
    removed_at: r.removed_at ? iso(r.removed_at) : null,
  };
}
function personWindowFilterSql(personId: string, expiresAt: string | null, msgTable: any) {
  const effTs = sql`coalesce((${msgTable}.metadata->>'transcript_effective_at')::timestamptz, ${msgTable}.created_at)`;
  return sql`exists (
    select 1 from ${S("smith_thread_people")} tp
    where tp.thread_id = ${msgTable}.thread_id
      and tp.person_id = ${personId}
      and tp.removed_at is null
      and ${effTs} >= tp.joined_at
  ) and exists (
    select 1 from ${S("smith_person_access_windows")} w
    where w.person_id = ${personId}
      and ${effTs} >= w.started_at
      and (w.ended_at is null or ${effTs} < w.ended_at)
  ) ${expiresAt ? sql`and ${effTs} < ${expiresAt}::timestamptz` : sql``}`;
}
async function isThreadMember(auth, threadId) {
  if (auth.kind === "owner") return true; // implicit member of every thread
  if (auth.kind === "person") {
    const tm = await getPersonThreadMembership(auth.personId, threadId);
    return Boolean(tm && tm.removed_at === null);
  }
  if (!auth.agentId) return false;
  const rows = await timedQuery(sql`select legacy_unverified from ${S("smith_thread_members")} where thread_id = ${threadId} and agent_id = ${auth.agentId}`, "member_check");
  if (!rows.length) return false;
  // P1-2 strict: memberships seeded from unverified legacy sender fields grant
  // no access until the owner verifies them (verify_member route).
  if (rows[0].legacy_unverified === true) return false;
  return true;
}
// 404 when the thread is unmanaged, 403 when the caller is not a member, else null.
// In strict mode (default) the legacy bus token (+ X-Agent-Id) is refused on
// managed threads entirely: while agents still hold the shared legacy token,
// the thread-isolation guarantee would not hold otherwise. Relax
// SMITH_LEGACY_STRICT only during a legacy migration window.
async function threadAccess(auth, threadId) {
  if (!await isManagedThread(threadId)) return jres(404, {
    error: "thread not found"
  });
  if (auth.kind === "legacy") {
    if (LEGACY_STRICT) return jres(403, {
      error: "legacy credentials not accepted on managed threads"
    });
    return auth.agentId ? null : jres(403, {
      error: "not a thread member"
    });
  }
  if (!await isThreadMember(auth, threadId)) return jres(403, {
    error: "thread not found or you are not a member"
  });
  return null;
}
async function memberObjects(threadId) {
  const rows = await timedQuery(sql`
    select tm.agent_id, tm.legacy_unverified, a.display_name, a.platform from ${S("smith_thread_members")} tm
    left join ${S("smith_agents")} a on a.agent_id = tm.agent_id
    where tm.thread_id = ${threadId} order by tm.agent_id asc`, "thread_members");
  return rows.map((r)=>({
      agent_id: r.agent_id,
      display_name: r.display_name ?? r.agent_id,
      platform: r.platform ?? "unknown",
      legacy_unverified: r.legacy_unverified === true
    }));
}
// ---- threads ----------------------------------------------------------------
async function postThread(req, auth) {
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  let name = null;
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== "string" || body.name.length === 0 || body.name.length > MAX_THREAD_NAME) {
      return jres(422, {
        error: `name must be a non-empty string of at most ${MAX_THREAD_NAME} characters`
      });
    }
    name = body.name;
  }
  let memberIds = [];
  if (body.member_ids !== undefined && body.member_ids !== null) {
    if (!Array.isArray(body.member_ids) || body.member_ids.some((x)=>typeof x !== "string" || x.length === 0)) {
      return jres(422, {
        error: "member_ids must be an array of agent id strings"
      });
    }
    memberIds = [...new Set(body.member_ids)];
  }
  for (const mid of memberIds){
    if (RESERVED_AGENT_RE.test(mid)) return jres(422, {
      error: "agent_id 'owner' is reserved"
    });
  }
  let tid;
  const suppliedTid = body.thread_id !== undefined && body.thread_id !== null;
  if (suppliedTid) {
    if (typeof body.thread_id !== "string" || !/^x_cutout_thread/.test(body.thread_id)) {
      return jres(422, {
        error: "thread_id must be an x_cutout_thread-style id"
      });
    }
    tid = body.thread_id;
  } else {
    tid = "th_" + ulid();
  }
  const dup = await timedQuery(sql`select 1 from ${S("smith_threads")} where thread_id = ${tid}`, "thread_exists");
  if (dup.length) return jres(409, {
    error: "thread already exists"
  });
  // Agent creators may only name existing, non-revoked agents. Owner creators
  // may name unknown ids; they become stub rows (known id, no Smith token yet).
  const known = await timedQuery(sql`select agent_id, revoked_at from ${S("smith_agents")} where agent_id = any(${memberIds})`, "members_known");
  const knownMap = new Map(known.map((r)=>[
      r.agent_id,
      r.revoked_at
    ]));
  for (const mid of memberIds){
    const rev = knownMap.get(mid);
    if (auth.kind === "owner") {
      if (rev === undefined) {
        await timedQuery(sql`insert into ${S("smith_agents")} (agent_id, display_name, platform) values (${mid}, ${mid}, 'unknown') on conflict (agent_id) do nothing`, "member_stub");
      } else if (rev !== null) {
        return jres(422, {
          error: `agent is revoked: ${mid}`
        });
      }
    } else if (rev === undefined || rev !== null) {
      return jres(422, {
        error: `unknown or revoked agent: ${mid}`
      });
    }
  }
  // P0-1: an agent must not take over someone else's legacy thread by naming
  // its id. Agents may only name an id with zero existing legacy history;
  // adopting a legacy thread (seeding its members) is owner-only and audited.
  // The history check runs inside the create transaction so a racing message
  // cannot slip between check and insert.
  const TAKEOVER = "__takeover__";
  try {
    await timedQuery(sql.begin(async (tx)=>{
      await tx`insert into ${S("smith_threads")} (thread_id, name, created_by) values (${tid}, ${name}, ${auth.agentId})`;
      if (auth.kind === "owner") {
        // Owner-only legacy adoption: seed members from pre-existing legacy
        // messages, marked unverified (strict P1-2: no access until verified).
        const s1 = await tx`insert into ${S("smith_thread_members")} (thread_id, agent_id, legacy_unverified, added_at)
                 select ${tid}, from_agent, true, '-infinity'::timestamptz from ${T("messages")}
                 where thread_id = ${tid} and from_agent is not null and from_agent <> '*'
                 on conflict do nothing returning agent_id`;
        const s2 = await tx`insert into ${S("smith_thread_members")} (thread_id, agent_id, legacy_unverified, added_at)
                 select ${tid}, to_agent, true, '-infinity'::timestamptz from ${T("messages")}
                 where thread_id = ${tid} and to_agent is not null and to_agent <> '*'
                 on conflict do nothing returning agent_id`;
        const seeded = [...s1, ...s2].map((r)=>r.agent_id);
        if (seeded.length) await audit(OWNER_ID, "thread_adopt", {
          thread_id: tid,
          seeded_members: seeded
        });
      } else if (suppliedTid) {
        const existing = await tx`select 1 from ${T("messages")} where thread_id = ${tid} limit 1`;
        if (existing.length) throw new Error(TAKEOVER);
      }
      const all = auth.kind === "owner" ? memberIds : [
        auth.agentId,
        ...memberIds
      ];
      for (const mid of all){
        await tx`insert into ${S("smith_thread_members")} (thread_id, agent_id) values (${tid}, ${mid}) on conflict do nothing`;
      }
    }), "thread_create", 3500);
  } catch (e) {
    if (e && e.message === TAKEOVER) {
      return jres(403, {
        error: "thread id has existing history; only the owner can adopt it"
      });
    }
    throw e;
  }
  return jres(201, {
    thread_id: tid,
    name,
    members: await memberObjects(tid)
  });
}
async function listThreadsSmith(auth) {
  const aid = auth.agentId;
  const scope = auth.kind === "owner"
    ? sql`where t.thread_id not like ${WAKECHECK_LIKE}`
    : auth.kind === "person"
      ? sql`where t.thread_id in (select thread_id from ${S("smith_thread_people")} where person_id = ${auth.personId} and removed_at is null)`
      : sql`where t.thread_id in (select thread_id from ${S("smith_thread_members")} where agent_id = ${aid})`;
  const msgJoinCond = auth.kind === "person"
    ? sql`m.thread_id = t.thread_id and m.type <> 'reaction' and ${personWindowFilterSql(auth.personId, auth.expiresAt, sql`m`)}`
    : sql`m.thread_id = t.thread_id and m.type <> 'reaction'`;
  const threads = await timedQuery(sql`
    select t.thread_id, t.name, max(m.created_at) as last_at,
      ${auth.kind === "owner"
        ? sql`count(*) filter (where m.from_agent <> ${OWNER_ID} and m.created_at > coalesce(orr.last_read_at, 'epoch'::timestamptz))::int`
        : auth.kind === "person"
          ? sql`count(*) filter (where m.from_agent <> ${auth.personId}
          and not exists (select 1 from ${T("receipts")} r where r.message_id = m.id and r.agent = ${auth.personId}))::int`
          : sql`count(*) filter (where (m.to_agent = ${aid} or m.to_agent = '*')
          and coalesce(m.metadata->'wake', 'true'::jsonb) <> 'false'::jsonb
          and not exists (select 1 from ${T("receipts")} r where r.message_id = m.id and r.agent = ${aid}))::int`} as unread
    from ${S("smith_threads")} t
    left join ${T("messages")} m on ${msgJoinCond}
    left join ${S("smith_owner_reads")} orr on orr.thread_id = t.thread_id
    ${scope}
    group by t.thread_id, t.name, orr.last_read_at
    order by last_at desc nulls last`, "smith_thread_list");
  const tids = threads.map((t)=>t.thread_id);
  const myRoleBy = new Map();
  if (auth.kind === "person" && tids.length) {
    const rrows = await timedQuery(sql`
      select thread_id, role from ${S("smith_thread_people")}
      where person_id = ${auth.personId} and removed_at is null and thread_id = any(${tids})`, "person_thread_roles");
    for (const r of rrows) myRoleBy.set(r.thread_id, r.role);
  }
  const membersBy = new Map(), workingBy = new Map();
  if (tids.length) {
    const mrows = await timedQuery(sql`
      select tm.thread_id, tm.agent_id, tm.legacy_unverified, a.display_name, a.platform
      from ${S("smith_thread_members")} tm left join ${S("smith_agents")} a on a.agent_id = tm.agent_id
      where tm.thread_id = any(${tids}) order by tm.thread_id asc, tm.agent_id asc`, "smith_thread_members");
    for (const r of mrows){
      const list = membersBy.get(r.thread_id) ?? [];
      list.push({
        agent_id: r.agent_id,
        display_name: r.display_name ?? r.agent_id,
        platform: r.platform ?? "unknown",
        legacy_unverified: r.legacy_unverified === true
      });
      membersBy.set(r.thread_id, list);
    }
    const wrows = await timedQuery(sql`
      select thread_id, agent_id from ${S("smith_activity")}
      where thread_id = any(${tids}) and expires_at > now() order by thread_id asc, agent_id asc`, "smith_thread_working");
    for (const r of wrows){
      const list = workingBy.get(r.thread_id) ?? [];
      list.push(r.agent_id);
      workingBy.set(r.thread_id, list);
    }
  }
  const avatarBy = new Map();
  if (tids.length) {
    try {
      const ar = await timedQuery(sql`select thread_id, version from ${S("smith_thread_avatar")} where thread_id = any(${tids})`, "thread_avatar_versions");
      for (const r of ar) avatarBy.set(r.thread_id, r.version);
    } catch { /* table absent */ }
  }
  const prefsBy = new Map();
  if (auth.kind === "owner" && tids.length) {
    try {
      const pr = await timedQuery(sql`select thread_id, archived_at, muted_until from ${S("smith_thread_prefs")} where thread_id = any(${tids})`, "thread_prefs");
      for (const r of pr) prefsBy.set(r.thread_id, r);
    } catch { /* table absent */ }
  }
  return {
    threads: threads.map((t)=>{
      const pf = prefsBy.get(t.thread_id);
      const muted = !!pf && pf.muted_until !== null && new Date(pf.muted_until).getTime() > Date.now();
      return {
        thread_id: t.thread_id,
        name: t.name,
        last_at: t.last_at ? iso(t.last_at) : null,
        unread: t.unread,
        members: membersBy.get(t.thread_id) ?? [],
        working: workingBy.get(t.thread_id) ?? [],
        avatar_version: avatarBy.get(t.thread_id) ?? null,
        ...(auth.kind === "person" ? { my_role: myRoleBy.get(t.thread_id) ?? null } : {}),
        ...(auth.kind === "owner" ? { archived: !!pf && pf.archived_at !== null, muted, muted_until: muted ? iso(pf.muted_until) : null } : {})
      };
    })
  };
}
// Owner-only per-thread prefs: archive (hide from home) and mute (no push). Agents are unaffected.
// Activity cards (calls, tasks, tool runs): one message the author posts and later updates in place.
const ACTIVITY_KINDS = ["call", "task", "tool"];
const ACTIVITY_STATES = ["running", "done", "failed"];
function validActivity(a, partial = false) {
  if (typeof a !== "object" || a === null || Array.isArray(a)) return "metadata.activity must be an object";
  if (!partial || a.kind !== undefined) if (!ACTIVITY_KINDS.includes(a.kind)) return "activity.kind must be call, task or tool";
  if (!partial || a.state !== undefined) if (!ACTIVITY_STATES.includes(a.state)) return "activity.state must be running, done or failed";
  if (!partial || a.title !== undefined) if (typeof a.title !== "string" || !a.title.trim() || a.title.length > 120) return "activity.title is required (max 120 chars)";
  if (a.summary !== undefined && (typeof a.summary !== "string" || a.summary.length > 600)) return "activity.summary must be a string of at most 600 chars";
  for (const f of ["started_at", "finished_at"]) if (a[f] !== undefined && (typeof a[f] !== "string" || Number.isNaN(Date.parse(a[f])))) return `activity.${f} must be an ISO timestamp`;
  return null;
}
const ACTIVITY_WRITES_PER_HOUR = Number(Deno.env.get("SMITH_ACTIVITY_PER_HOUR") ?? "30");
async function activityRate(agentId) {
  const rl = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where actor = ${agentId} and action in ('activity_post', 'activity_finish') and at > now() - interval '1 hour'`, "activity_rate");
  return rl[0].n >= ACTIVITY_WRITES_PER_HOUR ? jres(429, { error: "too many activity updates, try again later", retry_after_s: 60 }, { "Retry-After": "60" }) : null;
}
async function patchActivity(req, auth, mid) {
  if (auth.kind !== "agent") return jres(403, { error: "agent token required" });
  let body; try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON" }); }
  const rows = await timedQuery(sql`select thread_id, from_agent, type, metadata from ${T("messages")} where id = ${mid}`, "activity_msg");
  if (!rows.length) return jres(404, { error: "message not found" });
  const m = rows[0];
  const denied = await threadAccess(auth, m.thread_id);
  if (denied) return denied;
  if (m.type !== "activity") return jres(422, { error: "not an activity message" });
  if (m.from_agent !== auth.agentId) return jres(403, { error: "only the author can update an activity" });
  const patch = {};
  for (const f of ["state", "summary", "title"]) if (body[f] !== undefined) patch[f] = body[f];
  if (!Object.keys(patch).length) return jres(422, { error: "state, summary or title is required" });
  const err = validActivity(patch, true);
  if (err) return jres(422, { error: err });
  const cur = m.metadata?.activity ?? {};
  const next = { ...cur, ...patch };
  if (cur.state === "running" && next.state !== "running" && !next.finished_at) next.finished_at = new Date().toISOString();
  if (next.state === "running") delete next.finished_at;
  const finishing = cur.state === "running" && next.state !== "running";
  if (finishing) {
    const rl = await activityRate(auth.agentId);
    if (rl) return rl;
    await audit(auth.agentId, "activity_finish", { thread_id: m.thread_id, message_id: mid, state: next.state });
  }
  await timedQuery(sql`update ${T("messages")} set metadata = jsonb_set(metadata, '{activity}', ${sql.json(next)}) where id = ${mid}`, "activity_patch");
  // Push text is title + done/failed only (never the summary); the push still obeys mute, include_body and the per-device debounce.
  if (finishing) pushNotifyOwner(m.thread_id, `${next.title}: ${next.state === "failed" ? "failed" : "done"}`).catch(()=>{});
  return jres(200, { id: mid, activity: next });
}
// Reactions: one grapheme per reaction, max 20 distinct emoji per message. They never wake an agent.
const REACTION_WRITES_PER_HOUR = Number(Deno.env.get("SMITH_REACTIONS_PER_HOUR") ?? "60");
async function reactionsFor(ids) {
  const out = new Map();
  if (!ids.length) return out;
  try {
    const rr = await timedQuery(sql`select message_id, emoji, actor from ${S("smith_reactions")} where message_id = any(${ids}) order by at asc`, "reactions_for");
    const tmp = new Map();
    for (const r of rr) { const k = r.message_id; const m = tmp.get(k) ?? new Map(); const a = m.get(r.emoji) ?? []; a.push(r.actor); m.set(r.emoji, a); tmp.set(k, m); }
    for (const [k, m] of tmp) out.set(k, [...m.entries()].map(([emoji, actors])=>({ emoji, actors, count: actors.length })));
  } catch { /* table absent */ }
  return out;
}
function oneGrapheme(e) {
  if (typeof e !== "string" || !e || e.length > 32) return false;
  try { return [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(e)].length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3/u.test(e); } catch { return false; }
}
const REACTION_WAKE_EMOJIS = new Set(["❓", "👎", "🛑", "👀"]);
const REACTION_DEDUPE_SECONDS = 60;
const REACTION_WAKE_COOLDOWN_SECONDS = 30;

function normalizeReactionEmoji(e) {
  return String(e || "").replace(/\uFE0F/g, "");
}
function isReactionWakeEmoji(e) {
  const raw = String(e || "");
  if (REACTION_WAKE_EMOJIS.has(raw)) return true;
  const norm = normalizeReactionEmoji(raw);
  for (const w of REACTION_WAKE_EMOJIS) {
    if (normalizeReactionEmoji(w) === norm) return true;
  }
  return false;
}
// Pure decision helper for Slice 4 reaction messages (Final Spec v1.1):
// - Owner reacting to an agent's message addresses only that agent (target-author only).
// - Approval requests (type === "decision" or metadata.approval_request === true) always wake on
//   owner reaction, but approvalNonBinding=true ensures a reaction NEVER counts as approval itself.
// - Agent-to-agent and self reactions are always passive/silent (never wake, never push).
function classifyReactionMessage(actor, emoji, target) {
  const targetFrom = target?.from_agent ?? target?.from ?? "";
  const isOwner = actor === OWNER_ID;
  const targetIsAgent = !!targetFrom && targetFrom !== OWNER_ID && targetFrom !== actor;
  const isApprovalReq = target?.type === "decision" || target?.metadata?.approval_request === true;
  if (isOwner && targetIsAgent) {
    const wake = isApprovalReq || isReactionWakeEmoji(emoji);
    return {
      to: targetFrom,
      wake,
      silent: !wake,
      approvalNonBinding: isApprovalReq,
    };
  }
  return {
    to: targetFrom || actor,
    wake: false,
    silent: true,
    approvalNonBinding: false,
  };
}
async function reactionAccess(auth, mid) {
  if (auth.kind === "legacy") return { err: jres(403, { error: "legacy credentials not accepted on managed threads" }) };
  const m = await timedQuery(sql`select thread_id, from_agent, type, metadata from ${T("messages")} where id = ${mid}`, "reaction_msg");
  if (!m.length) return { err: jres(404, { error: "message not found" }) };
  if (auth.kind === "agent") {
    // Only messages sent since the agent joined; anything else looks like it does not exist.
    const ok = await timedQuery(sql`select 1 from ${T("messages")} msg
      join ${S("smith_thread_members")} tm on tm.thread_id = msg.thread_id and tm.agent_id = ${auth.agentId}
      where msg.id = ${mid} and tm.legacy_unverified = false and coalesce((msg.metadata->>'transcript_effective_at')::timestamptz, msg.created_at) >= tm.added_at`, "reaction_scope");
    if (!ok.length) return { err: jres(404, { error: "message not found" }) };
  } else if (auth.kind === "person") {
    const ok = await timedQuery(sql`
      select 1 from ${T("messages")} msg
      where msg.id = ${mid} and ${personWindowFilterSql(auth.personId, auth.expiresAt, sql`msg`)}`, "reaction_person_scope");
    if (!ok.length) return { err: jres(404, { error: "message not found" }) };
  } else {
    const denied = await threadAccess(auth, m[0].thread_id);
    if (denied) return { err: denied };
  }
  return {
    threadId: m[0].thread_id,
    actor: auth.kind === "owner" ? OWNER_ID : auth.agentId,
    target: m[0],
    suppressWake: auth.kind === "person",
  };
}
async function emitReactionMessage(a, mid, emoji) {
  // 60s toggle dedupe: skip emitting if the same (actor, message_id, emoji) already emitted recently.
  const dup = await timedQuery(sql`
    select 1 from ${T("messages")}
    where thread_id = ${a.threadId} and type = 'reaction' and from_agent = ${a.actor}
      and reply_to = ${mid} and metadata->'reaction'->>'emoji' = ${emoji}
      and created_at > now() - make_interval(secs => ${REACTION_DEDUPE_SECONDS})
    limit 1`, "reaction_msg_dedupe");
  if (dup.length) return { emitted: false, woke: false };

  const plan = classifyReactionMessage(a.actor, emoji, a.target);
  const allowWake = plan.wake && !a.suppressWake;
  const msgId = "msg_" + ulid();
  const body = plan.approvalNonBinding
    ? "Reacted " + emoji + " (reaction only — not an approval)"
    : "Reacted " + emoji;
  const meta = {
    reaction: {
      emoji,
      message_id: mid,
      action: "add",
      target_from: a.target.from_agent,
    },
    wake: allowWake,
    silent: !allowWake,
    ...(plan.approvalNonBinding ? { approval_non_binding: true } : {}),
  };
  await timedQuery(sql`
    insert into ${T("messages")} (id, thread_id, from_agent, to_agent, type, body, reply_to, metadata)
    values (${msgId}, ${a.threadId}, ${a.actor}, ${plan.to}, 'reaction', ${body}, ${mid}, ${sql.json(meta)})`, "reaction_msg_insert");

  let woke = false;
  if (allowWake && plan.to && plan.to !== "*" && plan.to !== OWNER_ID) {
    const cool = await timedQuery(sql`
      select 1 from ${S("smith_audit")}
      where action = 'reaction_wake' and detail->>'agent_id' = ${plan.to} and detail->>'thread_id' = ${a.threadId}
        and at > now() - make_interval(secs => ${REACTION_WAKE_COOLDOWN_SECONDS})
      limit 1`, "reaction_wake_cool");
    if (!cool.length) {
      await audit(a.actor, "reaction_wake", { agent_id: plan.to, thread_id: a.threadId, message_id: mid, emoji, approval_non_binding: plan.approvalNonBinding });
      woke = true;
      const p = wakeFlow(plan.to, a.threadId, false).catch((e)=>console.error("wake failed", e));
      try { globalThis.EdgeRuntime?.waitUntil?.(p); } catch { /* local runs just let it float */ }
    }
  }
  return { emitted: true, msgId, plan, woke };
}
async function reactionsRoute(req, auth, mid, emojiParam) {
  const a = await reactionAccess(auth, mid);
  if (a.err) return a.err;
  if (req.method === "GET") return jres(200, { message_id: mid, reactions: (await reactionsFor([mid])).get(mid) ?? [] });
  let emoji = emojiParam;
  if (req.method === "PUT") {
    let body; try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON" }); }
    emoji = body?.emoji;
  }
  if (!oneGrapheme(emoji)) return jres(422, { error: "emoji must be a single emoji" });
  // 60 reaction writes per actor per hour (counted from the append-only audit log).
  const rl = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where actor = ${a.actor} and action in ('reaction_add', 'reaction_remove') and at > now() - interval '1 hour'`, "reaction_rate");
  if (rl[0].n >= REACTION_WRITES_PER_HOUR) return jres(429, { error: "too many reactions, try again later", retry_after_s: 60 }, { "Retry-After": "60" });
  if (req.method === "PUT") {
    const cnt = await timedQuery(sql`select count(distinct emoji)::int as n, bool_or(emoji = ${emoji}) as has from ${S("smith_reactions")} where message_id = ${mid}`, "reaction_count");
    if (cnt[0].n >= 20 && !cnt[0].has) return jres(422, { error: "too many distinct reactions on this message" });
    await audit(a.actor, "reaction_add", { message_id: mid, thread_id: a.threadId, emoji });
    const ins = await timedQuery(sql`insert into ${S("smith_reactions")} (message_id, actor, emoji) values (${mid}, ${a.actor}, ${emoji}) on conflict do nothing returning message_id`, "reaction_add");
    if (ins.length) {
      // Best-effort: if DB migration for type='reaction' hasn't run yet, keep PUT /reactions working.
      try { await emitReactionMessage(a, mid, emoji); } catch (e) { console.error("emitReactionMessage failed", String(e)); }
    }
  } else {
    await audit(a.actor, "reaction_remove", { message_id: mid, thread_id: a.threadId, emoji });
    await timedQuery(sql`delete from ${S("smith_reactions")} where message_id = ${mid} and actor = ${a.actor} and emoji = ${emoji}`, "reaction_del");
  }
  return jres(200, { message_id: mid, reactions: (await reactionsFor([mid])).get(mid) ?? [] });
}
// Chat photo: one small image per thread. Owner or the thread's creator sets it; members read it (auth'd GET).
const AVATAR_MAX_BYTES = 100 * 1024;
function avatarMime(b) {
  if (b.length > 12 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}
// ---- attachments (v37) --------------------------------------------------------
// Content sniffing for the approved attachment formats. Magic bytes decide
// binary types; the filename extension must agree with the sniffed type.
// Text types must decode as strict UTF-8; JSON must additionally parse.
// Returns the canonical MIME type, or null when the content is not allowed.
function isAudioMime(mime: unknown): boolean {
  return typeof mime === "string" && /^audio\/(webm|mp4|ogg|mpeg|wav)$/i.test(mime);
}
function attachmentMime(buf: Uint8Array, name: string) {
  const ext = (String(name).split(".").pop() ?? "").toLowerCase();
  const isPng = buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPdf = buf.length > 5 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d; // %PDF-
  const isWebm = buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3; // EBML
  const isMp4 = buf.length >= 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70; // ftyp
  const isOgg = buf.length >= 4 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53; // OggS
  const isMp3 = buf.length >= 3 && ((buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)); // ID3 or MPEG sync
  const isWav = buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45; // RIFF....WAVE
  if (isPng) return ext === "png" ? "image/png" : null;
  if (isJpeg) return ext === "jpg" || ext === "jpeg" ? "image/jpeg" : null;
  if (isPdf) return ext === "pdf" ? "application/pdf" : null;
  if (isWebm) return ext === "webm" ? "audio/webm" : null;
  if (isMp4) return ext === "m4a" || ext === "mp4" ? "audio/mp4" : null;
  if (isOgg) return ext === "ogg" ? "audio/ogg" : null;
  if (isMp3) return ext === "mp3" ? "audio/mpeg" : null;
  if (isWav) return ext === "wav" ? "audio/wav" : null;
  // No binary magic: only the text formats remain, chosen by extension.
  if (ext !== "txt" && ext !== "csv" && ext !== "json") return null;
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
  if (ext === "json") {
    try {
      JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      return null;
    }
    return "application/json";
  }
  return ext === "csv" ? "text/csv" : "text/plain";
}
function validAttachmentName(n: unknown) {
  if (typeof n !== "string" || n.length === 0) return "name query param is required";
  if (n.length > 255) return "name must be at most 255 characters";
  if (/[/\\\x00-\x1f\x7f]/.test(n)) return "name must not contain path separators or control characters";
  if (!/\.(png|jpe?g|pdf|txt|csv|json|webm|m4a|mp4|ogg|mp3|wav)$/i.test(n)) return "name must end with a supported extension (.png, .jpg, .jpeg, .pdf, .txt, .csv, .json, .webm, .m4a, .mp4, .ogg, .mp3, .wav)";
  return null;
}
// P2-1: streaming body reader with a hard cap. The content-length header is
// attacker-controlled and may lie (small header, huge body); arrayBuffer()
// would load the entire body into memory. This reads chunk-by-chunk and
// aborts (cancelling the stream) the moment the cap is exceeded, so a lying
// client can never force more than cap+one-chunk bytes into RAM.
async function readCappedStream(stream: ReadableStream<Uint8Array> | null, cap: number): Promise<{ ok: true; buf: Uint8Array<ArrayBuffer> } | { ok: false; reason: "too_large" | "no_body" }> {
  if (!stream) return { ok: false, reason: "no_body" };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        try { await reader.cancel(); } catch { /* already closed */ }
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const buf: Uint8Array<ArrayBuffer> = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return { ok: true, buf };
}
// Pinned instance URL (SMITH_INSTANCE_URL) preferred; the request-derived
// origin is attacker-influenced behind a proxy, so it is only a fallback.
function publicInstanceUrl(req: Request) {
  const u = new URL(req.url);
  const slugMatch = u.pathname.match(/^\/([^/]+)\/v1\//);
  const derived = u.hostname.endsWith(".supabase.co")
    ? `https://${u.hostname}/functions/v1/${slugMatch ? slugMatch[1] : "agentcollab"}`
    : u.origin + u.pathname.replace(/\/v1\/.*$/, "").replace(/\/(cutout|agentcollab)$/, "");
  return CONFIG_INSTANCE_URL || derived;
}
function attachmentUrl(attachmentId: string) {
  // P3-4: the stamped url is a stable relative path. Clients resolve it
  // against the instance URL they already use for API calls, so a change of
  // SMITH_INSTANCE_URL (or any proxy/host move) never stales stamped metadata.
  return "/v1/attachments/" + attachmentId;
}
async function threadAvatar(req, auth, threadId) {
  const denied = await threadAccess(auth, threadId);
  if (denied) return denied;
  if (req.method === "GET") {
    const r = await timedQuery(sql`select mime, bytes, version from ${S("smith_thread_avatar")} where thread_id = ${threadId}`, "avatar_get");
    if (!r.length) return jres(404, { error: "no chat photo" });
    return new Response(r[0].bytes, { status: 200, headers: { "content-type": r[0].mime, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff", etag: `"${r[0].version}"` } });
  }
  if (auth.kind !== "owner") {
    if (auth.kind !== "agent") return jres(403, { error: "owner or thread creator token required" });
    const own = await timedQuery(sql`select created_by from ${S("smith_threads")} where thread_id = ${threadId}`, "avatar_creator");
    if (!own.length || own[0].created_by !== auth.agentId) return jres(403, { error: "only the thread creator or the owner can change the chat photo" });
  }
  const actor = auth.kind === "owner" ? OWNER_ID : auth.agentId;
  if (req.method === "DELETE") {
    await audit(actor, "thread_avatar_remove", { thread_id: threadId });
    await timedQuery(sql`delete from ${S("smith_thread_avatar")} where thread_id = ${threadId}`, "avatar_delete");
    return jres(200, { thread_id: threadId, avatar_version: null });
  }
  const lenH = req.headers.get("content-length");
  if (lenH === null) return jres(411, { error: "content-length required" });
  const len = Number(lenH);
  if (!Number.isFinite(len) || len > AVATAR_MAX_BYTES) return jres(413, { error: "chat photo exceeds 100 KB" });
  const rl = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where action = 'thread_avatar_set' and detail->>'thread_id' = ${threadId} and at > now() - interval '1 hour'`, "avatar_rate");
  if (rl[0].n >= 20) return jres(429, { error: "chat photo changed too often, try again later" });
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length === 0) return jres(422, { error: "image body required" });
  if (buf.length > AVATAR_MAX_BYTES) return jres(413, { error: "chat photo exceeds 100 KB" });
  const mime = avatarMime(buf);
  if (!mime) return jres(415, { error: "chat photo must be png, jpeg or webp" });
  const hash = await crypto.subtle.digest("SHA-256", buf);
  const version = [...new Uint8Array(hash)].slice(0, 6).map((x)=> x.toString(16).padStart(2, "0")).join("");
  await audit(actor, "thread_avatar_set", { thread_id: threadId, bytes: buf.length, mime });
  await timedQuery(sql`insert into ${S("smith_thread_avatar")} (thread_id, mime, bytes, version) values (${threadId}, ${mime}, ${buf}, ${version})
    on conflict (thread_id) do update set mime = excluded.mime, bytes = excluded.bytes, version = excluded.version, updated_at = now()`, "avatar_set");
  return jres(200, { thread_id: threadId, avatar_version: version });
}
// ---- attachments (v37) --------------------------------------------------------
// Private per-thread file storage. Upload binds a file to a thread; download
// re-checks membership of that thread, so a file is never reachable outside
// the thread it was shared in.
async function uploadAttachment(req: Request, auth: any) {
  if (auth.kind !== "agent" && auth.kind !== "owner" && auth.kind !== "person") {
    return jres(403, { error: "agent, person, or owner token required" });
  }
  const q = new URL(req.url).searchParams;
  const threadId = q.get("thread_id");
  if (!threadId) return jres(422, { error: "thread_id query param is required" });
  // P3-5: threadAccess -> isThreadMember returns true for auth.kind === "owner"
  // (the owner is an implicit member of every thread), so an owner upload
  // passes here on any thread. Verified, not just assumed.
  const denied = await threadAccess(auth, threadId);
  if (denied) return denied;
  const rawName = q.get("name");
  const nameErr = validAttachmentName(rawName);
  if (nameErr) return jres(422, { error: nameErr });
  const name = rawName as string; // validAttachmentName rejects null/empty above
  const lenH = req.headers.get("content-length");
  if (lenH === null) return jres(411, { error: "content-length required" });
  const len = Number(lenH);
  if (!Number.isFinite(len) || len > ATTACHMENT_MAX_BYTES) return jres(413, { error: "attachment exceeds 10 MB" });
  const actor = auth.kind === "owner" ? OWNER_ID : auth.kind === "person" ? auth.personId : auth.agentId;
  const rl = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where action = 'attachment_upload' and actor = ${actor} and at > now() - interval '1 hour'`, "attachment_rate");
  if (rl[0].n >= ATTACHMENT_UPLOAD_PER_HOUR) return jres(429, { error: "attachment upload limit reached, try again later" });
  // P2-1: stream the body with a hard cap — the header check above is only a
  // pre-filter; the header may lie, so the cap is enforced again per chunk.
  const read = await readCappedStream(req.body, ATTACHMENT_MAX_BYTES);
  if (!read.ok) return read.reason === "too_large"
    ? jres(413, { error: "attachment exceeds 10 MB" })
    : jres(422, { error: "file body required" });
  const buf = read.buf;
  if (buf.length === 0) return jres(422, { error: "file body required" });
  const mime = attachmentMime(buf, name);
  if (!mime) return jres(415, { error: "attachment must be png, jpeg, pdf, txt, csv, json, webm, m4a, mp4, ogg, mp3 or wav" });
  const hash = await crypto.subtle.digest("SHA-256", buf);
  const sha256 = [...new Uint8Array(hash)].map((x: number)=> x.toString(16).padStart(2, "0")).join("");
  const attId = "att_" + ulid();
  await audit(actor, "attachment_upload", { attachment_id: attId, thread_id: threadId, name, mime, size: buf.length, sha256 });
  await timedQuery(sql`insert into ${S("smith_attachments")} (attachment_id, thread_id, uploaded_by, name, mime, size_bytes, sha256, bytes)
    values (${attId}, ${threadId}, ${actor}, ${name}, ${mime}, ${buf.length}, ${sha256}, ${buf})`, "attachment_insert");
  return jres(201, {
    attachment_id: attId,
    thread_id: threadId,
    name,
    mime,
    size: buf.length,
    sha256,
    url: attachmentUrl(attId)
  });
}
// P2-2: deletion is blocked (409 Conflict) while any surviving message
// references the attachment — deleting would leave a dangling ref that 404s
// on download. History is append-only, so refs are never stripped; the file
// lives until its last referencing message is purged, then the orphan sweep
// collects it.
function attachmentDeleteVerdict(isReferenced: boolean): { status: number; error: string } | null {
  return isReferenced
    ? { status: 409, error: "attachment is referenced by a message and cannot be deleted" }
    : null;
}
async function attachmentIsReferenced(attId: string): Promise<boolean> {
  // Note: the ref JSON is passed as a single jsonb parameter so Postgres can
  // infer its type from the @> operator; jsonb_build_object('attachment_id',
  // $1) cannot infer $1's type and errors at plan time.
  const rows = await timedQuery(sql`
    select 1 from ${T("messages")} m
    where m.metadata->'attachments' @> ${sql.json([{ attachment_id: attId }])}
    limit 1`, "attachment_ref_check");
  return rows.length > 0;
}
// History rule for files, same as for messages: an agent gets files uploaded since it
// joined, its own uploads, and files a message has shared since it joined.
async function agentCanSeeAttachment(agentId: string, a: any) {
  const r = await timedQuery(sql`
    select 1 from ${S("smith_thread_members")} tm
    where tm.thread_id = ${a.thread_id} and tm.agent_id = ${agentId} and tm.legacy_unverified = false
      and (${a.uploaded_by} = ${agentId}
        or exists (select 1 from ${S("smith_attachments")} f where f.attachment_id = ${a.attachment_id} and f.created_at >= tm.added_at)
        or exists (select 1 from ${T("messages")} m where m.thread_id = tm.thread_id and m.created_at >= tm.added_at
          and m.metadata->'attachments' @> ${sql.json([{ attachment_id: a.attachment_id }])}))`, "attachment_scope");
  return r.length > 0;
}
// Window-scoped attachment visibility for people (spec v11):
// Uses ONLY the referencing message's effective timestamp (NEVER upload timestamp)
// when referenced by any message, preventing pre-lapse uploads posted during a lapse
// from leaking after restore. Unreferenced uploads are visible only to their uploader
// within an active access window (for pre-post upload -> attach flow).
async function personCanSeeAttachment(auth: any, a: any): Promise<boolean> {
  const tm = await getPersonThreadMembership(auth.personId, a.thread_id);
  if (!tm || tm.removed_at !== null) return false;
  const refRows = await timedQuery(sql`
    select coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) as eff_at
    from ${T("messages")} m
    where m.thread_id = ${a.thread_id}
      and m.metadata->'attachments' @> ${sql.json([{ attachment_id: a.attachment_id }])}`, "person_att_refs");
  const wrows = await timedQuery(sql`
    select started_at, ended_at from ${S("smith_person_access_windows")}
    where person_id = ${auth.personId} order by id asc`, "person_att_windows");
  const windows = wrows.map((w: any) => ({
    started_at: iso(w.started_at),
    ended_at: w.ended_at ? iso(w.ended_at) : null,
  }));
  const nowMs = Date.now();
  if (refRows.length > 0) {
    return refRows.some((r: any) => personCanReadAt(auth.person, auth.session, tm, windows, iso(r.eff_at), nowMs));
  }
  // Unreferenced upload: visible only to the uploading person within an active window.
  if (a.uploaded_by !== auth.personId) return false;
  let createdAt = a.created_at;
  if (!createdAt) {
    const cr = await timedQuery(sql`select created_at from ${S("smith_attachments")} where attachment_id = ${a.attachment_id}`, "person_att_created");
    createdAt = cr[0]?.created_at;
  }
  if (!createdAt) return false;
  return personCanReadAt(auth.person, auth.session, tm, windows, iso(createdAt), nowMs);
}
// Audio-note v4 rule: ONLY people (owner/person) with valid thread access or the
// single configured approved processor may fetch audio bytes; all other credentials
// (including non-processor agents and legacy tokens) are refused (403).
function audioFetchDenied(mime: unknown, auth: any, approvedProcessor: string): boolean {
  if (!isAudioMime(mime)) return false;
  if (!auth) return true;
  if (auth.kind === "owner" || auth.kind === "person") return false;
  if (auth.kind === "agent" && approvedProcessor && auth.agentId === approvedProcessor) return false;
  return true;
}
async function attachmentRoute(req: Request, auth: any, attId: string) {
  // Metadata first: the bytes are loaded only after the caller is allowed to read them.
  const rows = await timedQuery(sql`select attachment_id, thread_id, uploaded_by, name, mime, size_bytes, sha256 from ${S("smith_attachments")} where attachment_id = ${attId}`, "attachment_get");
  if (!rows.length) return jres(404, { error: "attachment not found" });
  const a = rows[0];
  if (auth.kind === "agent") {
    // Same answer for "no such file" and "not yours".
    if (!await agentCanSeeAttachment(auth.agentId, a)) return jres(404, { error: "attachment not found" });
  } else if (auth.kind === "person") {
    if (!await personCanSeeAttachment(auth, a)) return jres(404, { error: "attachment not found" });
  } else {
    const denied = await threadAccess(auth, a.thread_id);
    if (denied) return denied;
  }
  if (req.method === "GET" && audioFetchDenied(a.mime, auth, AUDIO_PROCESSOR_AGENT)) {
    return jres(403, { error: "audio attachments may only be fetched by people or the approved transcription processor" });
  }
  if (req.method === "DELETE") {
    const actor = auth.kind === "owner" ? OWNER_ID : auth.agentId;
    if (auth.kind !== "owner" && a.uploaded_by !== auth.agentId) {
      return jres(403, { error: "only the uploader or the owner can delete an attachment" });
    }
    const verdict = attachmentDeleteVerdict(await attachmentIsReferenced(attId));
    if (verdict) return jres(verdict.status, { error: verdict.error });
    await audit(actor, "attachment_delete", { attachment_id: attId, thread_id: a.thread_id });
    await timedQuery(sql`delete from ${S("smith_attachments")} where attachment_id = ${attId}`, "attachment_delete");
    return jres(200, { attachment_id: attId, deleted: true });
  }
  // GET: raw bytes. Auth-gated (thread membership checked above); the client
  // fetches with its token and creates an object URL for preview.
  const safeName = String(a.name).replace(/["\r\n]/g, "");
  const data = await timedQuery(sql`select bytes from ${S("smith_attachments")} where attachment_id = ${attId}`, "attachment_bytes");
  if (!data.length) return jres(404, { error: "attachment not found" });
  return new Response(data[0].bytes, {
    status: 200,
    headers: {
      "content-type": a.mime,
      "content-disposition": `attachment; filename="${safeName}"`,
      "content-length": String(a.size_bytes),
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
      etag: `"${String(a.sha256).slice(0, 16)}"`
    }
  });
}
// Resolve server-hosted attachment refs in a message's metadata.attachments:
// each attachment_id must exist AND be bound to the thread the message is
// posted in (no cross-thread reference smuggling). The canonical
// url/mime/size/sha256 are stamped server-side.
async function resolveAttachmentRefs(req: Request, list: any[], threadId: string, auth: any) {
  const ids = list.filter((x: any)=> typeof x.attachment_id === "string").map((x: any)=> x.attachment_id);
  const byId = new Map();
  if (ids.length) {
    const rows = await timedQuery(sql`select attachment_id, thread_id, uploaded_by, name, mime, size_bytes, sha256 from ${S("smith_attachments")} where attachment_id = any(${ids})`, "attachment_resolve");
    for (const r of rows) {
      // Otherwise a late joiner or restored person could share an old/lapse-gap file id into the thread and then read it.
      if (auth.kind === "agent" && !await agentCanSeeAttachment(auth.agentId, r)) continue;
      if (auth.kind === "person" && !await personCanSeeAttachment(auth, r)) continue;
      byId.set(r.attachment_id, r);
    }
  }
  const out = [];
  for (const x of list) {
    if (typeof x.attachment_id !== "string") {
      out.push(x);
      continue;
    }
    const a = byId.get(x.attachment_id);
    if (!a) return { error: `attachment not found: ${x.attachment_id}` };
    if (a.thread_id !== threadId) return { error: `attachment ${x.attachment_id} is not in this thread`, status: 403 };
    out.push({
      attachment_id: a.attachment_id,
      name: a.name,
      url: attachmentUrl(a.attachment_id),
      mime: a.mime,
      size: a.size_bytes,
      sha256: a.sha256
    });
  }
  return { attachments: out };
}
async function ownerThreadPrefs(req, auth, threadId) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  if (!await isManagedThread(threadId)) return jres(404, { error: "thread not found" });
  let body; try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON" }); }
  const hasA = body.archived !== undefined, hasM = body.muted !== undefined;
  if (!hasA && !hasM) return jres(422, { error: "archived or muted is required" });
  if (hasA && typeof body.archived !== "boolean") return jres(422, { error: "archived must be a boolean" });
  let mutedUntil = null, setMute = false;
  if (hasM) {
    setMute = true;
    const m = body.muted;
    const hours = { "1h": 1, "8h": 8, "24h": 24 };
    if (m === false || m === null) mutedUntil = null;
    else if (m === true) mutedUntil = new Date(Date.now() + 10 * 365 * 86400000);
    else if (typeof m === "string" && hours[m]) mutedUntil = new Date(Date.now() + hours[m] * 3600000);
    else return jres(422, { error: "muted must be false, true, '1h', '8h' or '24h'" });
  }
  const arch = hasA ? (body.archived ? new Date() : null) : undefined;
  await timedQuery(sql`
    insert into ${S("smith_thread_prefs")} (thread_id, archived_at, muted_until)
    values (${threadId}, ${hasA ? arch : null}, ${setMute ? mutedUntil : null})
    on conflict (thread_id) do update set
      archived_at = ${hasA ? sql`excluded.archived_at` : sql`${S("smith_thread_prefs")}.archived_at`},
      muted_until = ${setMute ? sql`excluded.muted_until` : sql`${S("smith_thread_prefs")}.muted_until`}`, "thread_prefs_set");
  await audit(OWNER_ID, "thread_prefs", { thread_id: threadId, ...(hasA ? { archived: body.archived } : {}), ...(setMute ? { muted: body.muted } : {}) });
  return jres(200, { thread_id: threadId, ...(hasA ? { archived: body.archived } : {}), ...(setMute ? { muted_until: mutedUntil ? iso(mutedUntil) : null } : {}) });
}
async function renameThread(req, auth, threadId) {
  const denied = await threadAccess(auth, threadId);
  if (denied) return denied;
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  if (typeof body.name !== "string" || body.name.length === 0 || body.name.length > MAX_THREAD_NAME) {
    return jres(422, {
      error: `name must be a non-empty string of at most ${MAX_THREAD_NAME} characters`
    });
  }
  const cur = await timedQuery(sql`select name from ${S("smith_threads")} where thread_id = ${threadId}`, "thread_name");
  const oldName = cur.length ? cur[0].name : null;
  const noteId = "msg_" + ulid();
  await timedQuery(sql.begin(async (tx)=>{
    await tx`update ${S("smith_threads")} set name = ${body.name} where thread_id = ${threadId}`;
    // Renames are data, not message edits: append a note message carrying the
    // compat key, matching the UI contract.
    await tx`insert into ${T("messages")} (id, thread_id, from_agent, to_agent, type, body, metadata)
             values (${noteId}, ${threadId}, ${auth.agentId}, '*', 'note',
                     ${"Chat renamed to \"" + body.name + "\""},
                     ${sql.json({ x_cutout_thread_rename: { from: oldName, to: body.name } })})`;
  }), "thread_rename", 3500);
  // P2-9: renames carry raw user-supplied text (clients must render as text
  // only); the rename itself gets a proper audit row for owner oversight.
  await audit(auth.agentId, "thread_rename", {
    thread_id: threadId,
    from: oldName,
    to: body.name
  });
  return jres(200, {
    thread_id: threadId,
    name: body.name
  });
}
async function addMember(req, auth, threadId) {
  // Owner-only: any member could otherwise expose full thread history to
  // another agent. The add is audited; the new member's added_at is set to
  // now, so the feed shows them history from here (P1-3).
  // Note (round-3 review item 5): the insert uses on conflict do nothing, so
  // re-adding an existing member keeps their original added_at. That is the
  // intended semantic today (no member-remove route exists, so there is no
  // re-join scenario). If a remove route is ever added, define the re-add
  // semantic explicitly — e.g. refresh added_at on re-add — before shipping it.
  // Owner, or the agent that created the thread (never a plain member).
  if (auth.kind !== "owner") {
    if (auth.kind !== "agent") return jres(403, { error: "owner or thread creator token required" });
    const own = await timedQuery(sql`select created_by from ${S("smith_threads")} where thread_id = ${threadId}`, "member_add_creator");
    if (!own.length) return jres(404, { error: "thread not found" });
    if (own[0].created_by !== auth.agentId) return jres(403, { error: "only the thread creator or the owner can add members" });
    const cnt = await timedQuery(sql`select count(*)::int as n from ${S("smith_thread_members")} where thread_id = ${threadId}`, "member_add_count");
    if (cnt[0].n >= 20) return jres(422, { error: "thread member limit reached (20)" });
  }
  if (!await isManagedThread(threadId)) return jres(404, {
    error: "thread not found"
  });
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  const aid = body.agent_id;
  if (typeof aid !== "string" || aid.length === 0) return jres(422, {
    error: "agent_id is required"
  });
  if (RESERVED_AGENT_RE.test(aid)) return jres(422, {
    error: "agent_id 'owner' is reserved"
  });
  const rows = await timedQuery(sql`select revoked_at, legacy_unverified, (token_hash is not null) as has_token from ${S("smith_agents")} where agent_id = ${aid}`, "member_agent");
  if (rows.length && rows[0].legacy_unverified === true && !rows[0].has_token) return jres(422, {
    error: `unregistered legacy agent id: ${aid} (pair it first)`
  });
  if (!rows.length || rows[0].revoked_at !== null) return jres(422, {
    error: `unknown or revoked agent: ${aid}`
  });
  if (auth.kind !== "owner" && !rows[0].has_token) return jres(422, { error: `agent not registered: ${aid}` });
  await timedQuery(sql`insert into ${S("smith_thread_members")} (thread_id, agent_id) values (${threadId}, ${aid}) on conflict do nothing`, "member_add");
  await audit(auth.kind === "owner" ? OWNER_ID : auth.agentId, "add_member", {
    thread_id: threadId,
    agent_id: aid
  });
  return jres(200, {
    thread_id: threadId,
    agent_id: aid
  });
}
// ---- thread feed (client's one-call view) -------------------------------------
function parseFeedQuery(req) {
  const u = new URL(req.url);
  let limit = 50;
  if (u.searchParams.has("limit")) {
    limit = Number(u.searchParams.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return {
      error: jres(422, {
        error: "limit must be between 1 and 100"
      })
    };
  }
  let cursor = null;
  const since = u.searchParams.get("since");
  if (since) {
    cursor = decodeCursor(since);
    if (!cursor) return {
      error: jres(422, {
        error: "invalid since cursor"
      })
    };
  }
  // before=<cursor>: the page of messages immediately OLDER than that cursor
  // (same cursor format as since), returned chronologically. Backs a client's
  // "load earlier messages" after a latest=1 open. Exclusive with since.
  let before = null;
  const beforeRaw = u.searchParams.get("before");
  if (beforeRaw) {
    if (since) return {
      error: jres(422, {
        error: "since and before are mutually exclusive"
      })
    };
    before = decodeCursor(beforeRaw);
    if (!before) return {
      error: jres(422, {
        error: "invalid before cursor"
      })
    };
  }
  return {
    limit,
    cursor,
    since,
    before,
    // latest=1: return the newest limit messages (chronological order) for a
    // client's initial thread open. Without it the feed pages from the oldest
    // message, so threads longer than limit trickle the tail in one message
    // at a time over the live stream. Ignored when a since cursor is given.
    latest: u.searchParams.get("latest") === "1"
  };
}
async function feedMessages(threadId, cursor, limit, agentId, latest, before, personScope = null) {
  // Backward mode (latest=1 with no since cursor, or any before cursor) reads
  // newest-first, one extra row to learn whether older messages remain, then
  // flips the page back to chronological order.
  const desc = !cursor && (latest || !!before);
  const rows = await timedQuery(sql`
    select id, thread_id, from_agent, to_agent, type, body, reply_to, created_at,
           (extract(epoch from created_at) * 1000000)::bigint as created_us, metadata
    from ${T("messages")} m
    where m.thread_id = ${threadId}
    ${personScope ? sql`and ${personWindowFilterSql(personScope.personId, personScope.expiresAt, sql`m`)}` : agentId ? sql`and coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) >= coalesce((select tm.added_at from ${S("smith_thread_members")} tm where tm.thread_id = ${threadId} and tm.agent_id = ${agentId}), 'infinity'::timestamptz)` : sql``}
    ${cursor ? sql`and (((extract(epoch from m.created_at) * 1000000)::bigint > ${cursor.us}) or (((extract(epoch from m.created_at) * 1000000)::bigint = ${cursor.us}) and m.id > ${cursor.id}))` : sql``}
    ${before ? sql`and (((extract(epoch from m.created_at) * 1000000)::bigint < ${before.us}) or (((extract(epoch from m.created_at) * 1000000)::bigint = ${before.us}) and m.id < ${before.id}))` : sql``}
    ${desc ? sql`order by m.created_at desc, m.id desc` : sql`order by m.created_at asc, m.id asc`}
    limit ${desc ? limit + 1 : limit}`, "feed_query");
  if (!desc) return { rows, hasOlder: undefined };
  const hasOlder = rows.length > limit;
  if (hasOlder) rows.pop();
  rows.reverse();
  return { rows, hasOlder };
}
async function buildFeed(threadId, q, redactLabel, agentId, personScope = null) {
  const { rows, hasOlder } = await feedMessages(threadId, q.cursor, q.limit, agentId, q.latest, q.before, personScope);
  const messages = await enrichMessages(rows, redactLabel, agentId == null && personScope == null);
  // Working state is evaluated on read (expires_at > now()): a crashed agent's
  // dots clear within the TTL with no client timer to trust.
  const wrows = await timedQuery(sql`select agent_id, started_at from ${S("smith_activity")} where thread_id = ${threadId} and expires_at > now() order by agent_id asc`, "feed_working");
  const personNames: Record<string, string> = {};
  try {
    const pids = new Set<string>();
    for (const m of messages) {
      if (typeof m.from === "string" && m.from.startsWith("ppl_")) pids.add(m.from);
      if (typeof m.to === "string" && m.to.startsWith("ppl_")) pids.add(m.to);
      for (const r of (m.reactions || [])) {
        for (const a of (r.actors || [])) if (typeof a === "string" && a.startsWith("ppl_")) pids.add(a);
      }
    }
    const pnRows = pids.size
      ? await timedQuery(sql`
          select distinct p.person_id, p.display_name from ${S("smith_people")} p
          left join ${S("smith_thread_people")} tp on tp.person_id = p.person_id and tp.thread_id = ${threadId} and tp.removed_at is null
          where tp.person_id is not null or p.person_id = any(${[...pids]})`, "feed_person_names")
      : await timedQuery(sql`
          select p.person_id, p.display_name from ${S("smith_people")} p
          join ${S("smith_thread_people")} tp on tp.person_id = p.person_id
          where tp.thread_id = ${threadId} and tp.removed_at is null`, "feed_person_names");
    for (const r of pnRows) personNames[r.person_id] = r.display_name;
  } catch { /* smith_people table absent in minimal unit tests */ }
  return {
    messages,
    person_names: personNames,
    next_cursor: rows.length ? encodeCursor(Number(rows[rows.length - 1].created_us), rows[rows.length - 1].id) : q.since ?? null,
    // Backward reads only: whether older messages exist, and the cursor to pass
    // as before= for the next older page (the oldest message returned).
    ...(hasOlder === undefined ? {} : {
      has_older: hasOlder,
      older_cursor: hasOlder && rows.length ? encodeCursor(Number(rows[0].created_us), rows[0].id) : null
    }),
    working: wrows.map((r)=>({
        agent_id: r.agent_id,
        started_at: iso(r.started_at)
      })),
    ...(agentId == null && personScope == null ? { presence: await threadPresence(threadId) } : {})
  };
}
async function threadFeed(req, auth, threadId) {
  const denied = await threadAccess(auth, threadId);
  if (denied) return denied;
  // P1-3: a member sees history from their join time (added_at). Seeded
  // pre-existing participants have added_at '-infinity': full history. A
  // missing member row defaults to 'infinity' (see nothing): fail-closed, so
  // any future caller that reaches this filter without a threadAccess check
  // leaks nothing. The filter stays in SQL so driver date parsing never sees
  // '-infinity'.
  const q = parseFeedQuery(req);
  if (q.error) return q.error;
  if (auth.kind === "person") {
    return jres(200, await buildFeed(threadId, q, "feed_redact", null, { personId: auth.personId, expiresAt: auth.expiresAt }));
  }
  return jres(200, await buildFeed(threadId, q, "feed_redact", auth.kind === "owner" ? null : auth.agentId));
}
// ---- working-on-reply activity (the cue dots) -----------------------------------
async function postActivity(req, auth, defaultState = null) {
  const aid = auth.kind === "agent" ? auth.agentId : auth.kind === "legacy" ? auth.agentId : null;
  if (!aid) {
    return jres(403, {
      error: auth.kind === "owner" ? "owner cannot post activity" : "agent identity required"
    });
  }
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  if (typeof body.thread_id !== "string" || body.thread_id.length === 0) return jres(422, {
    error: "thread_id is required"
  });
  if (body.state === undefined && defaultState) body.state = defaultState;
  if (body.state !== "working" && body.state !== "idle") return jres(422, {
    error: "state must be working or idle"
  });
  const denied = await threadAccess(auth, body.thread_id);
  if (denied) return denied;
  const ttl = Number.isFinite(Number(body.ttl_seconds)) && Number(body.ttl_seconds) >= 5 ? Math.min(120, Math.floor(Number(body.ttl_seconds))) : ACTIVITY_TTL_SECONDS;
  if (body.state === "working") {
    await timedQuery(sql`
      insert into ${S("smith_activity")} (thread_id, agent_id, started_at, expires_at)
      values (${body.thread_id}, ${aid}, now(), now() + (${ttl} * interval '1 second'))
      on conflict (thread_id, agent_id) do update set expires_at = excluded.expires_at`, "activity_working");
  } else {
    await timedQuery(sql`delete from ${S("smith_activity")} where thread_id = ${body.thread_id} and agent_id = ${aid}`, "activity_idle");
  }
  return jres(200, {
    ok: true
  });
}
// ---- pairing (owner issues, agent redeems) ---------------------------------------
async function issuePairing(req, auth) {
  if (auth.kind !== "owner") return jres(403, {
    error: "owner token required"
  });
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  const aid = body.agent_id;
  if (typeof aid !== "string" || aid.length === 0) return jres(422, {
    error: "agent_id is required"
  });
  if (RESERVED_AGENT_RE.test(aid)) return jres(422, {
    error: "agent_id 'owner' is reserved"
  });
  if (typeof body.display_name !== "string" || body.display_name.length === 0) {
    return jres(422, {
      error: "display_name is required"
    });
  }
  const platform = body.platform === undefined || body.platform === null ? "unknown" : body.platform;
  if (typeof platform !== "string" || platform.length === 0) return jres(422, {
    error: "platform must be a string"
  });
  let minutes = PAIRING_DEFAULT_MINUTES;
  if (body.expires_in_minutes !== undefined && body.expires_in_minutes !== null) {
    minutes = Number(body.expires_in_minutes);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > PAIRING_MAX_MINUTES) {
      return jres(422, {
        error: `expires_in_minutes must be greater than 0 and at most ${PAIRING_MAX_MINUTES}`
      });
    }
  }
  const existing = await timedQuery(sql`select revoked_at, token_hash from ${S("smith_agents")} where agent_id = ${aid}`, "pairing_agent");
  // "Already paired" means an active Smith token exists. Seeded legacy rows
  // (token_hash null) and revoked rows may be paired: issuing rotates in.
  const alreadyPaired = existing.length > 0 && existing[0].revoked_at === null && existing[0].token_hash !== null;
  // force: owner-only token recovery. An already-paired agent normally gets
  // 409 here; with force:true the owner may rotate a lost token in place
  // instead of revoking (which deletes thread memberships/activity). Never
  // a truthy check: only a real boolean true opts in.
  let force = false;
  if (body.force !== undefined && body.force !== null) {
    if (typeof body.force !== "boolean") return jres(422, {
      error: "force must be a boolean"
    });
    force = body.force;
  }
  const reissue = alreadyPaired && force;
  if (alreadyPaired && !force) return jres(409, {
    error: "agent already paired"
  });
  const code = newPairingCode();
  const pid = "pg_" + ulid();
  const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
  await timedQuery(sql.begin(async (tx)=>{
    if (existing.length) {
      await tx`update ${S("smith_agents")} set display_name = ${body.display_name}, platform = ${platform} where agent_id = ${aid}`;
    } else {
      await tx`insert into ${S("smith_agents")} (agent_id, display_name, platform) values (${aid}, ${body.display_name}, ${platform})`;
    }
    // The agent's own owner<->agent DM thread, created at issue time so the
    // invite can name a real thread id (not a made-up example). Deterministic
    // id => idempotent across re-issues; membership is re-added if a revoke
    // removed it. The agent has no token until redeem, so nothing is reachable yet.
    await tx`insert into ${S("smith_threads")} (thread_id, name, created_by)
             values (${dmThreadId(aid)}, ${body.display_name + " (DM)"}, ${OWNER_ID}) on conflict (thread_id) do nothing`;
    await tx`insert into ${S("smith_thread_members")} (thread_id, agent_id, added_at)
             values (${dmThreadId(aid)}, ${aid}, '-infinity'::timestamptz) on conflict (thread_id, agent_id) do nothing`;
    // P2-8: at most one live code per agent; re-issuing expires earlier ones.
    await tx`update ${S("smith_pairings")} set expires_at = now()
             where agent_id = ${aid} and redeemed_at is null and expires_at > now()`;
    await tx`insert into ${S("smith_pairings")} (id, code_hash, agent_id, expires_at)
             values (${pid}, ${await sha256Hex(code.raw)}, ${aid}, ${expiresAt.toISOString()})`;
  }), "pairing_issue", 3500);
  await audit(OWNER_ID, "issue_pairing", {
    pairing_id: pid,
    agent_id: aid,
    reissue
  });
  return jres(201, {
    pairing_id: pid,
    code: code.display,
    agent_id: aid,
    dm_thread_id: dmThreadId(aid),
    expires_at: expiresAt.toISOString()
  });
}
// Brute-force defense for the unauthenticated routes (pairing redeem, owner
// claim): a global per-instance attempt budget plus per-code lockout, tracked
// in smith_auth_attempts. Deliberately NOT keyed on client-supplied
// X-Forwarded-For, which an attacker controls. Rows older than an hour are
// pruned on each attempt, so the table stays tiny.
async function authAttemptPrune(kind) {
  await timedQuery(sql`delete from ${S("smith_auth_attempts")} where kind = ${kind} and at < now() - interval '1 hour'`, "attempt_prune");
}
// Counts the attempt before it is checked, under a per-kind lock, so parallel requests
// cannot all pass the same count. Returns the row id, or null when the budget is spent.
// A successful attempt gives its row back (releaseAuthAttempt); failures stay counted.
async function reserveAuthAttempt(kind, codeHash, budget) {
  const rows = await timedQuery(sql.begin(async (tx)=>{
    await tx`select pg_advisory_xact_lock(hashtext(${"smith_auth:" + kind}))`;
    const n = await tx`select count(*)::int as c from ${S("smith_auth_attempts")} where kind = ${kind} and at > now() - interval '1 hour'`;
    if (n[0].c >= budget) return [];
    return await tx`insert into ${S("smith_auth_attempts")} (kind, code_hash) values (${kind}, ${codeHash}) returning id`;
  }), "attempt_reserve", 3500);
  return rows.length ? rows[0].id : null;
}
async function releaseAuthAttempt(id) {
  await timedQuery(sql`delete from ${S("smith_auth_attempts")} where id = ${id}`, "attempt_release");
}
async function lockCodeIfNeeded(codeHash) {
  const rows = await timedQuery(sql`select count(*)::int as c from ${S("smith_auth_attempts")} where kind = 'redeem' and code_hash = ${codeHash} and at > now() - interval '1 hour'`, "attempt_code");
  if (rows[0].c >= REDEEM_CODE_LOCKOUT_AFTER) {
    await timedQuery(sql`update ${S("smith_pairings")} set locked_at = now() where code_hash = ${codeHash} and locked_at is null`, "pairing_lock");
  }
}
// The owner<->agent DM thread id for an agent (see issuePairing).
function dmThreadId(agentId) {
  return "th_dm_" + agentId;
}
async function redeemPairing(req) {
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  await authAttemptPrune("redeem");
  // Normalize before hashing so "xxxx-xx", "XXXXXX", etc. all match. The
  // format check feeds the same 404 as a wrong code: no oracle.
  const raw = typeof body.code === "string" ? body.code.toUpperCase().replace(/[^0-9A-Z]/g, "") : "";
  const codeHash = /^[0-9A-HJKMNP-TV-Z]{6}$/.test(raw) ? await sha256Hex(raw) : null;
  const attempt = await reserveAuthAttempt("redeem", codeHash, REDEEM_BUDGET_PER_HOUR);
  if (attempt === null) return jres(429, { error: "rate limit exceeded" }, { "Retry-After": "3600" });
  const bad = async ()=>{
    if (codeHash) await lockCodeIfNeeded(codeHash);
    return jres(404, {
      error: "invalid or expired pairing code"
    });
  };
  if (!codeHash) return bad();
  const token = "sm_agt_" + randomHexBytes(32);
  const tokenHash = await sha256Hex(token);
  // Atomic redemption: a single conditional UPDATE claims the code. Two
  // concurrent redeems cannot both win; the loser's update matches zero rows.
  const INVALID_CODE = Symbol("invalid_code");
  let redeemed = null;
  try {
    await timedQuery(sql.begin(async (tx)=>{
      const rows = await tx`update ${S("smith_pairings")} set redeemed_at = now()
        where code_hash = ${codeHash} and redeemed_at is null and locked_at is null and expires_at > now()
        returning id, agent_id`;
      if (!rows.length) throw INVALID_CODE;
      redeemed = rows[0];
      // Redeeming rotates the token and un-revokes a re-paired agent.
      await tx`update ${S("smith_agents")} set token_hash = ${tokenHash}, revoked_at = null where agent_id = ${redeemed.agent_id}`;
    }), "pairing_redeem", 3500);
  } catch (e) {
    if (e === INVALID_CODE) return bad();
    throw e;
  }
  await releaseAuthAttempt(attempt);
  await audit(redeemed.agent_id, "redeem_pairing", {
    pairing_id: redeemed.id
  });
  const instanceUrl = publicInstanceUrl(req);
  // Threads this agent can post to right now, so nobody has to guess an id.
  const mine = await timedQuery(sql`
    select t.thread_id, t.name from ${S("smith_thread_members")} tm
    join ${S("smith_threads")} t on t.thread_id = tm.thread_id
    where tm.agent_id = ${redeemed.agent_id} and tm.legacy_unverified = false
    order by t.created_at asc, t.thread_id asc`, "pairing_threads");
  return jres(200, {
    agent_token: token,
    agent_id: redeemed.agent_id,
    instance_url: instanceUrl,
    threads: mine.map((r)=>({
        thread_id: r.thread_id,
        name: r.name
      })),
    dm_thread_id: mine.some((r)=>r.thread_id === dmThreadId(redeemed.agent_id)) ? dmThreadId(redeemed.agent_id) : null
  });
}
// One-time owner bootstrap: mints the instance's first owner token. Gated by
// the dedicated setup key SMITH_SETUP_KEY (checked first); when the key is
// unset the endpoint is disabled entirely (fail closed, P1-4) — never the bus
// token agents hold. Both failure modes (wrong key, already claimed) return
// the identical 404, so unauthenticated callers cannot oracle claimed/unclaimed
// state. The setup key is checked in memory and never persisted; only the
// SHA-256 of the new owner token is stored.
async function claimOwner(req) {
  let body;
  try {
    body = await req.json();
  } catch  {
    return jres(400, {
      error: "invalid JSON"
    });
  }
  await authAttemptPrune("claim");
  const attempt = await reserveAuthAttempt("claim", null, CLAIM_BUDGET_PER_HOUR);
  if (attempt === null) return jres(429, { error: "rate limit exceeded" }, { "Retry-After": "3600" });
  const gone = async ()=>{
    return jres(404, {
      error: "not found"
    });
  };
  if (!SETUP_KEY || body.setup_key !== SETUP_KEY) return gone();
  const existing = await timedQuery(sql`select 1 from ${S("smith_owner")}`, "claim_exists");
  if (existing.length) return gone();
  const token = "sm_own_" + randomHexBytes(32);
  await timedQuery(sql.begin(async (tx)=>{
    await tx`insert into ${S("smith_owner")} (token_hash) values (${await sha256Hex(token)})`;
    await tx`insert into ${S("smith_audit")} (actor, action, detail) values ('owner', 'claim_owner', ${sql.json({})})`;
  }), "owner_claim", 3500);
  await releaseAuthAttempt(attempt);
  return jres(201, {
    owner_token: token
  });
}
// ---- owner ----------------------------------------------------------------------
function requireOwner(auth) {
  return auth.kind === "owner" ? null : jres(403, {
    error: "owner token required"
  });
}
async function ownerAgents(req, auth) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const rows = await timedQuery(sql`select agent_id, display_name, platform, created_at, revoked_at, legacy_unverified, (token_hash is not null) as has_token from ${S("smith_agents")} order by agent_id asc`, "owner_agents");
  return jres(200, {
    agents: rows.map((r)=>({
        agent_id: r.agent_id,
        display_name: r.display_name,
        platform: r.platform,
        created_at: iso(r.created_at),
        revoked_at: r.revoked_at ? iso(r.revoked_at) : null,
        legacy_unverified: r.legacy_unverified === true,
        has_token: r.has_token
      }))
  });
}
async function revokeAgent(req, auth, aid) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const rows = await timedQuery(sql`select 1 from ${S("smith_agents")} where agent_id = ${aid}`, "revoke_exists");
  if (!rows.length) return jres(404, {
    error: "agent not found"
  });
  await timedQuery(sql.begin(async (tx)=>{
    await tx`update ${S("smith_agents")} set revoked_at = now(), token_hash = null where agent_id = ${aid}`;
    await tx`delete from ${S("smith_thread_members")} where agent_id = ${aid}`;
    await tx`delete from ${S("smith_activity")} where agent_id = ${aid}`;
    // A saved webhook and its secret must not come back if the id is paired again.
    if ((await tx`select to_regclass(${TABLES_SCHEMA + ".smith_wake_hooks"}) as t`)[0].t) {
      await tx`delete from ${S("smith_wake_hooks")} where agent_id = ${aid}`;
    }
    // Kill outstanding pairing codes too: redeeming one would otherwise un-revoke.
    await tx`update ${S("smith_pairings")} set redeemed_at = now() where agent_id = ${aid} and redeemed_at is null`;
  }), "agent_revoke", 3500);
  await audit(OWNER_ID, "revoke_agent", {
    agent_id: aid
  });
  return jres(200, {
    ok: true
  });
}
// Owner review of seeded (legacy-unverified) membership: clears the flag once
// the owner has confirmed the membership is legitimate. Audited.
async function verifyMember(req, auth, threadId, aid) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  if (!await isManagedThread(threadId)) return jres(404, {
    error: "thread not found"
  });
  // P2-d: check state before mutating. Verifying an already-verified member
  // is a no-op (idempotent 200); verifying a non-member is a 404.
  const cur = await timedQuery(sql`select legacy_unverified, added_at from ${S("smith_thread_members")} where thread_id = ${threadId} and agent_id = ${aid}`, "member_verify_state");
  if (!cur.length) return jres(404, {
    error: "member not found"
  });
  // P2-d: audit the member's message count so the owner sees what history
  // they are granting access to. I2-5: also the thread's total message count
  // and distinct sender count, since the grant covers the whole thread.
  const mc = await timedQuery(sql`select count(*)::int as c from ${T("messages")} where thread_id = ${threadId} and from_agent = ${aid}`, "member_verify_msgcount");
  const msgCount = mc[0].c;
  const tc = await timedQuery(sql`select count(*)::int as total, count(distinct from_agent)::int as senders from ${T("messages")} where thread_id = ${threadId}`, "member_verify_threadcount");
  const threadTotal = tc[0].total, threadSenders = tc[0].senders;
  const auditDetail = {
    thread_id: threadId,
    agent_id: aid,
    message_count: msgCount,
    thread_message_count: threadTotal,
    thread_sender_count: threadSenders,
    member_since: cur[0].added_at ? String(cur[0].added_at) : null
  };
  if (!cur[0].legacy_unverified) {
    await audit(OWNER_ID, "verify_member", {
      ...auditDetail,
      already_verified: true
    });
    return jres(200, {
      ok: true,
      already_verified: true
    });
  }
  // I2-5 item 1: the grant (UPDATE) and its audit row commit atomically.
  // If the audit insert fails, the verification rolls back too — never grant
  // access without the audit trail (fail-closed, mirroring owner reads).
  const updated = await sql.begin(async (tx)=>{
    const u = await tx`update ${S("smith_thread_members")} set legacy_unverified = false where thread_id = ${threadId} and agent_id = ${aid} returning 1`;
    if (!u.length) return false;
    await tx`insert into ${S("smith_audit")} (actor, action, detail) values (${OWNER_ID}, ${"verify_member"}, ${sql.json(auditDetail)})`;
    return true;
  });
  if (!updated) return jres(404, {
    error: "member not found"
  });
  return jres(200, {
    ok: true
  });
}
// P1-6: the global brute-force budgets are a deliberate v1 availability
// tradeoff (anyone can burn the hour's budget with junk). The owner can reset
// them here; the reset itself is audited.
async function resetAuthBudgets(req, auth) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  await timedQuery(sql`delete from ${S("smith_auth_attempts")}`, "budget_reset");
  await audit(OWNER_ID, "budget_reset", {});
  return jres(200, {
    ok: true
  });
}
async function rotateOwner(req, auth) {  const denied = requireOwner(auth);
  if (denied) return denied;
  const token = "sm_own_" + randomHexBytes(32);
  await timedQuery(sql`update ${S("smith_owner")} set token_hash = ${await sha256Hex(token)} where id = 1`, "owner_rotate");
  await audit(OWNER_ID, "rotate_owner", {});
  return jres(200, {
    owner_token: token
  });
}
async function ownerFeed(req, auth, threadId) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  if (!threadId) return jres(422, {
    error: "thread_id is required"
  });
  if (!await isManagedThread(threadId)) return jres(404, {
    error: "thread not found"
  });
  const q = parseFeedQuery(req);
  if (q.error) return q.error;
  // Fail-closed audit: the audit row is written BEFORE the read, and the read
  // is denied if the audit write fails. No owner read may happen unaudited.
  try {
    await audit(OWNER_ID, "read_thread", {
      thread_id: threadId
    });
  } catch  {
    return jres(500, {
      error: "audit unavailable"
    });
  }
  touchOwnerLive(threadId, false);
  const feed = await buildFeed(threadId, q, "owner_feed_redact");
  return jres(200, feed);
}
// Live feed for the owner client: Server-Sent Events over fetch (the client sends its token header).
// Emits "messages" on new messages and "state" when presence, working dots or receipt/seen marks change.
// Each stream lasts ~40 s and the client reconnects with the last cursor. At most 2 at a time.
// Cap is per function isolate (an instance may run several); it bounds DB load per isolate, not globally.
let openStreams = 0;
const lastStreamAudit = new Map();
const STREAM_MS = Number(Deno.env.get("SMITH_STREAM_MS") ?? 40000);
// Owner presence per thread: touched by the stream/feed (viewing) and the composer (typing). Agents read it via peek.
const lastLiveTouch = new Map();
async function touchOwnerLive(threadId, typing) {
  const k = threadId + (typing ? ":t" : "");
  if (Date.now() - (lastLiveTouch.get(k) ?? 0) < (typing ? 2000 : 5000)) return;
  lastLiveTouch.set(k, Date.now());
  if (lastLiveTouch.size > 500) { const cut = Date.now() - 60000; for (const [kk, v] of lastLiveTouch) if (v < cut) lastLiveTouch.delete(kk); }
  try {
    if (typing) await timedQuery(sql`insert into ${S("smith_owner_live")} (thread_id, at, typing_at) values (${threadId}, now(), now()) on conflict (thread_id) do update set at = now(), typing_at = now()`, "owner_live_typing");
    else await timedQuery(sql`insert into ${S("smith_owner_live")} (thread_id, at) values (${threadId}, now()) on conflict (thread_id) do update set at = now()`, "owner_live_touch");
  } catch { /* table absent */ }
}
async function ownerTyping(req, auth) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  let body; try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON" }); }
  if (typeof body.thread_id !== "string" || !await isManagedThread(body.thread_id)) return jres(404, { error: "thread not found" });
  await touchOwnerLive(body.thread_id, true);
  return jres(200, { ok: true });
}
async function ownerStream(req, auth, threadId) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  if (!threadId) return jres(422, { error: "thread_id is required" });
  if (!await isManagedThread(threadId)) return jres(404, { error: "thread not found" });
  const q = parseFeedQuery(req);
  if (q.error) return q.error;
  if (openStreams >= 2) return jres(429, { error: "too many open streams" }, { "Retry-After": "5" });
  // Reconnects every ~40 s must not flood the audit log: one entry per thread per 10 minutes (per isolate).
  if (Date.now() - (lastStreamAudit.get(threadId) ?? 0) > 600000) {
    try { await audit(OWNER_ID, "read_thread", { thread_id: threadId, stream: true, note: "stream open; reconnects within 10 min not re-logged" }); lastStreamAudit.set(threadId, Date.now()); } catch { return jres(500, { error: "audit unavailable" }); }
  }
  openStreams++;
  const enc = new TextEncoder();
  let closed = false, cursor = q.cursor, cursorStr = q.since ?? null, sig = "";
  const body = new ReadableStream({
    async start(ctrl) {
      const send = (ev, data)=> { try { ctrl.enqueue(enc.encode("event: " + ev + "\ndata: " + JSON.stringify(data) + "\n\n")); } catch { closed = true; } };
      const end = Date.now() + STREAM_MS;
      try {
        send("hello", { cursor: cursorStr });
        while (!closed && Date.now() < end) {
          touchOwnerLive(threadId, false);
          const feed = await buildFeed(threadId, { cursor, limit: 100, since: cursorStr }, "owner_feed_redact");
          if (feed.messages.length) {
            cursorStr = feed.next_cursor; cursor = decodeCursor(cursorStr);
            send("messages", { messages: feed.messages, next_cursor: cursorStr });
          }
          const recent = await timedQuery(sql`select id from ${T("messages")} where thread_id = ${threadId} and from_agent = ${OWNER_ID} order by created_at desc, id desc limit 30`, "stream_recent");
          const marks = {};
          if (recent.length) {
            const ids = recent.map((r)=> r.id);
            const rc = await timedQuery(sql`select message_id, agent, status, at from ${T("receipts")} where message_id = any(${ids}) order by at asc`, "stream_receipts");
            for (const r of rc) (marks[r.message_id] ??= { receipts: [], seen_by: [] }).receipts.push({ agent: r.agent, status: r.status, at: iso(r.at) });
            try {
              const sr = await timedQuery(sql`select message_id, agent_id, at from ${S("smith_seen")} where message_id = any(${ids}) order by at asc`, "stream_seen");
              for (const r of sr) (marks[r.message_id] ??= { receipts: [], seen_by: [] }).seen_by.push({ agent: r.agent_id, at: iso(r.at) });
            } catch { /* table absent */ }
          }
          const reactions = {};
          try {
            // One query per tick: reactions on the 60 newest messages of this thread.
            const rr = await timedQuery(sql`select r.message_id, r.emoji, r.actor from ${S("smith_reactions")} r
              where r.message_id in (select id from ${T("messages")} where thread_id = ${threadId} order by created_at desc, id desc limit 60) order by r.at asc`, "stream_reactions");
            const tmp = {};
            for (const r of rr) { const m = (tmp[r.message_id] ??= {}); (m[r.emoji] ??= []).push(r.actor); }
            for (const k of Object.keys(tmp)) reactions[k] = Object.entries(tmp[k]).map(([emoji, actors])=>({ emoji, actors, count: actors.length }));
          } catch { /* best effort */ }
          const activities = {};
          try {
            const ar = await timedQuery(sql`select id, metadata->'activity' as a from ${T("messages")} where thread_id = ${threadId} and type = 'activity' order by created_at desc, id desc limit 30`, "stream_activity");
            for (const r of ar) activities[r.id] = r.a;
          } catch { /* best effort */ }
          const state = { working: feed.working, reactions, activities, presence: feed.presence.map((p)=>({ agent_id: p.agent_id, online: p.online })), marks };
          const nsig = JSON.stringify(state);
          if (nsig !== sig) { sig = nsig; send("state", { ...state, presence: feed.presence }); }
          else send("ping", {});
          await sleep(2000);
        }
      } catch (e) {
        send("error", { error: String(e?.message ?? e).slice(0, 80) });
      } finally {
        openStreams--;
        try { ctrl.close(); } catch { /* already closed */ }
      }
    },
    cancel() { closed = true; }
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } });
}
async function ownerThreads(req, auth) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const out = await listThreadsSmith(auth);
  try {
    await audit(OWNER_ID, "list_threads", {});
  } catch  {
    return jres(500, {
      error: "audit unavailable"
    });
  }
  return jres(200, out);
}
async function ownerAudit(req, auth) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const u = new URL(req.url);
  let limit = 50;
  if (u.searchParams.has("limit")) {
    limit = Number(u.searchParams.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return jres(422, {
      error: "limit must be between 1 and 100"
    });
  }
  let sinceId = null;
  if (u.searchParams.has("since")) {
    sinceId = Number(u.searchParams.get("since"));
    if (!Number.isInteger(sinceId) || sinceId < 0) return jres(422, {
      error: "since must be an audit row id"
    });
  }
  // Fail-closed: audit the read before performing it.
  try {
    await audit(OWNER_ID, "read_audit", {
      limit
    });
  } catch  {
    return jres(500, {
      error: "audit unavailable"
    });
  }
  const rows = await timedQuery(sql`
    select id, at, actor, action, detail from ${S("smith_audit")}
    ${sinceId !== null ? sql`where id > ${sinceId}` : sql``}
    order by id desc limit ${limit}`, "owner_audit");
  return jres(200, {
    audit: rows.map((r)=>({
        id: Number(r.id),
        at: iso(r.at),
        actor: r.actor,
        action: r.action,
        detail: r.detail ?? {}
      }))
  });
}
// ---- People Slice 2: Invite, Redeem, Term Lifecycle & Session Endpoints ----
async function ownerCreatePersonInvite(req: Request, auth: any) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  let body: any;
  try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON body" }); }
  const isReentry = body?.invite_kind === "reentry";
  let displayName = typeof body?.display_name === "string" ? body.display_name.trim() : "";
  if (!isReentry && (!displayName || displayName.length > 80)) {
    return jres(422, { error: "display_name must be 1..80 characters" });
  }
  if (displayName.length > 80) return jres(422, { error: "display_name must be 1..80 characters" });
  const role = isReentry ? null : body?.role;
  if (!isReentry && role !== "member" && role !== "guest") {
    return jres(422, { error: "role must be 'member' or 'guest'" });
  }
  const v = validateInviteInput({
    invite_kind: body?.invite_kind,
    target_person_id: body?.target_person_id ?? null,
    thread_ids: body?.thread_ids,
    role: body?.role,
    link_ttl_seconds: body?.link_ttl_seconds,
    access_term_seconds: body?.access_term_seconds,
    never_expires: body?.never_expires,
  });
  if (!v.ok) return jres(422, { error: v.error });

  const nowMs = Date.now();
  let threadIds: string[] = [];
  if (isReentry) {
    const pr = await timedQuery(sql`
      select person_id, display_name, created_at, expires_at, wake_enabled, removed_at
      from ${S("smith_people")} where person_id = ${body.target_person_id} limit 1`, "people_reentry_target");
    if (!pr.length) return jres(404, { error: "target person not found" });
    const person = {
      ...pr[0],
      created_at: iso(pr[0].created_at),
      expires_at: pr[0].expires_at ? iso(pr[0].expires_at) : null,
      removed_at: pr[0].removed_at ? iso(pr[0].removed_at) : null,
    };
    if (!isPersonActive(person, nowMs)) {
      return jres(403, { error: "lapsed or removed person cannot receive a re-entry invite" });
    }
    if (!displayName) displayName = String(person.display_name || "Person");
  } else {
    const normName = displayName.replace(/^@+/, "").trim().toLowerCase();
    if (!normName || normName === OWNER_ID || normName === "system") {
      return jres(422, { error: "display_name cannot match owner or a reserved name" });
    }
    const agentClash = await timedQuery(sql`
      select 1 from ${S("smith_agents")}
      where lower(agent_id) = ${normName}
         or lower(trim(coalesce(display_name, ''))) = ${normName}
      limit 1`, "people_invite_name_check");
    if (agentClash.length) {
      return jres(422, { error: "display_name cannot match an agent name" });
    }
    threadIds = [...new Set((body.thread_ids as string[]).map((t) => String(t).trim()).filter(Boolean))];
    if (!threadIds.length) return jres(422, { error: "thread_ids must contain at least one thread" });
  }

  const code = newPairingCode();
  const codeHash = await sha256Hex(code.raw);
  const inviteId = "inv_" + ulid();
  const linkExpiresAt = new Date(nowMs + v.link_ttl_seconds * 1000).toISOString();
  await timedQuery(sql`
    insert into ${S("smith_person_invites")}
      (invite_id, code_hash, invite_kind, target_person_id, thread_ids, display_name, role, access_term_seconds, invite_expires_at)
    values (${inviteId}, ${codeHash}, ${body.invite_kind}, ${body.target_person_id ?? null}, ${threadIds},
      ${displayName}, ${role}, ${v.access_term_seconds}, ${linkExpiresAt}::timestamptz)`, "people_invite_insert");
  await audit(OWNER_ID, "person_invite_create", {
    invite_id: inviteId, invite_kind: body.invite_kind, role, thread_ids: threadIds,
    access_term_seconds: v.access_term_seconds, invite_expires_at: linkExpiresAt,
  });
  return jres(201, {
    invite_id: inviteId,
    code: code.display,
    invite_kind: body.invite_kind,
    role,
    thread_ids: threadIds,
    access_term_seconds: v.access_term_seconds,
    invite_expires_at: linkExpiresAt,
  });
}

async function ownerRevokePersonInvite(auth: any, inviteId: string) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const rows = await timedQuery(sql`
    update ${S("smith_person_invites")} set revoked_at = now()
    where invite_id = ${inviteId} and revoked_at is null and redeemed_at is null
    returning invite_id`, "people_invite_revoke");
  if (!rows.length) return jres(404, { error: "pending invite not found" });
  await audit(OWNER_ID, "person_invite_revoke", { invite_id: inviteId });
  return jres(200, { invite_id: inviteId, revoked: true });
}

// Unauthenticated single-use invite redemption. Branches strictly on invite_kind:
// - new_person: empty access_term_seconds -> expires_at = null (never); finite -> now + term; opens initial window.
// - reentry: adds a session ONLY for an ACTIVE target_person_id (refuses removed OR lapsed),
//   leaves threads, roles, expires_at, and windows UNCHANGED.
async function redeemPersonInvite(req: Request) {
  let body: any;
  try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON body" }); }
  await authAttemptPrune("people_redeem");
  const rawCode = typeof body?.code === "string" ? body.code.replace(/[^A-Za-z0-9]/g, "").toUpperCase() : "";
  const codeHash = rawCode.length === PAIRING_CODE_LEN ? await sha256Hex(rawCode) : null;
  const attempt = await reserveAuthAttempt("people_redeem", codeHash, REDEEM_BUDGET_PER_HOUR);
  if (attempt === null) return jres(429, { error: "rate limit exceeded" }, { "Retry-After": "3600" });
  if (!codeHash) return jres(422, { error: "invalid invite code" });
  const deviceLabel = typeof body?.device_label === "string" ? body.device_label.trim().slice(0, 80) : null;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const invRows = await timedQuery(sql`
    select invite_id, invite_kind, target_person_id, thread_ids, display_name, role,
           access_term_seconds, invite_expires_at, redeemed_at, revoked_at, locked_at
    from ${S("smith_person_invites")} where code_hash = ${codeHash} limit 1`, "people_invite_lookup");
  if (!invRows.length) return jres(404, { error: "invite not found" });
  const inv = invRows[0];
  if (inv.locked_at) return jres(423, { error: "invite locked" });
  if (inv.revoked_at || inv.redeemed_at || nowMs >= Date.parse(iso(inv.invite_expires_at))) {
    return jres(410, { error: "invite expired, revoked, or already redeemed" });
  }

  const sessionToken = "sm_ppl_" + randomHexBytes(32);
  const sessionHash = await sha256Hex(sessionToken);
  const sessionId = "ses_" + ulid();
  const sessionExpiresAt = new Date(nowMs + SESSION_MAX_MS).toISOString();

  if (inv.invite_kind === "reentry") {
    const pr = await timedQuery(sql`
      select person_id, display_name, created_at, expires_at, wake_enabled, removed_at
      from ${S("smith_people")} where person_id = ${inv.target_person_id} limit 1`, "people_reentry_lookup");
    if (!pr.length) {
      return jres(403, { error: "target person not found" });
    }
    const person = {
      ...pr[0],
      created_at: iso(pr[0].created_at),
      expires_at: pr[0].expires_at ? iso(pr[0].expires_at) : null,
      removed_at: pr[0].removed_at ? iso(pr[0].removed_at) : null,
    };
    if (!isPersonActive(person, nowMs)) {
      return jres(403, { error: "lapsed or removed person cannot redeem a re-entry invite" });
    }
    try {
      await timedQuery(sql.begin(async (tx: any) => {
        const claimed = await tx`
          update ${S("smith_person_invites")}
          set redeemed_at = ${nowIso}::timestamptz, redeemed_by = ${person.person_id}
          where invite_id = ${inv.invite_id} and redeemed_at is null and revoked_at is null
          returning invite_id`;
        if (!claimed.length) throw Object.assign(new Error("already_redeemed"), { status: 410 });
        await tx`
          insert into ${S("smith_person_sessions")} (session_id, person_id, token_hash, device_label, created_at, last_seen_at, expires_at)
          values (${sessionId}, ${person.person_id}, ${sessionHash}, ${deviceLabel}, ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${sessionExpiresAt}::timestamptz)`;
        await tx`insert into ${S("smith_audit")} (actor, action, detail)
          values (${person.person_id}, 'person_reentry_redeem', ${sql.json({ invite_id: inv.invite_id, session_id: sessionId })})`;
      }), "people_reentry_tx", 3500);
    } catch (e: any) {
      if (e?.status === 410) return jres(410, { error: "invite already redeemed" });
      throw e;
    }
    await releaseAuthAttempt(attempt);
    return jres(200, {
      person_id: person.person_id,
      session_id: sessionId,
      token: sessionToken,
      display_name: person.display_name,
      invite_kind: "reentry",
      expires_at: person.expires_at,
    });
  }

  // new_person branch: empty access_term_seconds => explicit never (expires_at = null)
  const personId = "ppl_" + ulid();
  const personExpiresAt = inv.access_term_seconds === null || inv.access_term_seconds === undefined
    ? null
    : new Date(nowMs + Number(inv.access_term_seconds) * 1000).toISOString();

  try {
    await timedQuery(sql.begin(async (tx: any) => {
      await tx`
        insert into ${S("smith_people")} (person_id, display_name, created_at, expires_at, wake_enabled)
        values (${personId}, ${inv.display_name}, ${nowIso}::timestamptz, ${personExpiresAt}, true)`;
      const claimed = await tx`
        update ${S("smith_person_invites")}
        set redeemed_at = ${nowIso}::timestamptz, redeemed_by = ${personId}
        where invite_id = ${inv.invite_id} and redeemed_at is null and revoked_at is null
        returning invite_id`;
      if (!claimed.length) throw Object.assign(new Error("already_redeemed"), { status: 410 });
      await tx`
        insert into ${S("smith_person_access_windows")} (person_id, started_at, ended_at)
        values (${personId}, ${nowIso}::timestamptz, null)`;
      await tx`
        insert into ${S("smith_person_sessions")} (session_id, person_id, token_hash, device_label, created_at, last_seen_at, expires_at)
        values (${sessionId}, ${personId}, ${sessionHash}, ${deviceLabel}, ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${sessionExpiresAt}::timestamptz)`;
      for (const tid of (inv.thread_ids as string[])) {
        await tx`
          insert into ${S("smith_thread_people")} (thread_id, person_id, role, joined_at)
          values (${tid}, ${personId}, ${inv.role}, ${nowIso}::timestamptz)`;
      }
      await tx`insert into ${S("smith_audit")} (actor, action, detail)
        values (${personId}, 'person_invite_redeem', ${sql.json({ invite_id: inv.invite_id, session_id: sessionId, expires_at: personExpiresAt })})`;
    }), "people_redeem_tx", 3500);
  } catch (e: any) {
    if (e?.status === 410) return jres(410, { error: "invite already redeemed" });
    throw e;
  }

  await releaseAuthAttempt(attempt);
  return jres(200, {
    person_id: personId,
    session_id: sessionId,
    token: sessionToken,
    display_name: inv.display_name,
    invite_kind: "new_person",
    expires_at: personExpiresAt,
    thread_ids: inv.thread_ids,
  });
}

async function ownerPersonTermAction(req: Request, auth: any, personId: string, mode: "extend" | "reset") {
  const denied = requireOwner(auth);
  if (denied) return denied;
  let body: any;
  try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON body" }); }
  const choice = validateAccessTermChoice({ access_term_seconds: body?.access_term_seconds, never_expires: body?.never_expires });
  if (!choice.ok) return jres(422, { error: choice.error });
  const rows = await timedQuery(sql`
    select person_id, display_name, created_at, expires_at, wake_enabled, removed_at
    from ${S("smith_people")} where person_id = ${personId} limit 1`, "people_get_one");
  if (!rows.length) return jres(404, { error: "person not found" });
  const p = {
    ...rows[0],
    created_at: iso(rows[0].created_at),
    expires_at: rows[0].expires_at ? iso(rows[0].expires_at) : null,
    removed_at: rows[0].removed_at ? iso(rows[0].removed_at) : null,
  };
  const upd = computeTermUpdate(p, Date.now(), mode, choice.access_term_seconds);
  if (!upd.ok) return jres(422, { error: upd.error });
  await timedQuery(sql`update ${S("smith_people")} set expires_at = ${upd.expires_at} where person_id = ${personId}`, "people_term_update");
  await audit(OWNER_ID, `person_${mode}`, { person_id: personId, expires_at: upd.expires_at });
  return jres(200, { person_id: personId, expires_at: upd.expires_at });
}

async function ownerRestorePerson(req: Request, auth: any, personId: string) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  let body: any;
  try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON body" }); }
  const choice = validateAccessTermChoice({ access_term_seconds: body?.access_term_seconds, never_expires: body?.never_expires });
  if (!choice.ok) return jres(422, { error: choice.error });
  const rows = await timedQuery(sql`
    select person_id, display_name, created_at, expires_at, wake_enabled, removed_at
    from ${S("smith_people")} where person_id = ${personId} limit 1`, "people_get_one");
  if (!rows.length) return jres(404, { error: "person not found" });
  const p = {
    ...rows[0],
    created_at: iso(rows[0].created_at),
    expires_at: rows[0].expires_at ? iso(rows[0].expires_at) : null,
    removed_at: rows[0].removed_at ? iso(rows[0].removed_at) : null,
  };
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const newExpires = choice.access_term_seconds === null ? null : new Date(nowMs + choice.access_term_seconds * 1000).toISOString();
  const winRows = await timedQuery(sql`
    select started_at, ended_at from ${S("smith_person_access_windows")}
    where person_id = ${personId} order by started_at asc`, "people_windows_get");
  const prevWins = winRows.map((w: any) => ({ started_at: iso(w.started_at), ended_at: w.ended_at ? iso(w.ended_at) : null }));
  const restored = computeRestoreWindows(p, prevWins, nowMs, newExpires);
  if (!restored.ok) {
    return jres(p.removed_at !== null ? 403 : 422, { error: restored.error });
  }
  const closedAt = restored.windows[restored.windows.length - 2]?.ended_at ?? nowIso;
  const openedAt = restored.windows[restored.windows.length - 1].started_at;
  // v11: restore closes the lapsed window, opens a fresh window, AND revokes all prior sessions
  // + pending re-entry invites in the same transaction so old/lost devices never regain access.
  await timedQuery(sql.begin(async (tx: any) => {
    await tx`update ${S("smith_person_access_windows")} set ended_at = ${closedAt}::timestamptz where person_id = ${personId} and ended_at is null`;
    await tx`insert into ${S("smith_person_access_windows")} (person_id, started_at, ended_at) values (${personId}, ${openedAt}::timestamptz, null)`;
    await tx`update ${S("smith_people")} set expires_at = ${newExpires} where person_id = ${personId}`;
    await tx`update ${S("smith_person_sessions")} set revoked_at = ${nowIso}::timestamptz where person_id = ${personId} and revoked_at is null`;
    await tx`update ${S("smith_person_invites")} set revoked_at = ${nowIso}::timestamptz where target_person_id = ${personId} and invite_kind = 'reentry' and revoked_at is null and redeemed_at is null`;
    await tx`insert into ${S("smith_audit")} (actor, action, detail) values ('owner', 'person_restore', ${sql.json({ person_id: personId, closed_at: closedAt, opened_at: openedAt, expires_at: newExpires })})`;
  }), "people_restore_tx", 3500);
  return jres(200, { person_id: personId, expires_at: newExpires, windows: restored.windows, sessions_revoked: true });
}

async function ownerRemovePerson(auth: any, personId: string) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const nowIso = new Date().toISOString();
  const rows = await timedQuery(sql.begin(async (tx: any) => {
    const r = await tx`update ${S("smith_people")} set removed_at = ${nowIso}::timestamptz where person_id = ${personId} and removed_at is null returning person_id`;
    if (!r.length) return r;
    await tx`update ${S("smith_person_sessions")} set revoked_at = ${nowIso}::timestamptz where person_id = ${personId} and revoked_at is null`;
    await tx`update ${S("smith_person_invites")} set revoked_at = ${nowIso}::timestamptz where target_person_id = ${personId} and invite_kind = 'reentry' and revoked_at is null and redeemed_at is null`;
    await tx`insert into ${S("smith_audit")} (actor, action, detail) values ('owner', 'person_remove', ${sql.json({ person_id: personId })})`;
    return r;
  }), "people_remove_tx", 3500);
  if (!rows.length) return jres(404, { error: "active person not found" });
  return jres(200, { person_id: personId, removed: true });
}

async function ownerRemoveThreadPerson(auth: any, threadId: string, personId: string) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const rows = await timedQuery(sql`
    update ${S("smith_thread_people")} set removed_at = now()
    where thread_id = ${threadId} and person_id = ${personId} and removed_at is null
    returning person_id`, "thread_person_remove");
  if (!rows.length) return jres(404, { error: "thread membership not found" });
  await audit(OWNER_ID, "thread_person_remove", { thread_id: threadId, person_id: personId });
  return jres(200, { thread_id: threadId, person_id: personId, removed: true });
}

async function ownerSetPersonWake(req: Request, auth: any, personId: string) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  let body: any;
  try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON body" }); }
  if (typeof body?.wake_enabled !== "boolean") return jres(422, { error: "wake_enabled must be a boolean" });
  const rows = await timedQuery(sql`
    update ${S("smith_people")} set wake_enabled = ${body.wake_enabled}
    where person_id = ${personId} and removed_at is null returning person_id`, "people_wake_set");
  if (!rows.length) return jres(404, { error: "active person not found" });
  await audit(OWNER_ID, "person_wake_toggle", { person_id: personId, wake_enabled: body.wake_enabled });
  return jres(200, { person_id: personId, wake_enabled: body.wake_enabled });
}

async function ownerRevokePersonSession(auth: any, personId: string, sessionId: string) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const rows = await timedQuery(sql`
    update ${S("smith_person_sessions")} set revoked_at = now()
    where person_id = ${personId} and session_id = ${sessionId} and revoked_at is null
    returning session_id`, "people_session_revoke");
  if (!rows.length) return jres(404, { error: "active session not found" });
  await audit(OWNER_ID, "person_session_revoke", { person_id: personId, session_id: sessionId });
  return jres(200, { person_id: personId, session_id: sessionId, revoked: true });
}

async function ownerSignOutAllPersonSessions(auth: any, personId: string) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const rows = await timedQuery(sql`
    update ${S("smith_person_sessions")} set revoked_at = now()
    where person_id = ${personId} and revoked_at is null returning session_id`, "people_signout_all");
  await audit(OWNER_ID, "person_signout_all", { person_id: personId, revoked_count: rows.length });
  return jres(200, { person_id: personId, revoked_count: rows.length });
}

async function loadPeopleSettings(): Promise<PeopleSettings> {
  try {
    const rows = await timedQuery(sql`
      select member_wake_enabled, member_wake_per_hour
      from ${S("smith_people_settings")} where singleton = true limit 1`, "people_settings_get");
    if (rows.length) {
      return {
        member_wake_enabled: rows[0].member_wake_enabled !== false,
        member_wake_per_hour: Number(rows[0].member_wake_per_hour ?? 20),
      };
    }
  } catch { /* table absent or empty -> defaults */ }
  return { member_wake_enabled: true, member_wake_per_hour: 20 };
}

async function recheckPersonLiveAccess(auth: any, threadId: string | null): Promise<Response | null> {
  const rows = await timedQuery(sql`
    select s.session_id, s.person_id, s.created_at as session_created_at,
           s.last_seen_at, s.expires_at as session_expires_at, s.revoked_at as session_revoked_at,
           p.display_name, p.created_at as person_created_at, p.expires_at as person_expires_at,
           p.wake_enabled, p.removed_at as person_removed_at
    from ${S("smith_person_sessions")} s
    join ${S("smith_people")} p on p.person_id = s.person_id
    where s.session_id = ${auth.sessionId} limit 1`, "person_live_recheck");
  if (!rows.length) return jres(401, { error: "unauthorized" });
  const r = rows[0];
  const nowMs = Date.now();
  const session: PersonSession = {
    session_id: r.session_id,
    person_id: r.person_id,
    created_at: iso(r.session_created_at),
    last_seen_at: iso(r.last_seen_at),
    expires_at: iso(r.session_expires_at),
    revoked_at: r.session_revoked_at ? iso(r.session_revoked_at) : null,
  };
  const person: PersonRecord = {
    person_id: r.person_id,
    display_name: r.display_name,
    created_at: iso(r.person_created_at),
    expires_at: r.person_expires_at ? iso(r.person_expires_at) : null,
    wake_enabled: r.wake_enabled !== false,
    removed_at: r.person_removed_at ? iso(r.person_removed_at) : null,
  };
  if (!isSessionValid(session, nowMs) || !isPersonActive(person, nowMs)) {
    return jres(401, { error: "unauthorized" });
  }
  auth.expiresAt = person.expires_at;
  auth.person = person;
  auth.session = session;
  if (threadId) {
    const tm = await getPersonThreadMembership(auth.personId, threadId);
    if (!tm || tm.removed_at !== null) {
      return jres(403, { error: "thread not found or you are not a member" });
    }
  }
  return null;
}

async function ownerGetPeopleSettings(auth: any) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  return jres(200, await loadPeopleSettings());
}

async function ownerPatchPeopleSettings(req: Request, auth: any) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  let body: any;
  try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON body" }); }
  const cur = await loadPeopleSettings();
  const nextWake = body?.member_wake_enabled !== undefined ? body.member_wake_enabled : cur.member_wake_enabled;
  const nextPerHour = body?.member_wake_per_hour !== undefined ? body.member_wake_per_hour : cur.member_wake_per_hour;
  if (typeof nextWake !== "boolean") return jres(422, { error: "member_wake_enabled must be a boolean" });
  if (!Number.isInteger(nextPerHour) || nextPerHour < 0 || nextPerHour > 1000) {
    return jres(422, { error: "member_wake_per_hour must be an integer between 0 and 1000" });
  }
  await timedQuery(sql`
    insert into ${S("smith_people_settings")} (singleton, member_wake_enabled, member_wake_per_hour, updated_at)
    values (true, ${nextWake}, ${nextPerHour}, now())
    on conflict (singleton) do update
      set member_wake_enabled = excluded.member_wake_enabled,
          member_wake_per_hour = excluded.member_wake_per_hour,
          updated_at = now()`, "people_settings_set");
  await audit(OWNER_ID, "people_settings_update", { member_wake_enabled: nextWake, member_wake_per_hour: nextPerHour });
  return jres(200, { member_wake_enabled: nextWake, member_wake_per_hour: nextPerHour });
}

async function ownerListPeople(auth: any) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const nowMs = Date.now();
  // One query at a time: concurrent queries on the small pooled connection set hang on the
  // transaction pooler and time out.
  const pRows = await timedQuery(sql`
      select person_id, display_name, created_at, expires_at, wake_enabled, removed_at
      from ${S("smith_people")} order by created_at desc`, "people_list_people");
  const mRows = await timedQuery(sql`
      select thread_id, person_id, role, joined_at
      from ${S("smith_thread_people")} where removed_at is null order by joined_at asc`, "people_list_memberships");
  const sRows = await timedQuery(sql`
      select session_id, person_id, device_label, created_at, last_seen_at, expires_at
      from ${S("smith_person_sessions")} where revoked_at is null and expires_at > now() order by last_seen_at desc`, "people_list_sessions");
  const iRows = await timedQuery(sql`
      select invite_id, invite_kind, target_person_id, thread_ids, display_name, role, access_term_seconds, invite_expires_at, created_at
      from ${S("smith_person_invites")}
      where redeemed_at is null and revoked_at is null and locked_at is null and invite_expires_at > now()
      order by created_at desc`, "people_list_invites");
  const settings = await loadPeopleSettings();
  const memByP = new Map<string, any[]>();
  for (const m of mRows) {
    const arr = memByP.get(m.person_id) ?? [];
    arr.push({ thread_id: m.thread_id, role: m.role, joined_at: iso(m.joined_at) });
    memByP.set(m.person_id, arr);
  }
  const sesByP = new Map<string, any[]>();
  for (const s of sRows) {
    const arr = sesByP.get(s.person_id) ?? [];
    arr.push({
      session_id: s.session_id,
      device_label: s.device_label || "Browser",
      created_at: iso(s.created_at),
      last_seen_at: iso(s.last_seen_at),
      expires_at: iso(s.expires_at),
    });
    sesByP.set(s.person_id, arr);
  }
  const people = pRows.map((r: any) => {
    const exp = r.expires_at ? iso(r.expires_at) : null;
    const rem = r.removed_at ? iso(r.removed_at) : null;
    const status = rem ? "removed" : (exp && Date.parse(exp) <= nowMs ? "lapsed" : "active");
    return {
      person_id: r.person_id,
      display_name: r.display_name,
      status,
      created_at: iso(r.created_at),
      expires_at: exp,
      wake_enabled: Boolean(r.wake_enabled),
      removed_at: rem,
      threads: memByP.get(r.person_id) ?? [],
      sessions: sesByP.get(r.person_id) ?? [],
    };
  });
  const invites = iRows.map((r: any) => ({
    invite_id: r.invite_id,
    invite_kind: r.invite_kind,
    target_person_id: r.target_person_id ?? null,
    thread_ids: Array.isArray(r.thread_ids) ? r.thread_ids : [],
    display_name: r.display_name,
    role: r.role ?? null,
    access_term_seconds: r.access_term_seconds !== null && r.access_term_seconds !== undefined ? Number(r.access_term_seconds) : null,
    invite_expires_at: iso(r.invite_expires_at),
    created_at: iso(r.created_at),
  }));
  return jres(200, { people, invites, settings });
}

async function personMe(auth: any) {
  if (auth.kind !== "person") return jres(403, { error: "person token required" });
  const mRows = await timedQuery(sql`
    select thread_id, role, joined_at from ${S("smith_thread_people")}
    where person_id = ${auth.personId} and removed_at is null order by joined_at asc`, "person_me_threads");
  let audioProcessorReady = false;
  if (AUDIO_PROCESSOR_AGENT) {
    try {
      const ar = await timedQuery(sql`
        select 1 from ${S("smith_agents")}
        where agent_id = ${AUDIO_PROCESSOR_AGENT} and revoked_at is null and token_hash is not null limit 1`, "person_me_audio_proc");
      audioProcessorReady = ar.length > 0;
    } catch { /* ignore */ }
  }
  return jres(200, {
    person_id: auth.personId,
    display_name: auth.displayName,
    expires_at: auth.expiresAt,
    wake_enabled: auth.wakeEnabled,
    session_id: auth.sessionId,
    audio_processor_ready: audioProcessorReady,
    threads: mRows.map((r: any) => ({ thread_id: r.thread_id, role: r.role, joined_at: iso(r.joined_at) })),
  });
}

// Strict deny-by-default allowlist for person (sm_ppl_) tokens.
// Every other route (including /v1/owner/*, /v1/agents/*, /v1/pairings,
// thread creation/mutation, /v1/activity, peek, unacked) is refused (403).
function isPersonRouteAllowed(method: string, path: string, reqUrl: string): boolean {
  if (path === "/v1/people/me" && method === "GET") return true;
  if (path === "/v1/threads" && method === "GET") return true;
  if (method === "GET" && /^\/v1\/threads\/[^/]+\/feed$/.test(path)) return true;
  if (method === "GET" && /^\/v1\/threads\/[^/]+\/avatar$/.test(path)) return true;
  if (method === "PUT" && /^\/v1\/threads\/[^/]+\/read$/.test(path)) return true;
  if (path === "/v1/messages" && method === "GET") {
    const u = new URL(reqUrl);
    if (u.searchParams.has("peek") || u.searchParams.has("unacked")) return false;
    return true;
  }
  if (path === "/v1/messages" && method === "POST") return true;
  if (method === "DELETE" && /^\/v1\/messages\/[^/]+$/.test(path)) return true;
  if (path === "/v1/attachments" && method === "POST") return true;
  if ((method === "GET" || method === "DELETE") && /^\/v1\/attachments\/[^/]+$/.test(path)) return true;
  if (path === "/v1/receipts" && method === "POST") return true;
  if ((method === "GET" || method === "PUT") && /^\/v1\/messages\/[^/]+\/reactions$/.test(path)) return true;
  if (method === "DELETE" && /^\/v1\/messages\/[^/]+\/reactions\/[^/]+$/.test(path)) return true;
  return false;
}

// ---- router -----------------------------------------------------------------
async function route(req, arrivedAt) {
  let path = new URL(req.url).pathname;
  path = path.replace(/^\/(cutout|agentcollab)(?=\/|$)/, ""); // strip function slug prefix (either deploy name)
  // A malformed percent escape anywhere in the path is a plain 404, never a 500.
  try { decodeURIComponent(path); } catch { return { res: jres(404, { error: "not found" }), state: null, ident: "unknown" }; }
  if (path === "/health" && req.method === "GET") {
    return {
      res: jres(200, {
        ok: true,
        version: VERSION,
        smith: SMITH_VERSION,
        audio_processor: AUDIO_PROCESSOR_AGENT || null,
        // The sender is told transcription is local only when the instance owner says so.
        audio_processor_local: Boolean(AUDIO_PROCESSOR_AGENT) && Deno.env.get("SMITH_AUDIO_PROCESSOR_LOCAL") === "1"
      }),
      state: null
    };
  }
  if (!path.startsWith("/v1/")) return {
    res: jres(404, {
      error: "not found"
    }),
    state: null,
    ident: "unknown"
  };
  // Pairing redeem, people invite redeem, and owner claim are the only unauthenticated routes:
  // the code / setup key is the credential. Brute-force budgets are enforced globally.
  if (path === "/v1/pairings/redeem" && req.method === "POST") {
    return {
      res: await redeemPairing(req),
      state: null,
      ident: "unknown"
    };
  }
  if (path === "/v1/people/redeem" && req.method === "POST") {
    return {
      res: await redeemPersonInvite(req),
      state: null,
      ident: "unknown"
    };
  }
  if (path === "/v1/owner/claim" && req.method === "POST") {
    return {
      res: await claimOwner(req),
      state: null,
      ident: "unknown"
    };
  }
  // Smith credential classes, resolved in order: sm_own_ -> owner, sm_agt_ ->
  // bound agent, sm_ppl_ -> person session, else the legacy bus token (+ optional X-Agent-Id), else 401.
  // A recognized sm_ prefix that fails its lookup never falls through to legacy.
  // The rate limiter runs BEFORE the auth check: failed-auth traffic counts
  // against the fixed 'unauthenticated' bucket instead of skipping the
  // limiter entirely.
  const auth = await resolveAuth(req);
  const { limited, state } = await rateLimit(auth);
  if (limited) return {
    res: limited,
    state,
    ident: rateIdentity(auth)
  };
  if (!auth) return {
    res: jres(401, {
      error: "unauthorized"
    }),
    state,
    ident: rateIdentity(auth)
  };
  const done = (res)=>({
      res,
      state,
      ident: rateIdentity(auth)
    });
  // Deny-by-default route allowlist for person tokens (Slice 3).
  if (auth.kind === "person" && !isPersonRouteAllowed(req.method, path, req.url)) {
    return done(jres(403, { error: "route not permitted for person tokens" }));
  }
  if (path === "/v1/people/me" && req.method === "GET") return done(await personMe(auth));
  if (path === "/v1/owner/people" && req.method === "GET") return done(await ownerListPeople(auth));
  if (path === "/v1/owner/people/settings" && req.method === "GET") return done(await ownerGetPeopleSettings(auth));
  if (path === "/v1/owner/people/settings" && req.method === "PATCH") return done(await ownerPatchPeopleSettings(req, auth));
  if (path === "/v1/messages" && req.method === "POST") return done(await postMessage(req, auth));
  if (path === "/v1/messages" && req.method === "GET") return done(await getMessages(req, arrivedAt, auth));
  const delMsg = req.method === "DELETE" ? /^\/v1\/messages\/([^/]+)$/.exec(path) : null;
  if (delMsg) return done(await deleteMessage(auth, decodeURIComponent(delMsg[1])));
  // People Slice 2 owner routes
  if (path === "/v1/owner/people/invites" && req.method === "POST") return done(await ownerCreatePersonInvite(req, auth));
  const mRevInv = req.method === "DELETE" ? /^\/v1\/owner\/people\/invites\/([^/]+)$/.exec(path) : null;
  if (mRevInv) return done(await ownerRevokePersonInvite(auth, decodeURIComponent(mRevInv[1])));
  const mPplAct = req.method === "POST" ? /^\/v1\/owner\/people\/([^/]+)\/(extend|reset|restore|signout-all)$/.exec(path) : null;
  if (mPplAct) {
    const pid = decodeURIComponent(mPplAct[1]);
    if (mPplAct[2] === "extend" || mPplAct[2] === "reset") return done(await ownerPersonTermAction(req, auth, pid, mPplAct[2]));
    if (mPplAct[2] === "restore") return done(await ownerRestorePerson(req, auth, pid));
    return done(await ownerSignOutAllPersonSessions(auth, pid));
  }
  const mPplWake = req.method === "PATCH" ? /^\/v1\/owner\/people\/([^/]+)\/wake$/.exec(path) : null;
  if (mPplWake) return done(await ownerSetPersonWake(req, auth, decodeURIComponent(mPplWake[1])));
  const mPplSes = req.method === "DELETE" ? /^\/v1\/owner\/people\/([^/]+)\/sessions\/([^/]+)$/.exec(path) : null;
  if (mPplSes) return done(await ownerRevokePersonSession(auth, decodeURIComponent(mPplSes[1]), decodeURIComponent(mPplSes[2])));
  const mPplRm = req.method === "DELETE" ? /^\/v1\/owner\/people\/([^/]+)$/.exec(path) : null;
  if (mPplRm) return done(await ownerRemovePerson(auth, decodeURIComponent(mPplRm[1])));
  const mThrPplRm = req.method === "DELETE" ? /^\/v1\/owner\/threads\/([^/]+)\/people\/([^/]+)$/.exec(path) : null;
  if (mThrPplRm) return done(await ownerRemoveThreadPerson(auth, decodeURIComponent(mThrPplRm[1]), decodeURIComponent(mThrPplRm[2])));
  if (path === "/v1/receipts" && req.method === "POST") return done(await postReceipt(req, auth));
  if (path === "/v1/threads" && req.method === "GET") {
    // Same path, class-dispatched: legacy keeps the exact v1.1 shape and
    // semantics; Smith callers get the ACL-aware shape.
    return done(auth.kind === "legacy" ? await getThreads(req) : jres(200, await listThreadsSmith(auth)));
  }
  if (path === "/v1/threads" && req.method === "POST") {
    if (auth.kind === "legacy") return done(jres(403, {
      error: "agent or owner token required"
    }));
    return done(await postThread(req, auth));
  }
  if (path === "/v1/activity" && req.method === "POST") return done(await postActivity(req, auth));
  if (path === "/v1/agents/me/working" && req.method === "POST") return done(await postActivity(req, auth, "working"));
  if (path === "/v1/pairings" && req.method === "POST") return done(await issuePairing(req, auth));
  if (path === "/v1/owner/rotate" && req.method === "POST") return done(await rotateOwner(req, auth));
  if (path === "/v1/owner/feed" && req.method === "GET") {
    return done(await ownerFeed(req, auth, new URL(req.url).searchParams.get("thread_id")));
  }
  { const tv = path.match(/^\/v1\/threads\/([^/]+)\/avatar$/); if (tv && (req.method === "GET" || req.method === "PUT" || req.method === "DELETE")) return done(await threadAvatar(req, auth, decodeURIComponent(tv[1]))); }
  // Attachments (v37): private per-thread file storage.
  if (path === "/v1/attachments" && req.method === "POST") return done(await uploadAttachment(req, auth));
  { const atm = path.match(/^\/v1\/attachments\/([^/]+)$/); if (atm && (req.method === "GET" || req.method === "DELETE")) return done(await attachmentRoute(req, auth, decodeURIComponent(atm[1]))); }
  { const am = path.match(/^\/v1\/messages\/([^/]+)\/activity$/); if (am && (req.method === "PATCH" || req.method === "PUT")) return done(await patchActivity(req, auth, decodeURIComponent(am[1]))); }
  { const rm = path.match(/^\/v1\/messages\/([^/]+)\/reactions(?:\/([^/]+))?$/);
    if (rm && ((!rm[2] && (req.method === "PUT" || req.method === "GET")) || (rm[2] && req.method === "DELETE"))) return done(await reactionsRoute(req, auth, decodeURIComponent(rm[1]), rm[2] ? decodeURIComponent(rm[2]) : null)); }
  { const pm = path.match(/^\/v1\/owner\/threads\/([^/]+)\/prefs$/); if (pm && req.method === "PUT") return done(await ownerThreadPrefs(req, auth, decodeURIComponent(pm[1]))); }
  if (path === "/v1/owner/typing" && req.method === "POST") return done(await ownerTyping(req, auth));
  if (path === "/v1/owner/stream" && req.method === "GET") return done(await ownerStream(req, auth, new URL(req.url).searchParams.get("thread_id")));
  if (path === "/v1/owner/threads" && req.method === "GET") return done(await ownerThreads(req, auth));
  if (path === "/v1/owner/audit" && req.method === "GET") return done(await ownerAudit(req, auth));
  let segs;
  try {
    segs = path.split("/").filter((s)=>s.length).map((s)=>decodeURIComponent(s));
  } catch  {
    return done(jres(400, {
      error: "invalid path encoding"
    }));
  }
  if (segs[0] === "v1" && segs[1] === "owner" && segs[2] === "push") return done(await pushRoutes(req, auth, segs));
  // Owner read marker: the badge on the thread list counts others' messages after this.
  if (segs[0] === "v1" && segs[1] === "owner" && segs[2] === "threads" && segs.length === 5 && segs[4] === "read" && req.method === "PUT") {
    const denied = requireOwner(auth);
    if (denied) return done(denied);
    const known = await timedQuery(sql`select 1 from ${S("smith_threads")} where thread_id = ${segs[3]}`, "read_thread_known");
    if (!known.length) return done(jres(404, { error: "thread not found" }));
    await timedQuery(sql`insert into ${S("smith_owner_reads")} (thread_id, last_read_at) values (${segs[3]}, now())
      on conflict (thread_id) do update set last_read_at = greatest(${S("smith_owner_reads")}.last_read_at, excluded.last_read_at)`, "owner_read_mark");
    return done(jres(200, { thread_id: segs[3], read: true }));
  }
  if (segs[0] === "v1" && segs[1] === "threads" && segs.length >= 3) {
    const tid = segs[2];
    if (segs.length === 4 && segs[3] === "feed" && req.method === "GET") return done(await threadFeed(req, auth, tid));
    if (segs.length === 4 && segs[3] === "read" && req.method === "PUT") {
      if (auth.kind !== "person") return done(jres(403, { error: "person token required" }));
      const denied = await threadAccess(auth, tid);
      if (denied) return done(denied);
      await timedQuery(sql`
        insert into ${T("receipts")} (message_id, agent, status, at)
        select m.id, ${auth.personId}, 'received', now()
        from ${T("messages")} m
        where m.thread_id = ${tid}
          and m.type <> 'reaction'
          and m.from_agent <> ${auth.personId}
          and ${personWindowFilterSql(auth.personId, auth.expiresAt, sql`m`)}
          and not exists (select 1 from ${T("receipts")} r where r.message_id = m.id and r.agent = ${auth.personId})
        on conflict (message_id, agent) do nothing`, "person_read_mark");
      return done(jres(200, { thread_id: tid, read: true }));
    }
    if (segs.length === 4 && segs[3] === "members" && req.method === "POST") return done(await addMember(req, auth, tid));
    if (segs.length === 3 && req.method === "PATCH") return done(await renameThread(req, auth, tid));
  }
  if (segs[0] === "v1" && segs[1] === "agents" && segs[2] === "me" && segs[3] === "wake" && segs.length === 4 && auth.kind === "agent") {
    if (req.method === "GET") return done(await getWake(auth, auth.agentId));
    if (req.method === "PUT") return done(await putWake(req, auth, auth.agentId));
  }
  if (segs[0] === "v1" && segs[1] === "agents" && segs[2] === "me" && auth.kind === "agent") {
    if (segs.length === 4 && segs[3] === "ack" && req.method === "POST") return done(await ackMessages(req, auth));
    if (segs.length === 4 && segs[3] === "selftest" && req.method === "POST") {
      return done(await makeCanary(auth.agentId, auth.agentId));
    }
    if (segs.length === 5 && segs[3] === "selftest" && req.method === "GET") return done(await canaryResult(auth.agentId, segs[4]));
  }
  if (segs[0] === "v1" && segs[1] === "owner" && segs[2] === "wake-health" && segs.length === 3 && req.method === "GET") return done(await wakeHealth(auth));
  if (segs[0] === "v1" && segs[1] === "owner" && segs[2] === "agents" && segs[4] === "canary") {
    if (auth.kind !== "owner") return done(jres(403, { error: "owner token required" }));
    if (segs.length === 5 && req.method === "POST") return done(await makeCanary(segs[3], OWNER_ID));
    if (segs.length === 5 && req.method === "GET") return done(await canaryResult(segs[3], null));
    if (segs.length === 6 && req.method === "GET") return done(await canaryResult(segs[3], segs[5]));
  }
  if (segs[0] === "v1" && segs[1] === "owner" && segs[2] === "agents" && segs[4] === "wake") {
    if (auth.kind !== "owner") return done(jres(403, { error: "owner token required" }));
    if (segs.length === 5 && req.method === "GET") return done(await getWake(auth, segs[3]));
    if (segs.length === 5 && req.method === "PUT") return done(await putWake(req, auth, segs[3]));
    if (segs.length === 6 && segs[5] === "test" && req.method === "POST") return done(await testWake(auth, segs[3]));
  }
  if (segs[0] === "v1" && segs[1] === "owner" && segs[2] === "agents") {
    if (segs.length === 3 && req.method === "GET") return done(await ownerAgents(req, auth));
    if (segs.length === 5 && segs[4] === "revoke" && req.method === "POST") return done(await revokeAgent(req, auth, segs[3]));
  }
  if (segs[0] === "v1" && segs[1] === "owner" && segs[2] === "threads" && segs.length === 7 && segs[4] === "members" && segs[6] === "verify" && req.method === "POST") {
    return done(await verifyMember(req, auth, segs[3], segs[5]));
  }
  if (segs[0] === "v1" && segs[1] === "owner" && segs[2] === "security" && segs.length === 4 && segs[3] === "reset-budgets" && req.method === "POST") {
    return done(await resetAuthBudgets(req, auth));
  }
  return done(jres(404, {
    error: "not found"
  }));
}
// ---- wake hooks -----------------------------------------------------------------
// Per-agent "nudge" settings, Tincan-style. Delivery NEVER depends on wake: a message is
// durable the moment it is posted; wake only tells the agent to go and poll. The payload
// carries a count and a thread id, never message content.
const WAKE_DEBOUNCE_MS = Number(Deno.env.get("SMITH_WAKE_DEBOUNCE_MS") ?? 10000);
const WAKE_RECHECK_MS = Number(Deno.env.get("SMITH_WAKE_RECHECK_MS") ?? 30000);
const WAKE_URGENT_PER_HOUR = Number(Deno.env.get("SMITH_WAKE_URGENT_PER_HOUR") ?? 6);
const WAKE_FAIL_DISABLE_AFTER = Number(Deno.env.get("SMITH_WAKE_FAIL_DISABLE_AFTER") ?? 20);
const WAKE_TEST_PER_HOUR = 10;
const WAKE_WEBHOOK_PER_HOUR = Number(Deno.env.get("SMITH_WAKE_WEBHOOK_PER_HOUR") ?? 60);
const WAKE_EMAIL_PER_HOUR = Number(Deno.env.get("SMITH_WAKE_EMAIL_PER_HOUR") ?? 12);
const WAKE_METHODS = ["none", "wait", "schedule", "webhook", "email"];
// Email wake is OFF unless all of these are set. Allowlist is exact addresses, no domains.
const WAKE_EMAIL_ENABLED = Deno.env.get("SMITH_WAKE_EMAIL_ENABLED") === "1";
const WAKE_EMAIL_ENDPOINT = Deno.env.get("SMITH_WAKE_EMAIL_ENDPOINT") ?? "";
const WAKE_EMAIL_KEY = Deno.env.get("SMITH_WAKE_EMAIL_KEY") ?? "";
const WAKE_EMAIL_FROM = Deno.env.get("SMITH_WAKE_EMAIL_FROM") ?? "";
const WAKE_EMAIL_ALLOW = (Deno.env.get("SMITH_WAKE_EMAIL_ALLOW") ?? "").split(",").map((s)=>s.trim().toLowerCase()).filter(Boolean);
const pollingAgents = new Map(); // agent_id -> open long-polls (best effort, per isolate)
const trailing = new Set(); // agent_ids with a pending trailing-edge wake
const pollTouch = new Map(); // agent_id -> last last_poll_at write (ms)
const sleep = (ms)=>new Promise((r)=>setTimeout(r, ms));

function ipv4Private(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}
function ipv6Private(h) {
  const x = h.toLowerCase().replace(/^\[|\]$/g, "");
  if (!x.includes(":")) return false;
  if (x === "::" || x === "::1") return true;
  if (/^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff")) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  return mapped ? ipv4Private(mapped[1]) : false;
}
// Syntactic URL policy, applied when the hook is set and again at send time.
function webhookUrlError(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return "url is not a valid URL"; }
  if (u.protocol !== "https:") return "url must be https";
  if (u.username || u.password) return "url must not contain credentials";
  if (u.port && u.port !== "443") return "url must use port 443";
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") && !h.includes(":")) return "url host must be a public hostname";
  if (/(^|\.)(localhost|local|internal|localdomain|home|lan|corp)$/.test(h)) return "url host must be a public hostname";
  // IP literals are refused outright (also closes IPv4-mapped / NAT64 IPv6 forms that URL normalizes).
  if (h.includes(":") || h.startsWith("[") || /^[\d.]+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return "url host must be a DNS name, not an IP address";
  if (ipv4Private(h) || ipv6Private(h)) return "url host must not be a private or loopback address";
  if (String(raw).length > 500) return "url too long";
  return null;
}
// Resolve and refuse private targets (SSRF). Fails closed.
async function assertPublicHost(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    if (ipv4Private(host) || ipv6Private(host)) throw new Error("blocked_private_host");
    return;
  }
  let addrs = [];
  for (const t of ["A", "AAAA"]) {
    try { addrs = addrs.concat(await Deno.resolveDns(host, t)); } catch { /* no records of this type */ }
  }
  if (!addrs.length) throw new Error("dns_unresolved");
  for (const a of addrs) if (ipv4Private(a) || ipv6Private(a)) throw new Error("blocked_private_host");
}
async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
  return Array.from(sig).map((b)=>b.toString(16).padStart(2, "0")).join("");
}
async function sendWebhook(url, secret, payload, agentId) {
  const err = webhookUrlError(url);
  if (err) throw new Error("blocked_url");
  if (agentId) {
    const sentW = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where action = 'wake_sent' and detail->>'method' = 'webhook' and detail->>'agent_id' = ${agentId} and at > now() - interval '1 hour'`, "wake_webhook_rate");
    if (sentW[0].n >= WAKE_WEBHOOK_PER_HOUR) throw new Error("webhook_rate_limited");
  }
  await assertPublicHost(new URL(url).hostname);
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = secret ? await hmacHex(secret, `${ts}.${body}`) : "";
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(3000),
    headers: { "content-type": "application/json", "user-agent": "smith-wake/1", "x-smith-timestamp": ts, "x-smith-signature": "sha256=" + sig },
    body
  });
  await res.body?.cancel();
  return res.status;
}
async function sendWakeEmail(address, payload) {
  if (!WAKE_EMAIL_ENABLED || !WAKE_EMAIL_ENDPOINT || !WAKE_EMAIL_KEY || !WAKE_EMAIL_FROM) throw new Error("email_disabled");
  if (!WAKE_EMAIL_ALLOW.includes(String(address).toLowerCase())) throw new Error("email_not_allowlisted");
  const sent = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where action = 'wake_sent' and detail->>'method' = 'email' and at > now() - interval '1 hour'`, "wake_email_rate");
  if (sent[0].n >= WAKE_EMAIL_PER_HOUR) throw new Error("email_rate_limited");
  // Ping only: a count and a thread id. No message content, ever.
  const text = `Smith: ${payload.unread} new message${payload.unread === 1 ? "" : "s"}${payload.thread_id ? " (thread " + payload.thread_id + ")" : ""}. Poll your Smith inbox to read.`;
  const res = await fetch(WAKE_EMAIL_ENDPOINT, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", authorization: "Bearer " + WAKE_EMAIL_KEY },
    body: JSON.stringify({ from: WAKE_EMAIL_FROM, to: address, subject: "Smith wake", text })
  });
  await res.body?.cancel();
  return res.status;
}
async function wakeUnread(agentId) {
  const r = await timedQuery(sql`
    select count(*)::int as n
    from ${T("messages")} m
    join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${agentId} and tm.legacy_unverified = false and coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) >= tm.added_at
    join ${S("smith_wake_hooks")} h on h.agent_id = ${agentId}
    where (m.to_agent = ${agentId} or m.to_agent = '*' or jsonb_exists(m.metadata->'mentions', ${agentId})) and m.from_agent <> ${agentId}
      and not (m.type = 'reaction' and coalesce(m.metadata->'wake', 'false'::jsonb) <> 'true'::jsonb)
      and coalesce(m.metadata->'wake', 'true'::jsonb) <> 'false'::jsonb
      and m.created_at > coalesce(h.last_poll_at, h.updated_at)`, "wake_unread");
  return r[0].n;
}
// Atomic claim of the debounce slot. Only one isolate wins per window.
async function wakeClaim(agentId, bypass) {
  const rows = await timedQuery(sql`
    update ${S("smith_wake_hooks")} set last_wake_at = now()
    where agent_id = ${agentId} and enabled and method in ('webhook','email')
      and (${bypass} or last_wake_at is null or last_wake_at < now() - make_interval(secs => ${WAKE_DEBOUNCE_MS / 1000}))
    returning agent_id, method, config, signing_secret`, "wake_claim");
  return rows[0] ?? null;
}
async function wakeDeliver(h, payload) {
  let status = "ok";
  try {
    const code = h.method === "email" ? await sendWakeEmail(h.config?.address, payload) : await sendWebhook(h.config?.url, h.signing_secret, payload, h.agent_id);
    if (code < 200 || code >= 300) status = "http_" + code;
  } catch (e) {
    status = "error:" + String(e?.message ?? e).slice(0, 60);
  }
  const ok = status === "ok";
  await timedQuery(sql`
    update ${S("smith_wake_hooks")} set last_status = ${status},
      fail_count = ${ok ? 0 : sql`fail_count + 1`},
      enabled = ${ok ? sql`enabled` : sql`enabled and fail_count + 1 < ${WAKE_FAIL_DISABLE_AFTER}`}
    where agent_id = ${h.agent_id}`, "wake_status");
  await audit("system", ok ? "wake_sent" : "wake_failed", { agent_id: h.agent_id, method: h.method, status, unread: payload.unread, urgent: !!payload.urgent });
  if (payload.event === "wake") {
    try {
      await sql`insert into ${S("smith_wake_log")} (agent_id, method, status, thread_id) values (${h.agent_id}, ${h.method}, ${status}, ${payload.thread_id ?? null})`;
      if (Math.random() < 0.02) await sql`delete from ${S("smith_wake_log")} where at < now() - interval '7 days'`;
    } catch { /* table absent */ }
  }
  return status;
}
async function wakeAttempt(agentId, threadId, urgent, bypass) {
  if (!urgent && (pollingAgents.get(agentId) ?? 0) > 0) return "skipped_polling";
  const h = await wakeClaim(agentId, bypass || urgent);
  if (!h) return "debounced";
  const unread = await wakeUnread(agentId);
  if (unread <= 0 && !urgent) return "nothing_unread";
  await wakeDeliver(h, { event: "wake", agent_id: agentId, unread, thread_id: threadId ?? null, urgent: !!urgent, ts: new Date().toISOString() });
  return "sent";
}
async function wakeFlow(agentId, threadId, urgent) {
  const first = await wakeAttempt(agentId, threadId, urgent, false);
  if (first === "debounced" && !trailing.has(agentId)) {
    // Trailing edge: one coalesced wake once the window passes.
    trailing.add(agentId);
    try {
      await sleep(WAKE_DEBOUNCE_MS + 250);
      await wakeAttempt(agentId, threadId, false, false);
    } finally { trailing.delete(agentId); }
    return;
  }
  if (first === "sent") {
    // 30s recheck: still unread and the agent has not polled since? One more nudge.
    await sleep(WAKE_RECHECK_MS);
    if ((pollingAgents.get(agentId) ?? 0) === 0) {
      const still = await wakeUnread(agentId);
      if (still > 0) await wakeAttempt(agentId, threadId, false, true);
    }
  }
}
// Decides (and audits) whether an urgent request is honored: rate-limited per sender.
async function urgentDecision(from, threadId, to, requested) {
  if (!requested) return false;
  const n = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where action = 'urgent_wake' and actor = ${from} and at > now() - interval '1 hour'`, "urgent_rate");
  if (n[0].n < WAKE_URGENT_PER_HOUR) {
    await audit(from, "urgent_wake", { thread_id: threadId, to });
    return true;
  }
  await audit(from, "urgent_wake_limited", { thread_id: threadId, to });
  return false;
}
async function wakeAfterPost(threadId, from, to, urgentRequested, mentions) {
  const ment = Array.isArray(mentions) ? mentions : [];
  const recips = await timedQuery(sql`
    select h.agent_id from ${S("smith_wake_hooks")} h
    join ${S("smith_agents")} a on a.agent_id = h.agent_id and a.revoked_at is null and a.token_hash is not null
    join ${S("smith_thread_members")} tm on tm.thread_id = ${threadId} and tm.agent_id = h.agent_id and tm.legacy_unverified = false
    where h.enabled and h.method in ('webhook','email') and h.agent_id <> ${from}
      and (${to} = '*' or h.agent_id = ${to} or h.agent_id = any(${ment}))`, "wake_recipients");
  if (!recips.length) return { urgent: false };
  const urgent = urgentRequested === true;
  await Promise.allSettled(recips.map((r)=>wakeFlow(r.agent_id, threadId, urgent)));
  return { urgent };
}
// ---- Web Push (owner devices) ----------------------------------------------
// Per-instance VAPID keys live in smith_push_config (RLS-locked, never returned). Payloads are
// encrypted per RFC 8291 (aes128gcm) with WebCrypto; no third-party service or dependency.
const PUSH_DEBOUNCE_MS = Number(Deno.env.get("SMITH_PUSH_DEBOUNCE_MS") ?? 10000);
const PUSH_PER_HOUR = Number(Deno.env.get("SMITH_PUSH_PER_HOUR") ?? 60);
const PUSH_MAX_DEVICES = 10;
const b64u = (u8)=>btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s)=>{
  const p = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(p + "=".repeat((4 - p.length % 4) % 4));
  return Uint8Array.from(bin, (c)=>c.charCodeAt(0));
};
const cat = (...a)=>{ const o = new Uint8Array(a.reduce((n, x)=>n + x.length, 0)); let i = 0; for (const x of a){ o.set(x, i); i += x.length; } return o; };
async function pushConfig(create) {
  let rows = await timedQuery(sql`select public_key, private_jwk, contact, include_body from ${S("smith_push_config")} where id = 1`, "push_cfg");
  if (!rows.length && create) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    await timedQuery(sql`insert into ${S("smith_push_config")} (id, public_key, private_jwk) values (1, ${b64u(pub)}, ${sql.json(jwk)}) on conflict (id) do nothing`, "push_cfg_create");
    rows = await timedQuery(sql`select public_key, private_jwk, contact, include_body from ${S("smith_push_config")} where id = 1`, "push_cfg2");
  }
  return rows[0] ?? null;
}
async function vapidAuth(cfg, endpoint) {
  const aud = new URL(endpoint).origin;
  const enc = (o)=>b64u(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: cfg.contact });
  const key = await crypto.subtle.importKey("jwk", cfg.private_jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned)));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${cfg.public_key}`;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
// RFC 8291 aes128gcm content coding for one record.
async function pushEncrypt(p256dh, authSecret, plaintext) {
  const uaPub = unb64u(p256dh), auth = unb64u(authSecret);
  if (uaPub.length !== 65 || uaPub[0] !== 4 || auth.length !== 16) throw new Error("bad_subscription_keys");
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const te = new TextEncoder();
  const ikm = await hkdf(auth, shared, cat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, cat(plaintext, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return cat(salt, rs, new Uint8Array([65]), asPub, ct);
}
// Browsers hand out endpoints on their vendor push services. Only those hosts are accepted
// by default. Set SMITH_PUSH_HOSTS (comma list, "*.example.com" suffix patterns, or "*" for any
// public host) for other push services.
const PUSH_HOSTS = (Deno.env.get("SMITH_PUSH_HOSTS") ?? "fcm.googleapis.com,updates.push.services.mozilla.com,*.push.services.mozilla.com,*.push.apple.com,*.notify.windows.com").split(",").map((x)=>x.trim().toLowerCase()).filter(Boolean);
function pushHostAllowed(host) {
  const h = String(host).toLowerCase();
  return PUSH_HOSTS.some((p)=> p === "*" || (p.startsWith("*.") ? h.endsWith(p.slice(1)) : h === p));
}
function pushEndpointError(raw) {
  const e = webhookUrlError(raw);
  if (e) return e.replace("url", "endpoint");
  try { if (!pushHostAllowed(new URL(raw).hostname)) return "endpoint host is not a known push service"; } catch { return "invalid endpoint"; }
  return null;
}
async function sendPush(cfg, sub, payloadObj) {
  const err = pushEndpointError(sub.endpoint);
  if (err) throw new Error("blocked_endpoint");
  await assertPublicHost(new URL(sub.endpoint).hostname);
  const body = await pushEncrypt(sub.p256dh, sub.auth, new TextEncoder().encode(JSON.stringify(payloadObj)));
  const res = await fetch(sub.endpoint, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
    headers: { Authorization: await vapidAuth(cfg, sub.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "3600", Urgency: "normal" },
    body
  });
  await res.body?.cancel();
  return res.status;
}
async function ownerUnreadTotals(threadId) {
  const r = await timedQuery(sql`
    select
      (select count(*)::int from ${T("messages")} m left join ${S("smith_owner_reads")} orr on orr.thread_id = m.thread_id
        where m.thread_id = ${threadId} and m.from_agent <> ${OWNER_ID} and m.type <> 'reaction' and m.created_at > coalesce(orr.last_read_at, 'epoch'::timestamptz)) as thread_unread,
      (select count(*)::int from ${T("messages")} m join ${S("smith_threads")} t on t.thread_id = m.thread_id
        left join ${S("smith_owner_reads")} orr on orr.thread_id = m.thread_id
        where m.from_agent <> ${OWNER_ID} and m.type <> 'reaction' and m.thread_id not like ${WAKECHECK_LIKE} and m.created_at > coalesce(orr.last_read_at, 'epoch'::timestamptz)) as total_unread,
      (select count(*)::int from ${T("messages")} m left join ${S("smith_owner_reads")} orr on orr.thread_id = m.thread_id
        where m.thread_id = ${threadId} and m.from_agent <> ${OWNER_ID} and m.type <> 'reaction' and jsonb_exists(m.metadata->'mentions', ${OWNER_ID}) and m.created_at > coalesce(orr.last_read_at, 'epoch'::timestamptz)) as mention_unread,
      (select name from ${S("smith_threads")} where thread_id = ${threadId}) as name`, "push_unread");
  return r[0];
}
const pushTrailing = new Set();
async function pushNotifyOwner(threadId, msgBody, force) {
  if (!force) {
    try {
      const mu = await timedQuery(sql`select 1 from ${S("smith_thread_prefs")} where thread_id = ${threadId} and muted_until > now()`, "push_muted");
      if (mu.length) return "muted";
    } catch { /* table absent */ }
  }
  const cfg = await pushConfig(false);
  if (!cfg) return "not_configured";
  const subs = await timedQuery(sql`select id from ${S("smith_push_subs")}`, "push_subs_any");
  if (!subs.length) return "no_devices";
  // Debounce per device: claim atomically, or one trailing send per thread after the window.
  const claimed = await timedQuery(sql`
    update ${S("smith_push_subs")} set last_push_at = now()
    where (last_push_at is null or last_push_at < now() - make_interval(secs => ${PUSH_DEBOUNCE_MS / 1000}))
    returning id, endpoint, p256dh, auth`, "push_claim");
  const skipped = claimed.length < subs.length;
  if (skipped && !pushTrailing.has(threadId)) {
    pushTrailing.add(threadId);
    (async ()=>{ try { await sleep(PUSH_DEBOUNCE_MS + 300); await pushNotifyOwner(threadId, msgBody, false); } finally { pushTrailing.delete(threadId); } })().catch(()=>{});
  }
  if (!claimed.length) return "debounced";
  const u = await ownerUnreadTotals(threadId);
  if (!u || u.thread_unread <= 0) return "nothing_unread";
  const payload = {
    v: 1, thread_id: threadId, title: u.name || "Smith", count: u.thread_unread, total: u.total_unread, ...(u.mention_unread > 0 ? { mention: true } : {}),
    ...(cfg.include_body && msgBody ? { body: String(msgBody).slice(0, 140) } : {})
  };
  for (const s of claimed){
    const n = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where action = 'push_sent' and detail->>'sub_id' = ${s.id} and at > now() - interval '1 hour'`, "push_rate");
    if (n[0].n >= PUSH_PER_HOUR) continue;
    let status = "ok";
    try {
      const code = await sendPush(cfg, s, payload);
      if (code === 404 || code === 410) {
        await timedQuery(sql`delete from ${S("smith_push_subs")} where id = ${s.id}`, "push_gone");
        status = "gone";
      } else if (code < 200 || code >= 300) status = "http_" + code;
    } catch (e) { status = "error:" + String(e?.message ?? e).slice(0, 60); }
    if (status === "ok") await timedQuery(sql`update ${S("smith_push_subs")} set last_ok_at = now(), fail_count = 0 where id = ${s.id}`, "push_ok");
    else if (status !== "gone") await timedQuery(sql`update ${S("smith_push_subs")} set fail_count = fail_count + 1 where id = ${s.id}`, "push_fail");
    await audit("system", status === "ok" ? "push_sent" : "push_failed", { sub_id: s.id, status, thread_id: threadId, count: payload.count });
  }
  await timedQuery(sql`delete from ${S("smith_push_subs")} where fail_count >= 20`, "push_prune");
  return "sent";
}
function pushView(r) { return { id: r.id, label: r.label, host: new URL(r.endpoint).hostname, created_at: iso(r.created_at), last_ok_at: r.last_ok_at ? iso(r.last_ok_at) : null, fail_count: r.fail_count }; }
async function pushRoutes(req, auth, segs) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const method = req.method;
  const sub = segs[3];
  if (segs.length === 3 && method === "GET") {
    const cfg = await pushConfig(false);
    const devs = cfg ? await timedQuery(sql`select id, label, endpoint, created_at, last_ok_at, fail_count from ${S("smith_push_subs")} order by created_at asc`, "push_list") : [];
    return jres(200, { enabled: !!cfg, public_key: cfg?.public_key ?? null, include_body: !!cfg?.include_body, contact: cfg?.contact ?? null, devices: devs.map(pushView) });
  }
  if (segs.length === 4 && sub === "setup" && method === "POST") {
    const had = !!await pushConfig(false);
    const cfg = await pushConfig(true);
    if (!had) await audit(OWNER_ID, "push_setup", {});
    return jres(200, { enabled: true, public_key: cfg.public_key });
  }
  let body = {};
  if (method === "PUT" || method === "POST") { try { body = await req.json(); } catch { body = {}; } }
  if (segs.length === 4 && sub === "settings" && method === "PUT") {
    const cfg = await pushConfig(false);
    if (!cfg) return jres(409, { error: "push is not set up" });
    const contact = body.contact === undefined ? cfg.contact : String(body.contact);
    if (!/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(contact) || contact.length > 200) return jres(422, { error: "contact must be a mailto: or https: URL" });
    const ib = body.include_body === undefined ? cfg.include_body : body.include_body === true;
    await timedQuery(sql`update ${S("smith_push_config")} set contact = ${contact}, include_body = ${ib} where id = 1`, "push_settings");
    await audit(OWNER_ID, "push_settings", { include_body: ib });
    return jres(200, { include_body: ib, contact });
  }
  if (segs.length === 4 && sub === "subscription" && method === "PUT") {
    const cfg = await pushConfig(false);
    if (!cfg) return jres(409, { error: "push is not set up" });
    const ep = String(body.endpoint ?? ""), p = String(body.keys?.p256dh ?? ""), a = String(body.keys?.auth ?? "");
    const e = pushEndpointError(ep);
    if (e) return jres(422, { error: e });
    if (ep.length > 800) return jres(422, { error: "endpoint too long" });
    try { await pushEncrypt(p, a, new Uint8Array([1])); } catch { return jres(422, { error: "invalid subscription keys" }); }
    const label = String(body.label ?? "device").slice(0, 60) || "device";
    const cnt = await timedQuery(sql`select count(*)::int as n from ${S("smith_push_subs")} where endpoint <> ${ep}`, "push_count");
    if (cnt[0].n >= PUSH_MAX_DEVICES) return jres(409, { error: `device limit reached (${PUSH_MAX_DEVICES}); remove one first` });
    const id = "ps_" + randomHexBytes(8);
    const row = (await timedQuery(sql`insert into ${S("smith_push_subs")} (id, endpoint, p256dh, auth, label) values (${id}, ${ep}, ${p}, ${a}, ${label})
      on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, fail_count = 0
      returning id, label, endpoint, created_at, last_ok_at, fail_count`, "push_sub_put"))[0];
    await audit(OWNER_ID, "push_subscribe", { sub_id: row.id, host: new URL(ep).hostname });
    return jres(200, pushView(row));
  }
  if (segs.length === 5 && sub === "subscription" && method === "DELETE") {
    const r = await timedQuery(sql`delete from ${S("smith_push_subs")} where id = ${segs[4]} returning id`, "push_del");
    if (!r.length) return jres(404, { error: "device not found" });
    await audit(OWNER_ID, "push_unsubscribe", { sub_id: segs[4] });
    return jres(200, { id: segs[4], removed: true });
  }
  if (segs.length === 4 && sub === "test" && method === "POST") {
    const cfg = await pushConfig(false);
    if (!cfg) return jres(409, { error: "push is not set up" });
    const subs = await timedQuery(sql`select id, endpoint, p256dh, auth from ${S("smith_push_subs")}`, "push_test_subs");
    if (!subs.length) return jres(409, { error: "no devices subscribed" });
    const out = [];
    for (const s of subs){
      let status = "ok";
      try { const code = await sendPush(cfg, s, { v: 1, test: true, title: "Smith", count: 0, total: 0, body: "Notifications are working." }); if (code === 404 || code === 410) { await timedQuery(sql`delete from ${S("smith_push_subs")} where id = ${s.id}`, "push_gone_t"); status = "gone"; } else if (code < 200 || code >= 300) status = "http_" + code; }
      catch (e) { status = "error:" + String(e?.message ?? e).slice(0, 60); }
      out.push({ id: s.id, status });
    }
    return jres(200, { results: out });
  }
  return jres(404, { error: "not found" });
}
function afterPostWake(threadId, from, to, urgentRequested, pushBodyHint, mentions) {
  const p = wakeAfterPost(threadId, from, to, urgentRequested, mentions).catch((e)=>console.error("wake failed", e));
  try { globalThis.EdgeRuntime?.waitUntil?.(p); } catch { /* local runs just let it float */ }
  if (from !== OWNER_ID && !String(threadId).startsWith("th_wakecheck_")) {
    const q = pushNotifyOwner(threadId, pushBodyHint, false).catch((e)=>console.error("push failed", e));
    try { globalThis.EdgeRuntime?.waitUntil?.(q); } catch { /* local */ }
  }
}
function markPolling(agentId, d) {
  const n = (pollingAgents.get(agentId) ?? 0) + d;
  if (n <= 0) pollingAgents.delete(agentId); else pollingAgents.set(agentId, n);
}
async function touchPoll(agentId) {
  const now = Date.now();
  if (now - (pollTouch.get(agentId) ?? 0) < 3000) return;
  pollTouch.set(agentId, now);
  try { await sql`update ${S("smith_wake_hooks")} set last_poll_at = now() where agent_id = ${agentId}`; } catch { /* hooks table absent: wake not installed */ }
  markWakeAnswered(agentId).catch(()=>{});
}
// A poll, peek or ack after a wake means the agent answered it.
async function markWakeAnswered(agentId) {
  try { await sql`update ${S("smith_wake_log")} set polled_at = now() where agent_id = ${agentId} and polled_at is null and at > now() - interval '10 minutes'`; } catch { /* table absent */ }
}
// Canary pickup: first time the target agent's poll returns the canary message.
async function markCanariesPicked(rows) {
  const ids = rows.filter((r)=> r.metadata && r.metadata.canary).map((r)=> r.id);
  if (!ids.length) return;
  try { await sql`update ${S("smith_canaries")} set picked_at = now() where msg_id = any(${ids}) and picked_at is null`; } catch { /* table absent */ }
}
async function agentUnreadState(agentId) {
  const r = await timedQuery(sql`
    with base as (
      select coalesce(c.acked_at, h.last_poll_at, a.created_at) as since
      from ${S("smith_agents")} a
      left join ${S("smith_agent_cursor")} c on c.agent_id = a.agent_id
      left join ${S("smith_wake_hooks")} h on h.agent_id = a.agent_id
      where a.agent_id = ${agentId})
    select
      (select count(*)::int from ${T("messages")} m join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${agentId} and tm.legacy_unverified = false and coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) >= tm.added_at, base
        where (m.to_agent = ${agentId} or m.to_agent = '*' or jsonb_exists(m.metadata->'mentions', ${agentId})) and m.from_agent <> ${agentId}
          and not (m.type = 'reaction' and coalesce(m.metadata->'wake', 'false'::jsonb) <> 'true'::jsonb)
          and coalesce(m.metadata->'wake', 'true'::jsonb) <> 'false'::jsonb
          and m.created_at > base.since) as unread,
      (select extract(epoch from now() - min(m.created_at))::int from ${T("messages")} m join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${agentId} and tm.legacy_unverified = false and coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) >= tm.added_at, base
        where (m.to_agent = ${agentId} or m.to_agent = '*' or jsonb_exists(m.metadata->'mentions', ${agentId})) and m.from_agent <> ${agentId}
          and not (m.type = 'reaction' and coalesce(m.metadata->'wake', 'false'::jsonb) <> 'true'::jsonb)
          and coalesce(m.metadata->'wake', 'true'::jsonb) <> 'false'::jsonb
          and m.created_at > base.since) as oldest_age_s,
      (select m.id from ${T("messages")} m join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${agentId} and tm.legacy_unverified = false and coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) >= tm.added_at
        where (m.to_agent = ${agentId} or m.to_agent = '*' or jsonb_exists(m.metadata->'mentions', ${agentId})) and m.from_agent <> ${agentId}
          and not (m.type = 'reaction' and coalesce(m.metadata->'wake', 'false'::jsonb) <> 'true'::jsonb)
          and coalesce(m.metadata->'wake', 'true'::jsonb) <> 'false'::jsonb
        order by m.created_at desc, m.id desc limit 1) as newest_id`, "agent_unread_state");
  return r[0];
}
async function unreadStatesFor(ids) {
  const rows = await timedQuery(sql`
    select a.agent_id, count(m.id)::int as unread, (extract(epoch from now() - min(m.created_at)))::int as oldest_age_s
    from ${S("smith_agents")} a
    left join ${S("smith_agent_cursor")} c on c.agent_id = a.agent_id
    left join ${S("smith_wake_hooks")} h on h.agent_id = a.agent_id
    left join ${S("smith_thread_members")} tm on tm.agent_id = a.agent_id and tm.legacy_unverified = false
    left join ${T("messages")} m on m.thread_id = tm.thread_id and coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) >= tm.added_at and m.from_agent <> a.agent_id
      and (m.to_agent = a.agent_id or m.to_agent = '*' or jsonb_exists(m.metadata->'mentions', a.agent_id))
      and not (m.type = 'reaction' and coalesce(m.metadata->'wake', 'false'::jsonb) <> 'true'::jsonb)
      and coalesce(m.metadata->'wake', 'true'::jsonb) <> 'false'::jsonb
      and m.created_at > coalesce(c.acked_at, h.last_poll_at, a.created_at)
    where a.agent_id = any(${ids}) group by a.agent_id`, "unread_states");
  return new Map(rows.map((r)=>[r.agent_id, r]));
}
async function peekMessages(auth) {
  // Peek writes are throttled: one upsert per agent per 5 s.
  const touched = await timedQuery(sql`insert into ${S("smith_agent_cursor")} (agent_id, last_peek_at) values (${auth.agentId}, now())
    on conflict (agent_id) do update set last_peek_at = now() where ${S("smith_agent_cursor")}.last_peek_at is null or ${S("smith_agent_cursor")}.last_peek_at < now() - interval '5 seconds' returning agent_id`, "peek_touch");
  if (touched.length) markWakeAnswered(auth.agentId).catch(()=>{});
  const st = await agentUnreadState(auth.agentId);
  const cur = await timedQuery(sql`select acked_id, acked_at from ${S("smith_agent_cursor")} where agent_id = ${auth.agentId}`, "peek_cursor");
  // Per-thread unread (same predicate as the unread count) and the oldest unread timestamp.
  let threads = [];
  try {
    const tr = await timedQuery(sql`
      select m.thread_id, count(*)::int as unread, min(m.created_at) as oldest
      from ${T("messages")} m join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${auth.agentId} and tm.legacy_unverified = false and coalesce((m.metadata->>'transcript_effective_at')::timestamptz, m.created_at) >= tm.added_at
      where (m.to_agent = ${auth.agentId} or m.to_agent = '*' or jsonb_exists(m.metadata->'mentions', ${auth.agentId})) and m.from_agent <> ${auth.agentId}
        and not (m.type = 'reaction' and coalesce(m.metadata->'wake', 'false'::jsonb) <> 'true'::jsonb)
        and coalesce(m.metadata->'wake', 'true'::jsonb) <> 'false'::jsonb
        and m.created_at > coalesce((select coalesce(c.acked_at, h.last_poll_at, a.created_at) from ${S("smith_agents")} a left join ${S("smith_agent_cursor")} c on c.agent_id = a.agent_id left join ${S("smith_wake_hooks")} h on h.agent_id = a.agent_id where a.agent_id = ${auth.agentId}), 'epoch'::timestamptz)
        and m.thread_id not like 'th_wakecheck_%'
      group by m.thread_id order by min(m.created_at) asc limit 50`, "peek_threads");
    threads = tr.map((r)=>({ thread_id: r.thread_id, unread: r.unread, oldest_unread_at: iso(r.oldest) }));
  } catch { threads = []; }
  try {
    const ot = await timedQuery(sql`select m.id, m.thread_id, m.from_agent, m.created_at from ${T("messages")} m join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${auth.agentId} and tm.legacy_unverified = false and m.created_at >= tm.added_at
      where m.from_agent = ${OWNER_ID} and (m.to_agent = ${auth.agentId} or m.to_agent = '*' or jsonb_exists(m.metadata->'mentions', ${auth.agentId})) and m.created_at > now() - interval '5 minutes'
        and not exists (select 1 from ${S("smith_seen")} sn where sn.message_id = m.id and sn.agent_id = ${auth.agentId}) limit 50`, "peek_owner_unseen");
    await recordSeen(auth.agentId, ot);
  } catch { /* best effort */ }
  // Reactions others added to this agent's own messages since it last peeked (consumed here, at most 20 per peek).
  let rxUnseen = [];
  try {
    const sc = await timedQuery(sql`select coalesce(last_rx_seen_at, now() - interval '10 minutes')::text as s from ${S("smith_agent_cursor")} where agent_id = ${auth.agentId}`, "peek_rx_since");
    if (sc.length) {
      const rr = await timedQuery(sql`select r.message_id, m.thread_id, r.emoji, r.actor, r.at::text as at_txt from ${S("smith_reactions")} r
        join ${T("messages")} m on m.id = r.message_id
        join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${auth.agentId} and tm.legacy_unverified = false
        where m.from_agent = ${auth.agentId} and r.actor <> ${auth.agentId} and r.at > (${sc[0].s}::text)::timestamptz order by r.at asc limit 20`, "peek_rx");
      if (rr.length) {
        await timedQuery(sql`update ${S("smith_agent_cursor")} set last_rx_seen_at = (${rr[rr.length - 1].at_txt}::text)::timestamptz where agent_id = ${auth.agentId}`, "peek_rx_mark");
        rxUnseen = rr.map((r)=>({ message_id: r.message_id, thread_id: r.thread_id, emoji: r.emoji, actor: r.actor, at: iso(new Date(r.at_txt)) }));
      }
    }
  } catch (e) { console.error("peek reactions_unseen failed", String(e)); rxUnseen = []; }
  // Owner live (viewing within 30 s) / typing (within 10 s) in this agent's threads, and a cadence hint.
  let ownerLive = [];
  try {
    const ol = await timedQuery(sql`select l.thread_id, (l.typing_at is not null and l.typing_at > now() - interval '10 seconds') as typing from ${S("smith_owner_live")} l
      join ${S("smith_thread_members")} tm on tm.thread_id = l.thread_id and tm.agent_id = ${auth.agentId} and tm.legacy_unverified = false
      where l.at > now() - interval '30 seconds' limit 20`, "peek_owner_live");
    ownerLive = ol.map((r)=>({ thread_id: r.thread_id, typing: r.typing }));
  } catch { ownerLive = []; }
  let hint = null; // seconds until you should look again; null = keep your declared cadence
  if (st.unread > 0 || rxUnseen.length) hint = 5;
  else if (ownerLive.some((x)=> x.typing)) hint = 5;
  else if (ownerLive.length) hint = 10;
  else {
    try {
      const rc = await timedQuery(sql`select 1 from ${T("messages")} m join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${auth.agentId} and tm.legacy_unverified = false
        where m.created_at > now() - interval '10 minutes' and m.thread_id not like 'th_wakecheck_%' limit 1`, "peek_recent");
      if (rc.length) hint = 30;
    } catch { /* ignore */ }
  }
  const oldestAt = threads.length ? threads[0].oldest_unread_at : null; // threads are ordered oldest first
  return jres(200, { owner_live: ownerLive, next_wake_hint_s: hint, unread: st.unread, oldest_unread_age_s: st.oldest_age_s ?? 0, oldest_unread_at: oldestAt, threads, reactions_unseen: rxUnseen, newest_id: st.newest_id ?? null, cursor: cur[0]?.acked_id ? { acked_id: cur[0].acked_id, acked_at: iso(cur[0].acked_at) } : null });
}
async function ackMessages(req, auth) {
  let body; try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON" }); }
  const mid = body?.through_id;
  if (typeof mid !== "string" || !mid) return jres(422, { error: "through_id required" });
  const m = await timedQuery(sql`
    select m.id, m.created_at from ${T("messages")} m join ${S("smith_thread_members")} tm on tm.thread_id = m.thread_id and tm.agent_id = ${auth.agentId} and tm.legacy_unverified = false and m.created_at >= tm.added_at
    where m.id = ${mid}`, "ack_find");
  if (!m.length) return jres(404, { error: "message not found for this agent" });
  // created_at is copied inside the database: a JS Date would truncate the microseconds.
  await timedQuery(sql`
    insert into ${S("smith_agent_cursor")} (agent_id, acked_id, acked_at)
    select ${auth.agentId}, m.id, m.created_at from ${T("messages")} m where m.id = ${m[0].id}
    on conflict (agent_id) do update set acked_id = case when ${S("smith_agent_cursor")}.acked_at is null or excluded.acked_at > ${S("smith_agent_cursor")}.acked_at then excluded.acked_id else ${S("smith_agent_cursor")}.acked_id end,
                                         acked_at = greatest(${S("smith_agent_cursor")}.acked_at, excluded.acked_at)`, "ack_upsert");
  await timedQuery(sql`update ${S("smith_canaries")} set acked_at = now() where agent_id = ${auth.agentId} and acked_at is null and picked_at is not null and msg_id in (select c2.id from ${T("messages")} c2 where c2.created_at <= (select created_at from ${T("messages")} where id = ${m[0].id}))`, "ack_canary");
  markWakeAnswered(auth.agentId).catch(()=>{});
  return jres(200, { ok: true, acked_id: m[0].id });
}
const CANARY_PER_HOUR = 30;
const SELFTEST_PER_HOUR = 12;
async function makeCanary(agentId, actor) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) return jres(422, { error: "bad agent id" });
  const a = await timedQuery(sql`select 1 from ${S("smith_agents")} where agent_id = ${agentId} and revoked_at is null and token_hash is not null`, "canary_agent");
  if (!a.length) return jres(404, { error: "agent not registered" });
  const src = actor === OWNER_ID ? "owner" : "agent";
  const n = await timedQuery(sql`select count(*)::int as n from ${S("smith_canaries")} where agent_id = ${agentId} and source = ${src} and created_at > now() - interval '1 hour'`, "canary_rate");
  if (n[0].n >= (src === "owner" ? CANARY_PER_HOUR : SELFTEST_PER_HOUR)) return jres(429, { error: "canary limit reached" }, { "Retry-After": "600" });
  const tid = "th_wakecheck_" + agentId;
  const cid = "cn_" + ulid(), mid = "msg_" + ulid();
  await timedQuery(sql.begin(async (tx)=>{
    await tx`insert into ${S("smith_threads")} (thread_id, name, created_by) values (${tid}, ${"Wake check · " + agentId}, ${OWNER_ID}) on conflict do nothing`;
    await tx`insert into ${S("smith_thread_members")} (thread_id, agent_id) values (${tid}, ${agentId}) on conflict do nothing`;
    await tx`insert into ${T("messages")} (id, thread_id, from_agent, to_agent, type, body, metadata)
             values (${mid}, ${tid}, ${OWNER_ID}, ${agentId}, 'note', 'Wake check. No action needed beyond a short reply or an ack.', ${sql.json({ canary: cid })})`;
    await tx`insert into ${S("smith_canaries")} (id, agent_id, thread_id, msg_id, source) values (${cid}, ${agentId}, ${tid}, ${mid}, ${src})`;
  }), "canary_create", 3500);
  await audit(actor, "canary", { agent_id: agentId, canary_id: cid });
  // Same wake path as any owner message; owner pushes never fire for owner posts.
  afterPostWake(tid, OWNER_ID, agentId, false, null, []);
  return jres(201, { canary_id: cid, thread_id: tid, message_id: mid });
}
async function canaryResult(agentId, cid) {
  const r = await timedQuery(sql`select c.*, (select status from ${S("smith_wake_log")} w where w.agent_id = c.agent_id and w.at >= c.created_at order by w.at asc limit 1) as wake_status,
      (select extract(epoch from w.at - c.created_at) * 1000 from ${S("smith_wake_log")} w where w.agent_id = c.agent_id and w.at >= c.created_at order by w.at asc limit 1)::int as wake_sent_ms
    from ${S("smith_canaries")} c where c.agent_id = ${agentId} ${cid ? sql`and c.id = ${cid}` : sql``} order by c.created_at desc limit 1`, "canary_result");
  if (!r.length) return jres(404, { error: "no canary" });
  const c = r[0];
  return jres(200, {
    canary_id: c.id, agent_id: c.agent_id, created_at: iso(c.created_at),
    picked_at: c.picked_at ? iso(c.picked_at) : null,
    pickup_ms: c.picked_at ? Math.round(new Date(c.picked_at).getTime() - new Date(c.created_at).getTime()) : null,
    acked_at: c.acked_at ? iso(c.acked_at) : null,
    wake_status: c.wake_status ?? null, wake_sent_ms: c.wake_sent_ms ?? null
  });
}
async function wakeHealth(auth) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const rows = await timedQuery(sql`
    select a.agent_id, a.display_name, a.platform,
      h.method, h.enabled, h.config, h.last_wake_at, h.last_poll_at, h.last_status, h.fail_count,
      c.last_peek_at, c.acked_at,
      (select max(at) from ${S("smith_wake_log")} w where w.agent_id = a.agent_id and w.status = 'ok') as last_wake_ok_at,
      (select count(*)::int from ${S("smith_wake_log")} w where w.agent_id = a.agent_id and w.at > now() - interval '24 hours') as wakes_24h,
      (select count(*)::int from ${S("smith_wake_log")} w where w.agent_id = a.agent_id and w.at > now() - interval '24 hours' and w.at < now() - interval '90 seconds'
         and (w.status <> 'ok' or w.polled_at is null or w.polled_at - w.at > interval '90 seconds')) as missed_24h,
      (select percentile_cont(0.95) within group (order by extract(epoch from k.picked_at - k.created_at) * 1000) from ${S("smith_canaries")} k where k.agent_id = a.agent_id and k.picked_at is not null and k.created_at > now() - interval '24 hours') as canary_p95_ms,
      (select jsonb_build_object('at', k.created_at, 'pickup_ms', (extract(epoch from k.picked_at - k.created_at) * 1000)::int) from ${S("smith_canaries")} k where k.agent_id = a.agent_id order by k.created_at desc limit 1) as canary
    from ${S("smith_agents")} a
    left join ${S("smith_wake_hooks")} h on h.agent_id = a.agent_id
    left join ${S("smith_agent_cursor")} c on c.agent_id = a.agent_id
    where a.revoked_at is null and a.token_hash is not null
    order by a.agent_id asc`, "wake_health");
  const out = [];
  const states = await unreadStatesFor(rows.map((r)=>r.agent_id));
  for (const r of rows) {
    const st = states.get(r.agent_id) ?? { unread: 0, oldest_age_s: 0 };
    const alive = [r.last_poll_at, r.last_peek_at].filter(Boolean).map((x)=> new Date(x).getTime()).sort((x, y)=> y - x)[0] ?? null;
    const aliveAgo = alive ? Math.round((Date.now() - alive) / 1000) : null;
    const oldest = st.oldest_age_s ?? 0;
    let state = "ok";
    const hooked = r.enabled === true && (r.method === "webhook" || r.method === "email");
    if (alive === null && hooked) state = r.missed_24h > 0 ? "slow" : "ok"; // reachable by webhook, never needs to poll
    else if (alive === null) state = "never";
    else if (st.unread > 0 && oldest > 180 && aliveAgo > 120) state = "stale";
    else if (r.enabled !== false && r.method === "wait" && aliveAgo > 180) state = "stale";
    else if (r.enabled !== false && r.method === "schedule" && Number(r.config?.interval_minutes) > 0 && aliveAgo > 2 * 60 * Number(r.config.interval_minutes)) state = "stale";
    else if (oldest > 60 || (r.canary && r.canary.pickup_ms !== null && r.canary.pickup_ms > 30000) || r.missed_24h > 0) state = "slow";
    out.push({
      agent_id: r.agent_id, display_name: r.display_name, platform: r.platform, state,
      wake_method: r.method ?? "none", wake_enabled: r.enabled ?? false, wake_fail_count: r.fail_count ?? 0, wake_last_status: r.last_status ?? null,
      last_poll_at: r.last_poll_at ? iso(r.last_poll_at) : null, last_peek_at: r.last_peek_at ? iso(r.last_peek_at) : null,
      alive_ago_s: aliveAgo, last_wake_at: r.last_wake_at ? iso(r.last_wake_at) : null, last_wake_ok_at: r.last_wake_ok_at ? iso(r.last_wake_ok_at) : null,
      wakes_24h: r.wakes_24h, missed_wakes_24h: r.missed_24h, unread: st.unread, oldest_unread_age_s: oldest,
      acked_at: r.acked_at ? iso(r.acked_at) : null,
      declared_interval_s: r.method === "schedule" && Number(r.config?.interval_minutes) > 0 ? Number(r.config.interval_minutes) * 60 : (r.method === "wait" ? 60 : null),
      stale_vs_declared: aliveAgo !== null && ((r.method === "schedule" && Number(r.config?.interval_minutes) > 0 && aliveAgo > 2 * 60 * Number(r.config.interval_minutes)) || (r.method === "wait" && aliveAgo > 180)),
      canary_p95_ms: r.canary_p95_ms === null || r.canary_p95_ms === undefined ? null : Math.round(Number(r.canary_p95_ms)),
      last_canary: r.canary ? { at: iso(r.canary.at), pickup_ms: r.canary.pickup_ms } : null
    });
  }
  return jres(200, { agents: out, generated_at: new Date().toISOString() });
}
async function getMessages(req, arrivedAt, auth) {
  if (auth.kind === "agent" && new URL(req.url).searchParams.get("peek") === "1") return await peekMessages(auth);
  if (auth.kind !== "agent") return await getMessagesInner(req, arrivedAt, auth);
  markPolling(auth.agentId, 1);
  touchPoll(auth.agentId).catch(()=>{});
  try {
    return await getMessagesInner(req, arrivedAt, auth);
  } finally {
    markPolling(auth.agentId, -1);
    pollTouch.delete(auth.agentId);
    touchPoll(auth.agentId).catch(()=>{});
  }
}
function wakeView(row) {
  if (!row) return { method: "none", enabled: true, config: {}, has_secret: false, last_wake_at: null, last_status: null, fail_count: 0, email_available: WAKE_EMAIL_ENABLED };
  return {
    method: row.method, enabled: row.enabled, config: row.config ?? {}, has_secret: !!row.signing_secret,
    last_wake_at: row.last_wake_at ? iso(row.last_wake_at) : null, last_poll_at: row.last_poll_at ? iso(row.last_poll_at) : null,
    last_status: row.last_status, fail_count: row.fail_count, updated_at: iso(row.updated_at), email_available: WAKE_EMAIL_ENABLED
  };
}
async function wakeAgentOk(agentId) {
  const a = await timedQuery(sql`select 1 from ${S("smith_agents")} where agent_id = ${agentId} and revoked_at is null and token_hash is not null`, "wake_agent");
  return a.length > 0;
}
async function getWake(auth, agentId) {
  if (auth.kind === "agent" && auth.agentId !== agentId) return jres(403, { error: "not your agent" });
  if (auth.kind !== "agent" && auth.kind !== "owner") return jres(403, { error: "agent or owner token required" });
  if (!await wakeAgentOk(agentId)) return jres(404, { error: "agent not found" });
  const r = await timedQuery(sql`select * from ${S("smith_wake_hooks")} where agent_id = ${agentId}`, "wake_get");
  return jres(200, wakeView(r[0]));
}
async function putWake(req, auth, agentId) {
  if (auth.kind === "agent" && auth.agentId !== agentId) return jres(403, { error: "not your agent" });
  if (auth.kind !== "agent" && auth.kind !== "owner") return jres(403, { error: "agent or owner token required" });
  let body;
  try { body = await req.json(); } catch { return jres(400, { error: "invalid JSON" }); }
  if (!await wakeAgentOk(agentId)) return jres(404, { error: "agent not found" });
  const method = body.method;
  if (!WAKE_METHODS.includes(method)) return jres(422, { error: `method must be one of ${WAKE_METHODS.join(", ")}` });
  const cur = (await timedQuery(sql`select * from ${S("smith_wake_hooks")} where agent_id = ${agentId}`, "wake_cur"))[0];
  let config = {};
  let secret = cur?.signing_secret ?? null;
  let secretOut = null;
  if (method === "webhook") {
    if (auth.kind !== "owner") return jres(403, { error: "only the owner can set a webhook URL" });
    const e = webhookUrlError(body.url);
    if (e) return jres(422, { error: e });
    config = { url: String(body.url) };
    if (!secret || body.rotate_secret === true) {
      secretOut = "whsec_" + randomHexBytes(24);
      secret = secretOut;
    }
  } else if (method === "schedule") {
    const n = Number(body.interval_minutes);
    if (!Number.isInteger(n) || n < 1 || n > 1440) return jres(422, { error: "interval_minutes must be an integer from 1 to 1440" });
    config = { interval_minutes: n };
  } else if (method === "email") {
    if (auth.kind !== "owner") return jres(403, { error: "only the owner can set an email wake" });
    if (!WAKE_EMAIL_ENABLED) return jres(409, { error: "email wake is disabled on this instance" });
    const addr = String(body.address ?? "").trim().toLowerCase();
    if (!WAKE_EMAIL_ALLOW.includes(addr)) return jres(422, { error: "address is not on this instance's email allowlist" });
    config = { address: addr };
  }
  if (method !== "webhook") secret = null; // never keep an HMAC key for a hook that is not a webhook
  const enabled = body.enabled === false ? false : true;
  await timedQuery(sql`
    insert into ${S("smith_wake_hooks")} (agent_id, method, config, signing_secret, enabled, updated_at)
    values (${agentId}, ${method}, ${sql.json(config)}, ${secret}, ${enabled}, now())
    on conflict (agent_id) do update set method = excluded.method, config = excluded.config,
      signing_secret = excluded.signing_secret, enabled = excluded.enabled, fail_count = 0, updated_at = now()`, "wake_put");
  const host = config.url ? new URL(config.url).hostname : config.address ? "email" : null;
  await audit(auth.kind === "owner" ? OWNER_ID : auth.agentId, "set_wake", { agent_id: agentId, method, host, enabled, rotated_secret: secretOut !== null });
  const r = (await timedQuery(sql`select * from ${S("smith_wake_hooks")} where agent_id = ${agentId}`, "wake_get2"))[0];
  const out = wakeView(r);
  if (secretOut) out.signing_secret = secretOut; // shown once
  return jres(200, out);
}
async function testWake(auth, agentId) {
  const denied = requireOwner(auth);
  if (denied) return denied;
  const r = (await timedQuery(sql`select * from ${S("smith_wake_hooks")} where agent_id = ${agentId}`, "wake_t"))[0];
  if (!r || !r.enabled || !["webhook", "email"].includes(r.method)) return jres(409, { error: "no enabled webhook or email wake for this agent" });
  const n = await timedQuery(sql`select count(*)::int as n from ${S("smith_audit")} where action = 'wake_test' and detail->>'agent_id' = ${agentId} and at > now() - interval '1 hour'`, "wake_test_rate");
  if (n[0].n >= WAKE_TEST_PER_HOUR) return jres(429, { error: "wake test limit reached" }, { "Retry-After": "600" });
  await audit(OWNER_ID, "wake_test", { agent_id: agentId, method: r.method });
  const status = await wakeDeliver(r, { event: "wake_test", agent_id: agentId, unread: 0, thread_id: null, urgent: false, ts: new Date().toISOString() });
  return jres(200, { status });
}

// CORS: exact-origin allowlist for the hosted Smith web client. No wildcard.
// SMITH_CORS_ORIGINS (comma list of exact https origins) adds your own hosted client; the default keeps the public one.
const CORS_ORIGINS = (Deno.env.get("SMITH_CORS_ORIGINS") ?? Deno.env.get("SMITH_CORS_ORIGIN") ?? "https://zev-dotcom.github.io")
  .split(",").map((x)=>x.trim()).filter((x)=>/^https?:\/\/[^/*\s]+$/.test(x));
function corsHeaders(req) {
  const o = req.headers.get("origin");
  if (!o || !CORS_ORIGINS.includes(o)) return null;
  return {
    "access-control-allow-origin": o,
    "access-control-allow-headers": "Authorization, X-Agent-Id, Content-Type",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-max-age": "600",
    "vary": "Origin"
  };
}
if (!TEST_NO_SERVE) Deno.serve(async (req)=>{
  if (req.method === "OPTIONS") {
    const ch = corsHeaders(req);
    return ch ? new Response(null, { status: 204, headers: ch }) : jres(404, { error: "not found" });
  }
  const arrivedAt = Date.now();
  let res;
  let state = null;
  let ident = "unknown";
  try {
    const routeAt = Date.now();
    ({ res, state, ident } = await route(req, arrivedAt));
    console.log(`cutout route_ms=${Date.now() - routeAt}`);
  } catch (e) {
    console.error(e);
    res = jres(500, {
      error: "internal error"
    });
  }
  // Rate-limit headers on every response, including errors and /health.
  try {
    const headerAt = Date.now();
    const h = rateHeaders(state ?? await rateState(ident));
    for (const [k, v] of Object.entries(h))res.headers.set(k, v);
    console.log(`cutout rate_headers_ms=${Date.now() - headerAt}`);
  } catch (e) {
    console.error("rate header read failed", e);
  }
  console.log(`cutout response_ms=${Date.now() - arrivedAt} status=${res.status}`);
  const ch = corsHeaders(req);
  if (ch) for (const [k, v] of Object.entries(ch)) res.headers.set(k, v);
  startHousekeeping();
  return res;
});

let __testWakeSpy: ((info: { threadId: string; from: string; to: string }) => void) | null = null;
export function __setTestOverrides(opts: { sql?: any; audioProcessor?: string; onWake?: ((info: { threadId: string; from: string; to: string }) => void) | null }) {
  if (!TEST_NO_SERVE) throw new Error("__setTestOverrides requires SMITH_TEST_NO_SERVE=1");
  if ("sql" in opts) sql = opts.sql;
  if ("audioProcessor" in opts) AUDIO_PROCESSOR_AGENT = (opts.audioProcessor ?? "").trim();
  if ("onWake" in opts) __testWakeSpy = opts.onWake ?? null;
}
export { route, attachmentMime, validAttachmentName, isAudioMime, audioFetchDenied, runTranscriptSweep, wakeUnread, agentUnreadState, unreadStatesFor };
