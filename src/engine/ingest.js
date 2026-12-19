// Ingest: CSV text (whole or in chunks) → typed-array columns + a quarantine.
//
// The rule this exists for: every data row is accounted for. A row is either accepted into
// the columns or quarantined with its line number, its raw text and a reason, so
// rowsRead === n + quarantined.length for any input. v1 (src/csv.js) drops rows it cannot
// read without counting them, and a few inputs make it load wrong numbers; those cases are
// handled strictly here and pinned in tests/ingest.test.js.
//
// This file is the public face; the work is in the modules it imports:
//   csv-scanner.js      text → lines → records of cells (quotes, line ends, chunks)
//   columns.js          header row → which column is which
//   date-cell.js        one date cell → a shape; a shape + a date order → a day
//   amount-cell.js      one amount cell → a shape; a shape + a decimal mark → cents
//   file-scan.js        records → candidate rows (shapes in typed arrays) + quarantine
//   format-evidence.js  what the file's own rows prove about its format, what they leave open
//   sign-rule.js        how amounts are signed: as written, by a type column, card statement
//   resolve.js          candidates + one reading → FileResult
//
// Reading is two steps because some questions cannot be answered from one file: an export
// that happens to hold only days 1 to 12 reads equally well as day/month and month/day.
//   scan    text → ParsedFile: the candidate rows plus `evidence`, what this file's rows prove
//   resolve ParsedFile.resolve(hints) → FileResult under one reading of the open questions
// The questions are the date order, where a two-digit year stands, the decimal mark and the
// sign rule. A hint ({ dateOrder, yearPlace, decimal, signRule }, e.g. from another export of
// the same account) is used ONLY where the file's own evidence does not decide; evidence in
// the file always wins. With no evidence and no hint the defaults apply (day/month/year, year
// last; "1,234" is a thousand; amounts as written) and format.notes says so in words.
// resolve() can be called again with other hints without re-reading the text;
// src/engine/engine.js does that when a later file settles the question.
import { FileScan } from './file-scan.js';
import { collectEvidence } from './format-evidence.js';
import { readingOf, resolveScan } from './resolve.js';

export { MAX_CENTS } from './amount-cell.js';

/** Quarantine reason codes → the sentence shown to the user. */
export const REASONS = {
  column_count: 'The row has a different number of columns than the header.',
  unterminated_quote:
    'A quote opens on this line and is never closed properly, so the row cannot be split into columns.',
  missing_date: 'The date cell is empty.',
  bad_date: 'The date cell is not a date this file\'s format can read.',
  impossible_date: 'The date does not exist in the calendar.',
  missing_amount: 'The amount cell is empty.',
  bad_amount: 'The amount cell is not a number this file\'s format can read.',
  zero_amount: 'The amount is zero, so there is nothing to count.',
  not_completed: 'The row is marked as declined, reverted, cancelled or failed, so no money moved.',
};

/**
 * What the engine keeps of a scanned file (the ParsedFile described at scanFile). Ends the
 * scan on first use and works out its evidence once; throws, every time, if the file has no
 * header row. The candidate rows and raw lines stay alive behind resolve(), so holding a
 * ParsedFile costs two to three times the file's text in memory.
 */
function parsedFile(scan) {
  const firstUse = !scan.ended;
  scan.end();
  if (firstUse) collectEvidence(scan);
  return {
    name: scan.name, bytes: scan.size, headers: scan.headers,
    evidence: scan.evidence, needs: scan.needs,
    reading: hints => readingOf(scan, hints),
    resolve: hints => resolveScan(scan, hints),
  };
}

/**
 * Streaming form: push the text in pieces of any size, then finish() → FileResult, or
 * end() → ParsedFile if the format may have to be settled later (see scanFile).
 * push never throws; a header that cannot be mapped (or an empty file) throws in finish()/end().
 * `hints` are described at parseFile.
 */
export function createFileParser(name, hints) {
  const scan = new FileScan(name, hints);
  return {
    push: chunk => scan.push(chunk),
    end: () => parsedFile(scan),
    finish: () => parsedFile(scan).resolve(hints),
  };
}

/**
 * Read one CSV file without committing to a format → ParsedFile:
 *   { name, bytes, headers,
 *     evidence: { dateOrder: 'ymd'|'dmy'|'mdy'|null, yearPlace: 'first'|'last'|null,
 *                 decimal: '.'|','|null,
 *                 signRule: 'written'|'type'|'card'|null }    what this file's rows prove,
 *     needs:    { dateOrder, yearPlace, decimal, signRule }   true where a hint would change
 *                                                             how a row of this file is read,
 *     reading(hints?) → { dateOrder, shortYearFirst, decimal, signRule, notes }
 *                                                             how it would be read,
 *     resolve(hints?) → FileResult }
 * reading and resolve may be called any number of times. options: { currentYear } for
 * two-digit years.
 */
export function scanFile(name, text, options) {
  const scan = new FileScan(name, options);
  scan.push(text);
  return parsedFile(scan);
}

/**
 * Parse one CSV file held in memory → FileResult:
 *   { name, bytes, rowsRead, n,
 *     format: { delimiter, dateOrder: 'ymd'|'dmy'|'mdy', decimal: '.'|',',
 *               layout: 'amount'|'debit-credit'|'amount-type', headers,
 *               dateOrderDecided, decimalDecided,   true = proven by this file's own rows
 *               notes: string[] },                  what was assumed or borrowed, in words
 *     day: Int32Array(n)     days since 1970-01-01 UTC,
 *     cents: Float64Array(n) integer cents, negative = money out, |cents| <= MAX_CENTS,
 *     desc: Uint32Array(n)   code into dict,   dict: string[] (trimmed, first-seen order),
 *     line: Uint32Array(n)   1-based line of the source text where the row starts,
 *     quarantined: [{ line, raw, reason, detail }]   reason is a key of REASONS }
 * Accepted rows are in source order. rowsRead counts data rows (not the header, not blank
 * lines) and always equals n + quarantined.length. An empty description is accepted as ''
 * (it is still money that moved; v1 keeps such rows too).
 *
 * hints: { dateOrder: 'dmy'|'mdy', yearPlace: 'first'|'last', decimal: '.'|',',
 * signRule: 'written'|'type'|'card' } say how to read what the file leaves open, and are
 * ignored wherever its own rows decide; { currentYear } sets the pivot for two-digit years
 * (yy is read as the latest year ending in yy that is not after next year). Without hints an
 * undecided file is read day/month/year with "1,234" as a
 * thousand and its amounts as written, and format.notes names the assumptions about dates
 * and decimals.
 */
export function parseFile(name, text, hints) {
  const scan = new FileScan(name, hints);
  scan.push(text);
  return parsedFile(scan).resolve(hints);
}
