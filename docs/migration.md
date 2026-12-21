# Moving from WooCommerce

This guide takes a WooCommerce shop to this one: what to run, in which order, and how to read the
board that says when the DNS switch is safe. The migration board at `/admin/migration` (runtime
flag `migrationDashboard`) lists every check a move from a WordPress/WooCommerce shop has to pass
before the DNS switch, and the `migration.run_checks` tool runs the ones that have a runner.
`pnpm woo:import` brings the old shop's categories and products into this catalogue. Most of what
both read from the old shop is public — its Store API (`wc/store/v1`) and `wp/v2` — and needs no
key. One read is not: see [The WooCommerce read key](#the-woocommerce-read-key).

## The order

1. [Turn the board on](#1-turn-the-board-on).
2. [Name the old shop and the new site](#2-name-the-old-shop-and-the-new-site) — `migration.project_set`.
3. [Freeze the old shop's URLs](#3-freeze-the-old-shops-urls) — `migration.freeze_sitemap`.
4. [Set the WooCommerce read key](#the-woocommerce-read-key).
5. [Import the catalogue](#5-import-the-catalogue) — `migration.woo_plan`, then `pnpm woo:import`:
   a dry run first, then `--apply`.
6. [Keep the old addresses](#6-keep-the-old-addresses) — permalinks, trailing slashes, redirects.
7. [Images](#7-images) — `--apply` copies each product's images, hero first.
8. [Run the checks](#8-run-the-checks) — `migration.run_checks`, and fix what they find.
9. [Mail and DNS](#9-mail-and-dns).
10. [Sign off, switch, record the switch](#10-sign-off-switch-record-the-switch) — `migration.attest`.

## Where the tools run

The board only shows; it has no buttons. Every `migration.*` tool in this guide runs in the
admin's AI chat, where a write shows its plan and waits for your confirmation, or over REST as
`POST /api/v1/tools/<name>` with an API key ([`api-keys.md`](api-keys.md)). A write
(`migration.project_set`, `migration.freeze_sitemap` with `confirm`, `migration.attest`) needs
`confirm: true`; a read (`migration.status`, `migration.run_checks`, `migration.woo_plan`) does
not. Every one of them refuses while `migrationDashboard` is off.

## Reading the board

**The counter.** "Ready for DNS switch: n/m" heads the page. `m` is every **Required** row — 14
on this release. `n` is the required rows whose latest run is a **pass** that finished less than
24 hours ago and still belongs to what is there now:

- the current freeze and the current new site (`targetUrl`) — a new freeze or a new address makes
  every earlier pass stale;
- for a measured row, also the deployment it measured: on Vercel a new deploy (a new commit) makes
  its pass stale, while a sign-off survives a deploy;
- for `redirect.imported` and `redirect.active`, also the saved redirects: saving, changing or
  removing one makes their pass stale.

A **skip**, **inconclusive**, **warn**, a run that never finished and a row that never ran all
count against it, so the counter can only under-claim. `migration.status` returns the same
counter and the ids still missing.

On this release three required rows have no runner yet: `adapter.operator`, `eq.calculator` and
`media.map`. They read "not run", so the counter stops three short of `m`; those three are yours
to judge by hand until a release adds them.

**Under the counter:** the source shop, when its URLs were frozen and how many, then the
**WooCommerce import plan (dry run)** card (step 5) with the counts per action, the variations,
and the first rows that need a look, that are gone from the source, or that carry a mapping
warning.

**One card per group** — URLs, Media, SEO & Google, Data parity, Redirects, Calculator, Payment,
Mail & DNS, Performance (not a switch requirement), Adapters, Automation parity, Cutover & after —
with one row per check:

| Column | Shows |
|---|---|
| Status | the latest run: pass, warn, fail, skip, inconclusive, or "not run" |
| Check | its name, its id, a **Required** badge when it counts toward the switch, an **Often forgotten** badge, and the latest run's detail |
| Compares | what is measured on the old site ↔ what it is held against |
| Phase | `before`, `after` or `both` the switch; "sign-off" or "check + sign-off" when you settle it with `migration.attest` |
| Last run | when it finished, in UTC |

## 1. Turn the board on

The board keeps its own tables (the `Migration*` models): run `pnpm db:push` first, as the flag's
description in `/admin/features` says. Then turn on **Migration dashboard** (`migrationDashboard`)
in `/admin/features`. With the flag off `/admin/migration` answers 404; when its tables are
missing, the board says it could not read them and names `pnpm db:push`.

## 2. Name the old shop and the new site

`migration.project_set`:

```json
{ "sourceUrl": "https://old-shop.example", "targetUrl": "https://new-shop.example", "confirm": true }
```

- **`sourceUrl`** is the address WordPress is installed at, not a page: for a shop in the root,
  the bare domain, never its shop page (`/shop/`). A WordPress in a subdirectory keeps it
  (`https://example.com/shop/` is read at `/shop/wp-json/`). Give the host (www or not) that the
  old sitemap lists. An address with a query (`?`) or fragment (`#`) is refused.
- **`targetUrl`** is the new site the checks measure, stored as an origin — before the switch,
  the address the new site already answers at. `null` clears it.
- A new `sourceUrl` drops the frozen URL list: freeze again.

`mailSender` belongs here too when the new site does not send mail through Resend's defaults; see
[step 9](#9-mail-and-dns).

## 3. Freeze the old shop's URLs

`migration.freeze_sitemap` reads the old shop's sitemap (Yoast's `/sitemap_index.xml`, unless
`sitemapUrl` names another one on the source host) into the list of old addresses that
`url.parity` checks. Run it twice:

1. `{ "dryRun": true }` — crawls and returns the plan (the sitemaps read, the URLs per kind, a
   sample, the errors) and writes nothing.
2. `{ "confirm": true }` — replaces the frozen list in one transaction. It is refused unless every
   sitemap was read, and it holds at most 20,000 URLs.

The freeze also keeps a copy of the domain's SPF, DKIM, DMARC and MX records, which `dns.mail`
compares against later — so freeze **before** the domain's DNS changes. A new freeze makes every
earlier pass stale, so run the checks again after one.

## The WooCommerce read key

**What it is.** A read-only WooCommerce REST API key for the old shop, in two variables:

| Variable | Holds |
|---|---|
| `WOO_AUTH_USER` | the key's consumer key (or a WordPress user name) |
| `WOO_AUTH_PASS` | the key's consumer secret (or that user's application password) |

Create a read-only REST API key in the old shop's WooCommerce admin; read access is all it needs.
The key is sent as HTTP Basic auth, over https only, and only to the shop's `wc/v3` API — never to
its Store API or `wp/v2`. Set both variables or neither: one without the other is an error, never
read as "no key".

**What needs it.** Of the checks the board runs, only **`data.stock`** ("Every product keeps its
stock policy") reads with the key: it compares each imported product's stock policy, and a counted
product's exact count, with the old shop's `wc/v3` answer. Every other check, `data.counts` and
`data.prices` included, runs without it. One check uses it when it is there: when an old address
answers 404 itself (not behind a redirect elsewhere) and this site's product there is a draft the import created, **`url.parity`** asks
the old shop's `wc/v3` for that product's `catalog_visibility`; a product Woo hides is named a
"draft by B119" (status skip, listed apart) instead of missing. Without the key, or when the shop
refuses it, such an address stays missing: a draft is never named one by a guess. Its row in the
check's result (`firstErrors`, and the address's stored last result; the board lists no single missing
address) then says why it could not be checked: "a draft here; whether Woo hides it could not be read
(no key)", with `refused` or `read failed` in place of `no key` when the shop refused the key or could
not be read, or answered without a `catalog_visibility` the importer knows. `pnpm woo:import` needs the key too: without it a
preview does not check a new product's stock, and `--apply` with products in scope stops before
anything is read or written (`--scope categories` needs no key).

**Where to set it.** Where the code that reads it runs:

- **For the board:** where the site runs. On Vercel, add both variables to the project's environment
  and redeploy, because Vercel gives a changed variable only to new deployments; when you run
  the site yourself, put them in `.env.local`. A key in your own shell does not reach the site.
- **For `pnpm woo:import`:** the shell you run it from, or the project's `.env.local` / `.env`,
  which the script loads (`.env.local` wins).

**Without it.** `data.stock` is **inconclusive**, never a pass and never a fail, and its detail
says the site has no read key and names both variables. A half-set key and a key the shop refuses
are inconclusive too, each with its own reason. Because `data.stock` is a required check, an
inconclusive run counts against "Ready for DNS switch" until it passes with the key set.

Never commit the key: `.env.example` carries both names commented out, with no value.

## 5. Import the catalogue

**Plan it first.** `migration.woo_plan` is a dry run on a webshop site: it reads the old shop's
Store API and `wp/v2` (GETs only) and this site's categories and products, writes nothing to the
catalogue, and keeps its summary for the board's import-plan card.

```json
{ "sourcePricesIncludeVat": true }
```

`sourcePricesIncludeVat` says whether the old shop's prices include VAT. Prices are never
converted: until it is stated, every product is blocked, and so it is when it differs from this
site's `brand.policies.pricesIncludeVat`; `data.prices` compares on the basis the last plan
stated. `budgetSeconds` (10–240, default 60) bounds the read; a request from the admin chat ends
at 120 seconds, so a longer read belongs on REST.

**Then import.** `pnpm woo:import` runs from the project folder, against the database `lib/db.ts`
opens — the one `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` name, else the local file in
`DATABASE_URL` — so run it with the environment of the site you are moving to. It reads the old
shop from that database's migration project (step 2), and `--apply` with products in scope needs
the read key, and `BLOB_READ_WRITE_TOKEN` for their images (step 7).

```bash
pnpm woo:import --source-prices-include-vat yes          # dry run: reads, prints the plan, writes nothing
pnpm woo:import --apply --source-prices-include-vat yes  # writes what is in scope
```

| Argument | Does |
|---|---|
| `--dry-run` | the default: read the shop and this catalogue, print what an import would do, write nothing |
| `--apply` | write what is in scope: categories first, then products, under one audit entry |
| `--scope categories\|products\|all` | what to import; `all` by default, and `--scope categories` needs no key |
| `--only category:<Woo id>,product:<Woo id>` | only these rows; a bare id needs `--scope categories` or `products`, and an id the shop does not list stops the run |
| `--source-prices-include-vat yes\|no` | the old shop's VAT basis, as above; without it every product is blocked |
| `--json` | the report as JSON |
| `--skip-media` | write the products without their images, and need no `BLOB_READ_WRITE_TOKEN`; a later run without it fills them (step 7) |

There is no `--help`: an argument it does not know stops it before anything is read, and the
error lists the arguments it knows. An argument given twice, or `--apply` together with
`--dry-run`, stops it too.

**What `--apply` writes.** Only simple products are imported; a variable or grouped product, or
any other type, is skipped with its reason. A new category gets the old shop's slug, name,
description, address and parent. A new product gets its slug, name, address, SKU, description,
attributes, categories and price; its exact stock and stock policy from the old shop's `wc/v3`
(that is why products need the key); and a status from Woo's catalog visibility: "visible" is
created active, while hidden, shop-only and search-only products are created as drafts and wait
for you to publish them. Its images are copied as [step 7](#7-images) says. Every row is decided
again inside the transaction that writes it, and read back afterwards: a write that does not read
back as decided rolls its chunk back and stops the run. What committed before the stop is kept —
run it again. The script runs outside Next.js, so it refreshes no page: a cached page shows its
old text until its cache is renewed.

**What it never overwrites.** The importer keeps a baseline of what it wrote, so a second run can
tell which side changed:

- A row deleted here is never written again, and never created again.
- A row edited here since the last run is skipped (`localEdit`), and the edit is kept.
- A row changed both here and in the old shop since the last run is a conflict (`bothChanged`):
  nothing is written.
- A row from an earlier import that differs from the old shop, with no baseline to say which side
  changed, is a conflict (`noBaseline`).
- A row whose key another row here already holds is a conflict (`keyTaken`).
- An update never writes stock, the stock policy or the status: what sold here stays sold, and a
  product you published or unpublished here stays as you left it. Each run warns while Woo's
  visibility and the status here disagree.

A row changed only in the old shop is updated. The report lists every conflict, blocked row and
skip with its reason. `pnpm woo:import` imports categories and products only: pages, blog posts,
customers and orders are not part of it.

## 6. Keep the old addresses

**Products and categories keep theirs.** The import stores each one's old address as its
permalink (a plain WordPress address such as `?p=123` is not stored; the slug pattern applies and
the report warns). With `urls.permalinks: true` in `brand.config.ts` the site links to and serves
each one at that address, and `urls.trailingSlash: true` gives every path the trailing slash
WordPress uses. Both are off by default; [`urls.md`](urls.md) has the details.

**Everything else gets a redirect** — the cart, checkout and account pages, the feeds, and every
page or post that has no entry here. Paste a CSV (`from,to,status`) into `/admin/redirects`, which
previews it before it imports, or call the `redirects.import` tool with `dryRun: true`, then
`confirm: true`. Point every old address straight at its final destination — chains and loops
are refused — and write both paths without a `/da` or `/en` prefix.

Then run the redirect checks (step 8): `redirect.imported` follows each saved redirect,
`redirect.active` compares the saved redirects with what the site serves, `redirect.legacy-shadow`
finds frozen paths the engine's own legacy addresses would answer first, and
`redirect.permalink-collision` finds two entries that store one address. None of them writes a
redirect.

## 7. Images

`--apply` copies each product's images from the old shop into this site's own storage (Vercel
Blob, through `BLOB_READ_WRITE_TOKEN`); the new site never links to the old shop's files. An apply
that writes products stops before it reads anything when the token is not set, unless you give
`--skip-media`. `--scope categories` copies no images.

**What is copied.** The images Woo lists for the product, in Woo's order. Of each image it copies
the upload as it was before WordPress scaled it when `wp/v2` names that original, else the file
`wp/v2` or the Store API gives, and records the old addresses of its sizes on the shop's host. The
first image is the product's hero and the rest are its gallery, in the same order in the product's
image list. A variation's own image is not copied: variable products are not imported yet
(step 5).

**What is refused.** An image on another host than the shop's (a CDN), one not on https, and an
SVG are refused before any request and left out, so the next image in Woo's order becomes the
hero. A file is fetched with GETs only. A redirect is refused, not followed; so is a file over
25 MB. Its type is read from its bytes, and only JPEG, PNG, WebP, GIF and AVIF are stored. A download
that fails is left out of this run, and the next run asks for that file again. A file an earlier
run stored is not fetched again, and two images with the same bytes are stored once.

**What it never overwrites.** A product whose images were changed or removed here keeps them, on
every run, and the report names it under `mediaEditedHere` — unless they already are Woo's list,
which needs no write. While a product's images are still exactly what the import last wrote, a
run writes Woo's new list when it changed there. A product that has no images here and never had
any from the import is filled. A product Woo lists no images for, or whose images are all refused
before any request, is left as it is, images an earlier run copied included, and is not named under
`mediaEditedHere`: an empty list is never written. One whose files are all refused while they are
fetched is not written either, and the next run asks for those files again.

**What the dry run shows.** An `images:` line: how many products it would fill, replace, keep
and leave as they are, how many files are stored here already and how many it would fetch, and
the images it refuses, by reason. After an apply a second line says how many files it fetched and
uploaded, and which it refused.

The media rows (`media.map`, `media.serves`, `media.old-urls`) have no runner yet and read "not
run".

## 8. Run the checks

`migration.run_checks` runs one check per call: `{ "checkIds": ["url.parity"] }` (`url.parity` is
the default). A run sends nothing but GETs to the project's hosts and DNS queries, and writes
nothing but its own run (for `url.parity`, each URL's last result too).

| Check | What it measures | Calls |
|---|---|---|
| `url.parity` | every frozen old path on `targetUrl`, redirects followed by hand | up to 120 URLs a call |
| `url.content`, `seo.head`, `seo.product-jsonld` | the old page, read live, against the new one, for the URLs `url.parity` found — before the switch only | up to 60 URLs a call |
| `data.counts`, `data.prices`, `data.stock` | the old shop's categories, products, prices and stock against what was imported (a webshop site only) | one call |
| `redirect.imported` | each saved redirect: its status once, to its target, then 200 | up to 120 a call |
| `redirect.active`, `redirect.legacy-shadow`, `redirect.permalink-collision` | as in step 6 | one call |
| `dns.web`, `dns.ttl`, `dns.mail` | as in step 9 | one call |

A check that takes several calls returns `finished: false` and a `nextCursor`: call it again with
`"cursor": "<nextCursor>"` until `finished` is true. Each row's detail on the board says what its
latest run found.

## 9. Mail and DNS

- **`dns.ttl`** reads the zone's own TTL for the domain's apex and www records, and warns above
  300 seconds before the switch: lower it well ahead, so the switch spreads fast.
- **`dns.web`** reads what the domain that moves and its www twin resolve to, against the new
  site. Before the signed-off switch a difference is information (skip); after it, a fail. When
  `targetUrl` is a `*.vercel.app` alias, a CNAME to Vercel's edge or Vercel's documented apex
  address passes.
- **`dns.mail`** reads the sending domain (`brand.emails.from`'s) in live DNS against the records
  the freeze kept: one SPF record on the sender's Return-Path host (by default Resend's
  `send.<domain>`) that includes the sender (by default `amazonses.com`), within 10 lookups; each
  DKIM selector (by default `resend`); DMARC (`p=none` warns); and MX present and unchanged. A
  frozen record that is gone fails by name. It sends no mail.

Another sender than Resend's defaults? Name it with `migration.project_set`'s `mailSender`
(`dkimSelectors`, `spfInclude`, `spfSubdomain`), and add the old sender's DKIM selectors before
the freeze, so losing them shows. `dns.mail` reads as the worse of its DNS reading and your
sign-off on a test delivery and its spam score (`migration.attest` with the result in the note):
DNS alone never makes it a pass.

## 10. Sign off, switch, record the switch

What a machine cannot settle, you sign off with `migration.attest`:

```json
{ "checkId": "pay.test-order", "status": "pass", "note": "Order 1042, refunded", "confirm": true }
```

`status` is `pass`, `warn` or `fail`. The required sign-offs are `pay.test-order`, `cart.matrix`,
`automation.parity` and `cutover.reconciled`, plus the sign-off halves of `adapter.operator` and
`dns.mail`. A pass counts
for 24 hours on the current freeze and new site, and a deploy does not void it; a warn or a fail
stays until you sign again.

Shortly before the switch, run the checks again so every pass is under 24 hours old, and sign off
`cutover.reconciled` (checkout paused, picking frozen, last changes and payments in flight
reconciled). Then point the domain's DNS at the new site and record it: `migration.attest` with
`cutover.switched` as a pass sets the switch time, and nothing else does. From then on `dns.web`
judges a difference as after the switch (step 9); `url.content`, `seo.head` and
`seo.product-jsonld`, which read the old shop live, belong before it.
