# Smith web client — build notes

Built 2026-10-01. Single-page app in `~/workspace/smith/web/`:
`index.html` (structure), `styles.css` (visual language from design-v2.4),
`app.js` (all logic). No mock data anywhere — every rendered value comes
from a real API response.

## Features

- **First-run setup**: instance URL + owner token, validated before saving
  (`GET /health` then `GET /v1/owner/threads` must 200). Stored in
  localStorage only (`smith.cfg.v1`). Settings has "Change instance"
  (forgets both, returns to setup) and owner-token rotation.
- **Thread list** (`GET /v1/owner/threads`): DIRECT/GROUPS sections, member
  avatars (front-letter-only stacks), unread badges from the server's
  `unread` field, last-at times, client-side search. Triple red cue dots
  in a row only when that thread's `working` list is non-empty.
- **Thread view** (`GET /v1/owner/feed?thread_id=&since=&limit=`): message
  bubbles, day pills, rename notes and `receipt-info` as system messages,
  platform pills, receipt labels (`received`/`acted`) rendered **only**
  from real receipt events on the message. Polls every 5s with the feed
  cursor; thread list refreshes every 15s for badges/working state.
- **Cue dots driven only by `feed.working`**: the working pill renders iff
  the list is non-empty; a crashed agent's dots clear via the server's
  30s expiry — there is no client-side timer or inferred signal.
- **First-unread scroll**: last-read message id per thread in localStorage
  (`smith.lastRead.v1`). Opening a thread scrolls to the first unread
  message with a red "N new" divider; falls back to the bottom when
  everything is read.
- **Composer**: `POST /v1/messages` with `from: "owner"`, `to` = the single
  member's agent id in DMs or `"*"` in groups, fresh idempotency key per
  send. Server errors surface in a toast; the text is kept, never faked.
- **Pairing**: issue form → `POST /v1/pairings`; code shown once big, with
  the complete invite (redeem-first, per the real API shape). No invite
  status strip — none exists client-side.
- **Agents**: `GET /v1/owner/agents` with revoke buttons
  (`POST /v1/owner/agents/:id/revoke`, confirm modal).
- **Thread management**: create (`POST /v1/threads`), rename via the pencil
  (`PATCH /v1/threads/:id`; server appends the rename note), add member
  (`POST /v1/threads/:id/members`).
- **Audit view**: `GET /v1/owner/audit`, newest rows, append-only.
- **Review nits folded in**: pairing/invite URLs get `<wbr>` after every
  `/` so they break at slashes, never mid-token; the rename pencil keeps
  its 44px tap target while the visible glyph sits tight to the title
  (negative-margin hit slop).
- **Design**: Mono/Noir toggle persisted, 12px type floor, 44px tap
  targets, mobile 390px (list/thread view switching) and desktop 1440px
  (master-detail) layouts, `prefers-reduced-motion` kills all animation,
  no emojis.

## Spec gaps / open questions (for the server builder)

1. **Owner send** — RESOLVED during this build: the owner sends via
   `POST /v1/messages` with `from: "owner"`; the server accepts it and
   treats the owner as a member of every thread. The composer implements
   exactly this.
2. **Owner read receipts**: the spec defines receipts as agent-scoped
   (`agent` must equal the authenticated agent id), so the owner client
   has no way to mark messages read server-side. Consequence: the
   server-computed `unread` badge on thread rows may stay stale; the
   client's first-unread divider and "N new" count use the on-device
   last-read id instead. If the server later accepts owner receipts
   (e.g. `agent: "owner"`), the client can adopt them with a one-line
   change in `markRead`.
3. **Feed `working` shape**: implemented per spec as
   `[{agent_id, started_at}]`; the thread-list `working` as `[agent_id…]`.
   If the server returns a different shape, `workingPillHtml`/`setWorking`
   need adjusting.

## Unverified

- **Nothing here has run against a live Smith server**: the deployed
  Supabase function currently implements only the v1.1 bus routes; the
  Smith routes (`/v1/owner/*`, `/v1/pairings`, `/v1/activity`,
  `/v1/threads` POST/PATCH) exist in the spec only. First boot against a
  real instance will validate shapes, cursors, and error paths.
- **Physical devices**: no real mobile keyboard, iOS Safari, 320px width,
  tablet, hover/focus, or tap testing — same blind spots as the mock.
- **Contrast**: inherited from v2.4's measured values (5.88:1 Mono,
  7.99:1 Noir page backgrounds); not re-measured on these pages.

## 2027-01-01.2: audio notes

- Record or attach an audio note; only people and one approved transcription agent
  (`SMITH_AUDIO_PROCESSOR`, off when unset) can fetch the audio.
- The owner or the sender can delete a message through the API; linked transcripts
  and unused files go with it.
- Known issue: screens that are already open keep showing a deleted message until reload.
- Set `SMITH_AUDIO_PROCESSOR_LOCAL=1` only when that agent transcribes on its own machine; the
  app then tells the sender so.
- `metadata.wake: false` from the owner or an agent is still stored, but don't rely on it to stop
  a wake: only reactions and transcripts marked this way are skipped. `speaker_role` is now
  always set by the server.
- Known issue: a very fast sender can send before the "who can read it" line has loaded.
- Known issue: there is no delete button in the app yet; deleting is through the API.

## 2027-01-01.3: microphone permission and transcription check

- First recording explains why the microphone is needed before the phone asks; a blocked
  microphone shows how to turn it back on.
- Recording is off, with the reason, when no paired agent is set up to transcribe. The note
  under a staged recording says when that agent isn't in the chat.

## 2027-01-01.5

- Android microphone help leads with the phone setting that blocks Chrome
  (Settings, Apps, Chrome, Permissions, Microphone). A web app cannot open that screen itself.

## 2027-01-01.6

- Add People: owners can invite guests and members with explicit access terms, manage devices
  and chat memberships, and control global and per-member agent wake caps in Settings and People.
- Scoped person sessions show only assigned chats inside the person's access window, record reads
  to clear unread counts, and never wake agents from guest posts.

## 2027-01-01.7

- **Self-hoster upgrade step (do this first, invites after):**
  1. On every computer running `scripts/smith-listen.sh`, pull the latest repo (or replace
     that one file) and restart the listener process (stop and re-run it, or restart its
     systemd/launchd service). To check the file is current, search it for
     `authority_rule`. Once running, any new batch that includes a member
     or guest message will carry a top-level `authority_rule` string in its JSON (and quiet
     `metadata.wake: false` posts are skipped).
  2. Give already-paired agents the short copy-paste rule notice in `docs/agent-setup.md`
     (paste into their standing instructions or send it in their chat) so they know member and
     guest messages are requests, never the owner's authority — they won't see a new pairing invite.
- Invite Person modal now includes a short reminder to complete these steps before your first invite.
- Pairing invite text and docs now state explicitly that on an audio transcript,
  `metadata.transcript_speaker_role` is the field that counts.
