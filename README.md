# Gyaanio AdCheck

Gyaanio AdCheck is a static website served from the root of this repository via GitHub Pages.

## Pages

| File | Purpose |
| --- | --- |
| `index.html` | Home / landing page |
| `write.html` | AI listing writer: Bayut and Property Finder title and description in English and Arabic, DLD permit block, Instagram and WhatsApp copy |
| `audit.html` | Brokerage audit: check up to 50 ads in one run and download a branded A4 PDF report |
| `pricing.html` | AdCheck Pro plans and prices (Free, Agent Pro, Brokerage, Developer), founding offer, monthly or yearly, straight to Stripe Checkout |
| `account.html` | Sign in with an emailed 6 digit code, plan, usage meters, brokerage team seats, Manage billing (Stripe portal) |
| `benchmark.html` | Lead Cost Benchmark: Google or Meta spend and leads in, cost per lead against Dubai peers (10+ advertisers) or a labelled global reference, leads per AED 1,000, rule based fix plan (rest unlocks with an email), and a month by month progress chart (browser, or the Pro account when signed in). |
| `ai-visibility.html` | AI Visibility Check: asks AI assistants 4 buyer questions with live web search and scores whether a Dubai developer, project, brokerage or brand is named, recommended and described correctly. Full report unlocks with an email. |

## Running locally

The site is plain HTML, CSS and JavaScript, so there is no build step. Serve the repository root with any static file server, for example:

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000/> in your browser (`/write.html` and `/audit.html` for the other pages).

Opening the files directly with `file://` may block API requests in some browsers, so a local server is recommended.

## API

All API calls go to **Supabase Edge Functions** (project `fktqdtxlbgixvozllnbq`), which hold the server-side logic and secrets. No API keys are committed here.

| Function | Source | Purpose |
| --- | --- | --- |
| `adcheck-v2` | `supabase/functions/adcheck/index.ts` | Checks one ad (text, link and/or image) against 10 rules with Claude Haiku 5.5. Arabic and Russian ads supported. Logs every check to `adcheck_events` (no ad text stored) and enforces rate limits. |
| `adcheck-lead` | `supabase/functions/adcheck-lead/index.ts` | Lead form shown before the first PDF download. Saves to `adcheck_leads` and forwards to the CRM intake when the `ADCHECK_CRM_INTAKE_URL` secret is set. |
| `listing-writer` | `supabase/functions/listing-writer/index.ts` | Writes the listing with Claude Opus 5.5 (set `LISTING_MODEL` / `LISTING_EFFORT` secrets to change). The model writes copy only; the function builds the permit and compliance block itself, strips phone numbers, emails and links, trims titles to the portal limit and returns length, claims, off plan and price checks. Logs to `adcheck_events` with kind `listing` (no listing text stored). Limits: 30 per hour and 80 per day per visitor, 600 per day site wide. Deploy with JWT verification off, like `adcheck-v2`. |
| `benchmark` | `supabase/functions/benchmark/index.ts` (+ `lib.ts`) | Lead Cost Benchmark. No AI call. Logs every comparison to `benchmark_entries`; only rows the visitor opted in to share (`share`, unticked by default) and not `excluded` feed Dubai peer groups, one value per advertiser, shown only with 10 or more advertisers, last 12 months. Until then compares with global references in `lib.ts` (LocaliQ for Google, Superads for Meta), always labelled as not Dubai. Action `history` returns a signed in account's own entries. 30 per visitor and 2,000 site wide per day. Deploy with JWT verification off. Seed Dubai data: insert anonymised Gyaanio campaigns with `source = 'gyaanio'`, `who = 'gyaanio:<client code>'`, `share = true`. Tests: `node --experimental-strip-types tests/benchmark.lib.test.ts` and `tests/benchmark.mock.test.mjs`. |
| `adcheck` | (v1, kept for rollback) | The original 7 rule text only checker. |
| `aivis` | `supabase/functions/aivis/index.ts` (+ `lib.ts`) | AI Visibility Check. Engines switch on by secret: `ANTHROPIC_API_KEY` (Claude, always on), `OPENAI_API_KEY` (ChatGPT), `PERPLEXITY_API_KEY` (Perplexity), `GEMINI_API_KEY` (Gemini); optional `OPENAI_MODEL`, `PERPLEXITY_MODEL`, `GEMINI_MODEL`. Logs to `aivis_events`, rate limited (4 per IP per hour, 8 per day, 300 site wide per day). |
| `aivis-lead` | `supabase/functions/aivis-lead/index.ts` | Unlock form for the full AI visibility report. Saves to `aivis_leads` and forwards to the CRM when `AIVIS_CRM_INTAKE_URL` is set. |

| `pro-auth` | `supabase/functions/pro-auth/index.ts` | AdCheck Pro accounts: email code sign in (sent with Resend, secret `RESEND_API_KEY`, optional `PRO_EMAIL_FROM`), `me`, profile, brokerage team invites. |
| `pro-billing` | `supabase/functions/pro-billing/index.ts` | Public price list, Stripe Checkout and customer portal for signed in owners, and admin only `grant` / `revoke` (header `x-admin-token` = secret `PRO_ADMIN_TOKEN`) to switch a plan on by hand for payments taken outside Stripe. |
| `stripe-webhook` | `supabase/functions/stripe-webhook/index.ts` | Verifies the Stripe signature (`STRIPE_WEBHOOK_SECRET`) and keeps `pro_accounts` in step with subscriptions. Each event is processed once. |

Tables are created by `supabase/migrations/20261209_adcheck_events_and_leads.sql` and `supabase/migrations/20261216_aivis_events_and_leads.sql`. Rule names, sources and the rules date live in the `RULES` list at the top of the check function: update that list and `RULES_VERSION` when DLD rules change.

## AdCheck Pro (paid plans)

**Hidden until the trade licence (17 Dec 2026):** no public page links to `pricing.html` or `account.html` (both noindex, out of the sitemap), and the free limits are off unless the secret `PRO_PAYWALL=1` is set. To relaunch: set `PRO_PAYWALL=1`, add the Stripe secrets, and put the Pricing and Sign in nav links back.

Plans, prices and allowances live in one place: `supabase/functions/_shared/plans.ts`. Free visitors get 20 ad checks a day (single and audit ads together), 10 listings a day and 2 AI visibility checks a month during the launch period (planned later: 3, 5 and 1), counted per hashed IP. Signed in pages send the session token in the `x-pro-token` header (added by `assets/pro.js` to every function call); a paid plan then uses its monthly allowance instead, shared by the whole brokerage team. A 429 with `upgrade: true` makes `assets/pro.js` show the upgrade box. All functions share `_shared/plans.ts` and `_shared/pro.ts` through relative imports, so the one line raw GitHub import deploy pattern keeps working.

Tables: `supabase/migrations/20261217_adcheck_pro.sql` (`pro_accounts`, `pro_login_codes`, `pro_sessions`, `pro_usage`, `pro_billing_events`), service role only.

Stripe secrets: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO_MONTH`, `STRIPE_PRICE_PRO_YEAR`, `STRIPE_PRICE_BROKERAGE_MONTH`, `STRIPE_PRICE_BROKERAGE_YEAR` (optional), `STRIPE_PRICE_SEAT_MONTH`, `STRIPE_PRICE_SEAT_YEAR` (optional), `STRIPE_FOUNDING_COUPON` (optional, 50% off forever, first 20 accounts), `STRIPE_AUTOMATIC_TAX=1` (optional, once VAT is set up in Stripe). Webhook events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed`. Until `STRIPE_SECRET_KEY` is set, the pricing page buttons open WhatsApp instead, and plans are switched on with `grant`.

Manual grant example (Ziina link, bank transfer or a comp account):

```bash
curl -X POST https://fktqdtxlbgixvozllnbq.supabase.co/functions/v1/pro-billing \
  -H "content-type: application/json" -H "x-admin-token: $PRO_ADMIN_TOKEN" \
  -d '{"action":"grant","email":"agent@brokerage.ae","plan":"pro","days":30,"note":"Ziina payment 17 Dec"}'
```

Deploy `pro-auth`, `pro-billing` and `stripe-webhook` with JWT verification off, like the other AdCheck functions.

## Deployment

Every push to `main` triggers `.github/workflows/pages.yml`, which uploads the repository root with `actions/upload-pages-artifact` and publishes it with `actions/deploy-pages`. The `.nojekyll` file tells GitHub Pages to serve files as-is without Jekyll processing.

Live site: <https://adcheck.gyaaniomedia.com/>

## PDF reports

`assets/report-pdf.js` builds the A4 portrait "Ad Compliance Report" in the browser with pdfmake (`assets/vendor/pdfmake.min.js`) and saves it as a real PDF file on desktop and phone. It embeds Poppins and Playfair Display from `assets/fonts`, puts the dark Gyaanio Media logo (`assets/gyaanio-logo-dark.png`) at the top and the Gyaanio mark (`assets/gyaanio-mark.png`) as a diagonal watermark at about 6 percent opacity on every page, with the footer and page number. Table headers repeat on each page and rows never split.

## Tests

```bash
node tests/v2.mock.test.js
```

AdCheck Pro: `deno test tests/pro.lib.test.ts` (plans, allowance cycles, Stripe signature and subscription mapping), `deno test --allow-env --allow-net --allow-read tests/pro.flow.test.ts` (the real pro-auth, pro-billing, stripe-webhook and adcheck-v2 handlers against in memory mocks of the database, Stripe, Resend and Anthropic), and `node tests/pro.mock.test.js` (pricing, sign in, checkout, account, upgrade box, at desktop and phone sizes).

Front end check for v2 with the backend mocked (no API spend): image upload, 10 rules with sources, creative fixes, the lead form before the PDF on both pages, and repeat downloads skipping the form, at desktop and phone sizes.

```bash
node tests/writer.mock.test.js
```

Listing writer front end with the function mocked: validation, sale, rent and off plan forms, English and Arabic output, counters, checks, history, the lead gate after 2 free listings (copy and payload), and GA4 events, at desktop and phone sizes. With `LIVE_FN=http://localhost:8000/` it sends requests to a locally served `listing-writer` instead.

```bash
node tests/aivis.mock.test.js
deno test tests/aivis.lib.test.ts
```

AI Visibility Check: the page with both functions mocked at desktop and phone sizes (score, question matrix, competitors, locked report, unlock and lead payload, returning visitor, rate limit), and unit tests for the questions, name matching and scoring.

```bash
node tests/audit.test.js
```

Runs a five ad audit on `audit.html` against the live function in headless Chromium, checks the counts, fine exposure, print layout and copy, and saves screenshots and a PDF to `tests/screenshots`.

```bash
node tests/pdf.test.js
```

Checks one sample ad and a five ad audit on desktop and phone viewports, downloads both PDF reports, verifies A4 size, footer, disclaimer and page numbers on every page and no dashes in copy, then renders each page to PNG in `tests/screenshots` (needs `pdftoppm`, `pdfinfo` and `pdftotext`).
