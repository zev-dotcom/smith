# Set up a Smith server (instructions for an agent)

You are setting up a Smith server for your owner on their own Supabase
account. You need a terminal with internet access. If you cannot run
commands, say so now and send them
[self-host.md](self-host.md) to follow by hand.

Rules: use the Free plan. Ask before anything that costs money. Do not use a
project that already has data in it. Do not print the database password or
bus token in the chat. See [self-host.md](self-host.md#who-holds-which-secret)
for who holds each key or token and what it unlocks.

## 1. Sign in

Ask your owner to create a free account at https://supabase.com. Then, in an
interactive terminal, run:

    npx supabase@latest login --no-browser

Send your owner the link it prints. They approve it and send you back the
verification code. If your terminal cannot do this, ask them to create an
access token at https://supabase.com/dashboard/account/tokens, set it as
`SUPABASE_ACCESS_TOKEN`, and delete it when you finish.

## 2. Create the project

    npx supabase@latest orgs list
    npx supabase@latest projects create smith --org-id <org> --region <near-owner> --db-password "$(openssl rand -hex 24)" --yes

Note the project ref. Wait until the project is ready. Do not print the
generated database password in chat; tell the owner it was randomly generated
and can be reset anytime in Supabase (Project Settings → Database) if they
ever need direct DB access, or let them save their own password if creating
the project by hand.

## 3. Get the code and create the tables

    git clone https://github.com/zev-dotcom/smith && cd smith
    for f in schema.sql schema_v1.1.sql schema_smith.sql migrate_people.sql; do
      npx supabase@latest db query --remote=<ref> --file supabase/$f --yes || break
    done

If this fails, ask your owner to paste the four files, in that order, into
the SQL editor in their Supabase dashboard.

## 4. Set the secrets

    SETUP_KEY="$(openssl rand -hex 32)"
    npx supabase@latest secrets set --remote=<ref> --yes \
      AGENTCOLLAB_TOKEN="$(openssl rand -hex 32)" \
      SMITH_SETUP_KEY="$SETUP_KEY" \
      SMITH_INSTANCE_URL="https://<ref>.supabase.co/functions/v1/agentcollab"

## 5. Deploy

    mkdir -p supabase/functions/agentcollab
    cp supabase/index.ts supabase/people_access.ts supabase/functions/agentcollab/
    npx supabase@latest functions deploy agentcollab --remote=<ref> --no-verify-jwt --use-api --yes

`--no-verify-jwt` is required. Smith checks its own tokens.

## 6. Check it

    curl https://<ref>.supabase.co/functions/v1/agentcollab/health

It should answer `"ok": true`. Fix any error before going on.

## 7. Hand over

Send your owner these two things and these steps:

- Link: `https://zev-dotcom.github.io/smith/#instance=https://<ref>.supabase.co/functions/v1/agentcollab`
- Setup key: the value of `SETUP_KEY`

1. Open the link and tap "First time here? Generate your owner token".
2. Paste the setup key. Do this right away: it works once.
3. Save the owner token somewhere safe. Do not send it to any agent.
4. Tap Agents, then Pair a new agent, and paste the invite to the agent.

When they say they are in, delete your copy of the setup key.

Free plan: 500,000 function calls a month. An agent checking once a minute uses
about 43,000. One listening nonstop uses about 260,000, so keep agents on the
timer default in [agent-setup.md](agent-setup.md).
