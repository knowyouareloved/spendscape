# Design notes

Why Spendscape's engine looks the way it does. Each section is a question, what I chose,
what I rejected, and the evidence. Numbers marked *(BENCH.md)* are produced by
`npm run bench`; the rest are one-off measurements made while designing.

## 1. Why keep the old code at all?

v1 was about 950 lines of JavaScript working on row objects on the main thread, and it was
correct for one clean file. I kept every v1 function unchanged (`src/csv.js`,
`src/categorize.js`, `src/analyze.js`) and made it the **oracle**: the engine has to agree
with it. The engine still calls v1's category rules, merchant key and formatting helpers, so
there is one copy of those; v1's parser and analysis functions are run only by the tests and
the benchmark.

"Agree" means two different things:

- **Compute parity is strict.** Given the same accepted rows, every kernel equals its v1
  function to the cent, in the same key and array order (`tests/kernels.test.js`,
  `tests/detect.test.js`, and `bench/check.mjs` at 100,000 rows).
- **Ingest parity holds only on clean input.** On messy input v1 is wrong, so the new
  parser deliberately disagrees, and each disagreement is a test named `divergence: …`
  that shows v1's answer next to the new one (`tests/ingest.test.js`). Examples: v1
  loads `31/02/2026`, reads `12,500` as 12.50, loses every row after a stray quote,
  drops unusable rows without counting them, and loads a row whose debit and credit cells
  are both filled as the difference of the two (the engine quarantines it).

Compute parity has a few named exceptions too, where v1 has a bug the kernels do not copy:
a merchant whose key is literally `constructor` makes v1 throw, override values that are not
categories are ignored, and the month-over-month insight leaves out a trailing partial month
(an export that stops on the 7th otherwise reports "Housing fell 100%"). Each has a test.

Rejected: fixing v1 in place. That would have moved the oracle while building against it.

## 2. Why columns and a dictionary?

A bank statement repeats itself. The 1M-row benchmark input has 225,771 distinct
descriptions (a generator setting, and BENCH.md also sweeps it). Storing each description
once and a `Uint32` code per row means categorisation (the regexes in `merchantKey`) runs
once per distinct description, and a category correction rewrites a few dictionary entries
instead of re-categorising every row.
At 1M rows the engine finishes in about a quarter of v1's time and keeps under a quarter of
the memory; with the heap capped at 768 MB v1 runs out of memory and the engine finishes
*(BENCH.md)*. That run is a stress test of the design: at the size of one person's bank
history the first version was already instant.

## 3. Why integer cents in a Float64Array?

Floats of currency units give sums that depend on row order, which breaks any claim that
import order does not matter. Integer cents are exact. `Int32Array` was the obvious
container and it is wrong: amounts are stored ×100 for every currency, so a single ¥21.5M
row is 2.15 billion and overflows it silently. A `Float64Array`
holds integers exactly up to 2⁵³ and was as fast for the group-bys when I tried both. Ingest
refuses amounts above 100,000,000,000.00, so sums of cents stay exact in practice.

## 4. Why multiset de-dup with max-count semantics?

A CSV has no transaction ids, so de-dup has to work from content, and two identical
coffees on one day are real. The row key is (day, cents, description); if a key appears
k₁ times in the ledger and k₂ times in a new file, the ledger keeps max(k₁, k₂). That
single rule gives all three properties I wanted, and `tests/ledger.test.js` checks each:
`merge(A, A) = merge(A)`, `merge(A, B) = merge(B, A)`, and overlapping slices of a file in
any order rebuild exactly that file.

Order had to come from content too. My first idea was to sort by (day, file, line), but
"file" is an arrival index, so two import orders would disagree. Canonical order is day,
then description, then cents, and the ledger's dictionary is kept sorted so the merge is a
numeric two-pointer pass and the raw columns are identical for any import order. Lineage
(source file and line) is kept per row but is not part of the checksum.

## 5. Why does every rejected row get a reason?

The headline is an identity, not a speed: **rows read = loaded + duplicates + quarantined**,
for every file, always. A row that cannot be used is set aside with its line number, raw
text and one of nine reason codes, and the page shows them.

`rows read` is computed as accepted plus quarantined, so the identity cannot fail and is not
the evidence. The evidence is that `rows read` equals an independent count of the data rows:
the generator's own count for the demo's 460 rows and for a 100,000-row dirty benchmark file,
and a line-by-line count for the fixtures. The benchmark gate also compares the reasons with
the kinds of dirt the generator wrote. The receipt on the page shows each reason in the
engine's own words (one table of sentences, `REASONS` in `src/engine/ingest.js`).

## 6. What if a file cannot say how to read itself?

A file whose dates never pass the 12th does not show whether it is day-first or month-first,
and a column of `1,234` does not show whether the comma is a decimal mark. Deciding per file
with a silent default is wrong: one export cut into 1–12 January and 9–28 January is then
read two ways, lands rows in December and de-duplicates nothing, while both import orders
still agree with each other, so a commutativity test passes.

Each file reports whether its date order and decimal mark were decided by its own rows.
The same holds for where a two-digit year stands and for the sign rule: whether amounts are
signed as written, take their sign from a `Type` column, or belong to a card statement that
writes charges without a minus sign. A card statement is recognised only by something the
file shows: a `Purchase` or `Sale` on an unsigned amount, a "payment, thank you" line with a
minus where the other amounts mostly have none, credits marked `CR` beside unsigned charges, or
the header row of an American Express, Apple Card or Discover export; the receipt says which. A file that only looks like one (no
minus anywhere and a few payment lines) is read as one, says "assumed", and lends nothing.
An undecided file borrows from decided files (same header row first; date order also from
any decided day/month file), and when a later import settles an earlier file, that file is
re-read and the ledger rebuilt, so grouping and order still cannot change the result. If
nothing decides, the default is used and the receipt says so in amber. When a re-read changes
an earlier file's reading, the page says so in a line that stays in view under the top bar,
because numbers already on screen have moved. A rebuild happens only when a reading really changes, not on
every import. The cost is memory: the engine keeps each distinct file's parsed rows so it can
re-read them (a re-import of the same content shares them).

## 7. Why one worker and not a pool?

At a million rows the whole pipeline takes about 2.3 seconds (parse 1,250 ms, merge 447 ms,
categorise 347 ms, aggregates and detection 292 ms; BENCH.md), which would freeze the page, so
all of it runs in one worker. A pool would not help: the aggregate stage is the smallest of
the four, splitting it was slower in a one-off trial because the columns have to be copied,
and GitHub Pages cannot send the COOP/COEP headers that SharedArrayBuffer needs. The worker
is a ~25-line shell around `engine.handle`; if it cannot start, the client runs the same
engine in-process and replays what it has seen (`?engine=sync` forces that path, and the
browser test runs both).

## 8. Why monthly footers, and why no "pruning" claim?

Each month keeps a small rollup (rows, spend, per-day totals, min/max charge). The Range
chart is drawn from those footers and reads zero rows, and a test checks footer = scan
for every month. I do not claim footers make filters faster: for "one month" the
stored partition offsets (or a binary search for a single day) already give the exact row
range. Footers earn their place on the opposite query, every month by every day.

## 9. Why is nothing stored in the browser?

OPFS or IndexedDB would let the ledger survive a reload. I rejected it: the README's
promise is that only category corrections and the display currency are stored; it cannot be
unit-tested in Node; and a persisted format on a site that deploys `main` as-is is a
migration obligation from the first visitor on. What is stored is read back defensively: a
currency the selector does not offer, or corrections that are not a map of known categories,
are ignored.

## 10. What I decided not to build

- **A SQL console.** A blank prompt is a poor first screen, and a parser plus its error
  states is the largest bug surface on the list. The page shows the query behind each
  number instead (click any total).
- **Approximate quantile sketches.** Using a sketch for the anomaly baselines changed
  which charges were flagged, so it could not pass the oracle.
- **Budgets, forecasts, an ML categoriser.** None of them is about the ledger.

## Known limits

Reading files:

- Supported input is a CSV (comma, semicolon, tab or pipe) with a header row that names a
  date, a description and an amount (or debit and credit) column in English or Spanish; the
  plain German and French exports are also in the tests. Up to nine lines of title text above
  the header are skipped and the receipt says so. Other languages and files with no header
  row are refused with the headers that were found.
- Which column is which is decided from the header row alone, so a constant `Description`
  beside a varying `Memo` stays the description, and a file whose `Merchant Name` is filled on
  card rows only shows the merchant name on those rows and the `Transaction Details` text on
  the others. Looking at the rows would let two slices of one export choose differently.
- When a file has two amount columns, the one named for the account's currency (`Billing
  Amount`, `Amount (USD)`, a plain `Amount`) is read and the receipt says how many rows of the
  other column differ; if the names do not tell them apart the leftmost is read.
- An ambiguous file that is the only thing imported so far is read with the default
  (day/month/year; `1,234` as 1234) and flagged on its receipt. Its numbers change if a later
  file proves the other reading; the page then says which file was read again. A month/day
  export with no day above 12, imported alone, cannot be told from a day/month one.
- When decided files disagree (a month-first export from one bank, a day-first one from
  another, same header row), an undecided file falls back to the default, so importing the
  second bank can move rows of an earlier file to other months. The receipt and the notice
  line say so; nothing picks the "closer" lender.
- A two-digit date such as `26/01/05` is read year-first only when a row of the file is a
  real date that way alone; otherwise the file is read by what its dates look like, is not
  marked decided, lends its order to no other file, and its receipt says what was assumed. One
  row dated years ahead (`15/01/28` in 2026) no longer turns a day/month file year-first: where
  the years take fewer values than the days and most dates read with the year last, that row
  is quarantined instead. A file too small to show that picture (`15/01/26` and `15/01/28`
  alone) is still read year-first.
- A two-digit year that would fall more than a year ahead, or before 1970, is quarantined as
  `bad_date` instead of being read as 19xx.
- Card statements. A statement that writes charges without a minus sign is read as one only
  when the file shows it (section 6). What stays out of reach: a file where every amount is
  unsigned and no line is a "payment, thank you" loads its charges as money in, with a receipt
  note when the file has five or more rows (`no row…` or `only N of M rows of this file were read as money out`); a file that is
  only assumed to be a card statement lends that to no other file, so a slice of it without a
  payment line is read as written; a slice that holds mostly refunds does not borrow the card
  reading either, because a file borrows it only when at most half of its amounts carry a
  minus that no word explains (otherwise a current account sharing the header row would be
  turned upside down). `Sale` counts as a charge, so a seller's export with unsigned sales is
  read as a card statement; the receipt says so. A "payment … thank you" or "pago … gracias"
  line with a minus proves a card statement only where the amounts without a minus are at least
  as many as those with a minus that nothing explains, because people write those words on
  transfers; a current account of three or four rows can still meet that and be read upside
  down, with the receipt saying why. And an account that only receives money (no minus
  anywhere) with a few "payment received" lines is assumed to be a card statement: its income
  loads as spending, and the receipt says "assumed".
- Debit and credit columns whose credit cells are written with a minus (Citi's card export
  writes payments that way) load those rows as money out, with a receipt note; nothing in one
  row tells that convention from a reversed credit.
- A `Type` column signs the amounts only when its words are known (debit/credit). A row it
  calls a debit is money out however it is signed; a slice of a typed export that has no
  debit row, imported alone, is read as written and corrected once a file with the same
  header settles the rule.
- An amount written with both parentheses and a minus sign, such as `(-5.00)`, is quarantined
  as `bad_amount`, because exports disagree on whether it means minus five or plus five.
  Letters next to an amount load only if they are `DR`, `CR` or a known currency code or
  abbreviation; anything else (`4.50 OUT`, `4.50 DEB`) is quarantined.
- A row with both its debit and its credit cell filled with a non-zero amount is quarantined
  as `bad_amount`: it may be a totals line or a reversal, and the difference of the two cells
  (what the first version loads) is neither.
- A `Status`, `State` or `Estado` column is read for two things only. Rows marked declined,
  reverted, failed, cancelled, rejected or voided are quarantined as `not_completed`. Rows
  marked pending are loaded and counted on the receipt; if the bank later posts one with
  another date or amount, both copies stay.
- Identical rows on the same day from two different accounts (same date, description and
  amount in two files) are merged as duplicates, because a row's identity is its day,
  description and amount and nothing says which account a file belongs to; the receipt counts
  them as duplicates.
- A stray opening quote later answered by a stray closing quote exactly at a cell boundary
  cannot be told apart from a legal multi-line cell.
- Dates before 1900 or after 2199 and amounts above 100,000,000,000.00 are refused.

Size and memory:

- The page reads each file as one string (the parser can take chunks; the app does not use
  that yet).
- The engine keeps the parsed rows of every distinct file so it can read them again.
  Importing the same content again adds a receipt and no second copy. Descriptions are copied
  out of the file's text, so a decided file does not keep that text alive; an undecided file
  keeps its scan, which holds the text. Measured in Node 22 on 100,000 rows of 40 characters:
  53 bytes a row with 500 distinct descriptions and about 120 when every description is
  distinct; 164 and 241 for the same files while undecided (also in the header comment of
  `src/engine/engine.js`).
- Importing many undecided files one call at a time is quadratic in the number of files; one
  call with all the files is the fast way.

Privacy, and how it is enforced:

- A content-security policy in `index.html` stops the page from connecting to any other
  origin. The engine's worker is outside a `<meta>` policy, and GitHub Pages cannot send the
  header that would cover it, so the worker is held to the claim by a test instead:
  `tests/browser.mjs` loads the demo in headless Chrome and fails on any request to another
  origin from the page or the worker, and on any stored key other than the category
  corrections and the display currency.
- The strip's reason sentences come from the engine's module, so the page loads
  `src/engine/ingest.js` and the reader modules it imports on the main thread as well; the
  engine still runs in the worker.

The page:

- The `file:line` shown for a row that is in two overlapping files is the one from whichever
  file was imported first; the checksum and every total do not depend on that.
- The exported CSV puts a `'` before text cells that start with `= + - @` so a spreadsheet
  will not run them as formulas; such a row no longer matches its bank original on re-import.
- Refunds count as income. The currency selector relabels amounts; it does not convert, so a
  yen figure is printed with the cents of the file.
- Amounts on the page are printed to the cent. The insight sentences are worded by the engine
  like the first version's and round from 1,000 up ("€12,816 per year" beside €12,815.52).
- The re-read notice names the new reading for a date order or a decimal mark; after a change
  of sign rule it names the file only.
- A file that fails on its own on an open dashboard gets a notice and no receipt row; the same
  file in a mixed import gets both.
- A description that contains a right-to-left override character is shown as the browser
  renders it, inside its own cell.
- The transactions search matches descriptions only, not dates or amounts.
- A long import shows "Reading N files…" and no progress bar.
- Browsers: the page was run in Chromium 158.0.8127.107, Firefox 155.0 and WebKit 26.6 (Playwright
  1.63.0, Linux). WebKit there is Safari's engine, not Safari itself: Safari on macOS and iOS is
  untested. CI runs Chrome only (`tests/browser.mjs`); `tests/xbrowser.mjs` covers Firefox and
  WebKit by hand, because it needs Playwright and the project has no dependencies.
- GitHub Pages publishes `main` whatever CI says: the tests gate the pull request, not the
  deploy.
