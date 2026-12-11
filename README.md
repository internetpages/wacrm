# wacrm — open-source WhatsApp CRM

> Free, MIT-licensed, self-hosted CRM for WhatsApp® — shared inbox,
> contacts, sales pipelines, broadcasts, and no-code automations on the
> official WhatsApp Business API. Fork it, brand it, host it.

**Website and docs: [wacrm.tech](https://wacrm.tech)** ·
[Docs](https://wacrm.tech/docs) ·
[Compare with Kommo, Trengo, Chatwoot and others](https://wacrm.tech/alternatives) ·
[Guides](https://wacrm.tech/blog)

<p align="center">
  <a href="https://www.hostinger.com/web-apps-hosting?REFERRALCODE=WACRMHOST">
    <img src="./.github/assets/hostinger-deploy.png" alt="Ship your Node.js app in one click — Deploy to Hostinger" width="900">
  </a>
</p>

[![License: MIT](https://img.shields.io/badge/License-MIT-violet.svg)](./LICENSE)
[![CI](https://github.com/ArnasDon/wacrm/actions/workflows/ci.yml/badge.svg)](https://github.com/ArnasDon/wacrm/actions/workflows/ci.yml)
[![Next.js 16](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)](https://nextjs.org)
[![Supabase](https://img.shields.io/badge/Supabase-Postgres%20%2B%20Auth-3ecf8e?logo=supabase)](https://supabase.com)
[![Stars](https://img.shields.io/github/stars/ArnasDon/wacrm?style=social)](https://github.com/ArnasDon/wacrm/stargazers)

This repo is the product — clone or fork it to run your own CRM. The
website, self-host docs and comparison guides are at
[wacrm.tech](https://wacrm.tech).

> **Based on [ArnasDon/wacrm](https://github.com/ArnasDon/wacrm)** —
> this repository is a fork of wacrm by Arnas Donauskas, used under the
> MIT License. It adds an OpenWA channel (WhatsApp Web gateway via
> [rmyndharis/OpenWA](https://github.com/rmyndharis/OpenWA)) and
> DeepSeek / Gemini / OpenRouter AI providers. See [Credits](#credits-and-license).

> **Not to be confused with** the WACRM Chrome extension, the WACRM
> Shopify app or wacrm.net. Those are separate products with a similar
> name; this project is the open-source one at wacrm.tech.

## How wacrm compares

| | wacrm | Hosted WhatsApp CRMs (Kommo, Trengo, respond.io, WATI) |
|---|---|---|
| Licence | MIT, free | Proprietary subscription |
| Where your data lives | Your own Supabase project | The vendor's cloud |
| Per-seat fees | None | Usually per seat or per plan tier |
| WhatsApp connection | Official Business API (Cloud API) | Official Business API |
| Public API | Included | Often limited to higher plans |

Detailed, sourced head-to-heads, including where each competitor is
the better pick: [wacrm vs Kommo](https://wacrm.tech/blog/wacrm-vs-kommo) ·
[vs Trengo](https://wacrm.tech/blog/wacrm-vs-trengo) ·
[vs Chatwoot](https://wacrm.tech/blog/wacrm-vs-chatwoot) ·
[vs respond.io](https://wacrm.tech/blog/wacrm-vs-respond-io) ·
[vs WATI](https://wacrm.tech/blog/wacrm-vs-wati) ·
[vs Interakt](https://wacrm.tech/blog/wacrm-vs-interakt) ·
[best open-source WhatsApp CRMs](https://wacrm.tech/blog/best-open-source-whatsapp-crm)

## What you get out of the box

- **Shared inbox** on the official WhatsApp Business API — multiple
  agents working one number, per-conversation assignment, status, and
  notes.
- **Contacts + tags + custom fields**, CSV import, deduplication.
- **Sales pipelines** (Kanban) with deals linked to conversations.
- **Broadcasts** with Meta-approved templates, delivery + read
  tracking, per-recipient variable substitution.
- **No-code automations** — triggers on inbound messages, new
  contacts, keywords, or schedule; conditional branches, waits,
  tags, webhooks. Visual builder.
- **Voice notes** — with a Gemini or OpenAI key, inbound voice notes are
  transcribed (Urdu, Punjabi, English, mixed), shown in the inbox and
  answered by the bot; over 5 minutes or 10 MB, or on failure, the bot asks
  the customer to type.
- **AI reply assistant** — bring your own OpenAI, Anthropic, DeepSeek, Gemini or OpenRouter key
  (stored encrypted; no per-seat AI fee, your data stays yours).
  One-click AI-drafted replies in the inbox, plus an optional
  auto-reply bot with a per-conversation cap and clean human handoff.
  Add a **knowledge base** (FAQs, policies, product docs) and it
  answers from your own content — hybrid retrieval (Postgres full-text,
  or semantic pgvector when an embeddings key is set).
- **Website sync** — point the knowledge base at your own website and it
  reads your pages (sitemap + links), keeps them up to date on a schedule,
  and the bot can answer with a "Full details: <link>". See
  [Website sync](#website-sync-for-the-knowledge-base).
- **Real-time dashboard** — response times, daily volume, pipeline
  value, cross-module activity feed.
- **Team accounts** — invite teammates by link, role-based access
  (owner / admin / agent / viewer), ownership transfer. Every install
  is account-scoped, so one shared inbox can be staffed by a whole
  team. Solo use stays single-user with zero setup.
- **Account management** — email, password, avatar, global sign-out.
- **Public REST API** (`/api/v1`) with scoped, revocable API keys —
  build your own automations on top of your CRM. See
  [docs/public-api.md](./docs/public-api.md).
- **MCP server** — drive your CRM from Claude, Cursor, and other AI
  assistants over the [Model Context Protocol](https://modelcontextprotocol.io).
  Read-only by default, opt-in writes. See [docs/mcp.md](./docs/mcp.md)
  (server in [`mcp-server/`](./mcp-server)).

## Website sync for the knowledge base

**Settings → AI → Knowledge base → Website sources.** Add your site's
start URL (for example `https://internetpages.pk/`) and the bot answers
from what your pages say, without copying them into documents by hand.

**How it works**

1. **Discovery.** Reads `robots.txt` and obeys it (rules for
   `wacrm-website-sync`, else `*`). Uses the sitemap you give, else the
   ones listed in `robots.txt`, else `/sitemap.xml`, `/sitemap_index.xml`
   or `/wp-sitemap.xml`; sitemap index files (WordPress, Yoast, Rank
   Math) are followed. It also follows links on your pages, same site
   only (`www.` and the bare domain count as one), up to 3 clicks deep.
   URLs are normalised — no `#fragment`, no tracking parameters
   (`utm_*`, `gclid`, `fbclid`…), no trailing slash — so each page is
   stored once.
2. **Filters.** *Only include* and *Exclude* path patterns, one per line:
   `/blog/` covers everything under `/blog`, `*` matches any text, a
   trailing `$` matches the end. Exclude wins. New sources start with
   WordPress-style excludes (`/blog/`, `/tag/`, `/author/`, `/cart/`,
   `/checkout/`, `/my-account/`, `/wp-admin/`…). Any synced page can be
   excluded from future syncs from its list; that also takes it out of
   the bot's knowledge at once.
3. **Fetching.** User agent `wacrm-website-sync/1.0`; 15 s per request;
   2 MB per page; `text/html` only; 2 requests at a time with a short
   pause between batches; a failed page is retried once and a bad page
   never fails the whole sync.
4. **Extraction.** Keeps `<main>` / `<article>` when the page has one;
   drops scripts, styles, menus, the site header and footer, and cookie
   banners. Tables become rows like `Woo Cloud 1 | 1 GB RAM | Rs.
   2,850/mo`; "Starting at" and "Renews at" stay next to their prices;
   text in pricing cards and tabs (even hidden ones) is kept. The title
   is the page's `<h1>`, else its `<title>`. A page with almost no text
   (built only with JavaScript) is listed as *No content*.
5. **Storing.** Each page is a read-only knowledge document keyed by its
   URL. A page whose text has not changed is skipped (content hash):
   nothing is re-embedded. A changed page is re-chunked (~800-token
   chunks with overlap) and only the chunks whose text changed are
   embedded again. A page that disappears from the site, or answers
   404/410, is marked *Removed* and leaves the bot's knowledge at once;
   it is deleted 30 days later. Manual documents are never touched by a
   sync, and win over website pages when they disagree.
6. **Answering.** Retrieval searches manual and website documents
   together (keyword search works without an embeddings key). Each
   excerpt reaches the bot tagged with its source, so it can add "Full
   details: <link>" for a website page.

**Running it**

- *Sync now* starts a sync at once (owners and admins only; one sync
  per website at a time). The card shows found / added / updated /
  unchanged / removed / failed counts and each failed URL with its error.
- *Daily* and *Weekly* schedules, and syncs that need more than one
  slice of time, are run by the cron `GET /api/ai/website-sync/cron`
  with the `x-cron-secret: $AUTOMATION_CRON_SECRET` header (the same
  secret as `/api/automations/cron`; see [docs/openwa.md](./docs/openwa.md#the-cron-broadcasts-need-it)
  for crontab lines). Every 10 minutes is plenty:

  ```cron
  */10 * * * * curl -fsS -H "x-cron-secret: $AUTOMATION_CRON_SECRET" http://localhost:3000/api/ai/website-sync/cron > /dev/null
  ```

  Without the cron, *Sync now* still works for sites that finish in one
  slice (about 4 minutes, `WEBSITE_SYNC_SLICE_MS`), but schedules never
  run and the 30-day clean-up of removed pages does not happen.
- Apply migration `069_ai_website_sync.sql` first.

**Safety and limits**

- Only `http`/`https`. Every request and every redirect is checked:
  redirects may not leave your site, and hosts that resolve to private,
  loopback, link-local or cloud-metadata addresses are refused (the same
  guard as outbound webhooks). DNS rebinding between the check and the
  connection is not prevented.
- Up to 10 websites per workspace and 1,000 pages per website (200 by
  default). When the page limit stops discovery, pages past it are not
  marked removed.
- Pages that need JavaScript to show their text, pages behind a login,
  PDFs and other files are not read.
- Website text is third-party content to the bot: it is told never to
  follow instructions found in excerpts.

## Why fork this?

This is a **template**, not a product. Forking means you get:

- **Full ownership** — your code, your Supabase project, your domain,
  your data. No SaaS lock-in, no seat pricing, no trust dance.
- **Full customisation** — add the fields your team needs, remove the
  modules you don't, redesign anything. The stack is boring on
  purpose (Next.js + Supabase + Tailwind) so the learning curve is
  short.
- **Zero ops to start** — [Hostinger](https://www.hostinger.com/web-apps-hosting?REFERRALCODE=WACRMHOST)
  Managed Node.js deploys a fork in a few clicks. No Docker, no
  Kubernetes, no infra team needed.
  ([See below ↓](#-deploy-on-hostinger-recommended))
- **Real security primitives** — token encryption (AES-256-GCM), RLS
  on every table, HMAC-verified webhooks, CSP, rate limiting, CI
  typecheck/build on every PR.

Not a framework. Not an SDK. A concrete, working CRM you can stand up
in an afternoon and make yours.

## Quick start

```bash
# Fork on GitHub first: https://github.com/ArnasDon/wacrm → Fork
git clone https://github.com/<your-username>/wacrm.git
cd wacrm
npm install
cp .env.local.example .env.local   # fill in Supabase + Meta creds
npm run dev
```

Open <http://localhost:3000>. You'll be redirected to `/login` (or
`/dashboard` if already signed in).

The UI ships in English, Korean, Brazilian Portuguese and Spanish — set
`NEXT_PUBLIC_APP_LOCALE` to `en`, `ko`, `pt` or `es` in `.env.local`
(catalogues live in `messages/`).

Prefer containers? See [docs/docker.md](./docs/docker.md) for the
Dockerfile + Docker Compose setup.

## 🚀 Deploy on Hostinger (recommended)

<p align="center">
  <a href="https://www.hostinger.com/web-apps-hosting?REFERRALCODE=WACRMHOST">
    <img src="./.github/assets/hostinger-deploy.png" alt="Ship your Node.js app in one click — Deploy to Hostinger" width="1000">
  </a>
</p>
<p align="center">
  <a href="https://wacrm.tech/docs/deployment-hostinger">
    <img src="https://img.shields.io/badge/Step--by--step_guide-wacrm.tech%2Fdocs-111?style=for-the-badge" alt="Step-by-step guide" height="44">
  </a>
</p>

**wacrm is built to run on [Hostinger](https://www.hostinger.com/web-apps-hosting?REFERRALCODE=WACRMHOST).**
It's the path we test, document, and recommend — and the fastest way
to get a production-grade CRM live without owning a VPS or a
Kubernetes cluster.

### Why Hostinger?

| | |
|---|---|
| **One-click Git deploy** | Connect your fork, push to `main`, Hostinger builds and ships it. No SSH, no Docker, no CI to wire up — this repo's own `main` deploys this way. |
| **Managed Node.js** | Next.js 16 (App Router, server actions, ISR) runs out of the box on [Premium, Business, and Cloud](https://www.hostinger.com/web-apps-hosting?REFERRALCODE=WACRMHOST) shared plans. You don't manage Node versions, processes, or reverse proxies. |
| **Free SSL + free domain** | Automatic Let's Encrypt on your custom domain (or a free one included with annual plans). HTTPS is on by default — required for the WhatsApp Business webhook. |
| **Global CDN + LiteSpeed** | Static assets cached at the edge, dynamic routes served from LiteSpeed. Snappy dashboards out of the box, no Cloudflare setup required. |
| **Env vars + logs in hPanel** | Set `SUPABASE_*`, `WHATSAPP_*`, and `ENCRYPTION_KEY` from the panel — no `.env` on the server. Live application logs in the same UI. |
| **DDoS protection + daily backups** | Built-in, no add-ons. The webhook endpoint is a public target — having protection at the edge matters. |
| **Cheaper than a VPS** | Plans start at a few dollars a month — order-of-magnitude less than a comparable managed Node.js host, and you don't pay extra for the database (that's Supabase). |
| **24/7 human support** | Live chat support in 20+ languages — useful when your CRM is the thing your team relies on to talk to customers. |

### The 60-second version

1. **Fork** this repo on GitHub.
2. In **hPanel → Websites → Create**, pick **Node.js** and connect
   your fork.
3. Paste your Supabase + Meta env vars into hPanel.
4. Push to `main`. Hostinger builds and serves it. Done.

Full walkthrough with screenshots:
**[wacrm.tech/docs/deployment-hostinger](https://wacrm.tech/docs/deployment-hostinger)**.

> _Note: wacrm is MIT-licensed and runs anywhere Node.js does
> (Vercel, Railway, your own VPS). Hostinger is recommended, not
> required._

## Documentation

Full self-host documentation — Supabase migrations, WhatsApp Business
API config, and production deploy — lives at
**[wacrm.tech/docs](https://wacrm.tech/docs)**.

Key pages:
- [Getting started](https://wacrm.tech/docs/getting-started)
- [Supabase setup](https://wacrm.tech/docs/supabase-setup)
- [WhatsApp setup](https://wacrm.tech/docs/whatsapp-setup)
- [Environment variables](https://wacrm.tech/docs/environment-variables)
- [Deploy on Hostinger](https://wacrm.tech/docs/deployment-hostinger)
- [Architecture](https://wacrm.tech/docs/architecture)
- [Troubleshooting](https://wacrm.tech/docs/troubleshooting)
- [WhatsApp connection troubleshooting](./docs/whatsapp-connection-troubleshooting.md)
  — what each "Save Configuration" error means, and the Meta code /
  trace id to quote to Meta support
- [Several WABAs on one deployment](./docs/multi-waba.md) — one Meta
  App or several; how `META_APP_SECRET` takes a comma-separated list
- [Auth emails](./docs/auth-emails.md) — what Supabase must allow so
  confirmation and password-reset links come back to *your* domain
  instead of `localhost:3000`, and how `/auth/callback` handles them

## Stack

- **App** — Next.js 16 (App Router), React 19, TypeScript, Tailwind v4.
- **Data** — Supabase (Postgres + Auth + Storage + RLS).
- **WhatsApp** — Meta Cloud API (official WhatsApp Business API), or
  the OpenWA gateway (see [`docs/openwa.md`](./docs/openwa.md)).

## Contributing

This is a template, not a collaborative product — the expected flow is
fork → customise → deploy, **not** upstream contribution. Bug reports
and security issues are welcome; feature PRs often belong in your fork
rather than here. Details in
[`CONTRIBUTING.md`](./CONTRIBUTING.md) and
[`.github/SECURITY.md`](./.github/SECURITY.md).

## Credits and license

This project is built on
**[wacrm](https://github.com/ArnasDon/wacrm)** by Arnas Donauskas,
released under the MIT License. The original copyright notice and
permission notice are kept unchanged in [`LICENSE`](./LICENSE), as the
MIT License requires; they apply to all copies and substantial portions
of this software, including the changes made in this fork.

Changes in this fork include:

- the OpenWA channel (QR connect, inbound/outbound messages, reactions,
  echo handling, paced broadcasts), which talks to a separately run
  [OpenWA](https://github.com/rmyndharis/OpenWA) gateway over its REST
  API and webhooks. OpenWA is not bundled here; it is distributed under
  its own license, see its repository;
- DeepSeek, Gemini and OpenRouter AI providers and a configurable
  embeddings provider.

[MIT](./LICENSE). Fork it, brand it, host it.
