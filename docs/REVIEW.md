# Review log

Before release the engine and the page went through four review rounds: fuzzing the engine
with overlapping and malformed files, a QA pass of the page in a browser (desktop and phone
width), a check of every claim in the docs together with hand-run mutation testing of the
test suites, and a second opinion on the fixes. A final patrol and another second opinion
followed, then a cross-browser round, a round on how files are read and a release patrol; each
has its own section below. This file lists what those rounds found and
what was done about each finding.

Each review round started fresh, without having seen the code being written; "a patrol" or
"a second opinion" below means one of those rounds.

"Fixed" means the behaviour was corrected and checked again, by a test in the tree where the
row names one or says nothing else, by hand where the row says so. "Left" means the behaviour is still there and is written down, usually under
"Known limits" in [DESIGN.md](DESIGN.md).

The newest version comes first; the sections after it are about version 2, except the
[forecast round](#forecast-round).

## Version 3

Version 3 is the forecast, learning, the encrypted vault, and tuning. Each part was built in its own
copy of the repository. The forecast was built twice and the better entry merged. Then came mutation
testing and a fuzzer, three reviews at the same time, for the engine, the page and the vault, and one
last review that started from nothing.

The worst of what they found, all fixed and tested:

| Finding | Where |
|---|---|
| A tab that unlocked while another was saving deleted the records being saved, which damaged the kept ledger for good | vault |
| With "Show passphrase" ticked, Chrome wrote the passphrase to its profile in plain text; it did the same with the search text and the category of each row | vault, page |
| "Lock" dropped a change that could not be saved, and an import that was still running, without a word | vault |
| After the engine's worker died, answers could come from a ledger rebuilt without a file that had since been moved | engine |
| 100,000 letters in one amount cell held the import for 14 seconds; a mistyped year (2199) froze the page for ten at every redraw, with a calendar mark for each day until then | engine, page |
| An export that an import overtook mixed the rows of two ledgers | page |
| A description could still become a spreadsheet formula in the exported CSV, behind a semicolon or a tab | page |
| A recurring charge was called "100% sure"; it is now a regularity score that says what it measures | page |
| With a wide system font the donut's total ran over its ring. No reviewer saw it: the accessibility test did, on a machine with other fonts | page |

What nobody has verified:

- **No real bank statement** has been used to score the forecast or learning. Both studies are on
  invented data, written by the same project.
- **No outside person** has reviewed the code or the encryption. The reviewers were sessions of the
  same assistant that wrote it, and may share its blind spots.
- **Safari itself, a real phone and a screen reader** have not been tried.
- **An erase** removes the vault from the browser's storage, but in Chromium the encrypted bytes
  were still found in the profile's files afterwards.
- **That the tests got better than version 2's** is not shown: fresh mutation samples gave 90.2% and,
  on the reviewed code, 85.3%, and both intervals overlap version 2's 84.2% ([numbers](DESIGN.md#14-how-correctness-is-checked)).

## Engine

| Finding | Status |
|---|---|
| Overlapping exports of one account were read in different date orders (1 to 12 January day-first, 9 to 28 January month-first), so nothing de-duplicated and rows landed in December | Fixed. An undecided file borrows its reading from decided files, and is read again when a later import settles it (`tests/engine.test.js`) |
| A row query for the merchant with an empty key returned every row | Fixed |
| The header mapper could pick the wrong column (`Credit Card` as the credit column, `Account Name` as the description, `Value Date` as the amount) | Fixed. The engine has its own mapper, `src/engine/columns.js`, that ranks the header names; since the last round it decides from the header row alone |
| The new mapper read `Amount in EUR` as a credit column, so expenses loaded as income | Fixed. "in" and "out" count as money words only at the end of a header (`tests/regressions.test.js`) |
| The new mapper preferred a constant `Memo` or an empty `Merchant Name` column over the real description | Fixed. Since the last round a row's description is its first non-empty cell among the ranked description columns. A constant `Description` beside a varying `Memo` still stays the description: left, documented |
| Unknown sign markers (en dash, `DR`, `5%`) loaded as positive amounts | Fixed. Dash characters and `DR`/`CR` are signs; anything else next to a number is quarantined |
| A description with a very long run of digits made categorisation quadratic | Fixed |
| Amounts whose cents are not exact in a double were accepted | Fixed. Amounts above 100,000,000,000.00 are quarantined |
| The first version throws on a merchant whose key is `constructor`, so "the engine equals it" could not hold there | Left, documented. A test named `deliberate divergence` shows both |
| Re-importing a file listed its quarantined rows twice | Fixed. The list holds each rejected row once; the receipt still counts it once per import, and the heading gives both numbers when they differ |
| Every re-import kept another copy of the file's parsed rows | Fixed. Files are identified by name and a hash of the text, and a re-import shares the first copy |
| One undecided file made every later import rebuild the whole ledger | Fixed. A rebuild happens only when a reading changes |
| A later import could move an earlier file's rows to other months with nothing on the page saying so | The page now names the file and its new reading in a line above the dashboard (`run.reread`). The rule itself (files that disagree mean the default is used) is left, documented |
| A slice of an export with a `Type` column loaded rows the whole export quarantines | Fixed when both are in the ledger. A slice imported alone is still read as written: left, documented |
| Smaller items: a shared empty result object, `state()` returning live objects, paging with junk arguments, `reset()` returning nothing, file lineage limited to 65,535 files, two-digit years always read as 20xx, anomalies without `file` and `line`, the display currency kept in a module variable | Fixed |

## Page

| Finding | Status |
|---|---|
| A file with no loadable rows opened an empty dashboard with "€1 total spent" and a console error | Fixed. The landing page says why nothing loaded and lists the quarantined rows |
| The month-over-month insight compared a partial last month with full ones ("Housing fell 100%") | Fixed. A trailing partial month is left out |
| A good file was reported as "was not imported" when an earlier failed file had the same name | Fixed |
| A file dropped outside the dashed box made the browser open it | Fixed, checked by hand with synthetic drag events only |
| A legend click scrolled the table under the sticky top bar | Fixed, checked by hand; no automated test |
| The trace sheet could stay on "Loading rows…" when reopened in the same instant it was closed | Fixed, with a browser check in both engine modes |
| "Show all" quarantined rows was undone by the next redraw | Fixed |
| Ten years of data: unreadable month axis, every Range label "Dec", 120 tab stops | Fixed. Labels are thinned and carry the year; each chart is one tab stop with arrow keys inside |
| Phone width: chart text about 6 px, receipt format column one word per line, two-row top bar | Fixed, checked on screenshots at 390 px |
| Red text slightly under 4.5:1 contrast | Fixed for the cases measured in the review (the colours and their ratios are in `styles.css`); re-measured in the last round, see below |
| Spreadsheet formulas in exported text cells | Fixed with a leading apostrophe. Side effect left, documented: such a row no longer matches its original on re-import |
| A double click imported the files twice | Fixed |
| Refunds count as income; the currency selector relabels and does not convert; search matches descriptions only; no progress bar | Left, documented |

## Claims and tests

| Finding | Status |
|---|---|
| A fuzz test was cited as evidence for an identity that holds by construction | Fixed. DESIGN section 5 names the independent counts that are the real evidence |
| "CI fails on a single request" and later "a policy forbids any connection": the content-security policy covers the page, not the worker | Fixed in the wording. The policy stops the page; the browser test covers the worker |
| The claim that only category corrections and the currency are stored was not enforced | Fixed. The browser test checks what is in `localStorage` |
| Stage timings in DESIGN disagreed with BENCH.md; the benchmark gate was described three ways | Fixed. One gate, 2×, in CI, `bench/check.mjs`, BENCH.md and the README |
| The README described the first version's pipeline as the current one | Fixed. One pipeline is described; the first version is named as the reference |
| "A person makes 400 to 2,000 bank rows a year", printed three times with no source | It is my estimate. It is now printed once, in BENCH.md, and marked as an estimate |
| 17 planted bugs survived the test suites (canonical order of equal rows, calendar validation, trimming, tie-breaks) | Fixed. `tests/regressions.test.js` was written for them |
| A second set of 13 planted bugs against the fixed code: 2 survived (one probably equivalent, one in the partial-month window) | Left. The partial-month window has no boundary test yet |
| The test harness treated `NaN` as equal to `null` | Fixed |
| `tests/index.html` reported "all passed" when no test ran | Fixed. Zero tests, or a suite that cannot be imported, is a failure |
| No `engines` field although Node 22 is required; no job timeouts or `permissions` in CI | Fixed |
| Real file upload, reset, currency change, search and export had no automated coverage | Partly. The browser test now uploads files, exports, and re-imports, and one check starts over with "New file"; a currency change is checked in the Firefox and WebKit run; search is still checked by hand only |
| GitHub Pages deploys `main` whatever CI says | Left, documented |

## Last round: a final patrol and a second opinion

A last patrol drove the page in a browser with synthetic files (one row to 100,000 rows,
hostile names, damaged storage, seven locales, widths from 320 to 1280 px) and found 18 things
on the page; a second consultant re-checked the earlier fixes, the docs and the code. Nothing
was wrong in the engine's numbers, the traces, the export or the privacy claims.

### Page

| Finding | Status |
|---|---|
| The "Daily rhythm" calendar was stretched to its card: 111 px cells for one month of data, 1.7 px cells for ten years | Fixed. Cells are 14 px whatever the period; a long history scrolls inside the card and opens at its newest days (unit tests and a browser check) |
| A stored currency the selector does not offer blocked every import; stored corrections that were not a map threw on the next correction | Fixed. Both are validated when read and ignored if damaged (unit tests and a browser check) |
| Amounts from 1,000 up lost their cents in the tables, the donut rounded small totals, and the three rounded KPIs did not subtract; yen mixed `¥2` and `¥12.47` | Fixed. The page has its own formatter and prints amounts to the cent; per-month averages and axis ticks are still rounded (unit tests and a browser check). Left: the engine's insight sentences round like the first version's |
| A trace sheet left open went stale when files were dropped on the page | Fixed. An import closes the sheet |
| 360 px phones: the top bar was wider than the screen | Fixed. Under 380 px the buttons say "Add", "Export", "New"; checked at 360 and 320 px |
| Import messages appeared off screen when the user had scrolled down | Fixed. The notice stays in view under the top bar |
| Between 601 and 700 px the transactions table hid its Amount column; on phones two tables hid the figure that opens the trace | Fixed. Tables stack up to 720 px, Recurring and Unusual charges included |
| Keyboard focus was dropped when the last page of rows was loaded | Fixed, in the transactions table and in the trace sheet; checked by hand |
| A file that added nothing to an open dashboard said nothing | Fixed. The notice names the file and why (no rows, all already loaded, all set aside). Left: a file that fails on its own gets a notice and no receipt row |
| Rows with an empty or digits-only description had no name | Fixed. "(no description)" and "(no merchant name)" |
| A category correction could not be undone | Fixed. A corrected merchant's list has "Automatic (undo)" (browser check) |
| "Export all" started one download per click | Fixed |
| Monthly chart axis text about 6 px between 900 and 1024 px | Fixed. The chart is drawn for the width of its card, so the text is 11 px at every width |
| A tooltip wider than a phone was cut off | Fixed. It wraps |
| A seven-digit total touched the donut's ring | Fixed. The total shrinks to fit |
| Quarantine reason chips at 4.2:1 in the light theme | Fixed, 5.6:1; the patrol measured every other text, light and dark, and found no other failure |
| "1 active recurring charges"; French June and July both "jui"; empty Insights and Top merchants boxes | Fixed on the page (the engine keeps the first version's sentence). Left: two files failing together repeat the file name in the message |
| Very long names were never clamped; right-to-left text was left-aligned | Fixed: long file names and trace descriptions are cut with the full text in a tooltip, descriptions follow their own direction. Left, documented: a description with an override character is shown as the browser renders it |
| Two quarantine reasons were shown with a label the page made up (a second table of sentences had drifted from the engine's) | Fixed. The receipt shows the engine's own sentences |
| The page defended against shapes the engine never sends, and tracked replies with five counters checked four ways | Simplified. The strip, the notices and the trace sheet read the run as the engine documents it |
| README: "every total" can be traced; the notice "names the new reading" | Fixed in the wording: every sum; the reading is named for a date order or a decimal mark |

### Engine

The engine patrol loaded 124 bank layouts and compared each with the file's own rows: 91
loaded exactly before this round and 104 after; of the rest, 5 are refused, 6 are fully
quarantined and 9 load with differences (two of those with a receipt note).

| Finding | Status |
|---|---|
| Overlapping slices of one export could pick different description columns, so shared rows were counted twice | Fixed. Columns are chosen from the header row alone, so every slice of an export reads the same columns |
| `DR` or `CR` next to a currency symbol was read as part of the currency, so debits loaded as money in | Fixed. `DR`/`CR` beside a currency is the sign; other letters next to an amount are quarantined |
| Dates written yy/mm/dd loaded as dd/mm/yy with wrong years, and the file counted as decided | Fixed. Such a file is read year-first only when one of its rows proves it; otherwise it stays undecided and its receipt says what was assumed. Left, documented: a day/month file whose only telling row is dated more than a year ahead is read year-first. Since done: see "Reading round" below (that row is quarantined instead) |
| A column that says debit or credit was present, but the file loaded entirely as money in | Fixed for the marker columns `Dr/Cr`, `Cargo/Abono`, `Txn Type`, `Direction` and `Sign`. Left, documented: unsigned card statements still load as money in; a file of five or more rows with no money-out row says so on its receipt. Since done: see "Reading round" below (card statements that show what they are) |
| Parentheses and a minus sign together cancelled out | Fixed. `(-5.00)` is quarantined as `bad_amount` |
| With two amount columns of equal rank the left one won, whatever its currency | Fixed. `Billing Amount`, `Amount (USD)` or a plain `Amount` is read before a transaction, original or foreign amount, with a receipt note when the two differ. Left: names that do not tell them apart, the leftmost is read |
| One description column per file: rows whose cell was empty lost their text | Fixed. A row's description is its first non-empty cell among the ranked candidates |
| Identical same-day rows from two different accounts are merged as duplicates | Left, documented. A row's identity is its day, description and amount, and nothing says which account a file belongs to |
| Lenient cells: `12 34` loaded as 1234, text after a date was accepted | Fixed, both are refused. Left, documented: a row with both its debit and its credit cell filled is netted, as in the first version. Since done: see "Reading round" below (such a row is quarantined) |
| Two-digit years could be read as 19xx | Fixed. A two-digit year more than a year ahead, or before 1970, is quarantined as `bad_date` |
| A `Status` column is ignored, so reverted or declined rows load | Left, documented then. Since done: see "Reading round" below |
| More than 255 distinct words in a `Type` column hid a later `DEBIT` | Fixed |
| Importing many undecided files one call at a time was cubic in the number of files | Improved to roughly quadratic; one call with all the files is the fast way |
| `rows()` with an unknown sign threw on a loaded ledger and answered on an empty one; `run.op` kept its old value after a currency change | Fixed |
| The engine kept every imported file's text alive through its description strings, and the documented memory per row left that out | Fixed. Descriptions are copied out of the text; the figures were measured again (53 to about 120 bytes a row, 164 to 241 for an undecided file) |
| A `Type` export whose debit rows are written both with and without a minus loads its unsigned debits as money in | Left, documented; the receipt says so in amber |
| The readability split of `src/engine/ingest.js` suggested by the second opinion | Not done; the file is 1,319 lines. Dead code was removed and the date helpers moved to `src/engine/calendar.js`. Since done: see "Reading round" below |

After the fixes the patrol's 1,400 seeded sets of overlapping slices ran again with no failure.

## Cross-browser round

The page had only ever been run in Chrome. It was driven end to end in Chromium 158.0.8127.107,
Firefox 155.0 and WebKit 26.6 with Playwright 1.63.0 on Linux, at 1280×800 and 390×780, light
and dark: the demo in the worker and in-process, files through the file input, traces by mouse
and keyboard, a category and currency change across a reload, both downloads, the worker
answering 404, and the unit suites inside each engine. Screenshots of the three engines were
compared side by side. WebKit under Playwright on Linux is Safari's engine, not Safari itself;
Safari on macOS and iOS was not run.

### Page

| Finding | Status |
|---|---|
| Firefox, WebKit: the tooltip of a chart mark reached with the keyboard disappeared at once. Focus scrolls the page under a mouse that is lying still, and these engines then report the pointer entering whatever is under it | Fixed in `src/ui/tooltip.js`: a tooltip anchored by the keyboard ignores pointer events that are not on a mark, and follows a scroll. Checked by `tests/xbrowser.mjs` |
| All engines: a click on a printed month label of the Range ("Dec") opened the neighbouring month, whose hidden label lay on top of it | Fixed. Printed labels stack over hidden ones (`src/ui/range.js`, `styles/v2.css`). Checked by `tests/xbrowser.mjs` |
| WebKit: the currency and category selects kept the engine's own button look whatever border and background they were given, and made the top bar 5 px taller | Fixed. Selects and the search field are drawn by the stylesheet in every engine (`styles.css`); checked by eye |
| Safari on macOS does not focus a button on a mouse click, so the trace sheet would hand the focus back to the page instead of the number that opened it | Fixed without being reproduced (Linux WebKit focuses the button): the sheet is told which control opened it (`focusReturnTarget` in `src/ui/trace.js`, `tests/ui.test.js`) |
| The top bar's blur needs a prefix in Safari before version 18 | Fixed, `-webkit-backdrop-filter` added; not checked in an old Safari |
| WebKit shows a focus ring on the sheet's close button after a mouse click; Firefox breaks long file names at other places and picks another monospace font on the test machine | Left. Nothing is hidden or misplaced |

Nothing had to change for module workers, the content-security policy, `<dialog>` and its
backdrop, `color-mix()`, `:has()`, sticky positioning, blob downloads or `Intl` formatting: the
three engines gave the same KPI text, mark counts, ledger checksum and exported bytes.

## Reading round

The engine patrol's "left" items about reading files were taken up after the last round.

| Finding | Status |
|---|---|
| Unsigned card statements loaded their charges as money in | Fixed where the file shows what it is: a sign rule per file (`written`, `type`, `card`) in `src/engine/sign-rule.js`, settled across files with the same header row like the date order. Left, documented: a statement with no minus and no payment line |
| A `Status` column was ignored | Fixed. Declined, reverted, failed, cancelled, rejected and voided rows are quarantined under a ninth reason, `not_completed`; pending rows load and are counted on the receipt |
| A row with both its debit and its credit cell filled was loaded as the difference | Fixed. It is quarantined as `bad_amount` |
| Dates with the month as a word, eight-digit dates, title lines above the header, pipe-delimited files, French headers and a few more header sets, 円 | Read now (`tests/regressions.test.js`) |
| A day/month file whose only telling row is dated more than a year ahead was read year-first | Fixed. That row is quarantined instead; a file too small to show the picture is still read year-first |
| `src/engine/ingest.js` was one file of 1,319 lines | Split into `csv-scanner.js`, `file-scan.js`, `date-cell.js`, `amount-cell.js`, `format-evidence.js`, `sign-rule.js`, `resolve.js` and `text.js`; `ingest.js` keeps the public functions |

Of the 124 bank layouts of the engine patrol, 120 now load exactly, none is refused or fully
quarantined, and 4 load with differences: a month-first file with no day above 12 (noted on its
receipt) and three where the description column follows from the header alone.

## Release patrol

One more patrol by a reviewer who had not written the code, over everything the reading round
and the cross-browser round changed: 100 more layouts weighted toward card statements, typed
exports and status columns, 4,000 seeded sets of overlapping slices in 19 formats (card, typed,
status, ticks, title lines and month names among them), hostile input, and the page in the
three browser engines at two widths, light and dark.

| Finding | Status |
|---|---|
| One transfer whose text says "pago … gracias" or "payment … thank you" turned a whole current account upside down: with a minus on it, the line counted as proof of a card statement, and the file lent that reading to others | Fixed. Such a line proves a card statement only where the amounts without a minus are at least as many as those with an unexplained one (`tests/regressions.test.js`). Left, documented: a file of three or four rows can still be misread |
| A slice of an export signed by its `Type` column loaded a `CREDIT` row with a minus that the whole export quarantines, when the slice also held a "payment, thank you" line | Fixed. A minus on a row that a column calls a credit or a refund no longer proves that amounts are signed |
| A description of several hundred thousand characters that repeats "payment" took minutes to import: the pattern for a card's payment line was quadratic | Fixed. The two words are searched for one after the other; a test reads two such descriptions inside 1.5 s |
| With a `State` column (CA, NY) before a `Status` column, declined rows loaded | Fixed. A header that says status wins over `State` |
| WebKit: "New file" followed at once by an import raised a `ResizeObserver` page error, because the monthly chart was redrawn inside the observer's own callback | Fixed. The redraw waits for the next frame (`src/app.js`); checked by `tests/xbrowser.mjs` |
| Debit and credit columns with the credits written negative (Citi's card export) load those rows as money out | Left, documented; the receipt says so |
| An account that only receives money and has a few "payment received" lines is assumed to be a card statement | Left, documented; the receipt says "assumed" |
| README still said the header must be the first row and named two delimiters; this file had an empty "Engine" heading and five "left" items that had since been done | Fixed in the wording |

Nothing else was found in the invariants (every order and grouping of the 4,000 sets gave one
checksum, receipts, quarantine and results; re-imports added nothing; each receipt's rows read
equalled the lines written), in the 319 parity sets against the first version (their one
difference is the documented `constructor` exception), or on the page
(40 checks in each of the twelve browser, width and theme combinations, with script-bearing
file names, headers and descriptions shown as text).

## Forecast round

The forecast was built twice, separately, and both entries were read blind by two reviewers
who had written neither: about 25 edge ledgers each (boundaries, leap February, one-cent and
1e11 amounts, refunds, holes, income only, sparse), a look-ahead probe (all spending after a
date multiplied by seven: 0 of 316 replayed forecasts made before it changed), nine planted
bugs per entry run against the whole suite, and the page in two widths and both themes. The
first entry was merged; what the reviewers found in it, and what they named as better in the
second, was done on top (`docs/DESIGN.md`, section 11, has the measurements).

| Finding | Status |
|---|---|
| The replay of a month in progress cut every earlier month at the calendar day, while a real forecast stands on the day of the last row: on a ledger with four rows a month, 8 of 9 replayed months were not what the page would have shown, though the docs claimed equality | Fixed. One function makes the forecast and every replayed one, and each replayed month stands on its last row; tested on a ledger without a row every day |
| The same claim failed on ledgers longer than two years: a replayed range was built from the misses inside the replay window only (found while fixing the one above, not by the reviewers) | Fixed. The forecasts of the 24 months before the window are made as well; tested on a five-year ledger |
| The range of a month in progress scaled with what was already spent: 50,000 spent on the 10th stretched it by thousands above | Fixed. The range is built on what is still to come |
| Five months without spending gave a range of 58 to 29,092 around 1,624 | Fixed. A miss is measured on square roots, where an empty month is a number; a month whose window was mostly empty gets no replayed forecast, as the page showed none |
| `horizon` above 12 and `level` outside 0.5 to 0.99 were silently replaced by 3 and 0.8 | Fixed. 1 to 24 and anything between 0 and 1 are honoured; anything else is refused with a reason that names the option |
| With nothing left to vary, the range of a month in progress collapsed to a single number late in the month | Fixed by the same change: the starting assumption is in units of a typical month, not of what is left |
| Quarterly and yearly bills were not scheduled; a bill that stopped stayed in the medians | Done, carried over from the second entry, with a stricter rule: three charges, or two a year apart within 10% |
| The second entry's rule made a bill of two similar purchases a month apart (560 and 570 at a furniture shop became 570 every month, in a narrow range) | Not carried over; a test pins it |
| The card gave the replay in percent, hid what a forecast is made of in the trace, and said nothing when the ranges had failed; its chart replayed one-month-ahead forecasts beside a month in progress | Done: bills + everything else on each tile, the verdict in money with its aim, a warning in words, and the chart replays what its first number is |
| The trace note read "Likely between X to Y" | Fixed |
| The row query was reworked to take a list of months, a larger change to shared code than the second entry's `from`/`to` | Left. The trace needs months that are not neighbours when a month between them was never exported |
| The first entry's one-off trials ("tried and dropped") cannot be reproduced from the repository | Left, and said so where they are quoted |
| A bill paid on the 31st and again on the 1st is counted as stopped, then as no bill, for three months | Left, documented under Known limits |
| The 50% range holds 61% of the time for everyday households (it was 58% before the bills were scheduled) | Left, documented: the page shows the 80% range, which holds 85% and 80% |

Planted bugs: the first entry's suite caught 9 of 9 for each reviewer. After the changes above
twenty were planted in the new engine, the reviewers' kinds and one for each new rule (a
quarterly bill due every month, a stopped bill kept, two charges enough, a grace of ten days,
a verdict that never fails, the range on the whole total, and so on), and the whole suite was
run on each. Eighteen were caught at once. Two were not: a yearly bill believed at 25%
instead of 10% changed nothing, because the rule was written twice and the other copy still
held; and misses older than the 24 months the range is said to rest on could be let in
unnoticed. The rule now lives in one place and a test pins the 24 months, for whole months
and for a month in progress; all twenty are caught. That run was done by hand and is not in
the repository.

## What held up

Order and grouping independence after the ingest fix was attacked with 150 seeded sets of 3
to 8 overlapping slices in six formats, with conflicting evidence, duplicates, a failing
file, a reset and category overrides: one call, random one-by-one orders and random grouping
all gave the same checksum, receipts, quarantine and category totals. That run was done by
hand during the review and is not in the repository; the property suite
(`tests/properties.test.js`) is the part of it that is.
