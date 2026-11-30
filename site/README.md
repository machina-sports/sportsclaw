# Personal homepage and developer-site relocation plan

**Goal:** Serve the SportsClaw homepage, guide, Creators, Privacy, Terms, and developer docs from one static site image.

**Architecture:** nginx serves the B2C HTML and assets directly. VitePress builds the developer site with `/opensource/` as its base. The site does not proxy the hosted application, billing endpoints or relay.

**Stack:** Existing HTML/CSS/JavaScript, VitePress, nginx, Docker and node:test. No new framework, package or service.

## Scope and sequence

1. Add `test/site-routing.test.mjs` using the repository's node:test framework. Run it before changing the migration contract and record the failing cases. Cover the static image, canonical paths, asset references, safe legacy redirects and preserved installer. Provide optional loopback-only HTTP assertions for the built image.
2. Add the approved B2C page to `site/landing/index.html`, with only its required fonts, licenses, wordmarks and provenance under `site/landing/assets/`. Preserve approved design and copy. Change its developer links to `/opensource/`. The static creators page lives at `site/landing/creators/index.html` and reuses the same fonts by absolute `/assets/` paths.
3. Update `docs/.vitepress/config.mts` and custom theme links for `/opensource/`. Preserve the current developer homepage, terminal artwork, docs navigation, theme and motion. Keep reveal content visible if the observer cannot attach. Update generated `llms.txt` and copied agent instructions.
4. Update `site/Dockerfile` and `site/nginx.conf`: copy the B2C files to the web root, place the compiled developer site below `/opensource/`, and remove the draft root/backend proxy. Preserve query strings in redirects. Keep unknown URLs as 404s and do not expose application or administrative endpoints.
5. Run source tests, the engine TypeScript build and the offline VitePress build. Stage the existing installer without executing it. Build the real Dockerfile and verify its HTTP routing, assets, content, redirects and error behavior. Review both pages in desktop/mobile and light/dark modes. Use existing checks rather than introducing dependencies.
6. Obtain an independent Opus review of the actual candidate and resolve code blockers. Scan the staged diff for accidental credentials, private paths and unrelated files. Commit only the reviewed site changes and tests. Prepare a draft PR description; publishing, merge and deployment require separate approval.

## URL contract

- `/`: B2C homepage, served locally. GET/HEAD only.
- `/assets/*`: B2C static assets, never a backend proxy.
- `/creators/`: static creators page from `site/landing/creators/index.html`, exact URL only, GET/HEAD only. No form, script or tracking.
- `/creators`: permanent redirect to `/creators/`, keeping the query string. Other paths below `/creators/` (including `/creators/index.html`) are 404s.
- `/privacy/` and `/terms/`: static policy pages with self-canonical URLs. Exact routes, GET/HEAD only, no scripts, forms, or tracking. Both pages link home and to each other.
- `/privacy` and `/terms`: permanent redirects to the slash URL, keeping the query string. `/privacy/index.html`, `/terms/index.html`, other paths below them and look-alikes (`/privacyx`, `/terms.html`) are 404s. No prefix or regex locations match them.
- `/opensource/`: developer homepage and nested docs.
- `/opensource`: permanent redirect to `/opensource/`.
- `/open-source` and `/open-source/*`: permanent compatibility redirects to `/opensource/` and corresponding descendants.
- `/docs` and `/docs/*`: permanent redirects into the developer site.
- Existing root documentation prefixes and standalone documentation pages: permanent redirects to their matching `/opensource/` paths.
- `/install.sh`: same installer bytes as `/opensource/install.sh`.
- `/how-it-works/`: public, indexable consumer guide from `site/landing/how-it-works/index.html` (canonical `https://sportsclaw.gg/how-it-works/`). Exact URL only, GET/HEAD only, no script or form. `/how-it-works` permanently redirects to the slash URL with its query; other paths below it and look-alikes are 404s. It carries an editorial **historical example** (NBA, Knicks vs. Pacers Game 6, May 31, 2025, Pacers 125–108; points off turnovers 34–13, fast-break points 25–10) sourced from NBA.com's Nightly Pulse recap. It is not a captured chat or a live demo; no captured demo exists. Don't add times, causal claims or figures not in the source.
- `/llms.txt`: first-party site summary and navigation from `site/landing/llms.txt`, exact URL, GET/HEAD only. It links the developer index, which stays at `/opensource/llms.txt`.
- `/sitemap.xml`: from `site/landing/sitemap.xml`; lists `/`, `/how-it-works/`, and `/creators/`. `robots.txt` is unchanged (none is served).

### Homepage first question

The homepage offers three starter questions. Without JavaScript, both chat channels open with the default question. With JavaScript, selecting a starter updates the question in every chat link without changing recipients or sending a message. There is no clipboard action or client telemetry. All five pages use a native disclosure menu on mobile.
- `/favicon.svg`: retain the existing site icon.
- Unknown pages and backend routes: 404, not a catch-all homepage.

## Local verification

```sh
node --test test/site-routing.test.mjs
npm run build
SPORTSCLAW_SITE_OFFLINE=1 npm run docs:build
```

Stage `scripts/install.sh` into the built docs and copy that output into ignored `site/html/`, as the existing site workflow does. Build with `docker build -f site/Dockerfile site`. Start only a disposable, loopback-bound container and pass its URL through `SPORTSCLAW_SITE_URL` to run the HTTP checks. Do not run the installer or send channel messages.

## Production release blockers

**This candidate is not approved for production.** The homepage shows only the existing Free and Pro ($12/month) plans, with qualitative usage (a daily allowance on Free, more daily usage on Pro) and no numeric caps or tier-gated features. This change does not alter backend quotas, subscriptions, billing or entitlements. Before merge/release, verify that the live entitlements and the `/upgrade` checkout match the Pro price and the plan copy, or obtain an explicitly approved copy change. A source comment or a successful site build is not entitlement enforcement.

The creators page is informational: it says applications aren't open and links only to the chat entry (`/#start-chat`). Before any creator applications open, approved privacy, terms and creator/disclosure policies, and their real destinations, are required; do not add an application form, tracking or payout terms until then.

### Policy publication checks

The policies cover the website, official chats, and iPhone app. They do not cover self-hosted copies or attest to App Store availability. Check the text against production and the exact iOS release build before publication.

- [ ] Confirm approval of the exact policy text and any effective-date requirements.
- [ ] Verify the production data flows match the privacy page: web request logs, the theme preference in local storage, messaging identifiers (Telegram IDs, WhatsApp numbers), messages and uploads, stored chat context and preferences, usage/diagnostics, and Stripe plan/transaction status and IDs.
- [ ] Verify which AI providers are used and how: what each receives, whether inputs are used for model training, and their retention. Add retention periods, training and sale/share statements, processing locations or a provider list only once verified.
- [ ] Confirm whether analytics or other tracking exist anywhere on the hosted service, and disclose them, along with the rights available in the regions served and how requests (access, correction, deletion, verification) are actually handled.
- [ ] Confirm the 18+ eligibility rule and whether any regional or dispute terms are needed.
- [ ] Verify web/chat billing separately: Stripe price and cadence, terms before purchase, renewal, `/billing` cancellation, end of access, and refund handling.

iOS release checks for the exact build being submitted:

- [ ] Data and labels: inventory what that exact iOS build collects and sends; App Store privacy labels and the privacy page match it.
- [ ] AI recipients: name each third-party AI recipient of personal data, what it receives, and confirm it provides equivalent protection for that data.
- [ ] Consent: verify in the build that explicit permission is asked before any personal data is sent to a third-party AI provider, that refusing sends nothing, and that withdrawal works and stops further sending.
- [ ] Deletion: if accounts can be created, in-app account deletion works end to end, with only legally required records kept.
- [ ] Purchases (only if a subscription is offered): StoreKit products and prices come from the store, the paywall shows price/period and links the live privacy and terms URLs, restore purchases works, and manage/cancel opens Apple's subscription settings. Confirm the terms text matches; no fixed iOS price in the drafts.
- [ ] Review: complete Apple's age-rating questionnaire separately from the 18+ service rule. Explain how to test read-only markets. Use Apple's standard EULA unless a custom one is approved.
- [ ] Confirm the live policy URLs in App Store Connect and in the app.

The existing `.github/workflows/build-site.yml` supports a site-only `workflow_dispatch`; an engine/npm release is not required. Dispatch and deployment are outside this change's authorization. Before an eventual deployment, record the current image digest. After deployment, verify the exact running image and the URL contract above; retain the previous digest for rollback.

## Excluded

No runtime changes, pricing enforcement, live account checks, database changes, provider/channel credentials, chat sends, DNS changes, public PR creation, push, merge, deployment or package publication. No generated build output, dependency symlinks, private research or unrelated worktree changes belong in the commit.
