// The engine: one instance holds one ledger and answers every question the page asks.
//
//   files ─parse→ accepted rows ─dedupe→ ledger ─categorise→ batch ─aggregate→ results
//
// It is synchronous and DOM-free, so the same object runs inside the worker
// (src/worker.js), in-process as the fallback (src/client.js) and under `npm test`.
// Every call that changes the data (ingest, setOverrides, setOverride, setCurrency, reset)
// returns state = { run, results }: `results` is what the dashboard draws, `run` is the
// receipt of how those numbers were produced. What is handed out is frozen, not copied: the
// in-process fallback gives these very objects to the page, and a caller that could write
// to them would be editing the engine's own answers.
//
// Files of one ledger are read consistently. A file whose own rows do not show its date
// order, where its two-digit years stand, its decimal mark, or how its amounts are signed
// (as written, by a "Type" column, or as a card statement; see format-evidence.js and
// sign-rule.js) borrows the answer from files that do show it:
//   - from the decided files with the same header row, if those agree with each other;
//   - for the date order only, otherwise from all decided day/month or month/day files, if
//     those agree (people's banks tend to share a date habit; a year place, a decimal mark
//     or a sign rule is not borrowed across different layouts, where the parser's default is
//     the better guess);
//   - otherwise the parser's default, and the file's receipt says what was assumed.
// "The decided files" means every file imported so far, in this call or an earlier one, so
// the reading of a file depends on the set of files and never on their order. The price:
// when a later import changes how an earlier undecided file is read, that file is read again
// from its kept scan and the ledger is rebuilt from every file's rows. Only a changed reading
// (date order, year place, decimal mark, sign rule) costs a rebuild; when just the wording of
// a note changes ("taken from a.csv and 3 other files"), the receipts are refreshed and nothing is
// merged again. run.reread reports both numbers that matter to the page: how many earlier
// imports were read again and which files now read differently.
//
// What is kept for that, per distinct content: a file is identified by its name and a hash
// of its text, and importing the same content again shares the first import's parsed rows,
// so re-imports add a receipt and nothing else. Descriptions are copied out of the file's
// text, so a decided file does not keep that text alive. Measured in Node 22 with the caller
// having dropped the text, 100,000 rows of 40 characters: the engine holds 53 bytes a row
// with 500 distinct descriptions and about 120 when every description is distinct (the
// parsed file and the ledger each hold the columns). For an undecided file the scan is kept
// too, and with it the text: 164 and 241 bytes a row for the same two files.
// Limitation, stated plainly: a file that is ambiguous and is the only thing imported so far
// is shown under the default (day/month/year, "1,234" = 1234, amounts as written) with a
// note on its receipt, and its numbers change if a later file proves the other reading.
import { scanFile } from './ingest.js';
import { emptyLedger, mergeFile, textHash } from './ledger.js';
import { buildBatch, applyOverride, applyOverrides, cleanOverrides, overrideTarget, columnBytes } from './batch.js';
import { isoDay } from './calendar.js';
import {
  kSummarize, kMonthlyByCategory, kByCategory, kTopMerchants, kDailySpend, kUsedCategories, buildFooters, queryRows,
} from './kernels.js';
import { kDetectRecurring, kDetectAnomalies, kBuildInsights, completeMonths } from './detect.js';

const QUARANTINE_SAMPLE = 100;
const now = () => performance.now();
const round = ms => Math.round(ms * 100) / 100;
const skipped = id => ({ id, rowsIn: 0, rowsOut: 0, ms: 0, skipped: true });

/** Run fn and return [its value, elapsed ms]. */
function timed(fn) {
  const start = now();
  const value = fn();
  return [value, now() - start];
}

/** The insight sentences for results that hold summary, recurring, anomalies and monthly. */
function insightsOf(batch, { summary, recurring, anomalies, monthly }, currency) {
  const given = { summary, recurring, anomalies, monthly: completeMonths(batch, monthly) };
  return kBuildInsights(batch, given, { currency });
}

/** Every dashboard number, from the columns. */
function aggregate(batch, currency) {
  const results = {
    summary: kSummarize(batch),
    monthly: kMonthlyByCategory(batch),
    byCategory: kByCategory(batch),
    topMerchants: kTopMerchants(batch),
    daily: kDailySpend(batch),
    recurring: kDetectRecurring(batch),
    anomalies: kDetectAnomalies(batch),
    insights: null,
    footers: buildFooters(batch),
    usedCategories: kUsedCategories(batch),
  };
  results.insights = insightsOf(batch, results, currency);
  return results;
}

/** A file that could not be read at all still gets a line on the receipt. */
const failedReceipt = (name, size, error) =>
  ({ file: -1, name, size, rowsRead: 0, loaded: 0, duplicates: 0, quarantined: 0, format: null, error });

/** Freeze a plain value all the way down, once. Typed arrays are left alone (they cannot be
 *  frozen); nothing that is handed out contains one. */
function deepFreeze(value) {
  const plain = value !== null && typeof value === 'object' && !ArrayBuffer.isView(value);
  if (!plain || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

const headerKey = headers => headers.map(h => h.trim().toLowerCase()).join('\u0001');

/**
 * Identity of a file's content: its name, its length and a 64-bit hash of its text. Two
 * imports with the same id share one parsed file. The name is part of it because receipts
 * and quarantined rows carry the name. Two different texts with one name, one length and
 * one hash would be taken for the same file; the hash is not built to resist that on purpose.
 */
function contentId(name, text) {
  const [a, b] = textHash(text);
  return `${name}\u0000${text.length}\u0000${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}

/** The questions a file may leave open, and who may answer each for another file. */
const OPEN_QUESTIONS = [
  { field: 'dateOrder', anyHeader: true, decides: e => e.dateOrder === 'dmy' || e.dateOrder === 'mdy' },
  { field: 'yearPlace', anyHeader: false, decides: e => e.yearPlace !== null },
  { field: 'decimal', anyHeader: false, decides: e => e.decimal !== null },
  { field: 'signRule', anyHeader: false, decides: e => e.signRule !== null },
];

/** "a.csv", or "a.csv and 2 other files": the lenders named on a receipt. */
function lenderNames(names) {
  const sorted = [...names].sort();
  if (sorted.length === 1) return sorted[0];
  return `${sorted[0]} and ${sorted.length - 1} other ${sorted.length === 2 ? 'file' : 'files'}`;
}

/**
 * Who can answer each open question, among every distinct file imported so far: per question
 * one pool for all files and one per header row, each holding the answers its files give and
 * their names. Built once per import, so that settling many undecided files does not walk
 * the whole file list again for each of them.
 */
function lenderPools(all) {
  const pools = {};
  for (const { field, decides } of OPEN_QUESTIONS) {
    const anyHeader = { answers: new Set(), names: new Set() }, byHeader = new Map();
    for (const content of all) {
      if (!decides(content.evidence)) continue;
      let sameHeader = byHeader.get(content.key);
      if (!sameHeader) byHeader.set(content.key, sameHeader = { answers: new Set(), names: new Set() });
      for (const pool of [anyHeader, sameHeader]) {
        pool.answers.add(content.evidence[field]);
        pool.names.add(content.name);
      }
    }
    pools[field] = { anyHeader, byHeader };
  }
  return pools;
}

/**
 * What an undecided file should borrow (see the header comment). Returns the hints for
 * ParsedFile.reading and .resolve; an empty object means "use the default". A file never
 * lends to itself: it asks only where its own evidence is null (format-evidence.js).
 */
function hintsFor(content, pools) {
  const hints = {};
  for (const { field, anyHeader } of OPEN_QUESTIONS) {
    if (!content.needs[field]) continue;
    const pool = pools[field].byHeader.get(content.key) ?? (anyHeader ? pools[field].anyHeader : null);
    if (!pool || pool.answers.size === 0) continue;
    if (pool.answers.size > 1) { hints[`${field}Conflict`] = true; continue; }
    [hints[field]] = pool.answers;
    hints[`${field}From`] = pool.label ??= lenderNames(pool.names);
  }
  return hints;
}

/** The part of a reading that decides the rows; the notes are wording on top of it. */
const readingKey = reading =>
  `${reading.dateOrder}|${reading.shortYearFirst}|${reading.decimal}|${reading.signRule}`;

const NO_REREAD = deepFreeze({ count: 0, changed: [] });

/**
 * options: { currentYear } fixes the year that two-digit years are read against (see
 * ingest.js); without it the machine's clock decides. Tests pass it; the page does not.
 */
export function createEngine(options) {
  const scanOptions = Number.isInteger(options?.currentYear) ? { currentYear: options.currentYear } : undefined;
  let ledger, batch, results, files, overrides = {};
  // One entry per import, in import order, parallel to `files` (the receipts):
  // { name, size, error } for a file that could not be read, otherwise { name, size, id }.
  let entries;
  // One parsed file per distinct content, by contentId, shared by every import of it:
  // { name, key, evidence, needs, scan, reading, result }. `scan` (the ParsedFile) is kept
  // only while the file leaves a question open; `reading` is the readingKey its current
  // `result` was read under.
  let contents;
  let currency = 'EUR';                               // of the insight sentences; survives reset
  let last;                                           // { op, stages, reread, totalMs } of the last call

  function clear() {
    ledger = emptyLedger();
    batch = buildBatch(ledger, overrides);
    results = deepFreeze(aggregate(batch, currency));
    files = [];
    entries = [];
    contents = new Map();
    const stages = deepFreeze(['parse', 'dedupe', 'categorise', 'aggregate'].map(skipped));
    last = { op: 'reset', stages, reread: NO_REREAD, totalMs: 0 };
  }
  clear();

  function state() {
    const totals = { rowsRead: 0, loaded: 0, duplicates: 0, quarantined: 0 };
    for (const f of files) {
      totals.rowsRead += f.rowsRead; totals.loaded += f.loaded;
      totals.duplicates += f.duplicates; totals.quarantined += f.quarantined;
    }
    const byReason = {};
    for (const q of ledger.quarantine) byReason[q.reason] = (byReason[q.reason] ?? 0) + 1;
    const n = batch.n;
    return {
      run: {
        op: last.op,
        files: files.slice(),
        // Counted once per import: a file imported twice adds its rows twice here, so that
        // rowsRead = loaded + duplicates + quarantined holds for every receipt and their sum.
        totals,
        ledger: {
          rows: n,
          from: n ? isoDay(batch.day[0]) : null,
          to: n ? isoDay(batch.day[n - 1]) : null,
          months: batch.months.length,
          checksum: ledger.checksum,
          distinctDescriptions: batch.dict.length,
          distinctMerchants: batch.merchants.length,
          columnBytes: columnBytes(batch),
        },
        stages: last.stages,
        // Earlier imports that the last call read again: `count` receipts, and the names of
        // the files whose date order, decimal mark or sign rule changed with it.
        reread: last.reread,
        // The quarantine is a set: `total` counts distinct rows, however often their file
        // was imported (totals.quarantined is the per-import count).
        quarantine: {
          total: ledger.quarantine.length,
          byReason,
          sample: deepFreeze(ledger.quarantine.slice(0, QUARANTINE_SAMPLE)),
        },
        totalMs: last.totalMs,
      },
      results,
    };
  }

  /** Scan one input, or find the parsed file an earlier import of the same content left. */
  function scanInput(input, known) {
    const name = String(input?.name ?? 'untitled');
    const text = input?.text;
    try {
      if (typeof text !== 'string') throw new Error('The file could not be read as text.');
      const id = contentId(name, text);
      if (!known.has(id)) {
        const scan = scanFile(name, text, scanOptions);
        const { evidence, needs } = scan;
        known.set(id, { name, key: headerKey(scan.headers), evidence, needs, scan, reading: null, result: null });
      }
      return { name, size: text.length, id };
    } catch (error) {
      return { name, size: typeof text === 'string' ? text.length : 0, error };
    }
  }

  /**
   * Settle how every file with an open question is read, given all the files in `known`,
   * and replace the entries of `known` that change. Returns the ids of files that had been
   * read before and now read differently (`changed`), and of files whose rows stand but
   * whose notes are worded differently (`renoted`).
   */
  function settle(known) {
    const pools = lenderPools([...known.values()]);
    const changed = new Set(), renoted = new Set();
    for (const [id, content] of known) {
      if (!content.scan) continue;                            // every question long answered
      const hints = hintsFor(content, pools);
      const reading = content.scan.reading(hints);
      const key = readingKey(reading);
      if (content.result && key === content.reading) {
        const notes = content.result.format.notes;
        if (notes.length === reading.notes.length && notes.every((note, k) => note === reading.notes[k])) continue;
        const format = { ...content.result.format, notes: reading.notes };
        known.set(id, { ...content, result: { ...content.result, format } });
        renoted.add(id);
        continue;
      }
      if (content.result) changed.add(id);
      const open = OPEN_QUESTIONS.some(question => content.needs[question.field]);
      const result = content.scan.resolve(hints);
      known.set(id, { ...content, reading: key, result, scan: open ? content.scan : null });
    }
    return { changed, renoted };
  }

  /**
   * Parse and merge files into the ledger, then recompute everything.
   * Nothing is committed until every step has succeeded, so a throw leaves the engine
   * exactly as it was. A file whose header cannot be mapped is reported on the receipt
   * (error + zero counts) as long as at least one other file in the call loads.
   */
  function ingest(inputs) {
    if (!Array.isArray(inputs) || !inputs.length) {
      throw new Error('Nothing to import: expected a list of { name, text } files.');
    }
    const start = now();

    // parse: scan the files not seen before, then settle the format of every undecided file
    const [parsed, parseMs] = timed(() => {
      const known = new Map(contents);
      const fresh = inputs.map(input => scanInput(input, known));
      if (!fresh.some(e => !e.error)) return { fresh };
      const { changed, renoted } = settle(known);
      const earlier = entries.filter(e => changed.has(e.id));
      const reread = {
        count: earlier.length,
        changed: [...new Set(earlier.map(e => e.name))],
      };
      return { fresh, known, renoted, reread };
    });
    const good = parsed.fresh.filter(e => !e.error);
    if (!good.length) {
      if (parsed.fresh.length === 1) throw parsed.fresh[0].error;
      throw new Error(parsed.fresh.map(e => `${e.name}: ${e.error.message}`).join('\n'));
    }
    const resultOf = e => parsed.known.get(e.id).result;

    // dedupe: merge the new files, or every file again if an earlier one reads differently now
    const [merged, dedupeMs] = timed(() => {
      const rebuilt = parsed.reread.count > 0;
      let next = rebuilt ? emptyLedger() : ledger;
      const receipts = [];
      for (const e of rebuilt ? entries.concat(parsed.fresh) : parsed.fresh) {
        if (e.error) { receipts.push(deepFreeze(failedReceipt(e.name, e.size, e.error.message))); continue; }
        const { ledger: after, receipt } = mergeFile(next, resultOf(e), e.id);
        next = after;
        receipts.push(deepFreeze(receipt));
      }
      if (rebuilt) return { ledger: next, files: receipts, receipts: receipts.slice(-parsed.fresh.length) };
      // the rows of the earlier files stand; only receipts whose notes were reworded are replaced
      const earlier = parsed.renoted.size === 0 ? files : files.map((receipt, k) => (
        parsed.renoted.has(entries[k].id) ? deepFreeze({ ...receipt, format: resultOf(entries[k]).format }) : receipt
      ));
      return { ledger: next, files: earlier.concat(receipts), receipts };
    });

    const [nextBatch, categoriseMs] = timed(() => buildBatch(merged.ledger, overrides));
    const [nextResults, aggregateMs] = timed(() => aggregate(nextBatch, currency));

    const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
    const accepted = sum(good, e => resultOf(e).n);
    const stages = [
      { id: 'parse', rowsIn: sum(good, e => resultOf(e).rowsRead), rowsOut: accepted, ms: round(parseMs) },
      { id: 'dedupe', rowsIn: accepted, rowsOut: sum(merged.receipts, r => r.loaded), ms: round(dedupeMs) },
      {
        id: 'categorise', rowsIn: merged.ledger.n, rowsOut: nextBatch.n, ms: round(categoriseMs),
        distinct: nextBatch.dict.length,
      },
      { id: 'aggregate', rowsIn: nextBatch.n, rowsOut: nextResults.footers.length, ms: round(aggregateMs) },
    ];
    if (parsed.reread.count) stages[0].reread = parsed.reread.count;

    ledger = merged.ledger; batch = nextBatch; results = deepFreeze(nextResults);
    files = merged.files; entries = entries.concat(parsed.fresh); contents = parsed.known;
    const reread = deepFreeze(parsed.reread);
    last = { op: 'ingest', stages: deepFreeze(stages), reread, totalMs: round(now() - start) };
    return state();
  }

  /** After a category change only the last two stages run; parse and dedupe are marked skipped. */
  function recategorised(op, recategorise, distinct) {
    const start = now();
    const [, categoriseMs] = timed(recategorise);
    const [nextResults, aggregateMs] = timed(() => aggregate(batch, currency));
    results = deepFreeze(nextResults);
    last = {
      op,
      reread: NO_REREAD,
      stages: deepFreeze([
        skipped('parse'),
        skipped('dedupe'),
        { id: 'categorise', rowsIn: batch.n, rowsOut: batch.n, ms: round(categoriseMs), distinct },
        { id: 'aggregate', rowsIn: batch.n, rowsOut: results.footers.length, ms: round(aggregateMs) },
      ]),
      totalMs: round(now() - start),
    };
    return state();
  }

  /** Replace the override map (merchant → category). Entries that do not name a category are dropped. */
  function setOverrides(map) {
    overrides = cleanOverrides(map);
    return recategorised('setOverrides', () => applyOverrides(batch, overrides), batch.dict.length);
  }

  /** Set one override; a category of null or '' lifts it. `distinct` counts the descriptions rewritten. */
  function setOverride(merchant, category) {
    if (typeof merchant !== 'string') throw new Error('setOverride: merchant must be a string.');
    if (overrideTarget(category) === -1) delete overrides[merchant]; else overrides[merchant] = category;
    const code = batch.merchantIndex.get(merchant);
    let distinct = 0;
    if (code !== undefined) for (const merchantCode of batch.merchantOfDesc) if (merchantCode === code) distinct++;
    return recategorised('setOverride', () => applyOverride(batch, merchant, category), distinct);
  }

  /**
   * The insight sentences contain formatted money, and they are written here, possibly in
   * a worker that never sees the page's own currency setting. The currency belongs to this
   * engine (two engines in one realm do not share it); changing it rebuilds the sentences only.
   */
  function setCurrency(code) {
    if (typeof code !== 'string' || !/^[A-Za-z]{3}$/.test(code)) {
      throw new Error(`setCurrency: expected a 3-letter currency code, got "${code}".`);
    }
    currency = code.toUpperCase();
    results = deepFreeze({ ...results, insights: insightsOf(batch, results, currency) });
    last = { ...last, op: 'setCurrency' };
    return state();
  }

  /** One page of rows matching a query, see queryRows(). A missing, null or junk query or
   *  page means "no filter" and "the first 50, newest first". The one thing that throws is
   *  a `sign` that is neither 'in' nor 'out', on an empty ledger as on a full one. */
  function rows(query, page) {
    const isObject = value => value !== null && typeof value === 'object';
    return queryRows(batch, isObject(query) ? query : {}, isObject(page) ? page : {});
  }

  /** One page of the rows that were refused, in import order. */
  function quarantine(offset = 0, limit = 50) {
    const from = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 50;
    return { total: ledger.quarantine.length, rows: ledger.quarantine.slice(from, from + count).map(deepFreeze) };
  }

  /** Forget the ledger and the file log, and return the (empty) state like every other call
   *  that changes the data. The override map is the user's and is kept. */
  function reset() { clear(); return state(); }

  const ops = { ingest, setOverrides, setOverride, setCurrency, rows, quarantine, reset, state };

  /** Message form for the worker: never throws, always answers with the request's id. */
  function handle(msg) {
    const id = msg?.id;
    try {
      const op = msg?.op;
      if (typeof op !== 'string' || !Object.hasOwn(ops, op)) throw new Error(`Unknown engine op "${op}".`);
      const args = msg.args === undefined ? [] : Array.isArray(msg.args) ? msg.args : [msg.args];
      return { id, ok: true, result: ops[op](...args) };
    } catch (err) {
      return { id, ok: false, error: err?.message ?? String(err) };
    }
  }

  return { ...ops, handle };
}
