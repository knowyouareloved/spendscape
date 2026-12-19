# Spendscape

**A small data engine in a browser tab, with a personal-finance dashboard on top.**

Import overlapping bank exports in any order, as often as you like, and you get the same
ledger: the same rows, in the same order, with the same checksum. Imports are idempotent and
commutative, every row is accounted for, every sum can show the rows it came from, and
nothing leaves the tab.

```
460 rows read  =  379 loaded  +  68 duplicates  +  13 quarantined
```

That line is the demo: three overlapping, deliberately messy exports of one account (three
formats, 13 broken rows, three genuine same-day duplicates). It comes out the same in all six
import orders.

**Live demo:** https://hiroyukisen.com/spendscape/?demo

**Privacy.** No backend: files are read in the tab and never leave it. CI loads the demo in
headless Chrome and fails on any request to another origin, from the page or the worker, and
on anything stored beyond your category corrections and display currency.
([How that is enforced](docs/DESIGN.md#known-limits).)

## What it does

- **Imports several files into one ledger.** Overlapping exports are de-duplicated as a
  multiset, so two identical coffees on one day survive and a re-import adds nothing.
- **Sets broken rows aside with one of nine reasons** (impossible date, unreadable amount,
  wrong column count, unterminated quote, a row marked declined or reverted, and four more)
  instead of dropping them, and shows them: data quality is on the page, not in a log.
- **Reads files consistently.** A file whose dates never pass the 12th cannot say whether it
  is day-first or month-first, so it borrows the answer from the other files of the ledger.
  The receipt says when a reading was assumed, and a notice names any earlier file that a
  later import caused to be read again.
- **Traces every sum.** Click a KPI, a bar, a donut slice or a recurring charge and a sheet
  shows how it was computed and the rows behind it, each with its `file:line` (row-level
  lineage). Amounts are printed to the cent, so the figures on screen add up.
- **Categorises, finds subscriptions, flags unusual charges and writes plain-language
  insights** (rules below).
- **Answers "every month by every day" without reading a row**: the ridge chart is drawn
  from one small rollup per month.

## How the engine works

```
files ─► ingest.js ─► ledger.js ─► batch.js ─► kernels.js + detect.js ─► page
         parse into    multiset     categorise   aggregates, recurring,     run strip,
         columns,      de-dup,      once per     anomalies, monthly         trace sheet,
         quarantine    canonical    distinct     footers                    the range
         bad rows      order        description
                 └──────────── src/engine/engine.js, inside one Web Worker ─────────┘
```

- **Columnar, dictionary-encoded ledger.** Dates are `Int32` day numbers, amounts are integer
  cents in a `Float64Array`, and each description is stored once with a code per row.
  Categorisation runs once per distinct description, not once per row, and a category
  correction rewrites dictionary entries.
- **Imports commute.** Row order is defined by content only and de-dup keeps
  `max(k₁, k₂)` copies of a row seen k₁ and k₂ times, so `import(A, A) = import(A)`,
  `import(A, B) = import(B, A)`, and overlapping slices rebuild the whole. A content
  checksum makes that checkable.
- **The first version is the reference.** The original row-by-row code is still in `src/`
  ([`csv.js`](src/csv.js), [`categorize.js`](src/categorize.js), [`analyze.js`](src/analyze.js)),
  unchanged. The engine reuses its category rules and formatting helpers; its parser and its
  analysis functions are run only by the tests and the benchmark, which require the engine to
  equal them to the cent on the same rows. Where the engine deliberately disagrees (the old
  parser loads `31/02/2026` and reads `12,500` as 12.50), a test named `divergence: …` shows
  both answers.
- **One worker, same engine as fallback.** If the worker cannot start, the page runs the
  identical engine in-process (`?engine=sync` forces it).

The analysis itself is deliberately simple and robust:

- **Merchants.** `"CARD PAYMENT NETFLIX.COM 4829*** 12/03"` and `"NETFLIX.COM 5521"` become
  one merchant key by stripping card boilerplate, masked numbers, dates and domains. Keyword
  rules assign a category; a correction is remembered per merchant.
- **Recurring charges.** For a merchant with 3+ charges: the median gap must match a cadence
  (weekly 7±2 days, monthly 30.4±5, quarterly 91±10, yearly 365±15), the amount must be stable
  (coefficient of variation ≤ 20%) and at least 60% of gaps on schedule. It notices price
  changes and charges that have stopped.
- **Unusual charges.** The modified z-score, `0.6745 × (x − median) / MAD`, above 3.5. Median
  and MAD are robust: a €1,299 laptop cannot inflate the baseline enough to hide itself. The
  baseline is the merchant's own history when it has 5+ charges, otherwise the category's.
- **Charts.** Hand-written SVG, no chart library; the calendar heatmap uses quantile colour
  buckets so one huge day does not wash out the year.

Why it is built this way, and what I decided not to build: [docs/DESIGN.md](docs/DESIGN.md).

## Evidence

| | |
|---|---|
| Unit and property tests | 298 tests in 11 suites, zero dependencies, `npm test` |
| Browser test | 64 checks in headless Chrome over the DevTools protocol, no install, `npm run test:browser` |
| Firefox and WebKit | 31 checks per engine and the 298 unit tests inside each, with Playwright when it is installed (optional, not in CI), `npm run test:xbrowser` |
| Benchmark gate in CI | the first version and the engine on the same 100,000 generated rows: answers equal to the cent, row and reason counts equal to the generator's, engine at least 2× faster |
| Review log | fuzzing, a browser QA pass and hand-run mutation testing; what broke and what was done about it is in [docs/REVIEW.md](docs/REVIEW.md) |

Stress test from [BENCH.md](BENCH.md) (generated by `npm run bench -- --full`; 2 cores, Node 22):

| 1,000,000 rows | first version (row objects) | engine (columns) |
|---|---:|---:|
| total, median of 3 runs | 10,558 ms | 2,327 ms |
| memory retained after the run | 299.4 MB | 69.5 MB |
| heap capped at 768 MB | ran out of memory | finished in 2,297 ms |

At the size of one person's bank history both versions are instant (BENCH.md has a 1,000-row
table). A million rows is a stress test of the design, not a use case.

## Tech

- Vanilla JavaScript (ES modules), HTML and CSS. **Zero dependencies, zero build step.**
- Engine code is DOM-free, so the same modules run in the worker, in the page and under Node.
- Automatic light/dark theme, responsive down to a 360 px phone, keyboard access to every
  chart value.
- Deployed on GitHub Pages straight from `main`.

**Browsers.** Tested in three engines with Playwright 1.63.0 on Linux: Chromium 158.0.8127.107,
Firefox 155.0 and WebKit 26.6. The repeatable run (`tests/xbrowser.mjs`) is at 1280×800 in the
light theme; phone width and the dark theme were checked by hand in all three. WebKit under Playwright
on Linux is Safari's engine, not Safari itself: Safari on macOS and iOS has not been run. CI
runs Chrome only; the Firefox and WebKit run is a manual step (below).

## Run it locally

```bash
git clone https://github.com/knowyouareloved/spendscape.git
cd spendscape
python3 -m http.server 8000   # any static server works
# open http://localhost:8000/?demo    (app, with the demo files)
# open http://localhost:8000/tests/   (test suites in the browser)

npm test                 # Node 22+, no install needed
npm run test:browser     # needs Chrome or Chromium on the machine

# optional: the same page in Firefox and WebKit. Playwright is not a dependency of the project.
npm install --no-save playwright && npx playwright install firefox webkit
npm run test:xbrowser    # without Playwright it says so and tests nothing
npm run bench            # rewrites BENCH.md; use -- --full to keep the 1M-row section
```

## Supported files

A CSV (comma, semicolon, tab or pipe) with a header row that names a date, a description and
an amount (or debit and credit) column in English or Spanish; the plain German and French
exports are read too, and up to nine lines of title text above the header are skipped. Anything
else is refused with the headers it found, not guessed at. Examples:

```csv
Date,Description,Amount
2026-03-01,MERCADONA MADRID,-42.10
```

```csv
Fecha;Concepto;Importe
01/03/2026;NOMINA ACME SL;2.650,00
```

What is not read correctly yet is listed under
[Known limits](docs/DESIGN.md#known-limits).

## Project structure

```
index.html, styles.css, styles/v2.css   UI shell and styles
src/app.js           page state, rendering, trace triggers
src/client.js        promise RPC to the engine: worker first, in-process fallback
src/worker.js        thin shell around engine.handle
src/engine/
  ingest.js          the reader's public face: scan a file, resolve it, the reason sentences
  csv-scanner.js     text in chunks → lines → records of cells (quotes, line ends)
  columns.js         header row → which column is the date, the description, the amount
  date-cell.js       one date cell → its parts; parts + a date order → a day number
  amount-cell.js     one amount cell → digits and sign; digits + a decimal mark → cents
  file-scan.js       records → candidate rows in typed columns + quarantine with reasons
  format-evidence.js what a file's own rows prove about its format, and what they leave open
  sign-rule.js       how amounts are signed: as written, by a Type column, card statement
  resolve.js         candidate rows + one reading → days, cents and receipt notes
  text.js            character codes and small helpers the readers share
  calendar.js        day numbers ↔ calendar dates
  ledger.js          multiset de-dup merge, canonical order, checksum, lineage
  batch.js           dictionary categorisation, overrides, toRows
  kernels.js         aggregates, monthly footers, row queries
  detect.js          recurring charges, anomalies, insights on columns
  engine.js          one entry point: files in, run manifest + results out
src/charts.js        SVG charts: stacked bars, donut, bar list, calendar heatmap
src/ui/              run strip + receipt, trace sheet and trace wording, the range,
                     tooltip, money formatting, CSV and message helpers
src/demo.js          the three dirty demo files and what they must add up to
src/csv.js, categorize.js, analyze.js, sample.js
                     the first version: category rules and formatting the engine reuses,
                     and the parser and analysis the engine is tested against
bench/               scale generator, benchmark checked against the first version, CI gate
tests/               11 suites (tests/suites.js), the browser test (tests/browser.mjs) and the
                     optional Firefox and WebKit run (tests/xbrowser.mjs)
docs/DESIGN.md       decisions and rejected alternatives
docs/REVIEW.md       what was thrown at the engine, what broke, what was done about it
```

## Not built (on purpose, for now)

Budgets, forecasting and an on-device categoriser are still ideas. A snapshot file you can
export and re-import is the next thing I would add; storing the ledger in the browser is
not planned (see the design notes).

## How this was built

Most of the code in this version was written with an AI coding assistant (Claude); I set the
direction. The review rounds in [docs/REVIEW.md](docs/REVIEW.md) were also run by Claude, in
separate sessions that had not seen the code being written. The design decisions and their trade-offs are recorded in
[docs/DESIGN.md](docs/DESIGN.md).

## License

MIT
