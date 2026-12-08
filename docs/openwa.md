# OpenWA channel (connect WhatsApp by QR)

An account can connect its WhatsApp number in one of two ways:

- **Meta Cloud API**: the official WhatsApp Business Platform (see the README).
- **OpenWA**: a self-hosted, **unofficial** gateway
  ([rmyndharis/OpenWA](https://github.com/rmyndharis/OpenWA)) that links the
  number as a WhatsApp Web device by scanning a QR code. No Meta app, WABA
  or template approval is needed, and the number can be restricted or banned.

Each account uses one channel. An account can switch only while it has no
conversations and no open broadcast.

## Before you connect a number

Read the section **"Before you connect a number — please read"** in
[OpenWA's README](https://github.com/rmyndharis/OpenWA#readme) before you
link anything. In short:

- WhatsApp looks for unofficial automation, so the risk of a restriction or
  ban is never zero. Use a **dedicated number you can afford to lose**, never
  your main personal or business number.
- **Warm up** a new number for several days: ordinary two-way chats with
  saved contacts and a profile photo before any volume.
- **No first messages to batches of strangers.** Cold-messaging numbers that
  never wrote to you is the quickest way to get restricted.
- **Pace your sends.** This stack turns on OpenWA's per-session daily cap
  (`SEND_PACING_ENABLED=true`), and wacrm spaces broadcast messages 20 s apart.
- Message **opted-in recipients** only: replies, support, updates people expect.
- **Keep the official API as a fallback** for anything critical (logins,
  payments, order flows).
- **Datacenter IPs get flagged** more than residential ones; where OpenWA
  runs matters.
- A restricted number can only be **appealed through WhatsApp**. Neither
  OpenWA nor wacrm can lift a restriction.
- **Not for regulated use** (healthcare, finance, large commercial
  messaging): use Meta's official Cloud API there.

The Settings screen repeats these points and asks for an explicit
acknowledgement before it connects.

## Run wacrm and OpenWA together

`docker-compose.openwa.yml` runs two services on one Docker network:

| Service  | Container   | Reaches the other at                        |
| -------- | ----------- | ------------------------------------------- |
| `wacrm`  | (generated) | OpenWA at `http://openwa:2785`              |
| `openwa` | `openwa-api`| wacrm's webhook at `http://wacrm:3000/api/openwa/webhook` |

OpenWA runs the published image `ghcr.io/rmyndharis/openwa` with the
`whatsapp-web.js` engine, `RESOLVE_LID_TO_PHONE=true`,
`SEND_PACING_ENABLED=true` and `AUTO_START_SESSIONS=true`. Its webhook SSRF
guard stays on; only the host `wacrm` is allow-listed through
`SSRF_ALLOWED_HOSTS`. Supabase stays external, as with `docker-compose.yml`
(see [docker.md](./docker.md)).

### Steps

1. Apply every Supabase migration (the README covers this). The OpenWA
   channel needs `061_openwa_channel.sql`, `062_broadcast_deferred.sql` and
   `066_whatsapp_config_channel_guard.sql` (makes the channel and session
   columns writable by the server only).

2. Create `.env.local` from the template and fill in the required values:

   ```bash
   cp .env.local.example .env.local
   ```

   - `NEXT_PUBLIC_SITE_URL`: the URL **browsers** use, e.g.
     `https://crm.example.com` or `http://localhost:3000`.
   - `AUTOMATION_CRON_SECRET`: needed for broadcasts (see [The cron](#the-cron-broadcasts-need-it)).
   - Leave `OPENWA_API_KEY` for step 5. `OPENWA_BASE_URL` and
     `OPENWA_WEBHOOK_BASE_URL` are set by the compose file.

3. Build and start both services:

   ```bash
   docker compose -f docker-compose.openwa.yml --env-file .env.local up --build -d
   ```

   `HOST_PORT` moves wacrm's published port (default 3000);
   `OPENWA_HOST_PORT` moves OpenWA's (default 2785, bound to `127.0.0.1`
   only).

   **Production: pinning the OpenWA image is required.** Without
   `OPENWA_IMAGE` the compose file pulls `ghcr.io/rmyndharis/openwa:latest`,
   so any rebuild or `docker compose pull` can move you to an OpenWA
   release wacrm was not tested against. Set
   `OPENWA_IMAGE=ghcr.io/rmyndharis/openwa:<version>` in `.env.local` and
   change it deliberately.

   The OpenWA container is named `openwa-api` (`container_name` in the
   compose file). OpenWA's own standalone `docker-compose.yml` uses the
   same name, so the two cannot run on one host: stop and remove a
   standalone OpenWA install first, or rename the container in
   `docker-compose.openwa.yml` (and use that name in the `docker exec` /
   `docker logs` commands below).

4. Wait until both are healthy:

   ```bash
   docker compose -f docker-compose.openwa.yml ps
   ```

5. Read OpenWA's admin key. OpenWA writes it on its first boot:

   ```bash
   docker exec openwa-api cat /app/data/.api-key
   ```

   The file has no trailing newline, so the shell prompt follows the key on
   the same line: copy only the key. Put it in `.env.local` as
   `OPENWA_API_KEY=...` and recreate wacrm so it reads it:

   ```bash
   docker compose -f docker-compose.openwa.yml --env-file .env.local up -d --force-recreate wacrm
   ```

   The same key signs you in to OpenWA's own dashboard at
   `http://localhost:2785`. Treat it like a password.

6. In wacrm, as an account admin: **Settings → WhatsApp →
   Connect with QR (OpenWA)**, read the risk notice, tick the
   acknowledgement, press **Connect** and scan the QR with the phone
   (WhatsApp → Settings → Linked devices → Link a device). A pairing code
   is offered as an alternative.

   Connecting by QR removes any Meta Cloud API credentials saved on the
   account. To go back to Meta later: **Disconnect** the QR number, choose
   **Meta Cloud API** and save the credentials again. Either switch is
   allowed only while the account has no conversations and no scheduled or
   sending broadcast.

### Without the compose file

Run OpenWA however you like (its own `docker-compose.yml` works) and set,
for wacrm:

| Variable                  | Value                                                    |
| ------------------------- | -------------------------------------------------------- |
| `OPENWA_BASE_URL`         | Where wacrm reaches OpenWA, e.g. `http://localhost:2785`  |
| `OPENWA_API_KEY`          | OpenWA's admin key (`/app/data/.api-key`)                 |
| `OPENWA_WEBHOOK_BASE_URL` | Optional. Where OpenWA reaches wacrm, when that differs from `NEXT_PUBLIC_SITE_URL` |

All three are **server-only**: never give them a `NEXT_PUBLIC_` prefix. The
webhook URL is built from `OPENWA_WEBHOOK_BASE_URL` when it is set (and then
from nothing else), otherwise from `NEXT_PUBLIC_SITE_URL`; never from request
headers. If that address is private (`localhost`, a LAN IP, a Docker service
name), OpenWA's SSRF guard refuses it at registration: add the host to
OpenWA's `SSRF_ALLOWED_HOSTS` rather than turning the guard off. For
OpenWA, also set `ENGINE_TYPE=whatsapp-web.js`, `RESOLVE_LID_TO_PHONE=true`
and `SEND_PACING_ENABLED=true`.

## The cron (broadcasts need it)

OpenWA has no webhook for bulk-send progress, so broadcasts are driven by
wacrm's automations cron, `GET /api/automations/cron`:

- An account has **at most one open OpenWA batch** at a time. A batch holds
  up to **100** recipients, sent 20 s apart, so a full batch takes about
  35 minutes.
- Each cron run reads the open batches (marking recipients sent, failed or
  deferred) and, for an account whose batch has finished, submits the
  **next batch of up to 100**. A campaign advances **one batch per cron
  run** at most.
- Recipients that OpenWA's daily cap refused are marked deferred and
  resubmitted by a cron run a day later.

Without the cron, a broadcast sends its first batch and then stops. Run it
**every minute** (every 5 minutes is the most you should allow; the gap
between batches is up to one interval). Runs are idempotent, so running it
more often only makes results land sooner.

The route is protected by a shared secret. Set `AUTOMATION_CRON_SECRET` in
`.env.local` (any long random string, e.g. `openssl rand -hex 32`) and send
it in the `x-cron-secret` header. Without the variable the route answers
503; with a wrong header, 401.

Nothing inside the containers is scheduled. Use any external scheduler,
for example a host crontab. **cron does not read `.env.local`**, so a bare
`$AUTOMATION_CRON_SECRET` in a crontab line is empty and every run gets
401: the broadcast sends its first batch and stops. Put the secret in the
crontab itself (crontab variable lines are plain `NAME=value`, no quotes
or `export`):

```cron
AUTOMATION_CRON_SECRET=paste-the-same-value-as-in-.env.local
* * * * * curl -fsS -H "x-cron-secret: $AUTOMATION_CRON_SECRET" http://localhost:3000/api/automations/cron > /dev/null
```

or read it from `.env.local` on each run (adjust the path):

```cron
* * * * * curl -fsS -H "x-cron-secret: $(grep '^AUTOMATION_CRON_SECRET=' /path/to/wa-crm/.env.local | cut -d= -f2-)" http://localhost:3000/api/automations/cron > /dev/null
```

The port is wacrm's published port: `3000` unless you set `HOST_PORT`
(step 3), in which case use that value. Check a line by running its curl
by hand with `-i`: it must answer 200, not 401 or 503.

On Windows, a Task Scheduler task repeating every minute that runs the same
request (`curl.exe` ships with Windows) does the job; a hosted pinger or
Vercel Cron works too. If you use flows, schedule `GET /api/flows/cron` the
same way.

## Backups

OpenWA keeps everything in its data volume, `wacrm-openwa_openwa-data`
(mounted at `/app/data`): its SQLite database, the admin key `.api-key`,
and the **WhatsApp session auth** under `sessions/`. Losing the volume
logs the number out: you scan the QR again, and you need a new admin key
in `.env.local`. Back it up, for example with OpenWA stopped:

```bash
docker compose -f docker-compose.openwa.yml stop openwa
docker run --rm -v wacrm-openwa_openwa-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/openwa-data.tgz -C /data .
docker compose -f docker-compose.openwa.yml start openwa
```

The backup holds a live WhatsApp login: store it like a password. wacrm's
own data (contacts, conversations, messages) lives in Supabase and is backed
up there. Never run `docker compose ... down -v` unless you mean to delete
the session.

## Manual end-to-end check (dedicated test number)

Run this on a **dedicated test number**, never a real one, after every
change to the OpenWA channel. Record each line as pass or fail (in the PR
description when it is for a PR).

| # | Step | Expected result | Pass / fail |
| - | ---- | --------------- | ----------- |
| 1 | Create two accounts with two logins (e.g. "Hosting" and "Charge Store"). Sign in as each. | Each login sees only its own account; neither sees the other's inbox, contacts or settings. | [ ] |
| 2 | In one account: Settings → WhatsApp → Connect with QR (OpenWA). Try Connect without ticking the acknowledgement, then tick it and connect. | Connect stays refused until the acknowledgement is ticked. Then a QR image appears and the status shows "Waiting for scan". | [ ] |
| 3 | Scan the QR with the test phone (Linked devices → Link a device). | Status moves to "Connected" without a page reload, and the connected number is shown. | [ ] |
| 4 | From another phone, send a text to the test number. | The message appears in the inbox, under a contact created with that phone number. | [ ] |
| 5 | With AI auto-reply on and a knowledge-base entry, ask a question it covers. | The AI answers from the knowledge base. | [ ] |
| 6 | Ask for a human. | The conversation is handed off: AI stops replying and the conversation is flagged for an agent. | [ ] |
| 7 | Trigger a flow with buttons. | The customer gets a numbered text menu; replying "2" advances the flow along the second option. | [ ] |
| 8 | Send an image larger than 1 MiB to the test number. | It arrives in the conversation and displays. | [ ] |
| 9 | Reply from the CRM and watch the ticks. | Ticks go sent → delivered → read as the customer receives and opens it. | [ ] |
| 10 | Type a reply on the test phone itself, in the same chat. | The reply appears in the CRM conversation as outbound, and AI auto-reply pauses for that conversation. | [ ] |
| 11 | Send a small broadcast to 3 opted-in numbers, with the cron running every minute. | All 3 receive it, about 20 s apart; the broadcast ends as sent with 3 sent recipients. | [ ] |
| 12 | After row 11, open each of the 3 recipients in the inbox. | The broadcast created no new conversations and no outbound "phone reply" rows for them, and AI auto-reply is still on for any existing conversation with them (no flow run was paused). | [ ] |
| 13 | React to a customer's message from the CRM (e.g. 👍). | The reaction shows on the customer's phone; the CRM does not add it again as if the customer had reacted. | [ ] |
| 14 | On the test phone, delete one of its own sent messages for everyone. | No "[revoked]" (or other placeholder) message appears in the CRM conversation, and AI auto-reply is still on for it. | [ ] |
| 15 | Trigger a flow that sends a large video (tens of MB) and then waits for a reply. | The customer receives the video; the flow run stays active (not "paused by agent") and AI auto-reply stays on. | [ ] |
| 16 | Settings → WhatsApp → Disconnect, and confirm. | Status shows disconnected; the linked device disappears from the phone's Linked devices; new messages no longer arrive. | [ ] |
| 17 | On an idle account (no conversations, no scheduled or sending broadcast) whose QR number is disconnected: choose Meta Cloud API and save valid Meta credentials. | The save succeeds and the account is on Meta (Meta form, connection test passes). With a conversation in the account, or a broadcast sending, the same save is refused with a message saying why. | [ ] |

## Troubleshooting

- **Connect fails with "NEXT_PUBLIC_SITE_URL is not set…"** (or names
  `OPENWA_WEBHOOK_BASE_URL`): that variable is missing or not an http(s)
  URL. `NEXT_PUBLIC_SITE_URL` is inlined at build time, so rebuild after
  changing it.
- **Connect fails with a gateway error**: check `OPENWA_BASE_URL` and
  `OPENWA_API_KEY`, and `docker logs openwa-api`. A webhook URL that OpenWA
  rejects as internal means its host is missing from `SSRF_ALLOWED_HOSTS`.
- **Messages send but nothing comes in**: OpenWA cannot reach the webhook.
  From the OpenWA container, `curl -s -o /dev/null -w '%{http_code}' -X POST
  http://wacrm:3000/api/openwa/webhook` should print `400` (an empty
  payload), not a connection error.
- **A broadcast stops after the first 100**: the cron is not running, or its
  secret is wrong (see [The cron](#the-cron-broadcasts-need-it)).
- **The session drops after a restart**: the data volume was lost or
  recreated (see [Backups](#backups)); connect again.
