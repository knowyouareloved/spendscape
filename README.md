# Spendscape

> **Moved.** Spendscape is now developed in [Scott-Summers](https://github.com/knowyouareloved/Scott-Summers/tree/main/spendscape), beside Tokyo Comps and the forecasting studies. The page is at https://hiroyukisen.com/Scott-Summers/spendscape/. A ledger you kept on your device at the old address opens there with the same passphrase; once saved there, open it there. This repository keeps the history and gets no new features.

**A small data engine in a browser tab, with a personal-finance dashboard on top.**

Drop in the CSV files your bank gives you, overlapping, in any order, as often as you like. You
get one ledger: every row is accounted for, every sum can show the rows it came from, and
nothing leaves the tab. No backend, no build step, no runtime dependencies.

**Live demo, with sample files: https://hiroyukisen.com/spendscape/?demo**
· a year in Tokyo, in yen: https://hiroyukisen.com/spendscape/?demo=tokyo

![The dashboard with the demo files: the import summary, four totals, a chart of every month by day, spending by month and by category](docs/dashboard.png)

## Two minutes with the demo

1. **Open the line at the top** (*Parse, Dedupe, Categorise, Aggregate*). The demo is three
   overlapping exports of one account, in three formats, with broken rows left in:
   `460 rows read = 379 loaded + 68 duplicates + 13 quarantined`. Each quarantined row is
   there with its file, its line and the reason.
2. **Click *Spending*, or any bar or slice.** A sheet shows how the number was computed and the
   rows behind it, and adds them up again.
3. **Look at the forecast.** Every month is a range, and under it stands what the same method
   would have said about the past months, misses included.
4. **Correct a category** in the table at the bottom. Every row of that merchant and every chart
   follow, and the same list takes the correction back. (Learning needs merchants with similar
   names, which the demo does not have: [three lines that show it](#learning-from-corrections).)
5. **Then try your own file** (*New file*, or drop it on the page).

## Privacy

Files are read in the tab and are never uploaded. When the tab closes, only your settings are
left (category and company corrections, currency, and whether learning is off). If you choose *Keep on this
device*, the files and settings are stored in the browser, encrypted with your passphrase, and
nothing readable is stored at all. CI checks this in headless Chrome: it fails on any request to
another origin, from the page or its worker, and it searches everything the site has stored for
the content of the demo files.
What that does not cover is written down too: [known limits](docs/DESIGN.md#known-limits), and
[what the encryption protects against and what it does not](docs/DESIGN.md#9-keeping-the-ledger-between-visits-the-vault-and-the-snapshot-file).

## How the engine works

```
files ─► ingest.js ─► ledger.js ─► batch.js ─► kernels.js + detect.js ─► page
         parse into    multiset     categorise   + forecast.js              run strip,
         columns,      de-dup,      once per     aggregates, recurring,     trace sheet,
         quarantine    canonical    distinct     anomalies, monthly         the ridges,
         bad rows      order        description  footers, forecast          the forecast
                 └──────────── src/engine/engine.js, inside one Web Worker ─────────┘
```

- **Columns and a dictionary.** Dates are `Int32` day numbers, amounts are integer cents in a
  `Float64Array`, and each distinct description is stored once with a code per row. Categories
  are worked out per distinct description, not per row.
- **Imports commute.** Row order depends on content only, and a row seen k₁ and k₂ times in two
  files is kept `max(k₁, k₂)` times. So importing a file twice adds nothing, two identical
  coffees on one day survive, and every import order gives the same ledger and the same checksum.
- **Bad rows are set aside, not dropped**, with one of nine reasons. A file whose dates never
  pass the 12th cannot say whether it is day-first, so it borrows the answer from the other
  files, and the receipt says when a reading was assumed.
- **The first version is the reference.** Its row-by-row code is still in `src/`
  ([`csv.js`](src/csv.js), [`categorize.js`](src/categorize.js), [`analyze.js`](src/analyze.js)),
  unchanged. Tests and the benchmark require the engine to equal it to the cent on the same rows;
  where the engine disagrees on purpose, a test named `divergence: …` shows both answers.

The analysis is deliberately simple. A charge is **recurring** when a merchant's payments come at a
steady interval and a steady amount. It is **unusual** by the modified z-score (median and MAD, so
one laptop cannot hide itself by moving the average). The **forecast** adds the bills that fall
due to the median of everything else; its ranges come from how far it missed in the past, and
should hold 8 times in 10. It knows no trend and no season.

Why it is built this way, and what was rejected: [docs/DESIGN.md](docs/DESIGN.md).

## Learning from corrections

A merchant is compared with the ones you have corrected, by the words in its name, rare words
counting more. If one is close enough it takes that category; otherwise nothing happens. One
switch turns it off, and only your corrections are stored, never what was learned. To see it,
save this as a `.csv`, import it, and file the first shop under Groceries: the second follows,
marked *learned*, and the mark opens the reason.

```csv
Date,Description,Amount
2026-03-09,CONSUM 4521 VALENCIA,-21.50
2026-03-07,CONSUM 7702 LEON,-12.00
2026-03-05,TALLER RUIZ,-90.00
```

On invented statements with vocabulary the threshold was not tuned on, scored on merchants
nobody corrected (`npm run bench:learn`, 60 people, 95% intervals):

| corrections | word list alone | with learning | changes that are right |
|---:|---:|---:|---:|
| 10 | 38.5% | 39.5% (+0.8 to +1.3 points) | 99.8% |
| 50 | 42.4% | 45.9% (+3.2 to +3.9) | 97.0% |
| 100 | 47.3% | 52.9% (+5.2 to +5.9) | 96.6% |

It is a modest gain, and nearly all of it is other branches of a shop already corrected. The
statements are invented, and how much it helps on real ones has not been measured
([method, rivals and limits](docs/DESIGN.md#10-learning-categories-from-corrections)).

## Upstream: the companies behind the shops

A card shows which companies on the Tokyo Stock Exchange your money went to, and what their latest annual
report says. Try it with the [Tokyo demo](https://hiroyukisen.com/spendscape/?demo=tokyo): one invented
person's year at real shops.

![The Upstream card in the Tokyo demo: how much of the spending went to listed companies, one line per company with its latest figures and next year's ranges](docs/upstream.png)

- **The figures** come from my other project, [Tokyo Comps](https://github.com/knowyouareloved/tokyo-comps),
  which reads them from filings with Japan's financial regulator. They are a file in this repository, checked and
  copied before publishing. The page asks no other site, and nobody learns where you shop.
- **A shop is matched by name**, from a list written by hand, in Japanese and Latin script. A name that is not
  certain becomes a question and is in no sum until you say yes. So does every name in a ledger without any Japanese in it: abroad the same name can be another company's. Each match shows the words it rests on, and you
  can change it.
- **How often is that right?** On 103 lines written after the rules were fixed, 58 were counted for the
  right company, 6 were missed and 2 were counted wrongly. The other 37 were rightly left out or asked about,
  except one question that was not needed. The person who wrote the list wrote the lines too, and no real statement was
  available, so expect worse on yours.
- **Two forecasts that do not touch.** One is yours, at that company, from your rows. The other is the company's,
  from its reports: a range that comes with its record. Such ranges held about 7 times in 10 where they were built to
  hold 8, so read them as somewhat too narrow. Whether one says anything about the other was not tested, so the card claims nothing. It
  shows no share prices and gives no advice.

How it works and what was rejected: [docs/DESIGN.md](docs/DESIGN.md#15-upstream-from-a-merchant-to-the-company-behind-it).

## Keeping a ledger

Off by default. *Keep on this device* stores the ledger in the browser under a passphrase;
*Snapshot file* writes the same thing to one encrypted file that opens on any device.

- **The files are saved, not the numbers.** Unlocking replays them through the engine and compares
  row count, checksum and totals with what was saved. The page says that they are identical, or
  shows both as an error. There is no stored ledger format to migrate.
- **WebCrypto only**: AES-256-GCM under a random key, which the passphrase wraps
  (PBKDF2-HMAC-SHA-256, 600,000 rounds). The format is documented byte by byte.
- **There is no recovery** for a forgotten passphrase, and the page says so first.
- **It protects stored bytes**, as on a lost laptop. It does not protect against malware, a weak
  passphrase or someone at the unlocked tab, and after an erase the browser may leave the
  encrypted bytes on the disk for a while.

## Evidence

| | |
|---|---|
| Unit and property tests | 627 tests in 23 suites, `npm test`, nothing to install |
| The real page in Chrome | 229 checks, `npm run test:browser` |
| Firefox and WebKit | 50 checks in each, and the unit tests inside both, `npm run test:xbrowser` |
| Attacks on the kept ledger | 81 checks over three engines: tabs closed in the middle of a save, two tabs at once, a full disk, the browser's profile searched for the passphrase, `npm run test:vault` |
| Accessibility | axe-core on eleven states of the page, two sizes, light and dark: 0 violations, and contrast measured from pixels where axe cannot decide, `npm run test:a11y` |
| Against the first version | 100,000 generated rows: equal to the cent, the same rows and reasons counted, and at least 2× faster, `npm run bench:check` |
| Fuzz | 2,000 generated cases on every pull request (import orders, encodings, the encrypted round trip): no rule broken, `npm run fuzz` |
| Do the tests notice a bug? | Of small bugs planted at random, 120 of 133 were caught (90.2%, 95% interval 84.0 to 94.2), and after the reviews 64 of 75 (85.3%, 75.6 to 91.6). Version 2 had 84.2% (80.8 to 87.2): the intervals overlap, so this is no proof of progress. `npm run mutate`, [how it was drawn](docs/DESIGN.md#14-how-correctness-is-checked) |
| Forecast and learning | 1,800 simulated households and 60 invented people, neither of them real statements, `npm run bench:forecast`, `npm run bench:learn` |
| The forecast, written twice | A second version in Python, written from the design document, gives the same result field for field on 51 fixed calls and on 3,400 random ledgers ([in Tokyo Comps' lab](https://github.com/knowyouareloved/tokyo-comps/tree/main/lab)) |
| Types | JSDoc checked by `tsc`, 0 errors in the code of versions 2 and 3, `npm run typecheck` |
| What reviews found | [docs/REVIEW.md](docs/REVIEW.md) |

Stress test from [BENCH.md](BENCH.md) (generated by `npm run bench -- --full`; 2 cores, Node 22):

| 1,000,000 rows | first version (row objects) | engine (columns) |
|---|---:|---:|
| total, median of 3 runs | 11,881 ms | 2,689 ms |
| memory retained after the run | 299.4 MB | 70.3 MB |
| heap capped at 768 MB | ran out of memory | finished in 2,328 ms |

At the size of one person's bank history both versions are instant (BENCH.md has a 1,000-row
table). A million rows is a stress test of the design, not a use case.

Once a ledger is open, the same file chosen again costs 8 ms at 100,000 rows and one category
correction 9 ms, where version 2 took 116 and 23 (medians of runs taken in turn; BENCH.md has
the tables, and what version 3 does more slowly than version 2).

## Run it locally

```bash
git clone https://github.com/knowyouareloved/spendscape.git
cd spendscape
python3 -m http.server 8000   # any static server; then open http://localhost:8000/?demo

npm test                      # Node 22+, nothing to install
npm run test:browser          # needs Chrome or Chromium
```

`typecheck`, `test:a11y` and `mutate` need `npm ci` (a type checker, axe-core and a mutant generator;
the page ships none of them), and `test:xbrowser` and `test:vault` need Playwright, which is not a dependency:
`npm install --no-save playwright && npx playwright install chromium firefox webkit`.
`npm run bench` rewrites BENCH.md (`-- --full` keeps the 1,000,000-row part), and `npm run mutate`
takes about an hour (`-- --n=40` for a quick one).

**Browsers.** Tested on Linux in Chromium 158, Firefox 155 and WebKit 26.6 (Playwright 1.63.0).
That WebKit is Safari's engine, not Safari: Safari on macOS and iOS has not been run, and neither
has a real phone.

## Supported files

A CSV (comma, semicolon, tab or pipe) with a header row that names a date, a description and
an amount (or debit and credit) column in English or Spanish; the plain German and French
exports are read too, and up to nine lines of title text above the header are skipped. Anything
else is refused with the headers it found, not guessed at. The file may be UTF-8, UTF-16,
Windows-1252 (what many European banks still write) or Shift-JIS; the receipt says when the encoding was a
guess. Examples:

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
index.html, styles.css, styles/   the page
src/app.js, src/ui/               rendering, one module per card, sheet or dialog
src/client.js, src/worker.js      the page's door to the engine: a worker, or the same engine in-process
src/engine/                       bytes → rows → ledger → results; engine.js is the entry point
src/vault/                        the encrypted container, its storage, and the check on every restore
src/csv.js, categorize.js, analyze.js, charts.js
                                  the first version: the reference, and the parts still in use
data/companies.json               company figures copied from Tokyo Comps, with a checksum beside it
tests/, tools/, bench/            suites and browser tests; mutation, fuzz and types; benchmarks and studies
docs/DESIGN.md                    decisions, rejected alternatives, formats, known limits
docs/REVIEW.md                    what reviews found and what was done about it
```

Every module starts with a comment that says what it does and why.

## What the workflows may write

| Workflow | Starts | Writes |
|---|---|---|
| CI | every push and pull request | nothing |
| Deep checks | by hand | nothing; results are attached to the run |
| Copy company figures | by hand | a new branch and a pull request with `data/companies.json`, never `main` |

## Not built

Budgets, syncing between devices (the snapshot file is how a ledger moves), and trends or seasons in
the forecast. [Known limits](docs/DESIGN.md#known-limits) lists what is read wrongly or not at all.

## Reviews

What the review rounds found, and what nobody has checked, is in
[docs/REVIEW.md](docs/REVIEW.md#version-3).

## License

MIT
