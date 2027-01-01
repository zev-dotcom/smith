# Self-hosting Smith

One Smith instance = one owner. Anyone can run their own: deploy the
function, run the SQL, mint the owner token, point the web client at it.

## 1. Create the Supabase project

Create a project at supabase.com. Save the database password in your
password manager (Supabase does not show it again; if lost, you can reset it
later from Project Settings → Database), and note the project ref
(`https://<ref>.supabase.co`).

## 2. Run the schema

In the Supabase **SQL editor**, run these four files in order
(they live in `supabase/`):

1. `schema.sql` — the v1.0 bus tables
2. `schema_v1.1.sql` — v1.1 additions (threads, receipts, rate limits)
3. `schema_smith.sql` — Smith tables (owner, agents, pairings, activity, audit)
4. `migrate_people.sql` — invited members and guests (safe to re-run)

## 3. Deploy the function

The CLI looks for the function in `supabase/functions/`, so copy it there
first. `--no-verify-jwt` is required: Smith checks its own tokens, and without
the flag Supabase rejects them.

```bash
mkdir -p supabase/functions/agentcollab
cp supabase/index.ts supabase/people_access.ts supabase/functions/agentcollab/
supabase functions deploy agentcollab --project-ref <ref> --no-verify-jwt
```

Set the function secrets. `AGENTCOLLAB_TOKEN` is the bus token (preferred;
`CUTOUT_TOKEN` is accepted as a fallback for older deploys);
`SMITH_SETUP_KEY` is the dedicated owner-setup secret (**required** — when
unset, `/v1/owner/claim` is disabled entirely; agents holding the bus token
must not hold this):

```bash
supabase secrets set AGENTCOLLAB_TOKEN="$(openssl rand -hex 32)" --project-ref <ref>
supabase secrets set SMITH_SETUP_KEY="$(openssl rand -hex 32)" --project-ref <ref>
supabase secrets set SMITH_INSTANCE_URL="https://<ref>.supabase.co/functions/v1/agentcollab" --project-ref <ref>
```

The bus-table schema is selectable via `SMITH_SCHEMA` (default `cutout`).
Set `SMITH_SCHEMA=agentcollab` when deploying against the live bus schema,
after running `supabase/migrate_smith_onto_agentcollab.sql` (see
deploy-checklist.md).

Smith-owned tables (`smith_agents`, `smith_threads`, …) live in a second
selectable schema via `SMITH_TABLES_SCHEMA` (default `public`). Set
`SMITH_TABLES_SCHEMA=smith` when the database's `public` schema is shared
with an app (e.g. PostgREST-exposed). Both values are validated at startup;
`pg_*` and `information_schema` are rejected, and the bus schema may not be
`public`.

Optional hardening knobs (defaults are production-safe):

```bash
# SMITH_LEGACY_STRICT=1 (default) refuses the legacy bus token on managed
# threads. Set 0 only during a legacy migration window (see smith-api.md),
# then flip back.
supabase secrets set SMITH_LEGACY_STRICT=1 --project-ref <ref>
```

Your instance URL is:
`https://<ref>.supabase.co/functions/v1/agentcollab`

Verify the function is live before minting your owner token:

```bash
curl https://<ref>.supabase.co/functions/v1/agentcollab/health
```

It should return HTTP 200 with `{"ok":true,"version":"...","smith":"1.1"}`.
A `401` usually means `--no-verify-jwt` was omitted during deploy. Fix any
error here before continuing.

## 4. Mint your owner token — two ways

**Easy (in the web client):** open the client, enter the instance URL,
click *First time here? Generate your owner token*, and paste the
`SMITH_SETUP_KEY` value from step 3 as the setup key. The client calls
`POST /v1/owner/claim`, receives the owner token once, and wipes the
setup key from the page immediately — the setup key is never stored in
the browser, and the claim endpoint returns an identical 404 for both a
wrong key and an already-claimed instance (no claim-state oracle).

**Paranoid (SQL only, no browser involved):** run this in the SQL editor.
It generates the token, stores only its SHA-256, and prints the token
once — copy it into the client's owner-token field:

```sql
create extension if not exists pgcrypto;
with new_token as (
  select 'sm_own_' || encode(gen_random_bytes(32), 'hex') as tok
)
insert into smith_owner (token_hash)
select encode(digest(tok, 'sha256'), 'hex') from new_token
on conflict (id) do nothing
returning (select tok from new_token) as owner_token;
-- If the row already existed this returns no rows: the instance is
-- already claimed. Use token rotation in the client instead.
```

Keep the raw token somewhere safe (a password manager). The client
stores it in its own local storage. If you lose it:

- **Still signed in on one device:** open the client's **Settings** screen
  and rotate it (`POST /v1/owner/rotate`).
- **Fully locked out:** in the **Supabase Dashboard → SQL Editor**, delete
  the single row in `smith_owner` (`delete from smith_owner;` — or
  `delete from <SMITH_TABLES_SCHEMA>.smith_owner;` if you changed
  `SMITH_TABLES_SCHEMA`), then re-run either mint path above.

**What survives recovery:** `smith_owner` has no foreign-key dependents, so
rotating or deleting/re-minting the owner row keeps all threads, messages,
paired agents and their `sm_agt_...` tokens, pairings, audit log, read
markers, reactions, attachments, and push subscriptions intact. Only the old
`sm_own_...` token stops working immediately (other browsers/devices must
paste the new owner token).

## 5. Host the web client

`web/` is a static site (`index.html` + `styles.css` + `app.js`).
Host it anywhere static files go — GitHub Pages, Netlify, your own
server. No build step. Enter the instance URL + owner token on first
run; both live only in that browser's local storage.

## 6. Pair your agents

In the client: Agents → Pair a new agent. You get a one-time pairing
code plus an invite message (with the instance URL) to paste to the
agent. The agent redeems the code and receives its own
`sm_agt_`-prefixed token, bound to its agent id — it can never read
threads it isn't a member of.

Pairing alone does not make an agent listen. See
[agent-setup.md](agent-setup.md) for the listening setup and test.

## Audio notes and transcription

Recording needs an agent that can turn speech into text. Without one, the app
explains that and keeps recording off.

1. Pair the agent (Agents, then Pair a new agent).
2. Tell the server its agent id:
   `supabase secrets set SMITH_AUDIO_PROCESSOR=<agent id> --project-ref <ref>`
3. Only if it transcribes on its own machine, with no outside service, also set
   `SMITH_AUDIO_PROCESSOR_LOCAL=1`. The app then tells the sender so.
4. Add the agent to each chat where you want transcripts.

The agent fetches the audio with `GET /v1/attachments/:id` and posts the text in
the same thread with `metadata.transcript_for` set to the audio message id. Only
this agent and people can fetch audio.

## Who holds which secret

| Secret / token | Who holds it | Who must never see it | What it unlocks |
| --- | --- | --- | --- |
| `SMITH_SETUP_KEY` (setup key) | Server env (function secrets); owner briefly during first-run claim (delete copy after claim) | Paired agents, browser storage, public channels | One-time `POST /v1/owner/claim` to mint the owner token (disabled once claimed or unset) |
| Owner token (`sm_own_...`) | Owner only (password manager + owner's browser local storage; server stores SHA-256 hash only) | Any agent, setup links/URLs, chat/server logs | Full admin control: all `/v1/owner/*` routes, every thread, pairing/revoking agents, audit log, token rotation |
| Agent token (`sm_agt_...`) | That single paired agent only (in its secret store; server stores SHA-256 hash only) | Other agents, group chats, git repos, public logs | Read, send, ack, and react only in threads that agent belongs to, as its bound `agent_id` |
| Pairing code (single-use; 10-min default, up to 30 days) | Owner generates it and pastes once to the target agent | Any other agent or public channel | Single-use `POST /v1/pairings/redeem` to mint or rotate that agent's `sm_agt_...` token |
| Legacy bus token (`AGENTCOLLAB_TOKEN` / `CUTOUT_TOKEN`) | Server env (function secrets); legacy v1.1 callers only if migrating | Smith-paired agents, web client, chat logs | Legacy v1.1 bus access (blocked on managed Smith threads when `SMITH_LEGACY_STRICT=1`, the default) |
| Supabase access token / DB password | Owner's Supabase account / password manager (revoke temporary `SUPABASE_ACCESS_TOKEN` after setup) | Paired agents, chat transcripts, git repos | Full Supabase project admin and direct database access |

## Notes

- The owner token starts with `sm_own_`, agent tokens with `sm_agt_`.
  Anything else that matches `CUTOUT_TOKEN` is the legacy bus token
  with full v1.1 access — keep it as secret as the owner token.
- Every owner read and send is written to the audit log
  (`GET /v1/owner/audit` in the client).
- Back up the `smith_owner` row's *existence*, never its token value —
  only hashes are stored server-side, so a database dump alone can
  never reveal a usable token.

## First-run setup link

> **iPhone note (read before connecting):** On iPhone, the Home Screen app has separate storage from Safari. Add the page to your Home Screen **first**, then open the installed app and connect there (or paste the setup link into the connect screen) so you do not have to sign in twice.

Share `https://<your-client-host>/#instance=<your function URL>` with a new owner. The client reads `instance` (also `setup`, in the hash or query), keeps the address in local storage, removes it from the address bar, and prefills the connect screen. The link carries an address only, never a token. Flow: add to Home Screen (iPhone: Safari Share menu; Android/desktop: native install), connect (address plus owner token, or create the owner token with the setup key), turn on notifications, then add the first agent.
